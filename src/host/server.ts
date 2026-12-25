import {randomBytes, randomUUID} from 'node:crypto';
import {chmodSync, lstatSync, mkdirSync, unlinkSync} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type {CommandBridge, CommandInfo, CommandRunRequest, CommandRunResult, Logger} from '../../../../src/api.js';
import type {ChatEvent} from '../contract/events.js';
import type {ChatProvider, ChatSession, HostFeeds, OpenedChat, OpenEnv, Origin} from '../contract/provider.js';
import type {ChatProfile} from '../contract/profile.js';
import type {ProfileStore} from '../profile-bindings.js';
import {ContractError} from '../contract/validate.js';
import {setCurrentChat} from '../current.js';
import {noopLog} from '../log.js';
import {readGitBranch} from '../git-head.js';
import {mentionFiles} from '../files.js';
import {createShellRunner} from '../shell-run.js';
import type {ShellRun} from '../contract/shell-context.js';
import {IMAGE_LIMITS, NO_IMAGES_MESSAGE} from '../contract/images.js';
import {
	createLineDecoder,
	encode,
	HISTORY_MAX,
	HISTORY_TEXT,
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
	// Its `!` lines running in the service, by id.
	shells: Map<string, AbortController>;
	// The window's console commands, when it offered them.
	commands: CommandInfo[] | undefined;
	send(frame: HostFrame): void;
};

type Run = {client: Client; req: CommandRunRequest; resolve: (r: CommandRunResult) => void; unabort: () => void};

const OFF: CommandRunResult = {status: 'off', output: 'Console commands are not available here.', truncated: false, ms: 0};

type Held = {
	// The host's own id of this chat: a window that lost its connection joins it again by it (OpenedInfo.chat).
	id: string;
	provider: ChatProvider;
	opened: OpenedChat;
	origin: Origin;
	startedAt: number;
	clients: Set<Client>;
	unsubscribe: () => void;
	// The provider's live parts (`hostFeeds`) and what to undo when the chat closes.
	feeds?: HostFeeds;
	// A module chat: its profile, its session bound in the profile store here.
	profile?: ChatProfile;
	unbind?: () => void;
	unfeed?: () => void;
	// The chat's events, numbered: a window that comes back gets what it missed (`since`), as far as they are kept.
	log: EventLog;
	// When a window last showed it or it last worked: the oldest idle one gives way when too many are open.
	lastActive: number;
};

type EventLog = {seq: number; items: {seq: number; frame: HostFrame; bytes: number}[]; bytes: number};

// What a chat's log keeps for a window that comes back (a night of work fits; more and the window is told it missed some).
export const LOG_LIMITS = {bytes: 8 * 1024 * 1024, events: 50_000} as const;
/** Chats the service holds at once; past it the oldest idle one with no window and no question ends. */
export const MAX_CHATS = 8;

/** One chat the service holds, as the chat menu shows it. */
export type HeldChatInfo = {
	id: string;
	providerId: string;
	origin: Origin;
	sessionId?: string;
	title?: string;
	state: string;
	// Questions and permissions waiting for the user.
	pending: number;
	windows: number;
	startedAt: number;
	lastActive: number;
	current: boolean;
	profile?: string;
};

const SHELL_SNAP_MS = 100;
const SHELLS_PER_CLIENT = 2;

export type ChatHostDeps = {
	providers: (id: string) => ChatProvider | undefined;
	commandBridge?: CommandBridge;
	log?: Logger;
	/** The provider in the Chat settings: what an empty provider in `open` means (the yena app does not choose one). */
	defaultProvider?: () => Promise<string | undefined>;
	/** Module chats' sessions and what their views showed (chat's own store); without it a module chat does not open here. */
	profiles?: ProfileStore;
	/** The folders of the isolated projects, whose files `@` offers too. */
	projectFolders?: () => Promise<string[]>;
};

export type HostStatus = {open: boolean; state?: string; providerId?: string; session8?: string; clients: number; windows: number; chats: number; waiting: number};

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
		...(s.takesImages && {images: true as const}),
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

