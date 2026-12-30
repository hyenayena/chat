import {lstatSync} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type {CommandBridge, Logger} from '../../../../src/api.js';
import type {OpenedChat, OpenEnv, Origin} from '../contract/provider.js';
import {makeReveal} from '../contract/reveal.js';
import {makeScrub} from '../contract/scrub.js';
import {ContractError} from '../contract/validate.js';
import {noopLog} from '../deps/core.js';
import {createLineDecoder, encode, HOST_V, type HostFrame, type HostOpenRequest, type OpenChat, type OpenedInfo, readHostFrame} from './wire.js';
import {type HostStream, RemoteChat} from './remote-chat.js';

// Between attempts to join the chat again: quick at first, then every half minute until it works or the chat ends.
const REJOIN_MS = [500, 1000, 2000, 5000, 10_000, 30_000];
const REJOIN_ANSWER_MS = 15_000;
// A window on the service's own machine: a reload or a new start of the service takes less; past it the service is stopped.
const LOCAL_REJOIN_MS = 60_000;
const OPEN_TIMEOUT_MS = 10 * 60_000;
const HELLO_TIMEOUT_MS = 1500;

export class HostUnavailable extends Error {
	override name = 'HostUnavailable';
}

export type HostOpenOptions = {socketPath: string; log?: Logger; helloTimeoutMs?: number; openTimeoutMs?: number; bridge?: CommandBridge; uid?: number; rejoinMs?: number};

/**
 * The window runs the console commands the host asks for and shows what it sends: it talks only to a socket of its own
 * user in a private folder (not a link, not readable by others), never to one someone else put in /tmp.
 */
export function trustedSocket(socketPath: string, uid = process.getuid?.() ?? -1): string | undefined {
	try {
		const dir = lstatSync(path.dirname(socketPath));
		if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o077) !== 0 || (uid >= 0 && dir.uid !== uid)) return 'folder';
		const sock = lstatSync(socketPath);
		if (!sock.isSocket() || (uid >= 0 && sock.uid !== uid)) return 'socket';
		return undefined;
	} catch {
		return 'missing';
	}
}

/**
 * Opens (or joins) the chat in yena's service. HostUnavailable means the service did not answer the hello: the
 * caller opens the chat in this window as before. After the hello every failure is the chat's own and is thrown.
 */
export function openViaHost(providerId: string, req: HostOpenRequest, env: Pick<OpenEnv, 'notice' | 'view'>, opts: HostOpenOptions): Promise<OpenedChat> {
	const untrusted = trustedSocket(opts.socketPath, opts.uid);
	if (untrusted) return Promise.reject(new HostUnavailable(untrusted));
	const reconnect = (): Promise<HostStream> =>
		new Promise((resolve, reject) => {
			const why = trustedSocket(opts.socketPath, opts.uid);
			if (why) return reject(new HostUnavailable(why));
			const socket = net.createConnection(opts.socketPath);
			socket.once('error', reject);
			socket.once('connect', () => {
				socket.off('error', reject);
				resolve(socket);
			});
		});
	return openOverStream(net.createConnection(opts.socketPath), providerId, req, env, {...opts, connecting: true, reconnect, rejoinMs: opts.rejoinMs ?? LOCAL_REJOIN_MS});
}

export type StreamOpenOptions = Omit<HostOpenOptions, 'socketPath' | 'uid'> & {
	/** The stream is still connecting: the hello goes out on its `connect` (a socket); otherwise at once (a tunnel). */
	connecting?: boolean;
	/** Called with the chat once it is open (e.g. to read its project's branch and files through it). */
	onChat?: (chat: RemoteChat) => void;
	/**
	 * A new stream to the host, made when this one is gone (the yena app's link tunnel after a new link session): the
	 * chat then joins again and gets what it missed instead of ending. Resolves when a stream can be made (the link is up).
	 */
	reconnect?: () => Promise<HostStream>;
};

