import {randomBytes} from 'node:crypto';
import {chmodSync} from 'node:fs';
import net from 'node:net';
import type {CommandBridge, Logger} from '../../../../src/api.js';
import type {ChatEvent} from '../contract/events.js';
import type {PermissionDecision, PermissionRequest} from '../contract/permission.js';
import type {Waiting} from '../contract/waiting.js';
import type {ChatProvider, ChatSession, OpenedChat, OpenEnv, OpenRequest, Origin} from '../contract/provider.js';
import type {ProfileTable} from '../profiles.js';
import {isInteractive} from '../contract/provider.js';
import {readRelayId, relayId, relayRequest} from '../contract/relay.js';
import {setCurrentChat} from '../current.js';
import {type CallerContext, type FollowUpTarget} from '../follow-ups.js';
import {originOf} from '../origin.js';
import {noopLog} from '../deps/core.js';
import {errClass} from '../log.js';
import {openCarrying} from '../carry.js';
import {createCaller} from './caller.js';
import {FollowUpQueue, heldNotice} from './follow-up-queue.js';
import type {SubRecord} from './subchat-store.js';
import {WriteMark} from '../recent-chats.js';
import {lastOwnSession} from '../last-chat.js';
import {type Sub, Subchats, type SubHeld, TASK_MAX} from './subchats.js';
import {scopeBridge, usesConsole} from '../contract/tool-scope.js';
import type {WorkPlace} from '../work.js';
import {IMAGE_LIMITS, NO_IMAGES_MESSAGE} from '../contract/images.js';
import type {TurnUsage} from '../contract/usage.js';
import {noteUsage, usageRefusal} from '../usage-notes.js';
import {type ClientFrame, type HostOpenRequest, scrubDeep, type Snapshot} from './wire.js';
import {type ChatHostDeps, type Client, type Held, type HeldChatInfo, type HostStatus} from './held.js';
import {acceptClient, clearSocket} from './clients.js';
import {CloseListeners} from './close-listeners.js';
import {ConsoleRuns} from './console-runs.js';
import {logEvent} from './event-log.js';
import {feedWindows} from './feeds.js';
import {bindProfile, tableOf} from './module-chats.js';
import {readShown} from './pictures.js';
import {answerRpc} from './rpc.js';
import {runShell} from './shell-lines.js';
import {openedInfo, pinFrame, snapshotOf} from './snapshot.js';
import {leftUnseen, noteSeen, noteSent, noteTurn, openTurn, replayFrames} from './turns.js';
import {workPlaceOf} from './work-place.js';

const MAX_CLIENTS = 16;

const SHOWN_MAX = 100;

const PART_LOST = 'The beginning of this work is too long to show here; Ctrl+O shows the whole transcript.';

/** Chats the service holds at once; past it the oldest idle one with no window and no question ends. */
export const MAX_CHATS = 8;

