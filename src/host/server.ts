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
import {ReloadedError, type Sub, Subchats, type SubHeld, TASK_MAX} from './subchats.js';
import {formatFollowUp} from '../contract/follow-up.js';
import {scopeBridge, usesConsole} from '../contract/tool-scope.js';
import type {WorkPlace} from '../work.js';
import {IMAGE_LIMITS, NO_IMAGES_MESSAGE} from '../contract/images.js';
import type {TurnUsage} from '../contract/usage.js';
import {noteUsage, usageRefusal} from '../usage-notes.js';
import {type ClientFrame, type HostOpenRequest, type OpenChat, scrubDeep, type Snapshot} from './wire.js';
import {type ChatHostDeps, type Client, type Held, type HeldChatInfo, type HostStatus} from './held.js';
import {acceptClient, clearSocket} from './clients.js';
import {CloseListeners} from './close-listeners.js';
import {type Away, awayChat, awaySession, absentProvider, askedWords, type ChatState, COMEBACK_MAX_AGE_MS, comebackNote, type ComebackNews, QUICK_MAX, QUICK_MS, reopenOf, sessionOf, stateOf} from './comeback.js';
import {ConsoleRuns} from './console-runs.js';
import {logEvent} from './event-log.js';
import {feedWindows} from './feeds.js';
import {bindProfile, tableOf} from './module-chats.js';
import {readShown} from './pictures.js';
import {answerRpc} from './rpc.js';
import {runShell} from './shell-lines.js';
import {openedInfo, pinFrame, snapshotOf, withTimes} from './snapshot.js';
import {TeamFrames} from './team-frames.js';
import {pausePlan, resumePlan, timePlan} from '../contract/plan.js';
import {leftUnseen, noteSeen, noteSent, noteTurn, openTurn, replayFrames} from './turns.js';
import {workPlaceOf} from './work-place.js';

const MAX_CLIENTS = 16;

const SHOWN_MAX = 100;

const PART_LOST = 'The beginning of this work is too long to show here; Ctrl+O shows the whole transcript.';

/** Chats the service holds at once; past it the oldest idle one with no window and no question ends. Chats at work are never too many. */
export const MAX_CHATS = 8;