/** Opens (or joins) the chat in yena's service over a stream to its chat host: the hello, the open, then the chat. */
export function openOverStream(socket: HostStream, providerId: string, req: HostOpenRequest, env: Pick<OpenEnv, 'notice' | 'view'>, opts: StreamOpenOptions = {}): Promise<OpenedChat> {
	const log = opts.log ?? noopLog;
	return new Promise((resolve, reject) => {
		const decode = createLineDecoder();
		let phase: 'connect' | 'hello' | 'open' | 'done' = 'connect';
		let chat: RemoteChat | undefined;
		const fail = (err: Error): void => {
			if (phase === 'done') return;
			phase = 'done';
			clearTimeout(timer);
			socket.destroy();
			reject(err);
		};
		let timer = setTimeout(() => fail(new HostUnavailable('no hello')), opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
		timer.unref();
		const lost = (reason: string): void => env.notice(reason);
		const hello = (): void => {
			phase = 'hello';
			socket.write(encode({t: 'hello', v: HOST_V}));
		};
		if (opts.connecting) socket.on('connect', hello);
		else queueMicrotask(hello);
		socket.on('data', (chunk?: Buffer) => {
			let frames: HostFrame[];
			try {
				frames = decode(chunk as Buffer).flatMap(raw => {
					const f = readHostFrame(raw);
					return f ? [f] : [];
				});
			} catch (err) {
				const why = err instanceof ContractError ? err.message : 'data';
				log.warn('chat host frame refused', {field: why});
				if (chat) chat.lose('yena sent invalid data.');
				else fail(phase === 'hello' ? new HostUnavailable(why) : new Error('yena sent invalid data'));
				return;
			}
			for (const f of frames) {
				if (chat) {
					chat.onFrame(f);
					continue;
				}
				if (phase === 'hello') {
					if (f.t !== 'hello' || f.v !== HOST_V) return fail(new HostUnavailable('version'));
					phase = 'open';
					clearTimeout(timer);
					const list = opts.bridge?.list();
					if (list) socket.write(encode({t: 'bridge', list: list.slice(0, 1000)}));
					timer = setTimeout(() => fail(new Error('yena did not open the chat in time')), opts.openTimeoutMs ?? OPEN_TIMEOUT_MS);
					timer.unref();
					socket.write(encode({t: 'open', provider: providerId, req: {...req, ...(env.view && {view: true})}}));
					continue;
				}
				if (f.t === 'notice') env.notice(f.text);
				else if (f.t === 'refused') return fail(new Error(f.message));
				else if (f.t === 'bye') return fail(new Error(f.reason));
				else if (f.t === 'opened') {
					phase = 'done';
					clearTimeout(timer);
					chat = new RemoteChat(socket, f.snap, log, lost, opts.bridge, f.info, env.view === true);
					const reconnect = opts.reconnect;
					if (reconnect) {
						const c = chat;
						c.setRejoin(since => void rejoin(c, reconnect, providerId, {...req, ...(env.view && {view: true})}, since, log, opts));
					}
					opts.onChat?.(chat);
					resolve(openedOf(chat, f.info));
				}
			}
		});
		socket.on('error', (err?: Error) => {
			if (chat) chat.away('Lost the connection to yena.', socket);
			else fail(phase === 'connect' || phase === 'hello' ? new HostUnavailable((err as NodeJS.ErrnoException | undefined)?.code ?? 'error') : new Error('Lost the connection to yena'));
		});
		socket.on('close', () => {
			if (chat) chat.away('Lost the connection to yena.', socket);
			else fail(phase === 'connect' || phase === 'hello' ? new HostUnavailable('closed') : new Error('yena closed the connection'));
		});
	});
}

class ChatGone extends Error {}

/** Joins a chat again over a new stream until it works, the chat is gone (it ended meanwhile) or the view left it. */
async function rejoin(chat: RemoteChat, reconnect: () => Promise<HostStream>, providerId: string, req: HostOpenRequest, since: number, log: Logger, {rejoinMs = Infinity}: Pick<HostOpenOptions, 'rejoinMs'>): Promise<void> {
	const until = Date.now() + rejoinMs;
	const id = chat.hostChatId;
	if (id === undefined) return chat.lose('Lost the connection to yena.');
	const closed = (): boolean => chat.state === 'closed';
	for (let attempt = 0; !closed(); attempt++) {
		if (attempt > 0) await new Promise(r => setTimeout(r, REJOIN_MS[Math.min(attempt - 1, REJOIN_MS.length - 1)]).unref?.());
		if (closed()) return;
		if (Date.now() > until) return chat.lose('Lost the connection to yena.');
		let socket: HostStream;
		try {
			socket = await reconnect();
		} catch (err) {
			log.info('chat host stream not made', {err: err instanceof Error ? err.name : 'error'});
			continue;
		}
		try {
			await joinOver(socket, chat, providerId, {origin: req.origin, fresh: false, chat: id, since, ...(req.view && {view: true})}, log);
			return;
		} catch (err) {
			socket.destroy();
			if (err instanceof ChatGone) return chat.lose(err.message);
			log.info('chat host join failed; trying again', {attempt});
		}
	}
}

/** The hello and the open on a new stream; once opened every frame goes to the chat, and a loss starts over. */
function joinOver(socket: HostStream, chat: RemoteChat, providerId: string, req: HostOpenRequest, log: Logger): Promise<void> {
	return new Promise((resolve, reject) => {
		const decode = createLineDecoder();
		let phase: 'hello' | 'open' | 'joined' | 'failed' = 'hello';
		const fail = (err: Error): void => {
			if (phase === 'joined' || phase === 'failed') return;
			phase = 'failed';
			clearTimeout(timer);
			reject(err);
		};
		const timer = setTimeout(() => fail(new Error('no answer')), REJOIN_ANSWER_MS);
		timer.unref?.();
		socket.on('data', (chunk?: Buffer) => {
			let frames: HostFrame[];
			try {
				frames = decode(chunk as Buffer).flatMap(raw => {
					const f = readHostFrame(raw);
					return f ? [f] : [];
				});
			} catch (err) {
				log.warn('chat host frame refused', {field: err instanceof ContractError ? err.message : 'data'});
				if (phase === 'joined') chat.lose('yena sent invalid data.');
				else fail(new Error('invalid data'));
				return;
			}
			for (const f of frames) {
				if (phase === 'failed') return;
				if (phase === 'joined') {
					chat.onFrame(f);
					continue;
				}
				if (phase === 'hello') {
					if (f.t !== 'hello' || f.v !== HOST_V) return fail(new Error('version'));
					phase = 'open';
					socket.write(encode({t: 'open', provider: providerId, req}));
					continue;
				}
				if (f.t === 'refused' || f.t === 'bye') return fail(new ChatGone(f.t === 'refused' ? `The chat ended while this window was away (${f.message}).` : `The chat ended: ${f.reason}.`));
				if (f.t === 'opened') {
					phase = 'joined';
					clearTimeout(timer);
					chat.rejoined(socket, f.info, f.snap);
					resolve();
				}
			}
		});
		// Only the stream the chat joined over may send it away again; a failed attempt's end is its own.
		const gone = (): void => {
			if (phase === 'joined') chat.away('Lost the connection to yena.', socket);
			else fail(new Error('closed'));
		};
		socket.on('error', gone);
		socket.on('close', gone);
		socket.write(encode({t: 'hello', v: HOST_V}));
	});
}

function openedOf(chat: RemoteChat, info: OpenedInfo): OpenedChat {
	const plain = (s: string): string => s;
	const admits = new Set<Origin>(info.admits);
	return {
		session: chat,
		// Redaction happened in the service; the window only makes the text safe for the terminal.
		scrub: makeScrub(plain),
		reveal: makeReveal(plain),
		projectDir: info.projectDir,
		...(info.feeds?.shell && {shell: {feed: chat.shellFeed, hasTmp: info.feeds.shell.hasTmp}}),
		...(info.feeds?.pin && {pin: chat.pinFeed}),
		team: chat.teamFeed,
		...(info.model !== undefined && {model: info.model}),
		...(info.account !== undefined && {account: info.account}),
		...(info.resume !== undefined && {resume: info.resume}),
		...(info.reattached && {reattached: info.reattached}),
		hosted: true,
		detachedWhileRunning: () => chat.wasRunning,
		admitSend: origin => {
			if (!admits.has(origin)) throw new Error('The open chat does not take messages from unattended runs');
		},
		close: () => chat.close(),
		flush: () => Promise.resolve(),
	};
}

const CHATS_TIMEOUT_MS = 700;

/** The chats of the user open in yena's service; none when it does not answer (one before chat 0.7.73 does not). */
export function hostChats(socketPath: string): Promise<OpenChat[]> {
	if (trustedSocket(socketPath)) return Promise.resolve([]);
	return new Promise(resolve => {
		const socket = net.createConnection(socketPath);
		const done = (list: OpenChat[]): void => {
			clearTimeout(timer);
			socket.destroy();
			resolve(list);
		};
		const timer = setTimeout(() => done([]), CHATS_TIMEOUT_MS);
		const decode = createLineDecoder();
		socket.on('connect', () => socket.write(encode({t: 'hello', v: HOST_V}) + encode({t: 'chats'})));
		socket.on('data', chunk => {
			try {
				for (const raw of decode(chunk as Buffer)) {
					const f = readHostFrame(raw);
					if (f?.t === 'chats') return done(f.list);
				}
			} catch {
				// quiet: the menu shows the chats without their marks
				done([]);
			}
		});
		socket.on('error', () => done([]));
		socket.on('close', () => done([]));
	});
}
