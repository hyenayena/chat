import {randomUUID} from 'node:crypto';
import {chmodSync, lstatSync, mkdirSync, unlinkSync} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type {CommandBridge, Logger} from '../../../../src/api.js';
import type {ChatEvent} from '../contract/events.js';
import type {ChatProvider, ChatSession, OpenedChat, OpenEnv, Origin} from '../contract/provider.js';
import {ContractError} from '../contract/validate.js';
import {setCurrentChat} from '../current.js';
import {noopLog} from '../log.js';
import {
	createLineDecoder,
	encode,
	HOST_V,
	ORIGINS,
	readClientFrame,
	scrubDeep,
	type ClientFrame,
	type HostFrame,
	type HostOpenRequest,
	type OpenedInfo,
	type RpcOp,
	type Snapshot,
} from './wire.js';

// A client that does not read is dropped rather than buffered without end.
const MAX_BUFFERED = 16 * 1024 * 1024;
const MAX_CLIENTS = 16;

type Client = {
	id: string;
	socket: net.Socket;
	held: Held | undefined;
	send(frame: HostFrame): void;
};

type Held = {
	provider: ChatProvider;
	opened: OpenedChat;
	origin: Origin;
	startedAt: number;
	clients: Set<Client>;
	unsubscribe: () => void;
};

export type ChatHostDeps = {
	providers: (id: string) => ChatProvider | undefined;
	commandBridge?: CommandBridge;
	log?: Logger;
};

export type HostStatus = {open: boolean; state?: string; providerId?: string; session8?: string; clients: number; windows: number};

export function snapshotOf(s: ChatSession, scrub: (t: string) => string): Snapshot {
	const snap: Snapshot = {
		state: s.state,
		...(s.sessionId !== undefined && {sessionId: s.sessionId}),
		...(s.model !== undefined && {model: s.model}),
		needsNewSession: s.needsNewSession,
		mode: s.mode,
		...(s.title !== undefined && {title: s.title}),
		...(s.route && {route: s.route}),
		...(s.context && {context: s.context}),
		plan: [...(s.plan ?? [])],
		tasks: [...((s.tasks ?? []) as Snapshot['tasks'])].slice(0, 100),
		pendingPermissions: [...s.pendingPermissions].slice(0, 64),
		queued: [...(s.queued ?? [])].slice(0, 16),
		commands: [...(s.commands ?? [])].slice(0, 500),
	};
	return scrubDeep(snap, scrub);
}

const admitted = (opened: OpenedChat): Origin[] =>
	ORIGINS.filter(o => {
		try {
			opened.admitSend(o);
			return true;
		} catch {
			return false;
		}
	});

/**
 * The chat that lives in yena's service: it opens through a provider here and outlives the windows; a window (and
 * the pin, through currentChat) only passes requests to it. One chat at a time, any number of attached windows.
 */
export class ChatHost {
	#held: Held | undefined;
	#busy: Promise<void> = Promise.resolve();
	readonly #clients = new Set<Client>();
	readonly #deps: ChatHostDeps;
	readonly #log: Logger;
	#server: net.Server | undefined;

	constructor(deps: ChatHostDeps) {
		this.#deps = deps;
		this.#log = deps.log ?? noopLog;
	}

	get current(): {provider: ChatProvider; opened: OpenedChat; origin: Origin} | undefined {
		return this.#held && {provider: this.#held.provider, opened: this.#held.opened, origin: this.#held.origin};
	}

	status(): HostStatus {
		const h = this.#held;
		return {
			open: h !== undefined,
			...(h && {state: h.opened.session.state, providerId: h.provider.id}),
			...(h?.opened.session.sessionId !== undefined && {session8: h.opened.session.sessionId.slice(0, 8)}),
			clients: this.#clients.size,
			windows: h?.clients.size ?? 0,
		};
	}

	/** Listens in the service's private folder (0700, the host's own socket is there too; hidden from the chat's sandbox). */
	listen(socketPath: string, uid = process.getuid?.() ?? -1): Promise<void> {
		const dir = path.dirname(socketPath);
		// The service may start the chat host before the host opens its own socket in the same folder.
		mkdirSync(dir, {recursive: true, mode: 0o700});
		const st = lstatSync(dir);
		if (!st.isDirectory() || st.isSymbolicLink() || (uid >= 0 && st.uid !== uid) || (st.mode & 0o077) !== 0) throw new Error(`The service folder ${dir} is not private`);
		try {
			if (lstatSync(socketPath).isSocket()) unlinkSync(socketPath);
		} catch {
			// none yet
		}
		return new Promise((resolve, reject) => {
			const server = net.createServer(socket => this.#accept(socket));
			server.once('error', reject);
			server.listen(socketPath, () => {
				chmodSync(socketPath, 0o600);
				server.off('error', reject);
				server.on('error', err => this.#log.warn('chat host error', {err}));
				this.#server = server;
				this.#log.info('chat host listening');
				resolve();
			});
		});
	}

	/** Opens a new chat here (the pin's "new chat"); the windows of the old one are told it was replaced. */
	openNew(providerId: string, origin: Origin): Promise<void> {
		return this.#serial(async () => {
			await this.#replace(providerId, {origin, fresh: true}, undefined);
		});
	}