const pinFrame = (name: string | undefined, scrub: (t: string) => string): HostFrame => ({t: 'pin', ...(name !== undefined && {name: scrub(name).slice(0, 200)})});

// A frame is at most 4 MiB: the transcript and the file list stay well under it.
const DETAIL_BYTES = 2 * 1024 * 1024;
const FILES_BYTES = 512 * 1024;

/** The transcript's last lines that fit; an earlier part cut off says so. */
function capDetail(lines: readonly unknown[]): unknown[] {
	const out: unknown[] = [];
	let size = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		const n = JSON.stringify(lines[i]).length;
		if (size + n > DETAIL_BYTES) {
			out.unshift('… (the earlier part of this chat is too long to show here)');
			break;
		}
		size += n;
		out.unshift(lines[i]);
	}
	return out;
}

const pendingOf = (h: Held): number => h.opened.session.pendingPermissions.length;
const working = (h: Held): boolean => h.opened.session.state === 'running' || pendingOf(h) > 0;

/**
 * The chats that live in yena's service: each opens through a provider here and outlives the windows; a window (and
 * the pin, through currentChat) only passes requests to one. Several chats at once (MAX_CHATS), each with any number
 * of windows; a window that lost its connection joins its chat again and gets the events it missed.
 */
export class ChatHost {
	readonly #chats = new Map<string, Held>();
	// The chat used last (opened, joined, or sent to): the pin's and "chat continue"'s chat.
	#current: Held | undefined;
	#busy: Promise<void> = Promise.resolve();
	readonly #clients = new Set<Client>();
	readonly #deps: ChatHostDeps;
	readonly #log: Logger;
	#server: net.Server | undefined;
	readonly #runs = new Map<string, Run>();
	// The window that opened or joined last: a chat's console commands run there while it shows that chat.
	#console: Client | undefined;

	constructor(deps: ChatHostDeps) {
		this.#deps = deps;
		this.#log = deps.log ?? noopLog;
	}

	/** The console tools of the current chat (see #bridgeFor). */
	readonly bridge: CommandBridge = {
		list: () => this.#bridgeFor(() => this.#current).list(),
		run: req => this.#bridgeFor(() => this.#current).run(req),
	};

