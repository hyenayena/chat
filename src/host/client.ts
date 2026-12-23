import {randomUUID} from 'node:crypto';
import {lstatSync} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type {CommandBridge, CommandConfirmRequest, CommandRunResult, Logger} from '../../../../src/api.js';
import type {ChatEvent, ChatState, ContextInfo, RouteInfo, SendOptions} from '../contract/events.js';
import {MODE_CYCLE, type ChatMode, type PermissionDecision, type PermissionRequest} from '../contract/permission.js';
import type {PlanItem} from '../contract/plan.js';
import type {ChatSession, McpServerStatus, OpenedChat, OpenEnv, Origin, ProviderCommand, RewindResult, TaskInfo} from '../contract/provider.js';
import {makeReveal} from '../contract/reveal.js';
import type {ShellFeed, ShellSnapshot} from '../contract/shell.js';
import type {NewRecord, SavedRecord} from '../profile-bindings.js';
import type {ShellRun, ShellRunner} from '../contract/shell-context.js';
import {makeScrub} from '../contract/scrub.js';
import {ContractError} from '../contract/validate.js';
import {noopLog} from '../log.js';
import {checkImages, IMAGE_LIMITS, imageTypeOf, NO_IMAGES_MESSAGE, type ChatImage} from '../contract/images.js';
import {createLineDecoder, encode, HISTORY_MAX, HOST_V, readHostFrame, type ClientFrame, type HostFrame, type HostOpenRequest, type OpenedInfo, type RpcOp, type Snapshot} from './wire.js';

const RPC_TIMEOUT_MS = 15_000;
// Frames a view writes while its connection is being made again (answers, a message): more are dropped.
const AWAY_FRAMES = 64;
// Between attempts to join the chat again: quick at first, then every half minute until it works or the chat ends.
const REJOIN_MS = [500, 1000, 2000, 5000, 10_000, 30_000];
const REJOIN_ANSWER_MS = 15_000;
const OPEN_TIMEOUT_MS = 10 * 60_000;
const HELLO_TIMEOUT_MS = 1500;

/** Nothing was sent yet: the window may open the chat itself instead. */
const isSavedRecord = (v: unknown): v is SavedRecord => {
	if (typeof v !== 'object' || v === null) return false;
	const r = v as Record<string, unknown>;
	if (!Number.isSafeInteger(r['n']) || typeof r['at'] !== 'number') return false;
	if (r['kind'] === 'silence') return true;
	if (r['kind'] === 'direction') return typeof r['text'] === 'string';
	return r['kind'] === undefined && typeof r['agent'] === 'string' && typeof r['text'] === 'string';
};

export class HostUnavailable extends Error {
	override name = 'HostUnavailable';
}

type Rpc = {resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout};

/** What a window talks to the chat host over: the host's unix socket, or the yena app's link tunnel to it. */
export type HostStream = {
	write(data: string): unknown;
	destroy(): unknown;
	readonly destroyed: boolean;
	readonly writable: boolean;
	on(event: 'data' | 'error' | 'close' | 'connect', listener: (arg?: never) => void): unknown;
};

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The window's side of the chat in yena's service: the same ChatSession the view drives, over the host socket. */
export class RemoteChat implements ChatSession {
	readonly detachesOnClose = true;
	#state: ChatState = 'idle';
	#snap: Snapshot;
	#pending: PermissionRequest[];
	readonly #listeners = new Set<(e: ChatEvent) => void>();
	readonly #rpcs = new Map<string, Rpc>();
	#socket: HostStream;
	readonly #log: Logger;
	readonly #onLost: (reason: string) => void;
	#closed = false;
	wasRunning = false;
	readonly #bridge: CommandBridge | undefined;
	readonly #runs = new Map<string, AbortController>();
	readonly #asks = new Map<string, (ok: boolean) => void>();
	#shellSnap: ShellSnapshot = {calls: []};
	readonly #shellSubs = new Set<() => void>();
	#pin: string | undefined;
	readonly #pinSubs = new Set<() => void>();
	readonly #shells = new Map<string, {resolve: (r: ShellRun) => void; onOutput?: (stream: 'stdout' | 'stderr', text: string) => void; off: () => void}>();
	// The host's id of this chat and the number of the last event seen: what a window that lost its connection asks back with.
	#chatId: string | undefined;
	#seq = 0;
	// The events of a replay, held until its snapshot so the view gets them in one go.
	#replay: {event: ChatEvent; seq: number | undefined}[] | undefined;
	#catchingUp = false;
	// While the connection is gone: frames the view writes wait here and go out once the chat is joined again.
	#away: ClientFrame[] | undefined;
	#rejoin: ((since: number) => void) | undefined;