/** An answer names its question by the words shown; the session knows it by its own, which may hold a secret. */
function unscrubbed(asked: PermissionRequest, shown: PermissionRequest, d: PermissionDecision): PermissionDecision {
	if (d.kind !== 'answers' || asked.kind !== 'question' || shown.kind !== 'question') return d;
	const own = new Map(shown.questions.map((q, i) => [q.question, asked.questions[i]!.question]));
	return {kind: 'answers', answers: Object.fromEntries(Object.entries(d.answers).map(([q, a]) => [own.get(q) ?? q, a]))};
}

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
	// The chat whose assistant runs a command bound to its chat (`subchat`, `monitor start`).
	readonly #caller = createCaller<Held>();
	readonly #console: ConsoleRuns;
	readonly #subs: Subchats | undefined;
	readonly #closed = new CloseListeners();
	#carry: {carry: string} | undefined;

	constructor(deps: ChatHostDeps) {
		this.#deps = deps;
		this.#log = deps.log ?? noopLog;
		this.#console = new ConsoleRuns(deps.commandBridge, this.#caller);
		if (deps.subchats) {
			this.#subs = new Subchats({
				...deps.subchats,
				...(deps.commandBridge && {bridge: deps.commandBridge}),
				log: this.#log,
				provider: deps.providers,
				open: (provider, req, sub) => this.#openSubchat(provider, req, sub),
				end: (chat, reason) => this.#serial(() => this.#drop(chat as Held, reason, true)),
				working: (provider, except) => [...this.#chats.values()].filter(h => h.provider === provider && h !== except && h.opened.session.state === 'running').length,
			});
		}
	}

	/** The subchats, and the main chat a command is about: the one whose assistant runs it, else the user's current one. */
	subchats(ctx: CallerContext): {subs: Subchats; main: SubHeld; assistant: boolean; inSubchat: boolean} {
		const subs = this.#subs;
		if (!subs) throw new Error('Subchats are not available here');
		const origin = originOf(ctx);
		if (!isInteractive(origin)) throw new Error('Only the user or the assistant in a chat of theirs works with subchats');
		const assistant = origin === 'assistant';
		// Without its chat known, an assistant's line could reach another chat's subchats.
		const chat = this.#caller.get() ?? (assistant ? undefined : this.#current);
		if (!chat || this.#chats.get(chat.id) !== chat) throw new Error("Subchats belong to a chat in yena's service; no such chat runs this command");
		// The user gives work from a module chat (its module's command); its assistant and agents give none.
		if (chat.profile && assistant) throw new Error('Only the user gives a task from a module chat');
		return {subs, main: subs.mainOf(chat), assistant, inSubchat: chat.subchat !== undefined};
	}

	/** The chat a command came from, as a place that gives work (`workFrom`). */
	workPlace(ctx: CallerContext): WorkPlace {
		const subs = this.#subs;
		if (!subs) throw new Error('Work is not given here');
		const origin = originOf(ctx);
		if (!isInteractive(origin)) throw new Error('Only the user or an assistant in a chat gives work');
		const assistant = origin === 'assistant';
		const from = this.#caller.get() ?? (assistant || !this.#current ? undefined : (subs.mainOf(this.#current) as Held));
		if (!from || this.#chats.get(from.id) !== from) throw new Error("Work is given from a chat in yena's service; no such chat runs this command");
		if (from.profile && assistant) throw new Error('Only the user gives a task from a module chat');
		const self = from.subchat?.chat === from ? from.subchat : undefined;
		const main = subs.mainOf(from) as Held;
		return workPlaceOf({from, main, self, assistant, subs}, {
			held: h => this.#chats.get(h.id) === h,
			providers: this.#deps.providers,
			show: file => this.#show(main, file),
			closed: this.#closed,
		});
	}

	/** The module's chat the user has open now, for its module's command (`profileTable`). */
	profileTable(id: string, ctx: CallerContext): ProfileTable {
		if (originOf(ctx) !== 'user') throw new Error('Only the user gives a task from a module chat');
		const store = this.#deps.profiles;
		const now = this.#current;
		// The user may be looking into a subchat of it.
		const held = now && ((this.#subs?.mainOf(now) ?? now) as Held);
		const profile = held?.profile;
		if (!store || !held || !profile || profile.id !== id || this.#chats.get(held.id) !== held) throw new Error(`No ${id} chat is open now; open one first`);
		return {
			args: profile.args ?? [],
			lines: async () => {
				const session = held.opened.session.sessionId;
				if (session === undefined) return [];
				return (await store.lines(session)).flatMap(l => ('kind' in l ? [] : [{agent: l.agent, text: l.text}]));
			},
			start: async task => {
				if (!this.#subs) throw new Error('Subchats are not available here');
				if (this.#chats.get(held.id) !== held) throw new Error('The chat ended meanwhile');
				if (task.title.trim() === '' || task.task.trim() === '') throw new Error('The title and the task cannot be empty');
				if (task.task.length > TASK_MAX) throw new Error(`The task is longer than ${TASK_MAX} characters`);
				const sub = await this.#subs.start(held, {...task, provider: held.provider});
				return sub.name;
			},
		};
	}

	/** Where a watch started by this command sends its events (`followUps`). */
	followUpTarget(ctx: CallerContext): FollowUpTarget | undefined {
		const origin = originOf(ctx);
		if (!isInteractive(origin)) return undefined;
		const held = this.#caller.get() ?? (origin === 'user' ? this.#current : undefined);
		if (!held || held.opened.session.state === 'closed') return undefined;
		if (held.profile) return {refused: 'a module chat takes messages only from the user'};
		const {followUps, opened} = held;
		const refused = followUps.refusal('event');
		if (refused !== undefined) return {refused};
		return {
			channel: {
				push: item => followUps.push({...item, kind: 'event'}),
				onReady: cb => followUps.onReady(cb),
				onClosed: cb =>
					opened.session.subscribe(e => {
						if (e.type === 'state' && e.state === 'closed') cb();
					}),
				scrub: opened.scrub,
			},
		};
	}

	/** A module's message for the current chat (`postToChat`): it is not the user's, so it does not free the follow-ups. */
	sendAsModule(session: ChatSession, text: string): void {
		const held = [...this.#chats.values()].find(h => h.opened.session === session);
		if (held) held.followUps.asModule(text, () => session.send(text));
		else session.send(text);
	}

	// A main chat's questions are its own and its subchats'.
	#pending(h: Held): number {
		return h.opened.session.pendingPermissions.length + this.#relayed(h).length;
	}

	#relayed(h: Held): Snapshot['pendingPermissions'] {
		// A chat of the user shows the questions of all the work done for it.
		return (h.subchat?.chat === h ? [] : (this.#subs?.allOf(h) ?? [])).flatMap(s => (s.chat ? s.chat.opened.session.pendingPermissions.map(r => scrubDeep(relayRequest(s.chat!.id, s.name, s.title, r), s.chat!.opened.scrub)) : []));
	}

	/** What waits for the user in every chat here: what the windows of the user's own chats would ask. */
	waiting(): Waiting[] {
		return [...this.#chats.values()].flatMap(h => {
			// A subchat's questions come with its main chat, while that is here.
			const main = h.subchat?.chat === h ? (this.#subs?.mainOf(h) as Held | undefined) : undefined;
			if (main && main !== h && this.#chats.get(main.id) === main) return [];
			const {session, scrub} = h.opened;
			const from = scrub(session.title ?? '');
			const own = session.pendingPermissions.map((r): Waiting => {
				const request = scrubDeep(r, scrub);
				return {id: `${h.id}:${r.id}`, from, request, windows: h.clients.size, answer: d => session.answerPermission(r.id, unscrubbed(r, request, d))};
			});
			const subs = this.#subs?.allOf(h) ?? [];
			const relayed = this.#relayed(h).flatMap((r): Waiting[] => {
				const sub = subs.find(s => s.chat?.id === readRelayId(r.id)?.chat);
				// Its question goes to the one who leads it first; a permission is always the user's to give.
				if (r.kind === 'question' && sub?.asksUp) return [];
				const windows = h.clients.size + ((sub?.chat as Held | undefined)?.clients.size ?? 0);
				return [{id: `${h.id}:${r.id}`, from, request: scrubDeep(r, scrub), windows, answer: d => this.#answerRelayed(h, r.id, d)}];
			});
			return [...own, ...relayed];
		});
	}

	#working(h: Held): boolean {
		return h.opened.session.state === 'running' || this.#pending(h) > 0 || this.#subs?.busy(h) === true || (h.subchat?.chat === h && h.subchat.status === 'queued') || h.subchat?.status === 'starting' || (h.subchat?.chat === h && h.subchat.status === 'waiting');
	}

	#snapshot(h: Held): Snapshot {
		const snap = snapshotOf(h.opened.session, h.opened.scrub);
		const relayed = this.#relayed(h);
		return relayed.length === 0 ? snap : {...snap, pendingPermissions: [...snap.pendingPermissions, ...scrubDeep(relayed, h.opened.scrub)].slice(0, 64)};
	}

	/** The console tools of the current chat (see ConsoleRuns). */
	readonly bridge: CommandBridge = {
		list: () => this.#console.bridgeFor(() => this.#current).list(),
		run: req => this.#console.bridgeFor(() => this.#current).run(req),
	};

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
				pending: this.#pending(h),
				windows: h.clients.size,
				startedAt: h.startedAt,
				lastActive: h.lastActive,
				current: h === this.#current,
				...(h.profile && {profile: h.profile.id}),
				...(h.subchat && {subchat: h.subchat.name}),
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
			waiting: [...this.#chats.values()].filter(c => !c.subchat && this.#pending(c) > 0).length,
		};
	}

	/** Listens in the service's private folder (0700, the host's own socket is there too; hidden from the chat's sandbox). */
	listen(socketPath: string, uid = process.getuid?.() ?? -1): Promise<void> {
		clearSocket(socketPath, uid);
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
		this.#subs?.close();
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
		// quiet: only the order matters here; the caller gets the failure
		this.#busy = run.catch(() => undefined);
		return run;
	}

	#accept(socket: net.Socket): void {
		if (this.#clients.size >= MAX_CLIENTS) {
			socket.destroy();
			return;
		}
		this.#clients.add(acceptClient(socket, this.#log, {frame: (client, frame) => this.#onFrame(client, frame), close: client => this.#left(client)}));
	}

	#left(client: Client): void {
		this.#console.closed(client);
		for (const ac of client.shells.values()) ac.abort();
		client.shells.clear();
		if (this.#console.window === client) this.#console.window = undefined;
		this.#clients.delete(client);
		const held = client.held;
		client.held = undefined;
		this.#deps.changed?.();
		if (!held?.clients.delete(client)) return;
		if (held.clients.size === 0 && this.#working(held)) held.leftWorking = true;
	}

	/** An answer given in the main chat to a question of its subchat. */
	#answerRelayed(main: Held, id: string, decision: PermissionDecision): boolean {
		const ref = readRelayId(id);
		const chat = this.#subs?.allOf(main).find(s => s.chat?.id === ref?.chat)?.chat;
		const session = chat?.opened.session;
		if (!ref || !session || !session.answerPermission(ref.id, decision)) return false;
		// "Stop" on it stops the subchat's turn, as it would in its own window; the main chat goes on.
		if (decision.kind === 'deny' && decision.stop) void session.interrupt().catch(err => this.#log.warn('subchat did not stop', {err}));
		return true;
	}

	#onFrame(client: Client, frame: ClientFrame): void {
		if (frame.t === 'bridge') {
			client.commands = frame.list;
			return;
		}
		if (frame.t === 'ran' || frame.t === 'ask') {
			this.#console.onFrame(client, frame);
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
			client.send({t: 'snap', snap: this.#snapshot(held)});
		};
		try {
			switch (frame.t) {
				case 'send': {
					this.#touch(held);
					if (frame.images && !s.takesImages) throw new Error(NO_IMAGES_MESSAGE);
					const plain = !frame.command && !frame.text.startsWith('/');
					const {context, taken} = plain ? held.followUps.withMessage(frame.context) : {context: frame.context, taken: () => undefined};
					s.send(frame.text, {...(frame.command && {command: true}), ...(context !== undefined && {context}), ...(frame.time !== undefined && {time: frame.time}), ...(frame.images && {images: frame.images})});
					taken();
					held.mark?.wrote();
					return;
				}
				case 'steer':
					if (frame.images && !s.takesImages) throw new Error(NO_IMAGES_MESSAGE);
					// A session that takes nothing into a running answer (Grok, Gemini), or no longer: the window queues the text.
					try {
						if (!s.steer) throw new Error('no steering');
						s.steer(frame.text, ...(frame.images ? [{images: frame.images}] : []));
						held.mark?.wrote();
					} catch {
						client.send({t: 'event', event: {type: 'steer-failed', text: frame.text}});
					}
					return;
				case 'interrupt':
					void s.interrupt().catch(refused);
					return;
				case 'mode':
					s.setMode(frame.mode);
					return;
				case 'answer':
					if (readRelayId(frame.id)) {
						if (!this.#answerRelayed(held, frame.id, frame.decision)) client.send({t: 'event', event: {type: 'permission-resolved', id: frame.id, pending: this.#pending(held)}});
						return;
					}
					if (!s.answerPermission(frame.id, frame.decision)) client.send({t: 'event', event: {type: 'permission-resolved', id: frame.id, pending: s.pendingPermissions.length}});
					return;
				case 'reset':
					s.reset();
					return;
				case 'seen':
					noteSeen(held, frame.seq);
					return;
				case 'queue':
					s.setQueued?.(frame.lines);
					return;
				case 'title':
					s.setTitle?.(frame.title);
					return;
				case 'shell.run':
					runShell(client, held, frame.id, frame.command, this.#log);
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
					void answerRpc(held, frame.op, frame.arg, this.#deps, client.from).then(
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
		const byRecent = mine.filter(h => !h.subchat).sort((a, b) => (a === this.#current ? -1 : b === this.#current ? 1 : b.lastActive - a.lastActive));
		// A question waiting for the user first, then one at work; "continue" also joins one with a session.
		const asking = byRecent.find(h => this.#pending(h) > 0);
		if (asking) return asking;
		const busy = byRecent.find(h => this.#working(h));
		// Then one that finished what its window left it with: the answer is shown, not a new empty chat.
		const left = busy ?? byRecent.find(leftUnseen);
		if (left || req.fresh) return left;
		// An empty new chat gives way to the last session, which the provider opens.
		return byRecent.find(h => !this.#empty(h) && h.opened.session.sessionId !== undefined);
	}

	/** Nobody wrote in it, or it was cleared before its next session began. */
	#empty(h: Held): boolean {
		return !h.used || (h.opened.session.sessionId === undefined && h.opened.resume === undefined);
	}

	/**
	 * The next new chat a window opens gets this carry: the yena app shows the chat a command asked for, and an app older
	 * than the carry would drop it on the way. Gives what to call when none opened.
	 */
	carryNext(carry: string): () => void {
		const mine = {carry};
		this.#carry = mine;
		return () => {
			if (this.#carry === mine) this.#carry = undefined;
		};
	}

	async #open(client: Client, requested: string, req: HostOpenRequest): Promise<void> {
		// Empty: the current chat's provider, else the one in the Chat settings.
		const providerId = requested !== '' ? requested : (this.#current?.provider.id ?? (await this.#deps.defaultProvider?.()) ?? '');
		if (client.commands) this.#console.window = client;
		client.view = req.view === true;
		const found = this.#find(req, req.chat !== undefined ? requested : providerId);
		if (found) {
			this.#join(client, found, true, req.since);
			this.#log.info('chat host attached', {client: client.id, windows: found.clients.size, chats: this.#chats.size, back: req.chat !== undefined});
			return;
		}
		// The chat a window came back to ended while it was away: it is told so, and opens or picks another.
		if (req.chat !== undefined) throw new Error('The chat ended while this window was away');
		const carry = req.fresh && req.resume === undefined && !req.profile ? this.#carry?.carry : undefined;
		await this.#replace(providerId, carry === undefined ? req : {...req, carry}, client);
		if (carry !== undefined) this.#carry = undefined;
	}

	/** Makes room for one more chat: chats nobody wrote in and nobody shows end; then, past MAX_CHATS, the oldest idle one with no window and no question; none such refuses. */
	async #makeRoom(): Promise<void> {
		for (const h of [...this.#chats.values()]) {
			if (h.clients.size === 0 && !this.#working(h) && !h.subchat && this.#empty(h)) await this.#drop(h, 'an empty chat closed', true);
		}
		if (this.#chats.size < MAX_CHATS) return;
		const idle = [...this.#chats.values()].filter(h => h.clients.size === 0 && !this.#working(h)).sort((a, b) => Number(leftUnseen(a)) - Number(leftUnseen(b)) || a.lastActive - b.lastActive)[0];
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
		const {chat: _chat, since: _since, view: _view, ...open} = req;
		const store = this.#deps.subchats?.store;
		// "Continue" goes back to the chat the user talked in, not to a subchat that spoke last.
		if (store && !req.fresh && req.resume === undefined && !req.profile) {
			const last = await provider.lastSession().catch(err => void this.#log.debug('last session not read', {provider: provider.id, err: errClass(err)}));
			const parent = last === undefined ? undefined : (await store.get(last).catch(err => void this.#log.warn('subchat records not read', {err: errClass(err)})))?.parent;
			if (parent !== undefined) {
				// Not a module chat: its module opens it (`clan resume`), with its agents. Nor its subchat, which the provider
				// would open as its last session: the last ordinary chat, or a new one.
				// quiet: a chat whose records cannot be read is an ordinary one
				const own = (await this.#deps.profiles?.has(parent).catch(() => false)) ? await lastOwnSession(provider, store, this.#deps.profiles) : parent;
				if (own !== undefined) open.resume = own;
				else open.fresh = true;
			}
		}
		// A subchat's session opened again, or a fork of it, keeps the rights the subchat had.
		const record = open.resume !== undefined ? await store?.get(open.resume) : undefined;
		const table = req.profile?.agentInput === 'turn' && open.resume !== undefined && this.#deps.profiles ? await tableOf(provider, open.resume, this.#deps.profiles).catch(err => void this.#log.warn('table not read', {err})) : undefined;
		const held = await this.#openHeld(provider, {...open, ...(record && {workspace: {write: record.write}, ...(record.tools && {tools: record.tools})}), ...(table && {table})}, text => client?.send({t: 'notice', text: provider.redact(text).slice(0, 64 * 1024)}));
		if (record && req.fork) this.#keepRights(held, record);
		if (req.profile && this.#deps.profiles) bindProfile(held, req.profile, this.#deps.profiles, this.#log);
		this.#touch(held);
		this.#log.info('chat host opened', {provider: provider.id, origin: req.origin, fresh: req.fresh, chats: this.#chats.size});
		const session = held.opened.resume ?? held.opened.session.sessionId;
		if (session !== undefined && !req.fork && !req.profile) this.#subs?.claim(held, session);
		if (session !== undefined && !req.fork) await this.#subs?.adopt(held, session).catch(err => this.#log.warn('subchats not read', {err}));
		if (client) this.#join(client, held, false);
	}

	#openSubchat(provider: ChatProvider, req: OpenRequest, sub: Sub): Promise<SubHeld> {
		let held: Held | undefined;
		return this.#serial(async () => {
			// The user may have opened its session as a chat of its own since: that one is it again.
			const open = req.resume === undefined ? undefined : [...this.#chats.values()].find(h => h.provider === provider && h.opened.session.state !== 'closed' && (h.opened.session.sessionId === req.resume || h.opened.resume === req.resume));
			held = open ?? (await this.#openHeld(provider, req, () => undefined));
			held.subchat = sub;
		}).then(() => held!);
	}

	#keepRights(held: Held, {title, write, tools}: SubRecord): void {
		held.opened.session.subscribe(e => {
			if (e.type !== 'ui' || e.event.kind !== 'session') return;
			this.#deps.subchats?.store.put({session: e.event.sessionId, provider: held.provider.id, title, write, ...(tools && {tools}), at: Date.now()}).catch(err => this.#log.warn('subchat rights not kept', {err}));
		});
	}

	async #openHeld(provider: ChatProvider, req: OpenRequest, notice: (text: string) => void): Promise<Held> {
		await provider.admit(req.origin);
		await this.#makeRoom();
		const ref: {held?: Held} = {};
		const env: OpenEnv = {
			print: notice,
			notice,
			wait: () => Promise.resolve(false),
			// Without a command of the console there is no console: its tools would only fill the context.
			...(usesConsole(req.tools) && {commandBridge: scopeBridge(this.#console.bridgeFor(() => ref.held), req.tools)}),
		};
		// The service is the background: the chat runs here, never in a runner of its own.
		const opened = await openCarrying({...req, attach: false, keep: false}, r => provider.open(r, env));
		if (!opened) throw new Error('Another session is running; close it first');
		const now = Date.now();
		const clients = new Set<Client>();
		const held: Held = {
			id: randomBytes(8).toString('hex'),
			provider,
			opened,
			origin: req.origin,
			startedAt: now,
			clients,
			unsubscribe: () => undefined,
			log: {seq: 0, items: [], bytes: 0},
			sent: [],
			followUps: new FollowUpQueue({
				opened,
				notice: text => {
					for (const c of clients) c.send({t: 'notice', text: opened.scrub(text).slice(0, 2000)});
				},
				limited: () => usageRefusal('follow-up', provider.id) !== undefined,
				log: this.#log,
				...(this.#deps.settleMs !== undefined && {settleMs: this.#deps.settleMs}),
			}),
			shown: new Map(),
			used: req.resume !== undefined || opened.resume !== undefined,
			lastActive: now,
		};
		ref.held = held;
		const recent = this.#deps.recent;
		if (recent && !req.profile) {
			held.mark = new WriteMark(opened.session, (session, at) => {
				recent.put({provider: provider.id, session, at}).catch(err => this.#log.warn('recent chat not noted', {err}));
			});
		}
		held.unsubscribe = opened.session.subscribe(e => this.#onEvent(held, e));
		feedWindows(held, this.#log);
		this.#chats.set(held.id, held);
		return held;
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
		held.leftWorking = false;
		this.#touch(held);
		this.#deps.changed?.();
		const o = held.opened;
		// A new window is shown the turn at work (or the one that ended unseen) from its start, not from the middle.
		const turn = client.view && since === undefined ? openTurn(held) : undefined;
		const info = openedInfo(held, reattached, since, turn);
		const replay = info.back;
		if (client.view && since === undefined) client.from = info.seq!;
		const snap = this.#snapshot(held);
		client.send({t: 'opened', info: scrubDeep(info, o.scrub), snap: turn ? {...snap, plan: turn.plan, tasks: turn.tasks, pendingPermissions: []} : snap});
		if (replay === 'replay') {
			const {frames, lost} = replayFrames(held, info.seq!, turn);
			for (const f of frames) client.send(f);
			client.send({t: 'snap', snap});
			if (lost) client.send({t: 'notice', text: PART_LOST});
		}
		if (client.view !== true) noteSeen(held, held.log.seq);
		if (replay !== 'replay') for (const item of held.followUps.waiting) client.send({t: 'notice', text: o.scrub(heldNotice(item)).slice(0, 2000)});
		const f = held.feeds;
		if (f?.shell) client.send({t: 'shell', snap: scrubDeep(f.shell.feed.get(), o.scrub)});
		if (f?.pin) client.send(pinFrame(f.pin.current(), o.scrub));
	}

	/** A picture of the shelf as a card in the chat, like one its own model made. */
	async #show(held: Held, {name, path: from}: {name: string; path: string}): Promise<void> {
		const f = await readShown(from);
		const size = Math.floor((f.data.length * 3) / 4);
		if (size > IMAGE_LIMITS.fileBytes) throw new Error('The picture is too large to show here');
		const id = randomBytes(4).toString('hex');
		held.shown.set(id, from);
		if (held.shown.size > SHOWN_MAX) held.shown.delete(held.shown.keys().next().value!);
		this.#tell(held, {type: 'ui', event: {kind: 'file', file: {id, name, path: from, mediaType: f.mediaType, size}}});
	}

	#count(held: Held, usage: TurnUsage): void {
		const sub = held.subchat?.chat === held ? held.subchat : undefined;
		const session = (sub ? (this.#subs!.mainOf(held) as Held) : held).opened.session.sessionId;
		const model = usage.model ?? held.opened.session.model;
		noteUsage({...usage, ...(model !== undefined && {model}), provider: held.provider.id, purpose: sub ? 'subchat' : 'chat', ...(sub?.role !== undefined && {role: sub.role}), ...(session !== undefined && {session})});
	}

	#onEvent(held: Held, e: ChatEvent): void {
		if (e.type === 'turn-end' && e.usage) this.#count(held, e.usage);
		if (e.type === 'sent' || (e.type === 'state' && e.state === 'running')) held.used = true;
		held.mark?.onEvent(e);
		if (held.followUps.onEvent(e)) return;
		this.#tell(held, e);
		const sub = held.subchat;
		const main = sub?.chat === held ? (this.#subs?.mainOf(held) as Held | undefined) : undefined;
		if (sub && main && this.#chats.get(main.id) === main) {
			if (e.type === 'permission-requested') this.#tell(main, {type: 'permission-requested', request: scrubDeep(relayRequest(held.id, sub.name, sub.title, e.request), held.opened.scrub), pending: this.#pending(main)});
			else if (e.type === 'permission-resolved') this.#tell(main, {type: 'permission-resolved', id: relayId(held.id, e.id), pending: this.#pending(main)});
		}
		this.#subs?.onEvent(held, e);
	}

	/** Numbers an event of the chat and sends it to its windows. */
	#tell(held: Held, e: ChatEvent): void {
		const event = scrubDeep(e.type === 'sent' ? ({type: 'sent', text: e.text} as const) : e, held.opened.scrub);
		noteTurn(held, e, Date.now(), () => snapshotOf(held.opened.session, held.opened.scrub));
		const frame = logEvent(held.log, event);
		if (event.type === 'sent') noteSent(held, event.text, frame);
		if (e.type === 'sent' || e.type === 'permission-requested') held.lastActive = Date.now();
		for (const c of held.clients) c.send(frame);
		if (e.type === 'permission-requested' || e.type === 'permission-resolved') this.#deps.changed?.();
		if (e.type === 'state' && e.state === 'closed' && this.#chats.get(held.id) === held) void this.#serial(() => this.#drop(held, 'the chat ended'));
	}

	async #drop(held: Held, reason: string, end = false): Promise<void> {
		if (this.#chats.get(held.id) !== held) return;
		this.#chats.delete(held.id);
		if (this.#current === held) {
			const next = [...this.#chats.values()].sort((a, b) => Number(a.subchat !== undefined) - Number(b.subchat !== undefined) || b.lastActive - a.lastActive)[0];
			this.#current = undefined;
			if (next) this.#touch(next);
			else setCurrentChat(undefined);
		}
		// Questions of a subchat that closes go from its main chat too.
		const main = held.subchat?.chat === held ? (this.#subs?.mainOf(held) as Held | undefined) : undefined;
		const asked = main ? held.opened.session.pendingPermissions.map(r => relayId(held.id, r.id)) : [];
		held.unsubscribe();
		held.followUps.close();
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
		this.#subs?.chatClosed(held, reason);
		if (main && this.#chats.get(main.id) === main) for (const id of asked) this.#tell(main, {type: 'permission-resolved', id, pending: this.#pending(main)});
		// Not awaited: ending a subchat waits its turn behind this one.
		void this.#subs?.dropParent(held);
		this.#closed.fire(held.id, err => this.#log.warn('work not told that its chat closed', {err}));
		this.#deps.changed?.();
		this.#log.info('chat host closed', {reason, ms: Date.now() - held.startedAt, chats: this.#chats.size});
	}
}