	/** A chat's console tools: the commands of a window that shows it (as when the chat ran in the window), else the service's own. */
	#bridgeFor(held: () => Held | undefined): CommandBridge {
		return {
			list: () => this.#consoleClient(held())?.commands ?? this.#deps.commandBridge?.list() ?? [],
			run: req => {
				const client = this.#consoleClient(held());
				if (!client) return this.#deps.commandBridge ? this.#deps.commandBridge.run(req) : Promise.resolve(OFF);
				return new Promise(resolve => {
					const id = randomUUID();
					const onAbort = (): void => client.send({t: 'abort', id});
					req.signal?.addEventListener('abort', onAbort, {once: true});
					this.#runs.set(id, {client, req, resolve, unabort: () => req.signal?.removeEventListener('abort', onAbort)});
					client.send({t: 'run', id, line: req.line, caller: req.caller, ...(req.timeoutMs !== undefined && {timeoutMs: req.timeoutMs})});
				});
			},
		};
	}

	#consoleClient(held: Held | undefined): Client | undefined {
		const c = this.#console;
		if (c && c.commands && !c.socket.destroyed && (c.held === undefined || c.held === held)) return c;
		for (const other of held?.clients ?? []) if (other.commands) return other;
		return undefined;
	}

	#endRuns(client: Client): void {
		for (const [id, run] of this.#runs) {
			if (run.client !== client) continue;
			this.#runs.delete(id);
			run.unabort();
			run.resolve({status: 'aborted', output: 'The window that ran the command closed.', truncated: false, ms: 0});
		}
	}

	get current(): {provider: ChatProvider; opened: OpenedChat; origin: Origin} | undefined {
		const h = this.#current;
		return h && {provider: h.provider, opened: h.opened, origin: h.origin};
	}

	/** The chats held here, the current one first, then the most recently active. */
	list(): HeldChatInfo[] {
		const all = [...this.#chats.values()].sort((a, b) => (a === this.#current ? -1 : b === this.#current ? 1 : b.lastActive - a.lastActive));
		return all.map(h => {
			const s = h.opened.session;
			return {
				id: h.id,
				providerId: h.provider.id,
				origin: h.origin,
				...(s.sessionId !== undefined && {sessionId: s.sessionId}),
				...(s.title !== undefined && {title: h.opened.scrub(s.title)}),
				state: s.state,
				pending: pendingOf(h),
				windows: h.clients.size,
				startedAt: h.startedAt,
				lastActive: h.lastActive,
				current: h === this.#current,
				...(h.profile && {profile: h.profile.id}),
			};
		});
	}

	status(): HostStatus {
		const h = this.#current;
		return {
			open: h !== undefined,
			...(h && {state: h.opened.session.state, providerId: h.provider.id}),
			...(h?.opened.session.sessionId !== undefined && {session8: h.opened.session.sessionId.slice(0, 8)}),
			clients: this.#clients.size,
			windows: h?.clients.size ?? 0,
			chats: this.#chats.size,
			waiting: [...this.#chats.values()].filter(c => pendingOf(c) > 0).length,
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

	/** Opens a new chat here (the pin's "new chat"); the chats already open stay. */
	openNew(providerId: string, origin: Origin): Promise<void> {
		return this.#serial(async () => {
			await this.#replace(providerId, {origin, fresh: true}, undefined);
		});
	}

	/** A provider left (its module's reload): its chats here end; the windows are told and can open one again. */
	dropProvider(id: string): Promise<void> {
		return this.#serial(async () => {
			for (const h of [...this.#chats.values()]) if (h.provider.id === id) await this.#drop(h, 'its provider was reloaded');
		});
	}

	async close(): Promise<void> {
		const server = this.#server;
		this.#server = undefined;
		// Resolves once the socket is gone, so a new host (the module's reload) can listen on the same path.
		const closed = server ? new Promise<void>(resolve => server.close(() => resolve())) : Promise.resolve();
		for (const c of this.#clients) c.socket.destroy();
		for (const h of [...this.#chats.values()]) await this.#drop(h, 'yena stopped');
		await closed;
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
			shells: new Map(),
			commands: undefined,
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
			this.#endRuns(client);
			for (const ac of client.shells.values()) ac.abort();
			client.shells.clear();
			if (this.#console === client) this.#console = undefined;
			this.#clients.delete(client);
			client.held?.clients.delete(client);
			client.held = undefined;
		});
	}

	#onFrame(client: Client, frame: ClientFrame): void {
		if (frame.t === 'bridge') {
			client.commands = frame.list;
			return;
		}
		if (frame.t === 'ran' || frame.t === 'ask') {
			const run = this.#runs.get(frame.id);
			if (!run || run.client !== client) return;
			if (frame.t === 'ran') {
				this.#runs.delete(frame.id);
				run.unabort();
				run.resolve(frame.result);
				return;
			}
			const confirm = run.req.confirm;
			const cid = frame.cid;
			void (confirm ? confirm(frame.req) : Promise.resolve(false)).then(
				ok => client.send({t: 'answer', id: frame.id, cid, ok: ok === true}),
				() => client.send({t: 'answer', id: frame.id, cid, ok: false}),
			);
			return;
		}
		if (frame.t === 'shell.stop') {
			client.shells.get(frame.id)?.abort();
			return;
		}
		if (frame.t === 'open') {
			void this.#serial(() => this.#open(client, frame.provider, frame.req)).catch(err => {
				const redact = this.#deps.providers(frame.provider)?.redact;
				const message = err instanceof Error ? err.message : 'The chat did not open';
				client.send({t: 'refused', message: (redact ? redact(message) : message).slice(0, 2000)});
			});
			return;
		}
		const held = client.held;
		if (!held || this.#chats.get(held.id) !== held) return;
		const s = held.opened.session;
		const scrub = held.opened.scrub;
		const refused = (err: unknown): void => {
			client.send({t: 'notice', text: scrub(err instanceof Error ? err.message : String(err)).slice(0, 2000)});
			client.send({t: 'snap', snap: snapshotOf(s, scrub)});
		};
		try {
			switch (frame.t) {
				case 'send':
					this.#touch(held);
					if (frame.images && !s.takesImages) throw new Error(NO_IMAGES_MESSAGE);
					s.send(frame.text, {...(frame.command && {command: true}), ...(frame.context !== undefined && {context: frame.context}), ...(frame.time !== undefined && {time: frame.time}), ...(frame.images && {images: frame.images})});
					return;
				case 'steer':
					if (!s.steer) throw new Error('This chat cannot take a message while it answers');
					if (frame.images && !s.takesImages) throw new Error(NO_IMAGES_MESSAGE);
					s.steer(frame.text, ...(frame.images ? [{images: frame.images}] : []));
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
				case 'shell.run':
					this.#shell(client, held, frame.id, frame.command);
					return;
				case 'record': {
					const id = s.sessionId;
					if (held.profile && id && this.#deps.profiles) {
						this.#deps.profiles.addRecord(id, frame.record).catch(() => this.#log.warn('chat host profile record failed'));
					}
					return;
				}
				case 'end':
					void this.#serial(() => this.#drop(held, 'ended', true));
					return;
				case 'call': {
					const call = held.provider.hostCall;
					if (!call) {
						client.send({t: 'rpc', id: frame.id, ok: false, error: 'not supported'});
						return;
					}
					void call.call(held.provider, frame.op, frame.arg, s).then(
						value => client.send({t: 'rpc', id: frame.id, ok: true, ...(value !== undefined && {value: scrubDeep(value, scrub)})}),
						err => client.send({t: 'rpc', id: frame.id, ok: false, error: scrub(err instanceof Error ? err.message : 'failed').slice(0, 2000)}),
					);
					return;
				}
				case 'rpc':
					void this.#rpc(held, frame.op, frame.arg).then(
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
	async #rpc(held: Held, op: RpcOp, arg: string | undefined): Promise<unknown> {
		const s = held.opened.session;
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
			case 'history': {
				const id = s.sessionId ?? held.opened.resume;
				if (id === undefined) return [];
				const n = arg === undefined ? 40 : Number(arg);
				if (!Number.isSafeInteger(n) || n < 1 || n > HISTORY_MAX) throw new Error(`history takes 1 to ${HISTORY_MAX} messages`);
				const messages = await held.provider.history(id, {limit: n});
				return messages.slice(-n).map(m => ({role: m.role, text: m.text.length > HISTORY_TEXT ? `${m.text.slice(0, HISTORY_TEXT)}…` : m.text}));
			}
			// What a window elsewhere (the yena app) cannot read itself: the transcript, the project's branch and files.
			case 'detail': {
				const id = s.sessionId ?? held.opened.resume;
				if (id === undefined) return [];
				return capDetail(await held.provider.detail(id));
			}
			case 'branch':
				return (await readGitBranch(held.opened.projectDir).catch(() => undefined)) ?? null;
			case 'lines': {
				const id = s.sessionId;
				return held.profile && id && this.#deps.profiles ? this.#deps.profiles.lines(id) : [];
			}
			case 'file': {
				const f = await s.file?.(need());
				if (!f) throw new Error('The file is not there any more');
				if (f.data.length > (IMAGE_LIMITS.fileBytes * 4) / 3) throw new Error('The file is too large to send here');
				return f;
			}
			case 'files': {
				const files = await mentionFiles(held.opened.projectDir, (await this.#deps.projectFolders?.().catch(() => [])) ?? []).catch(() => []);
				const out: string[] = [];
				let size = 0;
				for (const f of files) {
					size += f.length + 4;
					if (size > FILES_BYTES) break;
					out.push(f);
				}
				return out;
			}
		}
	}

	/** The held chat an open joins, or undefined when it opens a new one. */
	#find(req: HostOpenRequest, providerId: string): Held | undefined {
		const all = [...this.#chats.values()].filter(h => h.opened.session.state !== 'closed');
		// A window that lost its connection names its chat: the same provider's, never another's.
		if (req.chat !== undefined) {
			const h = this.#chats.get(req.chat);
			return h && h.opened.session.state !== 'closed' && (providerId === '' || h.provider.id === providerId) ? h : undefined;
		}
		const mine = all.filter(h => h.provider.id === providerId);
		// A session held here is joined, never opened a second time beside itself (a fork is a new session).
		if (req.resume !== undefined) return req.fork ? undefined : mine.find(h => h.opened.session.sessionId === req.resume || h.opened.resume === req.resume);
		if (req.attach !== true) return undefined;
		const byRecent = mine.sort((a, b) => (a === this.#current ? -1 : b === this.#current ? 1 : b.lastActive - a.lastActive));
		// A question waiting for the user first, then one at work; "continue" also joins one with a session.
		const asking = byRecent.find(h => pendingOf(h) > 0);
		if (asking) return asking;
		const busy = byRecent.find(working);
		if (busy || req.fresh) return busy;
		// An empty new chat (no session yet) gives way to the last session, which the provider opens.
		return byRecent.find(h => h.opened.session.sessionId !== undefined);
	}

	async #open(client: Client, requested: string, req: HostOpenRequest): Promise<void> {
		// Empty: the current chat's provider, else the one in the Chat settings.
		const providerId = requested !== '' ? requested : (this.#current?.provider.id ?? (await this.#deps.defaultProvider?.()) ?? '');
		if (client.commands) this.#console = client;
		const found = this.#find(req, req.chat !== undefined ? requested : providerId);
		if (found) {
			this.#join(client, found, true, req.since);
			this.#log.info('chat host attached', {client: client.id, windows: found.clients.size, chats: this.#chats.size, back: req.chat !== undefined});
			return;
		}
		// The chat a window came back to ended while it was away: it is told so, and opens or picks another.
		if (req.chat !== undefined) throw new Error('The chat ended while this window was away');
		await this.#replace(providerId, req, client);
	}

	/** Makes room for one more chat: chats nobody wrote in and nobody shows end; then, past MAX_CHATS, the oldest idle one with no window and no question; none such refuses. */
	async #makeRoom(): Promise<void> {
		for (const h of [...this.#chats.values()]) {
			if (h.clients.size === 0 && !working(h) && h.opened.session.sessionId === undefined && h.opened.resume === undefined) await this.#drop(h, 'an empty chat closed', true);
		}
		if (this.#chats.size < MAX_CHATS) return;
		const idle = [...this.#chats.values()].filter(h => h.clients.size === 0 && !working(h)).sort((a, b) => a.lastActive - b.lastActive)[0];
		if (!idle) throw new Error(`${MAX_CHATS} chats are open in yena and each is working or shown; end one first`);
		await this.#drop(idle, 'too many chats were open; the oldest idle one closed');
	}

	async #replace(providerId: string, req: HostOpenRequest, client: Client | undefined): Promise<void> {
		const provider = this.#deps.providers(providerId);
		if (!provider) throw new Error(`Unknown chat provider "${providerId.slice(0, 32)}"`);
		if (req.profile) {
			if (provider.profiles !== true) throw new Error(`The chat provider "${provider.id.slice(0, 32)}" does not support module profiles`);
			if (req.origin !== 'user') throw new Error('A module chat opens only from the user\'s console');
			if (!this.#deps.profiles) throw new Error('Module chats do not open here');
		}
		await provider.admit(req.origin);
		await this.#makeRoom();
		const notice = (text: string): void => client?.send({t: 'notice', text: provider.redact(text).slice(0, 64 * 1024)});
		const ref: {held?: Held} = {};
		const env: OpenEnv = {
			print: notice,
			notice,
			wait: () => Promise.resolve(false),
			commandBridge: this.#bridgeFor(() => ref.held),
		};
		const {chat: _chat, since: _since, ...open} = req;
		// The service is the background: the chat runs here, never in a runner of its own.
		const opened = await provider.open({...open, attach: false, keep: false}, env);
		if (!opened) throw new Error('Another session is running; close it first');
		const now = Date.now();
		const held: Held = {
			id: randomBytes(8).toString('hex'),
			provider,
			opened,
			origin: req.origin,
			startedAt: now,
			clients: new Set(),
			unsubscribe: () => undefined,
			log: {seq: 0, items: [], bytes: 0},
			lastActive: now,
		};
		ref.held = held;
		held.unsubscribe = opened.session.subscribe(e => this.#onEvent(held, e));
		this.#feed(held);
		if (req.profile && this.#deps.profiles) this.#bindProfile(held, req.profile, this.#deps.profiles);
		this.#chats.set(held.id, held);
		this.#touch(held);
		this.#log.info('chat host opened', {provider: provider.id, origin: req.origin, fresh: req.fresh, chats: this.#chats.size});
		if (client) this.#join(client, held, false);
	}

	/** The chat was used now: it becomes the current one (the pin's, "chat continue"'s). */
	#touch(held: Held): void {
		held.lastActive = Date.now();
		if (this.#current === held) return;
		this.#current = held;
		setCurrentChat({providerId: held.provider.id, origin: held.origin, session: held.opened.session, opened: held.opened, ...(held.profile && {profile: held.profile})});
	}

	#join(client: Client, held: Held, reattached: boolean, since?: number): void {
		client.held?.clients.delete(client);
		client.held = held;
		held.clients.add(client);
		this.#touch(held);
		const o = held.opened;
		const log = held.log;
		const first = log.items[0]?.seq ?? log.seq + 1;
		// A window that comes back gets the events it missed, then the snapshot; one that missed more than is kept is told.
		const replay = since !== undefined && since <= log.seq ? (since + 1 >= first ? 'replay' : 'gap') : undefined;
		// A window that joins a chat with messages shows them: the session it is in now (a fresh chat has one after its first answer).
		const resume = reattached ? (o.session.sessionId ?? o.resume) : o.resume;
		const info: OpenedInfo = {
			providerId: held.provider.id,
			projectDir: o.projectDir,
			...(o.model !== undefined && {model: o.model}),
			...(o.account !== undefined && {account: o.account}),
			...(resume !== undefined && {resume}),
			...(reattached && {reattached: {startedAt: held.startedAt}}),
			admits: admitted(o),
			...(held.feeds && (held.feeds.shell || held.feeds.pin) && {feeds: {...(held.feeds.shell && {shell: {hasTmp: held.feeds.shell.hasTmp}}), ...(held.feeds.pin && {pin: true as const})}}),
			chat: held.id,
			seq: replay === 'replay' ? since! : log.seq,
			...(replay && {back: replay}),
		};
		client.send({t: 'opened', info: scrubDeep(info, o.scrub), snap: snapshotOf(o.session, o.scrub)});
		if (replay === 'replay') {
			for (const item of log.items) if (item.seq > since!) client.send(item.frame);
			client.send({t: 'snap', snap: snapshotOf(o.session, o.scrub)});
		}
		const f = held.feeds;
		if (f?.shell) client.send({t: 'shell', snap: scrubDeep(f.shell.feed.get(), o.scrub)});
		if (f?.pin) client.send(pinFrame(f.pin.current(), o.scrub));
	}

	/** The provider's live parts of this chat, read here and sent to its windows (a snapshot at most every 100 ms). */
	#feed(held: Held): void {
		let feeds: HostFeeds | undefined;
		try {
			feeds = held.provider.hostFeeds?.(held.opened.session);
		} catch (err) {
			this.#log.warn('chat host feeds failed', {err: err instanceof Error ? err.name : 'error'});
		}
		if (!feeds) return;
		held.feeds = feeds;
		const scrub = held.opened.scrub;
		const offs: (() => void)[] = [];
		let timer: NodeJS.Timeout | undefined;
		if (feeds.shell) {
			const feed = feeds.shell.feed;
			offs.push(
				feed.subscribe(() => {
					timer ??= setTimeout(() => {
						timer = undefined;
						const snap = scrubDeep(feed.get(), scrub);
						for (const c of held.clients) c.send({t: 'shell', snap});
					}, SHELL_SNAP_MS);
				}),
			);
		}
		if (feeds.pin) {
			const pin = feeds.pin;
			offs.push(pin.subscribe(() => {
				for (const c of held.clients) c.send(pinFrame(pin.current(), scrub));
			}));
		}
		held.unfeed = () => {
			if (timer) clearTimeout(timer);
			for (const off of offs) off();
			try {
				feeds.dispose();
			} catch {}
		};
	}

	/** A module chat's session goes in the profile store as its view in a window would bind it (the session is here). */
	#bindProfile(held: Held, profile: ChatProfile, store: ProfileStore): void {
		held.profile = profile;
		const session = held.opened.session;
		const failed = (err: unknown): void => this.#log.warn('chat host profile record failed', {err: err instanceof Error ? err.name : 'error'});
		let bound: string | undefined;
		held.unbind = session.subscribe(e => {
			if (e.type === 'ui' && e.event.kind === 'session' && bound !== e.event.sessionId) {
				bound = e.event.sessionId;
				store.bind(bound, {id: profile.id, owner: profile.owner, ...(profile.noun !== undefined && {noun: profile.noun}), args: profile.args ?? []}).catch(failed);
			} else if (e.type === 'sent') {
				const id = session.sessionId;
				if (id) store.touch(id).catch(failed);
			}
		});
	}

	/** A `!` line of a window's chat, run in its project folder here; output streams back, redacted like the chat. */
	#shell(client: Client, held: Held, id: string, command: string): void {
		const scrub = held.opened.scrub;
		const done = (run: ShellRun): void => client.send({t: 'shell.done', id, run: scrubDeep(run, scrub)});
		const failed = (error: string): void => done({command, stdout: '', stderr: '', outcome: 'failed', error, truncated: false, ms: 0});
		if (client.shells.has(id)) return;
		if (client.shells.size >= SHELLS_PER_CLIENT) return failed('Too many shell lines are running');
		const ac = new AbortController();
		client.shells.set(id, ac);
		const run = createShellRunner({cwd: held.opened.projectDir, log: this.#log});
		this.#log.info('chat shell line', {client: client.id});
		void run({command, signal: ac.signal, onOutput: (stream, text) => client.send({t: 'shell.out', id, stream, text: scrub(text)})}).then(
			r => {
				client.shells.delete(id);
				done(r);
			},
			err => {
				client.shells.delete(id);
				failed(err instanceof Error ? err.message : 'failed');
			},
		);
	}

	#onEvent(held: Held, e: ChatEvent): void {
		const event = scrubDeep(e, held.opened.scrub);
		const log = held.log;
		const frame: HostFrame = {t: 'event', event, seq: ++log.seq};
		const bytes = JSON.stringify(event).length + 32;
		log.items.push({seq: log.seq, frame, bytes});
		log.bytes += bytes;
		while (log.items.length > 0 && (log.bytes > LOG_LIMITS.bytes || log.items.length > LOG_LIMITS.events)) log.bytes -= log.items.shift()!.bytes;
		if (e.type === 'sent' || e.type === 'permission-requested') held.lastActive = Date.now();
		for (const c of held.clients) c.send(frame);
		if (e.type === 'state' && e.state === 'closed' && this.#chats.get(held.id) === held) void this.#serial(() => this.#drop(held, 'the chat ended'));
	}

	async #drop(held: Held, reason: string, end = false): Promise<void> {
		if (this.#chats.get(held.id) !== held) return;
		this.#chats.delete(held.id);
		if (this.#current === held) {
			const next = [...this.#chats.values()].sort((a, b) => b.lastActive - a.lastActive)[0];
			this.#current = undefined;
			if (next) this.#touch(next);
			else setCurrentChat(undefined);
		}
		held.unsubscribe();
		held.unfeed?.();
		held.unbind?.();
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
		this.#log.info('chat host closed', {reason, ms: Date.now() - held.startedAt, chats: this.#chats.size});
	}
}