	constructor(socket: HostStream, snap: Snapshot, log: Logger, onLost: (reason: string) => void, bridge?: CommandBridge, info?: Pick<OpenedInfo, 'chat' | 'seq'>) {
		this.#socket = socket;
		this.#chatId = info?.chat;
		this.#seq = info?.seq ?? 0;
		this.#bridge = bridge;
		this.#snap = snap;
		this.#state = snap.state;
		this.#pending = [...snap.pendingPermissions];
		this.#log = log;
		this.#onLost = onLost;
	}

	get state(): ChatState {
		return this.#state;
	}
	get sessionId(): string | undefined {
		return this.#snap.sessionId;
	}
	get model(): string | undefined {
		return this.#snap.model;
	}
	get needsNewSession(): boolean {
		return this.#snap.needsNewSession;
	}
	get mode(): ChatMode {
		return this.#snap.mode;
	}
	get title(): string | undefined {
		return this.#snap.title;
	}
	get route(): RouteInfo | undefined {
		return this.#snap.route;
	}
	get context(): ContextInfo | undefined {
		return this.#snap.context;
	}
	get plan(): readonly PlanItem[] {
		return this.#snap.plan;
	}
	get tasks(): readonly TaskInfo[] {
		return this.#snap.tasks;
	}
	get queued(): readonly string[] {
		return this.#snap.queued;
	}
	get commands(): readonly ProviderCommand[] {
		return this.#snap.commands;
	}
	get pendingPermissions(): readonly PermissionRequest[] {
		return this.#pending;
	}

	/** The host's id of this chat (chat 0.7.52 hosts), and whether the connection to it is being made again now. */
	get hostChatId(): string | undefined {
		return this.#chatId;
	}
	get reconnecting(): boolean {
		return this.#away !== undefined;
	}

	get catchingUp(): boolean {
		return this.#catchingUp;
	}

	subscribe(cb: (e: ChatEvent) => void): () => void {
		this.#listeners.add(cb);
		return () => {
			this.#listeners.delete(cb);
		};
	}

	get takesImages(): boolean {
		return this.#snap.images === true;
	}