// Windows wait this long for chats that are coming back before they open another.
const COMING_MS = 15_000;
const KEEP_MS = 1000;
const FRAMES_MAX = 64;
const LET_GO_MS = 500;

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
	// Set while chats are away: resolved when they are back.
	#coming: {done: Promise<void>; end: () => void} | undefined;
	#backTimer: NodeJS.Timeout | undefined;
	#giveUp: NodeJS.Timeout | undefined;
	#keepTimer: NodeJS.Timeout | undefined;
	#closing = false;
	readonly #team: TeamFrames | undefined;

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
				changed: main => this.#team?.changed(main as Held),
				open: (provider, req, sub) => this.#openSubchat(provider, req, sub),
				end: (chat, reason) => this.#serial(() => this.#drop(chat as Held, reason, true)),
				working: (provider, except) => [...this.#chats.values()].filter(h => h.provider === provider && h !== except && h.opened.session.state === 'running').length,
				ready: sub => deps.providers(sub.provider.id) !== undefined && (sub.chat as Held | undefined)?.away === undefined,
			});
			this.#team = new TeamFrames(this.#subs, () => this.#chats.values());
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
		const {followUps} = held;
		const refused = followUps.refusal('event');
		if (refused !== undefined) return {refused};
		return {
			channel: {
				push: item => followUps.push({...item, kind: 'event'}),
				onReady: cb => followUps.onReady(cb),
				// The chat, not its session: that one is opened again when its module is loaded again.
				onClosed: cb => {
					this.#closed.add(held.id, cb);
					return () => this.#closed.delete(held.id, cb);
				},
				scrub: t => held.opened.scrub(t),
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
		return h.away !== undefined || h.opened.session.state === 'running' || this.#pending(h) > 0 || this.#subs?.busy(h) === true || (h.subchat?.chat === h && h.subchat.status === 'queued') || h.subchat?.status === 'starting' || (h.subchat?.chat === h && h.subchat.status === 'waiting');
	}

	#snapshot(h: Held): Snapshot {
		const snap = withTimes(snapshotOf(h.opened.session, h.opened.scrub), h, Date.now());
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
				...(this.#subs?.busy(h) && {busy: true}),
			};
		});
	}

	/** The chats of the user among them, as the chat menu needs them. */
	openChats(): OpenChat[] {
		return this.list().flatMap(c => (c.sessionId === undefined || c.subchat !== undefined || c.profile !== undefined ? [] : [{session: c.sessionId, provider: c.providerId, title: (c.title ?? '').slice(0, 2000), at: c.lastActive, pending: c.pending, working: c.state === 'running' || c.busy === true}]));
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

	/** A provider left (its module is loaded again): its chats here stay, without a session until it is back (`bringBack`). */
	providerGone(id: string): void {
		for (const h of this.#chats.values()) if (h.provider.id === id) this.#sendAway(h);
	}

	/** Lets go of the chat's session at once, before the provider ends it; its windows and subchats stay with the chat. */
	#sendAway(held: Held): void {
		const {opened} = held;
		const s = opened.session;
		if (held.away || s.state === 'closed') return;
		const pending = [...s.pendingPermissions];
		const was = {state: s.state, mode: s.mode, ...(s.sessionId !== undefined && {session: s.sessionId}), ...(s.model !== undefined && {model: s.model}), ...(s.title !== undefined && {title: s.title})};
		const away: Away = {running: s.state === 'running', asked: pending.map(r => opened.scrub(askedWords(r))), ended: Promise.resolve(), frames: []};
		held.away = away;
		this.#release(held);
		held.opened = awayChat(awaySession(was), opened);
		away.ended = (async () => {
			try {
				opened.close();
			} finally {
				await opened.flush();
			}
		})().catch(err => this.#log.warn('chat session did not end for a reload', {err}));
		const main = held.subchat?.chat === held ? (this.#subs?.mainOf(held) as Held | undefined) : undefined;
		for (const r of pending) {
			this.#tell(held, {type: 'permission-resolved', id: r.id, pending: 0});
			if (main && this.#chats.get(main.id) === main) this.#tell(main, {type: 'permission-resolved', id: relayId(held.id, r.id), pending: this.#pending(main)});
		}
		if (this.#current === held) this.#announce(held);
		this.#notice(held, 'yena loads the module of this chat again; the chat goes on in a moment.');
		this.#log.info('chat away for a reload', {provider: held.provider.id, running: away.running, asked: pending.length});
		this.#expect();
	}

	#release(held: Held): void {
		held.unsubscribe();
		held.unfeed?.();
		held.unbind?.();
		delete held.feeds;
		delete held.unfeed;
		delete held.unbind;
	}

	#notice(held: Held, text: string): void {
		for (const c of held.clients) c.send({t: 'notice', text});
	}

	#expect(): void {
		if (this.#closing || this.#coming) return;
		let end = (): void => undefined;
		const done = new Promise<void>(resolve => (end = resolve));
		this.#coming = {done, end};
		setTimeout(end, COMING_MS).unref();
		clearTimeout(this.#giveUp);
		this.#giveUp = setTimeout(() => {
			void this.#serial(async () => {
				for (const h of [...this.#chats.values()]) if (h.away) await this.#drop(h, 'its module did not load again');
			});
		}, COMEBACK_MAX_AGE_MS).unref();
	}

	/** The chats an earlier host had (the chat module or all of yena was loaded again); `bringBack` opens them. */
	restore(states: readonly ChatState[]): void {
		const works = new Set(states.flatMap(s => s.subs.filter(b => b.status === 'working' || b.status === 'waiting' || b.status === 'queued' || b.status === 'starting').map(b => b.chat)));
		const kept = states.filter(s => s.wanted || works.has(s.id));
		for (const s of kept) {
			const same = (t: string): string => t;
			const opened = awayChat(awaySession({state: s.running ? 'running' : 'idle', mode: s.mode, ...(s.session !== undefined && {session: s.session}), ...(s.title !== undefined && {title: s.title})}), {
				scrub: same,
				reveal: same,
				projectDir: '',
				admitSend: () => {
					throw new Error('The chat is coming back');
				},
			});
			const held = this.#newHeld(this.#deps.providers(s.provider) ?? absentProvider(s.provider), opened, {
				origin: s.origin,
				fresh: false,
				...(s.model !== undefined && {model: s.model}),
				...(s.write && {workspace: {write: s.write, ...(s.read && {read: s.read})}}),
				...(s.tools && {tools: s.tools}),
				...(s.agents && {agents: s.agents}),
				...(s.asksUp && {asksUp: true}),
				...(s.profile && {profile: s.profile}),
			});
			held.id = s.id;
			held.startedAt = s.startedAt;
			held.lastActive = s.lastActive;
			held.used = s.used;
			held.log.seq = s.seq;
			held.quick = s.quick;
			held.backAt = s.backAt;
			held.leftWorking = s.running || s.unseen;
			held.untold = true;
			if (s.profile) held.profile = s.profile;
			held.followUps.restore(s.waiting, s.quiet);
			held.away = {running: s.running, asked: s.asked, ended: Promise.resolve(), frames: []};
			this.#chats.set(held.id, held);
			if (s.current) this.#current = held;
		}
		for (const s of kept) this.#subs?.restore(this.#chats.get(s.id)!, s.subs, id => this.#chats.get(id));
		if (this.#current) this.#announce(this.#current);
		if (kept.length > 0) this.#expect();
		this.#log.info('chats to bring back', {chats: kept.length, left: states.length - kept.length});
	}

	/** Brings the chats back in a while, unless the host's word that the reload is done comes first. */
	backIn(ms: number, news: ComebackNews = {loaded: [], failed: []}): void {
		if (this.#closing || ![...this.#chats.values()].some(h => h.away)) return;
		clearTimeout(this.#backTimer);
		this.#backTimer = setTimeout(() => void this.bringBack(news), ms).unref();
	}

	/** The modules are loaded: every chat that is away opens its session again, its assistant is told, and a turn that was cut off goes on. */
	bringBack(news: ComebackNews): Promise<void> {
		clearTimeout(this.#backTimer);
		return this.#serial(async () => {
			if (this.#closing) return;
			// The user's chats before the subchats that report to them.
			const away = [...this.#chats.values()].filter(h => h.away).sort((a, b) => Number(a.subchat !== undefined) - Number(b.subchat !== undefined));
			for (const h of away) {
				const provider = this.#deps.providers(h.provider.id);
				if (!provider) {
					const failed = news.failed.find(f => f.name === h.provider.id);
					if (failed) this.#notice(h, `${failed.name} did not load: ${failed.reason.slice(0, 500)} The chat goes on when it loads (mod reload ${failed.name}).`);
					else if (!news.restart) await this.#drop(h, 'its model is no longer installed');
					continue;
				}
				try {
					if (await this.#reopen(h, provider)) this.#goOn(h, news);
				} catch (err) {
					this.#log.warn('chat did not come back', {provider: provider.id, err});
					await this.#drop(h, `it did not open again after the reload (${provider.redact(err instanceof Error ? err.message : String(err)).slice(0, 500)})`);
				}
			}
			this.#coming?.end();
			this.#coming = undefined;
			if (![...this.#chats.values()].some(h => h.away)) clearTimeout(this.#giveUp);
			this.#subs?.kick();
			this.#keep();
		});
	}

	async #reopen(held: Held, provider: ChatProvider): Promise<boolean> {
		await held.away!.ended;
		const session = sessionOf(held);
		const {mode} = held.opened.session;
		const {profile} = held.reopen;
		const title = held.opened.session.title;
		const table = await this.#tableFor(provider, profile, session);
		await provider.admit(held.origin);
		let opened: OpenedChat;
		try {
			opened = await this.#openSession(provider, {origin: held.origin, ...held.reopen, fresh: session === undefined, ...(session !== undefined && {resume: session}), ...(provider.modes.includes(mode) && {mode}), ...(table && {table})}, text => this.#notice(held, provider.redact(text).slice(0, 64 * 1024)), () => held);
		} catch (err) {
			// Its module is being loaded once more: the chat stays away until that is done.
			if (err instanceof ReloadedError) return false;
			throw err;
		}
		// It ended while its session opened (its window or yena closed it).
		if (this.#chats.get(held.id) !== held) {
			opened.close();
			await opened.flush();
			return false;
		}
		held.provider = provider;
		this.#attach(held, opened);
		if (title !== undefined && opened.session.title === undefined) opened.session.setTitle?.(title);
		return true;
	}

	/** The chat has its session again: its windows see the old turn end, the assistant is told, and what waited goes in. */
	#goOn(held: Held, news: ComebackNews): void {
		const {running, asked, frames} = held.away!;
		delete held.away;
		if (running) {
			this.#tell(held, {type: 'turn-end', outcome: 'interrupted'});
			this.#tell(held, {type: 'state', state: 'idle'});
		}
		held.followUps.back();
		const now = Date.now();
		held.quick = running && now - (held.backAt ?? 0) < QUICK_MS ? (held.quick ?? 0) + 1 : 0;
		held.backAt = now;
		const kept = sessionOf(held) !== undefined;
		const goes = running && kept && held.quick < QUICK_MAX;
		const note = comebackNote(news, {running, asked});
		const sub = held.subchat?.chat === held ? held.subchat : undefined;
		if (this.#current === held) this.#announce(held);
		const snap = this.#snapshot(held);
		for (const c of held.clients) c.send({t: 'snap', snap});
		if (sub) {
			if (running) this.#subs!.goOn(sub, goes ? formatFollowUp(note) : undefined);
		} else if (goes) held.followUps.first(note);
		else if (kept) held.followUps.hold(note);
		if (running && !kept) this.#notice(held, 'The chat was loaded again before its first answer began; send your message again.');
		this.#log.info('chat is back', {provider: held.provider.id, running, goes, quick: held.quick, windows: held.clients.size});
		for (const f of frames) f();
		this.#deps.changed?.();
	}

	/** Keeps what is open for the host after this one, a moment after the last change. */
	#keep(): void {
		if (!this.#deps.open || this.#closing || this.#keepTimer) return;
		this.#keepTimer = setTimeout(() => {
			this.#keepTimer = undefined;
			this.saveOpen();
		}, KEEP_MS).unref();
	}

	/** Writes at once what is open; `reload`: the module is taken down and loaded again in this process. */
	saveOpen(why: 'reload' | 'open' = 'open'): void {
		if (this.#closing) return;
		this.#deps.open?.save([...this.#chats.values()].map(h => stateOf(h, {current: h === this.#current, unseen: leftUnseen(h), busy: this.#subs?.busy(h) === true, subs: this.#subs?.states(h) ?? []})), why);
	}

	/** Stops the host. `keep`: its chats are left for the next one, and their windows join them there as after a lost connection. */
	async close({keep = false}: {keep?: boolean} = {}): Promise<void> {
		const stays = keep && this.#deps.open !== undefined;
		if (stays) {
			for (const h of this.#chats.values()) this.#sendAway(h);
			this.saveOpen('reload');
		}
		this.#closing = true;
		for (const t of [this.#backTimer, this.#giveUp, this.#keepTimer]) clearTimeout(t);
		this.#coming?.end();
		this.#subs?.close();
		this.#team?.close();
		const server = this.#server;
		this.#server = undefined;
		// Resolves once the socket is gone, so a new host (the module's reload) can listen on the same path.
		const closed = server ? new Promise<void>(resolve => server.close(() => resolve())) : Promise.resolve();
		if (stays) {
			// What was sent still goes out: the windows count the events they saw.
			for (const {socket} of this.#clients) {
				socket.end();
				setTimeout(() => socket.destroy(), LET_GO_MS);
			}
			const left = [...this.#chats.values()];
			this.#chats.clear();
			this.#current = undefined;
			setCurrentChat(undefined);
			for (const h of left) {
				h.followUps.close();
				// What works for a chat from outside it (a monitor, a team) knows only this host.
				this.#closed.fire(h.id, err => this.#log.warn('work not told that its chat closed', {err}));
			}
			await Promise.all(left.map(h => h.away?.ended));
			await this.#deps.subchats?.store.settled();
			await closed;
			return;
		}
		for (const h of [...this.#chats.values()]) await this.#drop(h, 'yena stopped');
		await this.#deps.subchats?.store.settled();
		// The windows hear that it ended before the connection does: one that only lost it would try to come back.
		for (const {socket} of this.#clients) {
			socket.end();
			setTimeout(() => socket.destroy(), LET_GO_MS);
		}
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
		this.#keep();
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
		if (frame.t === 'chats') {
			client.send({t: 'chats', list: this.openChats()});
			return;
		}
		if (frame.t === 'open') {
			// Chats that are coming back come first: the window may be here for one of them.
			void (this.#coming?.done ?? Promise.resolve()).then(() => this.#serial(() => this.#open(client, frame.provider, frame.req))).catch(err => {
				const redact = this.#deps.providers(frame.provider)?.redact;
				const message = err instanceof Error ? err.message : 'The chat did not open';
				client.send({t: 'refused', message: (redact ? redact(message) : message).slice(0, 2000)});
			});
			return;
		}
		const held = client.held;
		if (!held || this.#chats.get(held.id) !== held) return;
		if (held.away && frame.t !== 'end') {
			// It goes to the session that comes; a stop holds for the turn that would go on.
			if (frame.t === 'interrupt') held.away.running = false;
			else if (held.away.frames.length < FRAMES_MAX) held.away.frames.push(() => this.#onFrame(client, frame));
			return;
		}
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
		const mine = all.filter(h => h.provider.id === providerId && (!h.away || req.resume !== undefined));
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
		if (found?.away) {
			// Its module did not load (yet). A window that comes back tries again by itself; another is told.
			if (req.chat === undefined) throw new Error(`The chat waits for the module of its model, which did not load: ${found.provider.id}`);
			client.socket.destroy();
			return;
		}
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

	/** Makes room for one more chat: chats nobody wrote in and nobody shows end; then, past MAX_CHATS, the oldest idle one with no window and no question. */
	async #makeRoom(): Promise<void> {
		for (const h of [...this.#chats.values()]) {
			if (h.clients.size === 0 && !this.#working(h) && !h.subchat && this.#empty(h)) await this.#drop(h, 'an empty chat closed', true);
		}
		if (this.#chats.size < MAX_CHATS) return;
		const idle = [...this.#chats.values()].filter(h => h.clients.size === 0 && !this.#working(h)).sort((a, b) => Number(leftUnseen(a)) - Number(leftUnseen(b)) || a.lastActive - b.lastActive)[0];
		if (idle) await this.#drop(idle, 'too many chats were open; the oldest idle one closed');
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
		const table = await this.#tableFor(provider, req.profile, open.resume);
		const held = await this.#openHeld(provider, {...open, ...(record && {workspace: {write: record.write, ...(record.read && {read: record.read})}, ...(record.tools && {tools: record.tools})}), ...(table && {table})}, text => client?.send({t: 'notice', text: provider.redact(text).slice(0, 64 * 1024)}));
		if (record && req.fork) this.#keepRights(held, record);
		this.#touch(held);
		this.#log.info('chat host opened', {provider: provider.id, origin: req.origin, fresh: req.fresh, chats: this.#chats.size});
		const session = held.opened.resume ?? held.opened.session.sessionId;
		if (session !== undefined && !req.fork && !req.profile) this.#subs?.claim(held, session);
		if (session !== undefined && !req.fork) await this.#subs?.adopt(held, session).catch(err => this.#log.warn('subchats not read', {err}));
		if (client) this.#join(client, held, false);
	}

	async #tableFor(provider: ChatProvider, profile: OpenRequest['profile'], session: string | undefined): Promise<OpenRequest['table']> {
		if (profile?.agentInput !== 'turn' || session === undefined || !this.#deps.profiles) return undefined;
		return tableOf(provider, session, this.#deps.profiles).catch(err => void this.#log.warn('table not read', {err}));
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

	#keepRights(held: Held, {title, write, read, tools}: SubRecord): void {
		held.opened.session.subscribe(e => {
			if (e.type !== 'ui' || e.event.kind !== 'session') return;
			this.#deps.subchats?.store.put({session: e.event.sessionId, provider: held.provider.id, title, write, ...(read && {read}), ...(tools && {tools}), at: Date.now()}).catch(err => this.#log.warn('subchat rights not kept', {err}));
		});
	}

	async #openHeld(provider: ChatProvider, req: OpenRequest, notice: (text: string) => void): Promise<Held> {
		await provider.admit(req.origin);
		await this.#makeRoom();
		const ref: {held?: Held} = {};
		const opened = await this.#openSession(provider, req, notice, () => ref.held);
		const held = this.#newHeld(provider, opened, req);
		ref.held = held;
		this.#attach(held, opened);
		this.#chats.set(held.id, held);
		return held;
	}

	async #openSession(provider: ChatProvider, req: OpenRequest, notice: (text: string) => void, held: () => Held | undefined): Promise<OpenedChat> {
		const env: OpenEnv = {
			print: notice,
			notice,
			wait: () => Promise.resolve(false),
			// Without a command of the console there is no console: its tools would only fill the context.
			...(usesConsole(req.tools) && {commandBridge: scopeBridge(this.#console.bridgeFor(held), req.tools)}),
		};
		// The service is the background: the chat runs here, never in a runner of its own.
		const opened = await openCarrying({...req, attach: false, keep: false}, r => provider.open(r, env));
		if (!opened) throw new Error('Another session is running; close it first');
		// A provider that left meanwhile has ended the session or is about to.
		if (this.#closing || this.#deps.providers(provider.id) !== provider) {
			opened.close();
			await opened.flush();
			throw new ReloadedError('The module of this chat was loaded again meanwhile; try again');
		}
		return opened;
	}

	#newHeld(provider: ChatProvider, opened: OpenedChat, req: OpenRequest): Held {
		const now = Date.now();
		const held: Held = {
			id: randomBytes(8).toString('hex'),
			provider,
			opened,
			origin: req.origin,
			startedAt: now,
			clients: new Set<Client>(),
			unsubscribe: () => undefined,
			log: {seq: 0, items: [], bytes: 0},
			sent: [],
			followUps: new FollowUpQueue({
				opened: () => held.opened,
				notice: text => this.#notice(held, held.opened.scrub(text).slice(0, 2000)),
				limited: () => usageRefusal('follow-up', provider.id) !== undefined,
				log: this.#log,
				...(this.#deps.settleMs !== undefined && {settleMs: this.#deps.settleMs}),
			}),
			shown: new Map(),
			used: req.resume !== undefined || opened.resume !== undefined,
			lastActive: now,
			reopen: reopenOf(req),
		};
		return held;
	}

	/** Gives the chat its session: the events of it, what its provider shows live, and where it is noted. */
	#attach(held: Held, opened: OpenedChat): void {
		held.opened = opened;
		const {provider, reopen} = held;
		const {recent, profiles} = this.#deps;
		if (recent && !reopen.profile) {
			held.mark = new WriteMark(opened.session, (session, at) => {
				recent.put({provider: provider.id, session, at}).catch(err => this.#log.warn('recent chat not noted', {err}));
			});
		}
		held.unsubscribe = opened.session.subscribe(e => this.#onEvent(held, e));
		feedWindows(held, this.#log);
		if (reopen.profile && profiles) bindProfile(held, reopen.profile, profiles, this.#log);
	}

	/** The chat was used now: it becomes the current one (the pin's, "chat continue"'s). */
	#touch(held: Held): void {
		held.lastActive = Date.now();
		if (this.#current === held) return;
		this.#current = held;
		this.#announce(held);
	}

	#announce(held: Held): void {
		setCurrentChat({providerId: held.provider.id, origin: held.origin, session: held.opened.session, opened: held.opened, ...(held.profile && {profile: held.profile})});
	}

	#join(client: Client, held: Held, reattached: boolean, since?: number): void {
		client.held?.clients.delete(client);
		client.held = held;
		held.clients.add(client);
		held.leftWorking = false;
		this.#touch(held);
		this.#deps.changed?.();
		this.#keep();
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
		const untold = held.untold === true;
		held.untold = false;
		if (replay !== 'replay' || untold) for (const item of held.followUps.waiting) client.send({t: 'notice', text: o.scrub(heldNotice(item)).slice(0, 2000)});
		const f = held.feeds;
		if (f?.shell) client.send({t: 'shell', snap: scrubDeep(f.shell.feed.get(), o.scrub)});
		if (f?.pin) client.send(pinFrame(f.pin.current(), o.scrub));
		this.#team?.joined(client, held);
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
		const {agents = [], ...own} = usage;
		const model = own.model ?? held.opened.session.model;
		const whose = {provider: held.provider.id, purpose: sub ? 'subchat' : 'chat', ...(sub && {work: sub.name}), ...(sub?.role !== undefined && {role: sub.role}), ...(session !== undefined && {session})};
		if (own.calls > 0 || agents.length === 0) noteUsage({...own, ...(model !== undefined && {model}), ...whose});
		// Each on its own model, which is often a smaller one than the chat's.
		for (const {type, runs, failed, stopped, tools, ms, ...took} of agents) noteUsage({...took, ...whose, agent: {type, runs, failed, stopped, tools, ms}});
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
		const now = Date.now();
		let event = scrubDeep(e.type === 'sent' ? ({type: 'sent', text: e.text} as const) : e, held.opened.scrub);
		const ran = held.turn?.running === true;
		noteTurn(held, e, now, () => withTimes(snapshotOf(held.opened.session, held.opened.scrub), held, now));
		const runs = held.turn?.running === true;
		if (held.plan && ran !== runs) held.plan = runs ? resumePlan(held.plan, now) : pausePlan(held.plan, now);
		if (event.type === 'ui' && event.event.kind === 'plan') {
			held.plan = timePlan(held.plan ?? [], event.event.items, now);
			event = {type: 'ui', event: {kind: 'plan', items: pausePlan(held.plan, now)}};
			if (!runs) held.plan = pausePlan(held.plan, now);
		}
		const frame = logEvent(held.log, event);
		if (event.type === 'sent') noteSent(held, event.text, frame);
		if (e.type === 'sent' || e.type === 'permission-requested') held.lastActive = Date.now();
		for (const c of held.clients) c.send(frame);
		if (e.type === 'permission-requested' || e.type === 'permission-resolved') this.#deps.changed?.();
		if (e.type !== 'ui' || e.event.kind === 'session') this.#keep();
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
		this.#release(held);
		held.followUps.close();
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
			await held.away?.ended;
		}
		this.#subs?.chatClosed(held, reason);
		if (main && this.#chats.get(main.id) === main) for (const id of asked) this.#tell(main, {type: 'permission-resolved', id, pending: this.#pending(main)});
		// Not awaited: ending a subchat waits its turn behind this one.
		void this.#subs?.dropParent(held);
		this.#closed.fire(held.id, err => this.#log.warn('work not told that its chat closed', {err}));
		this.#deps.changed?.();
		this.#keep();
		this.#log.info('chat host closed', {reason, ms: Date.now() - held.startedAt, chats: this.#chats.size});
	}
}