	async close(): Promise<void> {
		this.#server?.close();
		for (const c of this.#clients) c.socket.destroy();
		await this.#drop('yena stopped');
	}

	#serial(fn: () => Promise<void>): Promise<void> {
		const run = this.#busy.then(fn, fn);
		this.#busy = run.catch(() => undefined);
		return run;
	}

	#accept(socket: net.Socket): void {
		if (this.#clients.size >= MAX_CLIENTS) {
			socket.destroy();
			return;
		}
		const client: Client = {
			id: randomUUID().slice(0, 8),
			socket,
			held: undefined,
			send: frame => {
				if (socket.destroyed) return;
				if (socket.writableLength > MAX_BUFFERED) {
					this.#log.warn('chat host client too slow', {client: client.id});
					socket.destroy();
					return;
				}
				socket.write(encode(frame));
			},
		};
		this.#clients.add(client);
		const decode = createLineDecoder();
		let hello = false;
		socket.on('data', chunk => {
			let frames: unknown[];
			try {
				frames = decode(chunk as Buffer);
			} catch (err) {
				this.#log.warn('chat host frame refused', {field: err instanceof ContractError ? err.message : 'data'});
				socket.destroy();
				return;
			}
			for (const raw of frames) {
				let frame: ClientFrame | undefined;
				try {
					frame = readClientFrame(raw);
				} catch (err) {
					this.#log.warn('chat host frame refused', {field: err instanceof ContractError ? err.message : 'frame'});
					socket.destroy();
					return;
				}
				if (!frame) continue;
				if (!hello) {
					if (frame.t !== 'hello' || frame.v !== HOST_V) {
						socket.destroy();
						return;
					}
					hello = true;
					client.send({t: 'hello', v: HOST_V});
					continue;
				}
				this.#onFrame(client, frame);
			}
		});
		socket.on('error', () => undefined);
		socket.on('close', () => {
			this.#clients.delete(client);
			client.held?.clients.delete(client);
			client.held = undefined;
		});
	}

	#onFrame(client: Client, frame: ClientFrame): void {
		if (frame.t === 'open') {
			void this.#serial(() => this.#open(client, frame.provider, frame.req)).catch(err => {
				client.send({t: 'refused', message: err instanceof Error ? err.message.slice(0, 2000) : 'The chat did not open'});
			});
			return;
		}
		const held = client.held;
		if (!held || held !== this.#held) return;
		const s = held.opened.session;
		const scrub = held.opened.scrub;
		const refused = (err: unknown): void => {
			client.send({t: 'notice', text: scrub(err instanceof Error ? err.message : String(err)).slice(0, 2000)});
			client.send({t: 'snap', snap: snapshotOf(s, scrub)});
		};
		try {
			switch (frame.t) {
				case 'send':
					s.send(frame.text, {...(frame.command && {command: true}), ...(frame.context !== undefined && {context: frame.context}), ...(frame.time !== undefined && {time: frame.time})});
					return;
				case 'steer':
					if (!s.steer) throw new Error('This chat cannot take a message while it answers');
					s.steer(frame.text);
					return;
				case 'interrupt':
					void s.interrupt().catch(refused);
					return;
				case 'mode':
					s.setMode(frame.mode);
					return;
				case 'answer':
					if (!s.answerPermission(frame.id, frame.decision)) client.send({t: 'event', event: {type: 'permission-resolved', id: frame.id, pending: s.pendingPermissions.length}});
					return;
				case 'reset':
					s.reset();
					return;
				case 'queue':
					s.setQueued?.(frame.lines);
					return;
				case 'title':
					s.setTitle?.(frame.title);
					return;
				case 'end':
					void this.#serial(() => this.#drop('ended', true));
					return;
				case 'rpc':
					void this.#rpc(s, frame.op, frame.arg).then(
						value => client.send({t: 'rpc', id: frame.id, ok: true, ...(value !== undefined && {value: scrubDeep(value, scrub)})}),
						err => client.send({t: 'rpc', id: frame.id, ok: false, error: scrub(err instanceof Error ? err.message : 'failed').slice(0, 2000)}),
					);
					return;
				case 'hello':
					return;
			}
		} catch (err) {
			refused(err);
		}
	}

	async #rpc(s: ChatSession, op: RpcOp, arg: string | undefined): Promise<unknown> {
		const need = (): string => {
			if (arg === undefined) throw new Error('missing argument');
			return arg;
		};
		switch (op) {
			case 'backgroundTasks':
				return (await s.backgroundTasks?.()) === true;
			case 'stopTask':
				if (!s.stopTask) throw new Error('not supported');
				await s.stopTask(need());
				return undefined;
			case 'mcpStatus':
				return s.mcpStatus ? await s.mcpStatus() : undefined;
			case 'reconnectMcp':
				if (!s.reconnectMcp) throw new Error('not supported');
				await s.reconnectMcp(need());
				return undefined;
			case 'rewindFiles':
				if (!s.rewindFiles) return {canRewind: false, error: 'not supported'};
				return s.rewindFiles(need());
		}
	}

	#attachable(req: HostOpenRequest, providerId: string): boolean {
		const h = this.#held;
		if (!h || req.attach !== true || h.provider.id !== providerId) return false;
		const s = h.opened.session;
		if (s.state === 'closed') return false;
		if (req.resume !== undefined) return !req.fork && (s.sessionId === req.resume || h.opened.resume === req.resume);
		// A new chat joins only one that is working; "continue" joins whatever is open.
		return req.fresh ? s.state === 'running' || s.pendingPermissions.length > 0 : true;
	}

	async #open(client: Client, providerId: string, req: HostOpenRequest): Promise<void> {
		if (this.#attachable(req, providerId)) {
			const h = this.#held!;
			this.#join(client, h, true);
			this.#log.info('chat host attached', {client: client.id, windows: h.clients.size});
			return;
		}
		await this.#replace(providerId, req, client);
	}

	async #replace(providerId: string, req: HostOpenRequest, client: Client | undefined): Promise<void> {
		const provider = this.#deps.providers(providerId);
		if (!provider) throw new Error(`Unknown chat provider "${providerId.slice(0, 32)}"`);
		await provider.admit(req.origin);
		await this.#drop('replaced by a new chat', true);
		const notice = (text: string): void => client?.send({t: 'notice', text: text.slice(0, 64 * 1024)});
		const env: OpenEnv = {
			print: notice,
			notice,
			wait: () => Promise.resolve(false),
			...(this.#deps.commandBridge && {commandBridge: this.#deps.commandBridge}),
		};
		// The service is the background: the chat runs here, never in a runner of its own.
		const opened = await provider.open({...req, attach: false, keep: false}, env);
		if (!opened) throw new Error('Another session is running; close it first');
		const held: Held = {provider, opened, origin: req.origin, startedAt: Date.now(), clients: new Set(), unsubscribe: () => undefined};
		held.unsubscribe = opened.session.subscribe(e => this.#onEvent(held, e));
		this.#held = held;
		setCurrentChat({providerId: provider.id, origin: req.origin, session: opened.session});
		this.#log.info('chat host opened', {provider: provider.id, origin: req.origin, fresh: req.fresh});
		if (client) this.#join(client, held, false);
	}

	#join(client: Client, held: Held, reattached: boolean): void {
		client.held?.clients.delete(client);
		client.held = held;
		held.clients.add(client);
		const o = held.opened;
		const info: OpenedInfo = {
			providerId: held.provider.id,
			projectDir: o.projectDir,
			...(o.model !== undefined && {model: o.model}),
			...(o.account !== undefined && {account: o.account}),
			...(o.resume !== undefined && {resume: o.resume}),
			...(reattached && {reattached: {startedAt: held.startedAt}}),
			admits: admitted(o),
		};
		client.send({t: 'opened', info: scrubDeep(info, o.scrub), snap: snapshotOf(o.session, o.scrub)});
	}

	#onEvent(held: Held, e: ChatEvent): void {
		const event = scrubDeep(e, held.opened.scrub);
		for (const c of held.clients) c.send({t: 'event', event});
		if (e.type === 'state' && e.state === 'closed' && this.#held === held) void this.#serial(() => this.#drop('the chat ended'));
	}

	async #drop(reason: string, end = false): Promise<void> {
		const held = this.#held;
		if (!held) return;
		this.#held = undefined;
		setCurrentChat(undefined);
		held.unsubscribe();
		for (const c of held.clients) {
			c.send({t: 'bye', reason});
			c.held = undefined;
		}
		held.clients.clear();
		try {
			if (end) held.opened.session.end?.();
			held.opened.close();
		} finally {
			await held.opened.flush().catch(err => this.#log.warn('chat host flush failed', {err}));
		}
		this.#log.info('chat host closed', {reason, ms: Date.now() - held.startedAt});
	}
}