	send(text: string, opts: SendOptions = {}): void {
		if (this.#state === 'closed') throw new Error('The chat is closed');
		if (this.#state === 'running') throw new Error('A request is already running');
		this.#write({t: 'send', text, ...(opts.command && {command: true}), ...(opts.context !== undefined && {context: opts.context}), ...(opts.time !== undefined && {time: opts.time}), ...this.#pictures(opts.images)});
	}

	#pictures(images: readonly ChatImage[] | undefined): {images?: ChatImage[]} {
		if (!images || images.length === 0) return {};
		if (!this.takesImages) throw new Error(NO_IMAGES_MESSAGE);
		checkImages(images);
		return {images: [...images]};
	}

	steer(text: string, opts: Pick<SendOptions, 'images'> = {}): void {
		if (this.#state !== 'running') throw new Error('No request is running');
		this.#write({t: 'steer', text, ...this.#pictures(opts.images)});
	}

	async interrupt(): Promise<void> {
		if (this.#state !== 'running') return;
		this.#write({t: 'interrupt'});
	}

	setMode(mode: ChatMode): void {
		if (this.#state === 'closed') throw new Error('The chat is closed');
		if (!MODE_CYCLE.includes(mode)) throw new Error('Unknown permission mode');
		this.#snap = {...this.#snap, mode};
		this.#write({t: 'mode', mode});
	}

	answerPermission(id: string, decision: PermissionDecision): boolean {
		const at = this.#pending.findIndex(r => r.id === id);
		if (at < 0) return false;
		const req = this.#pending[at]!;
		if (decision.kind === 'answers' && req.kind !== 'question') return false;
		if (decision.kind === 'allow' && req.kind !== 'tool') return false;
		this.#write({t: 'answer', id, decision});
		return true;
	}

	reset(): void {
		if (this.#state === 'closed') throw new Error('The chat is closed');
		if (this.#state === 'running') throw new Error('Cannot start a new session while a request is running');
		this.#write({t: 'reset'});
	}

	setQueued(lines: readonly string[]): void {
		this.#snap = {...this.#snap, queued: lines.slice(0, 16)};
		this.#write({t: 'queue', lines: [...this.#snap.queued]});
	}

	setTitle(title: string): void {
		if (this.#state === 'closed' || title === '' || title === this.#snap.title) return;
		this.#write({t: 'title', title});
	}

	async backgroundTasks(): Promise<boolean> {
		if (this.#state !== 'running') return false;
		return (await this.#rpc('backgroundTasks')) === true;
	}

	async stopTask(id: string): Promise<void> {
		await this.#rpc('stopTask', id);
	}

	async mcpStatus(): Promise<McpServerStatus[] | undefined> {
		const v = await this.#rpc('mcpStatus');
		if (!Array.isArray(v)) return undefined;
		return v.filter(isRec).flatMap(s => (typeof s['name'] === 'string' && typeof s['status'] === 'string' ? [{name: s['name'], status: s['status'], ...(typeof s['error'] === 'string' && {error: s['error']})}] : []));
	}

	async reconnectMcp(name: string): Promise<void> {
		await this.#rpc('reconnectMcp', name);
	}

	async rewindFiles(userMessageId: string): Promise<RewindResult> {
		const v = await this.#rpc('rewindFiles', userMessageId);
		if (!isRec(v) || typeof v['canRewind'] !== 'boolean') return {canRewind: false, error: 'unexpected answer from yena'};
		return {
			canRewind: v['canRewind'],
			...(typeof v['error'] === 'string' && {error: v['error']}),
			...(Array.isArray(v['filesChanged']) && {filesChanged: v['filesChanged'].filter((f): f is string => typeof f === 'string')}),
		};
	}

	/** The open chat's last messages (at most HISTORY_MAX), read in the service. */
	async history(limit: number): Promise<{role: 'user' | 'assistant'; text: string}[]> {
		const v = await this.#rpc('history', String(Math.max(1, Math.min(HISTORY_MAX, Math.floor(limit)))));
		if (!Array.isArray(v)) return [];
		return v.flatMap(m => (isRec(m) && (m['role'] === 'user' || m['role'] === 'assistant') && typeof m['text'] === 'string' ? [{role: m['role'], text: m['text']}] : []));
	}

	/** The open chat's transcript in full (the view's Ctrl+O), read in the service. */
	detail(): Promise<unknown> {
		return this.#rpc('detail');
	}

	/** The git branch of the chat's project folder, read in the service. */
	async branch(): Promise<string | undefined> {
		const v = await this.#rpc('branch');
		return typeof v === 'string' ? v : undefined;
	}

	/** The files of the chat's project folder (for @ mentions), listed in the service. */
	async files(): Promise<string[]> {
		const v = await this.#rpc('files');
		return Array.isArray(v) ? v.filter((f): f is string => typeof f === 'string') : [];
	}

	/** The bytes of a file the model made there (a `file` event). */
	async file(id: string): Promise<ChatImage | undefined> {
		const v = await this.#rpc('file', id);
		if (!isRec(v) || typeof v['data'] !== 'string') return undefined;
		const bytes = Buffer.from(v['data'], 'base64');
		const mediaType = imageTypeOf(bytes);
		return mediaType && bytes.length <= IMAGE_LIMITS.fileBytes ? {mediaType, data: v['data']} : undefined;
	}

	/** A module chat: what its view showed of the agents, kept with its session in the service. */
	record(record: NewRecord): void {
		if (!this.#closed) this.#write({t: 'record', record});
	}

	/** A module chat: the records kept with its session in the service (its view shows them again). */
	async lines(): Promise<SavedRecord[]> {
		const v = await this.#rpc('lines');
		return Array.isArray(v) ? v.filter(isSavedRecord) : [];
	}

	providerCall(op: string, arg?: unknown): Promise<unknown> {
		if (this.#closed) return Promise.reject(new Error('The chat is closed'));
		return this.#call(id => ({t: 'call', id, op, ...(arg !== undefined && {arg})}));
	}

	/** Ends the chat in the service, for every window and the pin. */
	end(): void {
		this.#write({t: 'end'});
		this.close();
	}

	/** Leaves the chat: it stays open in the service. */
	close(): void {
		if (this.#closed) return;
		this.wasRunning = this.#state === 'running';
		this.#shutdown();
	}

	onFrame(frame: HostFrame): void {
		switch (frame.t) {
			case 'event':
				// A replay after a reconnect may repeat what was seen: each event counts once.
				if (this.#replay) {
					// Counted once shown: a window that goes away again mid-replay asks for these again.
					const last = this.#replay.at(-1)?.seq ?? this.#seq;
					if (frame.seq !== undefined && frame.seq <= last) return;
					this.#replay.push({event: frame.event, seq: frame.seq});
					return;
				}
				if (frame.seq !== undefined) {
					if (frame.seq <= this.#seq) return;
					this.#seq = frame.seq;
				}
				this.#onEvent(frame.event);
				return;
			case 'snap': {
				const replay = this.#replay;
				this.#replay = undefined;
				this.#catchingUp = replay !== undefined;
				try {
					for (const r of replay ?? []) {
						if (this.#closed) return;
						if (r.seq !== undefined) this.#seq = r.seq;
						this.#onEvent(r.event);
					}
					if (!this.#closed) this.#reconcile(frame.snap);
				} finally {
					this.#catchingUp = false;
				}
				return;
			}
			case 'notice':
				this.#onLost(frame.text);
				return;
			case 'rpc': {
				const rpc = this.#rpcs.get(frame.id);
				if (!rpc) return;
				this.#rpcs.delete(frame.id);
				clearTimeout(rpc.timer);
				if (frame.ok) rpc.resolve(frame.value);
				else rpc.reject(new Error(frame.error ?? 'yena refused'));
				return;
			}
			case 'bye':
				this.lose(frame.reason === '' ? 'The chat ended.' : `The chat ended: ${frame.reason}.`);
				return;
			case 'run':
				this.#runConsole(frame.id, frame.line, frame.caller, frame.timeoutMs);
				return;
			case 'abort':
				this.#runs.get(frame.id)?.abort();
				return;
			case 'answer':
				this.#asks.get(`${frame.id}/${frame.cid}`)?.(frame.ok);
				return;
			case 'shell':
				this.#shellSnap = frame.snap;
				this.#ping(this.#shellSubs);
				return;
			case 'pin':
				this.#pin = frame.name;
				this.#ping(this.#pinSubs);
				return;
			case 'shell.out':
				this.#shells.get(frame.id)?.onOutput?.(frame.stream, frame.text);
				return;
			case 'shell.done': {
				const run = this.#shells.get(frame.id);
				if (!run) return;
				this.#shells.delete(frame.id);
				run.off();
				run.resolve(frame.run);
				return;
			}
			default:
				return;
		}
	}

	#ping(subs: Set<() => void>): void {
		for (const cb of [...subs]) {
			try {
				cb();
			} catch {}
		}
	}

	/** The live Bash panel of the chat, as the service reads it (its `shell` frames). */
	readonly shellFeed: ShellFeed = {
		get: () => this.#shellSnap,
		subscribe: cb => {
			this.#shellSubs.add(cb);
			return () => void this.#shellSubs.delete(cb);
		},
	};

	/** The account pinned for the chat, as the service reads it (its `pin` frames). */
	readonly pinFeed = {
		current: (): string | undefined => this.#pin,
		subscribe: (cb: () => void): (() => void) => {
			this.#pinSubs.add(cb);
			return () => void this.#pinSubs.delete(cb);
		},
	};

	/** Runs a `!` line in the chat's project folder in the service; its output streams back. */
	readonly runShell: ShellRunner = req =>
		new Promise<ShellRun>(resolve => {
			const ended = (error: string): ShellRun => ({command: req.command, stdout: '', stderr: '', outcome: 'failed', error, truncated: false, ms: 0});
			if (this.#closed) return resolve(ended('The chat is closed'));
			const id = randomUUID().slice(0, 12);
			const stop = (): void => this.#write({t: 'shell.stop', id});
			if (req.signal.aborted) return resolve({...ended('Stopped'), outcome: 'stopped'});
			req.signal.addEventListener('abort', stop, {once: true});
			this.#shells.set(id, {resolve, ...(req.onOutput && {onOutput: req.onOutput}), off: () => req.signal.removeEventListener('abort', stop)});
			this.#write({t: 'shell.run', id, command: req.command});
		});

	#runConsole(id: string, line: string, caller: string, timeoutMs: number | undefined): void {
		const reply = (result: CommandRunResult): void => this.#write({t: 'ran', id, result});
		const bridge = this.#bridge;
		if (!bridge) return reply({status: 'off', output: 'Console commands are not available here.', truncated: false, ms: 0});
		if (!CALLER.test(caller)) return reply({status: 'invalid', output: 'Invalid caller.', truncated: false, ms: 0});
		const ac = new AbortController();
		this.#runs.set(id, ac);
		let asked = 0;
		const confirm = (req: CommandConfirmRequest): Promise<boolean> =>
			new Promise(resolve => {
				if (this.#closed || ac.signal.aborted) return resolve(false);
				const cid = String(++asked);
				const key = `${id}/${cid}`;
				const done = (ok: boolean): void => {
					this.#asks.delete(key);
					ac.signal.removeEventListener('abort', no);
					resolve(ok);
				};
				const no = (): void => done(false);
				ac.signal.addEventListener('abort', no, {once: true});
				this.#asks.set(key, done);
				this.#write({t: 'ask', id, cid, req});
			});
		bridge
			.run({line, caller, confirm, signal: ac.signal, ...(timeoutMs !== undefined && {timeoutMs})})
			.then(reply, () => reply({status: 'error', output: 'The console command failed to run.', truncated: false, ms: 0}))
			.finally(() => {
				this.#runs.delete(id);
				this.offerCommands();
			});
	}

	/** Tells the service which console commands this window runs (again after a run: a mod install may change them). */
	offerCommands(): void {
		const list = this.#bridge?.list();
		if (list) this.#write({t: 'bridge', list: list.slice(0, 1000)});
	}

	lose(reason: string): void {
		if (this.#closed) return;
		this.#onLost(reason);
		this.#shutdown();
	}

	/** Takes the host's snapshot; what changed is told as events, so the view shows questions that came or went meanwhile. */
	#reconcile(s: Snapshot): void {
		const before = this.#state;
		const had = this.#pending;
		this.#snap = s;
		this.#state = s.state;
		this.#pending = [...s.pendingPermissions];
		const now = new Set(this.#pending.map(r => r.id));
		const old = new Set(had.map(r => r.id));
		for (const r of had) if (!now.has(r.id)) this.#emit({type: 'permission-resolved', id: r.id, pending: this.#pending.length});
		if (before !== this.#state) this.#emit({type: 'state', state: this.#state});
		for (const r of this.#pending) if (!old.has(r.id)) this.#emit({type: 'permission-requested', request: r, pending: this.#pending.length});
	}

	/**
	 * The connection to the host is gone (the app slept, the link started a new session): with a way back (`rejoin`)
	 * the chat stays as it was and joins again; frames written meanwhile wait. Without one it is lost.
	 */
	away(reason: string, from?: HostStream): void {
		// The end of a stream the chat no longer uses (an earlier one, after it joined again) changes nothing.
		if (this.#closed || (from !== undefined && from !== this.#socket)) return;
		if (!this.#rejoin || this.#chatId === undefined) {
			this.lose(reason);
			return;
		}
		if (this.#away) return;
		this.#away = [];
		this.#replay = undefined;
		for (const rpc of this.#rpcs.values()) {
			clearTimeout(rpc.timer);
			rpc.reject(new Error('Lost the connection to yena'));
		}
		this.#rpcs.clear();
		this.#log.info('chat host connection lost; joining again', {seq: this.#seq});
		this.#rejoin(this.#seq);
	}

	/** Set by openOverStream when the stream can be made again: how the chat joins again after `away`. */
	setRejoin(rejoin: (since: number) => void): void {
		this.#rejoin = rejoin;
	}

	/** Joined again over a new stream: frames written meanwhile go out, then the replay and the snapshot come in. */
	rejoined(socket: HostStream, info: OpenedInfo, snap: Snapshot): void {
		if (this.#closed) {
			socket.destroy();
			return;
		}
		this.#socket = socket;
		if (info.chat !== undefined) this.#chatId = info.chat;
		const queued = this.#away ?? [];
		this.#away = undefined;
		if (info.back === 'gap') {
			this.#seq = info.seq ?? this.#seq;
			this.#onLost('Some of what the chat did while this window was away is not shown here; Ctrl+O shows the whole transcript.');
		}
		// A replay brings its own snapshot after the events; otherwise this one is the chat as it is now.
		if (info.back === 'replay') this.#replay = [];
		else this.#reconcile(snap);
		for (const f of queued) this.#write(f);
		this.offerCommands();
		this.#log.info('chat host joined again', {back: info.back ?? 'none', queued: queued.length});
	}

	#onEvent(e: ChatEvent): void {
		switch (e.type) {
			case 'state':
				if (e.state === 'closed') {
					this.lose('The chat ended.');
					return;
				}
				this.#state = e.state;
				break;
			case 'mode':
				this.#snap = {...this.#snap, mode: e.mode};
				break;
			case 'title':
				this.#snap = {...this.#snap, title: e.title};
				break;
			case 'route':
				this.#snap = {...this.#snap, route: e.route};
				break;
			case 'permission-requested':
				if (this.#pending.some(r => r.id === e.request.id)) return;
				this.#pending = [...this.#pending, e.request];
				this.#emit({...e, pending: this.#pending.length});
				return;
			case 'permission-resolved': {
				const had = this.#pending.length;
				this.#pending = this.#pending.filter(r => r.id !== e.id);
				if (had === this.#pending.length) return;
				this.#emit({...e, pending: this.#pending.length});
				return;
			}
			case 'ui':
				this.#onUi(e.event);
				break;
			default:
				break;
		}
		this.#emit(e);
	}

	#onUi(ev: Extract<ChatEvent, {type: 'ui'}>['event']): void {
		switch (ev.kind) {
			case 'session':
				this.#snap = {...this.#snap, sessionId: ev.sessionId, ...(ev.model !== undefined && {model: ev.model}), needsNewSession: false};
				return;
			case 'context':
				this.#snap = {...this.#snap, context: {used: ev.used, ...(ev.limit !== undefined && {limit: ev.limit})}};
				return;
			case 'plan':
				this.#snap = {...this.#snap, plan: [...ev.items]};
				return;
			case 'task': {
				const tasks = this.#snap.tasks.filter(t => t.id !== ev.id);
				const known = this.#snap.tasks.find(t => t.id === ev.id);
				const merged: TaskInfo = {
					id: ev.id,
					status: ev.status,
					description: ev.description ?? known?.description ?? 'task',
					background: ev.background ?? known?.background ?? false,
					startedAt: known?.startedAt ?? Date.now(),
					...((ev.summary ?? known?.summary) !== undefined && {summary: ev.summary ?? known?.summary}),
					...((ev.taskType ?? known?.taskType) !== undefined && {taskType: ev.taskType ?? known?.taskType}),
					...((ev.toolUseId ?? known?.toolUseId) !== undefined && {toolUseId: ev.toolUseId ?? known?.toolUseId}),
					...((ev.subagentType ?? known?.subagentType) !== undefined && {subagentType: ev.subagentType ?? known?.subagentType}),
				};
				this.#snap = {...this.#snap, tasks: [merged, ...tasks].slice(0, 100)};
				return;
			}
			case 'result':
				if (ev.sessionId) this.#snap = {...this.#snap, sessionId: ev.sessionId};
				return;
			default:
				return;
		}
	}

	#rpc(op: RpcOp, arg?: string): Promise<unknown> {
		if (this.#closed) return Promise.reject(new Error('The chat is closed'));
		return this.#call(id => ({t: 'rpc', id, op, ...(arg !== undefined && {arg})}));
	}

	#call(frame: (id: string) => ClientFrame): Promise<unknown> {
		const id = randomUUID();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#rpcs.delete(id);
				reject(new Error('yena did not answer in time'));
			}, RPC_TIMEOUT_MS);
			timer.unref();
			this.#rpcs.set(id, {resolve, reject, timer});
			this.#write(frame(id));
		});
	}

	#write(frame: ClientFrame): void {
		if (this.#away) {
			if (this.#away.length < AWAY_FRAMES) this.#away.push(frame);
			return;
		}
		if (this.#socket.destroyed || !this.#socket.writable) return;
		this.#socket.write(encode(frame));
	}

	#shutdown(): void {
		if (this.#closed) return;
		this.#closed = true;
		const wasRunning = this.#state === 'running';
		this.#state = 'closed';
		for (const rpc of this.#rpcs.values()) {
			clearTimeout(rpc.timer);
			rpc.reject(new Error('The chat is closed'));
		}
		this.#rpcs.clear();
		for (const ac of this.#runs.values()) ac.abort();
		this.#runs.clear();
		for (const done of [...this.#asks.values()]) done(false);
		for (const [, run] of this.#shells) {
			run.off();
			run.resolve({command: '', stdout: '', stderr: '', outcome: 'failed', error: 'The chat is closed', truncated: false, ms: 0});
		}
		this.#shells.clear();
		this.#pending = [];
		this.#away = undefined;
		this.#rejoin = undefined;
		this.#socket.destroy();
		if (wasRunning) this.#emit({type: 'turn-end', outcome: 'interrupted'});
		this.#emit({type: 'state', state: 'closed'});
		this.#listeners.clear();
		this.#log.debug('chat host left');
	}

	#emit(e: ChatEvent): void {
		for (const cb of [...this.#listeners]) {
			try {
				cb(e);
			} catch {
				// a listener's failure is its own
			}
		}
	}
}

export type HostOpenOptions = {socketPath: string; log?: Logger; helloTimeoutMs?: number; openTimeoutMs?: number; bridge?: CommandBridge; uid?: number};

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

// What the chat's console tools may run as: an assistant's label, never empty or the user (a missing caller).
const CALLER = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * Opens (or joins) the chat in yena's service. HostUnavailable means the service did not answer the hello: the
 * caller opens the chat in this window as before. After the hello every failure is the chat's own and is thrown.
 */
export function openViaHost(providerId: string, req: HostOpenRequest, env: Pick<OpenEnv, 'notice'>, opts: HostOpenOptions): Promise<OpenedChat> {
	const untrusted = trustedSocket(opts.socketPath, opts.uid);
	if (untrusted) return Promise.reject(new HostUnavailable(untrusted));
	return openOverStream(net.createConnection(opts.socketPath), providerId, req, env, {...opts, connecting: true});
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
export function openOverStream(socket: HostStream, providerId: string, req: HostOpenRequest, env: Pick<OpenEnv, 'notice'>, opts: StreamOpenOptions = {}): Promise<OpenedChat> {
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
					socket.write(encode({t: 'open', provider: providerId, req}));
					continue;
				}
				if (f.t === 'notice') env.notice(f.text);
				else if (f.t === 'refused') return fail(new Error(f.message));
				else if (f.t === 'bye') return fail(new Error(f.reason));
				else if (f.t === 'opened') {
					phase = 'done';
					clearTimeout(timer);
					chat = new RemoteChat(socket, f.snap, log, lost, opts.bridge, f.info);
					const reconnect = opts.reconnect;
					if (reconnect) {
						const c = chat;
						c.setRejoin(since => void rejoin(c, reconnect, providerId, req, since, log));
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
async function rejoin(chat: RemoteChat, reconnect: () => Promise<HostStream>, providerId: string, req: HostOpenRequest, since: number, log: Logger): Promise<void> {
	const id = chat.hostChatId;
	if (id === undefined) return chat.lose('Lost the connection to yena.');
	const closed = (): boolean => chat.state === 'closed';
	for (let attempt = 0; !closed(); attempt++) {
		if (attempt > 0) await new Promise(r => setTimeout(r, REJOIN_MS[Math.min(attempt - 1, REJOIN_MS.length - 1)]).unref?.());
		if (closed()) return;
		let socket: HostStream;
		try {
			socket = await reconnect();
		} catch (err) {
			log.info('chat host stream not made', {err: err instanceof Error ? err.name : 'error'});
			continue;
		}
		try {
			await joinOver(socket, chat, providerId, {origin: req.origin, fresh: false, chat: id, since}, log);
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
