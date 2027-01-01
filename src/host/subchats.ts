import {briefOf, type PlanBrief} from '../contract/plan.js';
import {randomBytes} from 'node:crypto';
import {realpathSync} from 'node:fs';
import type {CommandBridge, Logger} from '../../../../src/api.js';
import type {ChatEvent, TurnOutcome} from '../contract/events.js';
import type {ChatMode} from '../contract/permission.js';
import type {ChatProvider, OpenedChat, OpenRequest} from '../contract/provider.js';
import type {TeamNode} from '../contract/team-tree.js';
import {scopeCovers, type ToolScope} from '../contract/tool-scope.js';
import {within, type Grants, type Places} from '../contract/workspace.js';
import {SPAWN_TOOLS} from '../contract/tools.js';
import {formatFollowUp, type FollowUp} from '../contract/follow-up.js';
import {chatLimit, setChatLimit} from '../chat-limit.js';
import type {Workplace} from '../deps/workplace.js';
import {errClass} from '../log.js';
import {toolOneLiner} from '../ui/tool-args.js';
import {shelfFiles, theShelf, withFiles, type ShelfFile} from '../shelf.js';
import {usageRefusal} from '../usage-notes.js';
import {newTokens} from '../contract/usage.js';
import type {WorkFolder, WorkMark, WorkReport, WorkTimes, WorkTook} from '../work.js';
import type {FollowUpQueue} from './follow-up-queue.js';
import {absentProvider, type SubState} from './comeback.js';
import type {SubRecord, SubStore} from './subchat-store.js';
import {nodeOf, oneLine, pastNodes} from './team-nodes.js';

const ASKS_UP = 'Your questions go to the one who gave you the work, not to the user: end your turn with the question as your report';
const REPORT_CHARS = 8000;
const BUSY_RETRY_MS = 2000;
const BUSY_MAX_MS = 10 * 60_000;
const TITLE_MAX = 80;
export const TASK_MAX = 20_000;

/** A chat the host holds, as far as subchats need it. */
export type SubHeld = {id: string; provider: ChatProvider; opened: OpenedChat; followUps: FollowUpQueue; subchat?: Sub};

type Message = {text: string; files?: readonly string[]};

export type SubStatus = 'queued' | 'starting' | 'working' | 'waiting' | 'idle' | 'failed' | 'stopped';

export type Sub = {
	// The same for as long as the subchat is known, whichever chat it runs in.
	id: string;
	name: string;
	title: string;
	parent: SubHeld;
	provider: ChatProvider;
	model?: string;
	tools?: ToolScope;
	// It may have subchats of its own; it has ended its work only when they have.
	nested?: boolean;
	// Its questions go to who gave it the work.
	asksUp?: boolean;
	// Agents of its provider's own that it may call.
	agents?: readonly string[];
	// A turn that ended while its own subchats work is told too (`WorkReport.open`).
	open?: boolean;
	// The chat of the user it works for in the end, and the subchat that started it.
	main: SubHeld;
	up?: string;
	// What its report means, told by who reads it (`WorkItem.mark`).
	mark?: WorkMark;
	// For the widget: what it was given, the last thing it did, the agents it called, how long it worked and since when.
	given?: string;
	doing?: string;
	plan?: PlanBrief;
	called: number;
	worked: number;
	since?: number;
	// Where its time went, what it does or waits for now, and since when.
	times: WorkTimes;
	phase?: keyof WorkTimes;
	phaseAt: number;
	// A permission or a question of it waits for the user.
	asking?: boolean;
	// Takes its reports; without it they go to the chat that started it.
	onReport?: (report: WorkReport) => void;
	// What its answers took, about (`#count`).
	tokens: number;
	// The part of it that its provider's agents took, and how much of that its open chat has told.
	agentTokens: number;
	agentSeen: number;
	context: number;
	mode?: ChatMode;
	project?: string;
	worktree?: string;
	branch?: string;
	// The branch its new worktree starts from.
	from?: string;
	write: string[];
	// The projects and the knowledge it sees; undefined: work from before chat 0.7.75, which sees all.
	read?: string[];
	// What work in its worktree may write, for the work that goes on there.
	place?: string[];
	status: SubStatus;
	chat?: SubHeld;
	session?: string;
	// Messages for it, in order: the task, then what the main chat sends.
	inbox: Message[];
	// The role it works as, for the count of tokens.
	role?: string;
	// Pictures it made in the turn that runs, on the shelf.
	made: Promise<ShelfFile | undefined>[];
	// The last thing it said in the turn that runs, and in the last one that ended.
	said?: string;
	report?: {status: string; text: string};
	// It was told that it is a subchat.
	briefed?: boolean;
};

export type SubDeps = {
	/** Opens a chat beside the others, with no window; the current chat stays the current one. */
	open(provider: ChatProvider, req: OpenRequest, sub: Sub): Promise<SubHeld>;
	end(chat: SubHeld, reason: string): Promise<void>;
	/** Chats of the provider at work now, the given one left out. */
	working(provider: ChatProvider, except: SubHeld): number;
	/** False while the module of its provider is being loaded again: it waits. */
	ready?(sub: Sub): boolean;
	store: SubStore;
	workplace: () => Promise<Workplace | undefined>;
	provider?: (id: string) => ChatProvider | undefined;
	bridge?: CommandBridge;
	/** Something the widget shows of this chat's work changed. */
	changed?: (main: SubHeld) => void;
	/** The most chats of one provider at work at once, from the settings; undefined: no limit. */
	limit?: () => Promise<number | undefined>;
	log: Logger;
	retryMs?: number;
	now?: () => number;
};

/** The module of the provider was loaded again while it opened a chat: it is asked again. */
export class ReloadedError extends Error {}

export type StartRequest = {
	title: string;
	task: string;
	provider: ChatProvider;
	model?: string;
	tools?: ToolScope;
	project?: string;
	/** The worktree of earlier work, to go on in. */
	folder?: WorkFolder;
	from?: string;
	nested?: boolean;
	files?: readonly string[];
	role?: string;
	context?: string;
	agents?: readonly string[];
	asksUp?: boolean;
	open?: boolean;
	onReport?: (report: WorkReport) => void;
} & Grants;

const STATUS: Record<TurnOutcome, string> = {ok: 'done', error: 'failed', interrupted: 'stopped', timeout: 'timed out', 'max-turns': 'out of turns', limit: 'usage limit', context: 'context full'};

const realOf = (p: string): string => {
	try {
		return realpathSync(p);
	} catch {
		// quiet: what is not there is compared by its name
		return p;
	}
};

/** The docs of its project are knowledge: it writes them only when they are open to it. */
const writesIn = (write: readonly string[], read: readonly string[] | undefined, workplace: Workplace | undefined): string[] =>
	write.filter(w => read === undefined || !workplace?.isKnowledge(w) || read.some(r => within(w, r) || within(realOf(w), r)));

const slug = (title: string): string => {
	const words = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 32)
		.replace(/-+$/, '');
	return words === '' ? 'task' : words;
};

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\n(cut: ${text.length - max} more characters)` : text);

const newId = (): string => randomBytes(8).toString('hex');

const LIVE: readonly SubStatus[] = ['queued', 'starting', 'working', 'waiting'];
const isLive = (s: Sub): boolean => LIVE.includes(s.status);

export const noTimes = (): WorkTimes => ({work: 0, people: 0, answer: 0, queue: 0});

function phaseOf(s: Sub): keyof WorkTimes | undefined {
	if (s.asking && isLive(s)) return 'answer';
	switch (s.status) {
		case 'queued':
			return 'queue';
		case 'starting':
		case 'working':
			return 'work';
		case 'waiting':
			return s.mark === 'asks' ? 'answer' : 'people';
		case 'idle':
			return s.mark === 'asks' ? 'answer' : undefined;
		default:
			return undefined;
	}
}

export const folderOf = (sub: Sub): {folder?: WorkFolder} =>
	sub.worktree !== undefined && sub.project !== undefined ? {folder: {project: sub.project, dir: sub.worktree, write: sub.place ?? sub.write, ...(sub.branch !== undefined && {branch: sub.branch})}} : {};

function firstMessage(sub: Sub, task: string, isKnowledge: (p: string) => boolean): string {
	const place = sub.worktree && !scopeCovers(sub.tools, 'write')
		? `Your folder is ${sub.worktree}, a git worktree of ${sub.project} on the branch ${sub.branch}; you may not change it.`
		: sub.worktree
		? `You work in ${sub.worktree}, a git worktree of ${sub.project} on the branch ${sub.branch}: change files only there${sub.write.some(isKnowledge) ? ' (the project\'s docs too)' : ''}, commit there, and do not push${sub.nested ? '; merge only the branches of chats you gave work to' : ' or merge'}.`
		: 'You write no project files; say so if the task needs it.';
	const sees = sub.read && ` Of the projects and the knowledge in yena's hub you see only ${sub.read.length === 0 ? 'what is in this message' : sub.read.join(', ')}; the rest is closed. If the work needs more, do not look for a way around: name the folder in your report and say why.`;
	return `${task}\n\n(This is a subchat, ${sub.name}, of a chat where the user goes on with other things. ${place}${sees ?? ''} The last message of each of your turns goes to that chat as your report: say what is done, what you checked, and what needs ${sub.up !== undefined ? 'an answer from it' : 'the user'}.${sub.nested ? ' You may give parts of the work to chats of your own; end your turn after that, their reports come to you by themselves, and your report goes up only when all of them have ended.' : ''})`;
}

/**
 * Subchats: chats a chat starts for one task each, so that it stays free. A subchat works beside it, asks its questions
 * in it, and its last words of every turn come back as a report (`FollowUpQueue`).
 */
export class Subchats {
	readonly #d: SubDeps;
	readonly #subs = new Map<SubHeld, Sub[]>();
	// Per chat of the user, all the work of now on every level, ended work too, for the widget; `#past`: from before it was opened again.
	readonly #shown = new Map<SubHeld, Sub[]>();
	readonly #past = new Map<SubHeld, TeamNode[]>();
	#pumping = false;
	#again = false;
	#closed = false;

	constructor(deps: SubDeps) {
		this.#d = deps;
	}

	/** The chat of the user a chat works for: itself, unless it is a subchat. */
	mainOf(chat: SubHeld): SubHeld {
		return chat.subchat?.chat === chat ? chat.subchat.main : chat;
	}

	/** The subchats of a chat and theirs, each after the one that started it. */
	allOf(chat: SubHeld): Sub[] {
		const under = (subs: readonly Sub[]): Sub[] => subs.flatMap(s => [s, ...under(this.#every().filter(c => c.up === s.id))]);
		const all = under(this.of(chat));
		// Work whose giver's chat has closed is still the main chat's.
		return [...all, ...(this.#shown.get(chat) ?? []).filter(s => !all.includes(s))];
	}

	of(parent: SubHeld): readonly Sub[] {
		const own = this.#subs.get(parent) ?? [];
		const id = parent.subchat?.id;
		// A subchat's own people are its, whichever chat it runs in: its first one may have closed meanwhile.
		return id === undefined ? own : [...new Set([...own, ...this.#every().filter(s => s.up === id)])];
	}

	/** All the work of a chat of the user, each after the one that gave it, with what it does now. */
	tree(main: SubHeld): TeamNode[] {
		const now = this.#now();
		const subs = this.#shown.get(main) ?? [];
		const ids = new Set(subs.map(s => s.id));
		return [...(this.#past.get(main) ?? []).filter(n => !ids.has(n.id)), ...subs.filter(s => s.mark !== 'accepted').map(s => nodeOf(s, now))];
	}

	/** What the report of a subchat means, for the widget. */
	mark(sub: Sub, mark: WorkMark): void {
		sub.mark = mark;
		this.#phase(sub);
		this.#remember(sub);
		this.#d.changed?.(sub.main);
	}

	/** The work is accepted on every level: its chat closes with those of its own people. A message opens it again. */
	async accept(sub: Sub): Promise<void> {
		if (isLive(sub)) throw new Error(`${sub.name} still works`);
		const own = this.#every().filter(s => s.up === sub.id && s.mark !== 'accepted');
		for (const s of own) await this.accept(s);
		this.mark(sub, 'accepted');
		const {chat} = sub;
		sub.status = 'idle';
		if (!chat) return;
		sub.chat = undefined;
		await this.#d.end(chat, 'its work was accepted');
	}

	/** Accepts work by its name, also work from before the chat was opened again; false: there is none. */
	async acceptNamed(main: SubHeld, name: string): Promise<boolean> {
		const sub = this.allOf(main).find(s => s.name === name);
		const past = this.#past.get(main) ?? [];
		const old = past.filter(n => n.name === name || n.name.startsWith(`${name}.`));
		if (sub) await this.accept(sub);
		for (const n of old) {
			const record = n.session === undefined ? undefined : await this.#d.store.get(n.session);
			if (record) await this.#d.store.put({...record, mark: 'accepted'});
		}
		if (old.length > 0) this.#past.set(main, past.filter(n => !old.includes(n)));
		this.#d.changed?.(main);
		return sub !== undefined || old.length > 0;
	}

	#now(): number {
		return (this.#d.now ?? Date.now)();
	}

	#every(): Sub[] {
		return [...new Set([...[...this.#subs.values()].flat(), ...[...this.#shown.values()].flat()])];
	}

	#show(sub: Sub): void {
		const subs = this.#shown.get(sub.main) ?? [];
		if (!subs.includes(sub)) this.#shown.set(sub.main, [...subs, sub]);
	}

	/** What it took up to now. */
	took(sub: Sub): WorkTook {
		const ms = {...sub.times};
		if (sub.phase) ms[sub.phase] += Math.max(0, this.#now() - sub.phaseAt);
		return {tokens: sub.tokens, agentTokens: sub.agentTokens, ms};
	}

	/** Puts the time since the last change where it belongs. */
	#phase(sub: Sub): void {
		const next = phaseOf(sub);
		if (next === sub.phase) return;
		sub.times = this.took(sub).ms;
		sub.phaseAt = this.#now();
		if (next) sub.phase = next;
		else delete sub.phase;
	}

	/** Its clock goes while it works or waits for its own subchats. */
	#clock(sub: Sub): void {
		if (!isLive(sub)) delete sub.asking;
		this.#phase(sub);
		if (isLive(sub)) sub.since ??= this.#now();
		else if (sub.since !== undefined) {
			sub.worked += this.#now() - sub.since;
			delete sub.since;
			this.#remember(sub);
		}
		this.#d.changed?.(sub.main);
	}

	/** Its subchats work or wait to: the chat must stay open. */
	busy(parent: SubHeld): boolean {
		return this.allOf(parent).some(isLive);
	}

	/** A chat opened again gets back the subchats it had. */
	async adopt(parent: SubHeld, session: string): Promise<void> {
		const records = await this.#d.store.ofParent(session);
		const had = this.of(parent);
		const back = records.flatMap((r): Sub[] => {
			const provider = r.provider === parent.provider.id ? parent.provider : this.#d.provider?.(r.provider);
			if (r.name === undefined || !provider || had.some(s => s.name === r.name || s.session === r.session)) return [];
			return [{id: newId(), main: this.mainOf(parent), ...(parent.subchat && {up: parent.subchat.id}), called: r.called ?? 0, worked: r.ms ?? 0, ...(r.role && {role: r.role}), ...(r.given && {given: r.given}), ...(r.mark && {mark: r.mark}), ...(r.agents && {agents: r.agents}), tokens: r.tokens ?? 0, agentTokens: r.agentTokens ?? 0, agentSeen: 0, times: r.times ?? noTimes(), phaseAt: 0, context: 0, name: r.name, title: r.title, parent, provider, ...(r.tools && {tools: r.tools}), ...(r.model && {model: r.model}), write: r.write, ...(r.read && {read: r.read}), status: 'idle', session: r.session, inbox: [], made: [], briefed: true, ...(r.project && {project: r.project}), ...(r.worktree && {worktree: r.worktree})}];
		});
		if (back.length > 0) this.#subs.set(parent, [...back, ...had]);
		const main = this.mainOf(parent);
		if (main !== parent || this.#shown.has(main) || records.length === 0) return;
		await this.#readPast(main, session);
	}

	async #readPast(main: SubHeld, session: string): Promise<void> {
		this.#past.set(main, pastNodes(await this.#d.store.under(session), session, this.allOf(main), id => this.#d.provider?.(id)?.label ?? id));
		this.#d.changed?.(main);
	}

	/** All the work of a chat of the user, on every level, as the next host needs it; a subchat's own is with its main chat. */
	states(main: SubHeld): SubState[] {
		if (this.mainOf(main) !== main) return [];
		return this.allOf(main).map(s => ({
			id: s.id,
			name: s.name,
			title: s.title,
			provider: s.provider.id,
			status: s.status,
			write: [...s.write],
			...(s.read && {read: [...s.read]}),
			inbox: s.inbox.map(m => ({text: m.text, ...(m.files && {files: [...m.files]})})),
			tokens: s.tokens,
			context: s.context,
			...(s.model !== undefined && {model: s.model}),
			...(s.tools && {tools: [...s.tools]}),
			...(s.nested && {nested: true as const}),
			...(s.mode && {mode: s.mode}),
			...(s.project !== undefined && {project: s.project}),
			...(s.worktree !== undefined && {worktree: s.worktree}),
			...(s.branch !== undefined && {branch: s.branch}),
			...(s.place && {place: [...s.place]}),
			...(s.chat && {chat: s.chat.id}),
			...(s.session !== undefined && {session: s.session}),
			...(s.role !== undefined && {role: s.role}),
			...(s.report && {report: s.report}),
			...(s.briefed && {briefed: true as const}),
			...(s.asksUp && {asksUp: true as const}),
			...(s.agents && {agents: [...s.agents]}),
			...(s.open && {open: true as const}),
			...(s.up !== undefined && {up: s.up}),
			...(s.mark && {mark: s.mark}),
			...(s.given !== undefined && {given: s.given}),
			...(s.doing !== undefined && {doing: s.doing}),
			...(s.plan && {plan: s.plan}),
			called: s.called,
			worked: s.worked + (s.since === undefined ? 0 : this.#now() - s.since),
			agentTokens: s.agentTokens,
			times: this.took(s).ms,
		}));
	}

	/** Puts back the subchats an earlier host had. Who took their reports is gone with it: they go to who gave the work. */
	restore(parent: SubHeld, states: readonly SubState[], chatOf: (id: string) => SubHeld | undefined): void {
		if (states.length === 0) return;
		const main = this.mainOf(parent);
		const chats = new Map(states.map(s => [s.id, s.chat === undefined ? undefined : chatOf(s.chat)]));
		const subs = states.map(({provider, chat: _chat, status, up = parent.subchat?.id, ...s}): Sub => {
			const chat = chats.get(s.id);
			const lost = status === 'starting' || ((status === 'working' || status === 'waiting') && !chat);
			const sub: Sub = {...s, main, ...(up !== undefined && {up}), parent: (up !== undefined && chats.get(up)) || parent, provider: this.#d.provider?.(provider) ?? absentProvider(provider), status: lost ? 'queued' : status, agentSeen: 0, phaseAt: this.#now(), made: [], ...(chat && {chat})};
			if (isLive(sub)) sub.since = this.#now();
			this.#phase(sub);
			if (chat) chat.subchat = sub;
			return sub;
		});
		this.#subs.set(parent, subs.filter(s => s.up === parent.subchat?.id));
		this.#shown.set(main, [...(this.#shown.get(main) ?? []), ...subs]);
		const session = main.opened.session.sessionId;
		if (session !== undefined) void this.#readPast(main, session).catch(err => this.#d.log.warn('subchats not read', {err: errClass(err)}));
		// The limit is kept by the module's code, which is new.
		if (this.#d.limit) void this.#d.limit().then(setChatLimit).catch(err => this.#d.log.warn('limit of chats not read', {err: errClass(err)}));
	}

	/** The subchat's turn was cut off by a reload and its chat is back: `text` sends it on; none: it is given up. */
	goOn(sub: Sub, text: string | undefined): void {
		if (text === undefined) return this.#finish(sub, 'failed', 'Its turn was cut off by reloads of its module again and again.', 'failed');
		sub.inbox.unshift({text});
		sub.status = 'queued';
		this.kick();
	}

	/** Takes a task; it starts at once or when a place is free. */
	async start(parent: SubHeld, req: StartRequest): Promise<Sub> {
		if (parent.subchat && !parent.subchat.nested) throw new Error('This subchat has no subchats of its own');
		if (this.#d.limit) setChatLimit(await this.#d.limit());
		const main = this.mainOf(parent);
		const live = this.allOf(main).filter(isLive);
		if (req.provider.workspaces !== true || req.provider.closesReads !== true) throw new Error(`The chat provider "${req.provider.id}" cannot keep a subchat to the folders it is given; update its module`);
		const workplace = await this.#d.workplace();
		if (req.folder === undefined && req.project !== undefined) {
			if (!this.#d.bridge) throw new Error('No console here to make a worktree with');
			if (!workplace?.project(req.project)) throw new Error(`The project ${req.project} is not isolated; isolate it first (project isolate ${req.project})`);
		}
		const read = this.#opened(parent, req, workplace);
		const refused = usageRefusal('work', req.provider.id);
		if (refused !== undefined) throw new Error(refused);
		await shelfFiles(req.files ?? []);
		const all = this.of(parent);
		const next = all.reduce((n, s) => Math.max(n, Number(s.name.split('.').at(-1)!.replace('s', '')) || 0), 0) + 1;
		const mode = parent.opened.session.mode;
		const sub: Sub = {
			id: newId(),
			name: parent.subchat ? `${parent.subchat.name}.${next}` : `s${next}`,
			title: [...req.title.replace(/\s+/g, ' ').trim()].slice(0, TITLE_MAX).join(''),
			parent,
			provider: req.provider,
			tokens: 0,
			agentTokens: 0,
			agentSeen: 0,
			times: noTimes(),
			phaseAt: 0,
			context: 0,
			main,
			called: 0,
			worked: 0,
			given: oneLine(req.context ?? req.task),
			...(parent.subchat && {up: parent.subchat.id}),
			...(req.asksUp && {asksUp: true}),
			...(req.open && {open: true}),
			...(req.agents?.length && {agents: [...req.agents]}),
			...(req.model !== undefined && {model: req.model}),
			...(req.tools && {tools: req.tools}),
			...(req.nested && {nested: true}),
			...(req.onReport && {onReport: req.onReport}),
			// A plan is not work: a subchat of a chat in plan mode asks before it changes anything.
			mode: mode !== 'plan' && req.provider.modes.includes(mode) ? mode : 'default',
			...(req.folder ? {project: req.folder.project, worktree: req.folder.dir, ...(req.folder.branch !== undefined && {branch: req.folder.branch})} : req.project !== undefined && {project: req.project, ...(req.from !== undefined && {from: req.from})}),
			read,
			write: req.folder && scopeCovers(req.tools, 'write') ? writesIn(req.folder.write, read, workplace) : [],
			...(req.folder && {place: [...req.folder.write]}),
			status: 'queued',
			inbox: [{text: req.task, ...(req.files?.length && {files: req.files})}],
			made: [],
			...(req.role !== undefined && {role: req.role}),
		};
		if (!parent.subchat) this.#subs.set(parent, [...all, sub]);
		this.#show(sub);
		this.#phase(sub);
		this.#d.changed?.(main);
		this.#d.log.info('subchat asked for', {provider: req.provider.id, worktree: req.project !== undefined, live: live.length + 1});
		this.kick();
		return sub;
	}

	/** What a subchat sees: its own project, and what the one who gives the work opens, who cannot open more than they see. */
	#opened(parent: SubHeld, req: Pick<StartRequest, 'project' | 'folder' | 'read' | 'know'>, workplace: Workplace | undefined): string[] {
		const project = req.folder?.project ?? req.project;
		const dir = project === undefined ? undefined : workplace?.project(project)?.dir;
		const own = [...(dir === undefined ? [] : [dir]), ...(req.folder ? [req.folder.dir, ...req.folder.write.filter(w => !workplace?.isKnowledge(w))] : [])];
		return [...new Set([...own, ...this.#granted(parent.subchat?.read, req, workplace, own)])];
	}

	#granted(has: readonly string[] | undefined, {read, know}: Grants, workplace: Workplace | undefined, own: readonly string[] = []): string[] {
		const names = [...(read ?? []), ...(know ?? [])];
		if (names.length === 0 && own.length === 0) return [];
		if (names.length > 0 && !workplace) throw new Error('There are no projects and no knowledge here to open');
		const folders = names.length === 0 ? [] : workplace!.folders({...(read && {read}), ...(know && {know})});
		const closed = has && [...own, ...folders].find(f => !has.some(h => within(f, h) || within(f, realOf(h))));
		if (closed !== undefined) throw new Error(`${closed} is closed to you too, so you cannot open it; ask for it in your report`);
		return folders;
	}

	/** What can be opened, by name. */
	async places(): Promise<Places> {
		return (await this.#d.workplace())?.places() ?? {read: [], know: []};
	}

	/** Opens more to a subchat between two of its turns: its chat closes, and its next message opens it again with that. */
	async open(parent: SubHeld, sub: Sub, grants: Grants): Promise<string[]> {
		if (isLive(sub)) throw new Error(`${sub.name} still works; open more when it has ended its turn`);
		if (sub.session === undefined) throw new Error(`${sub.name} never started; start a new one with what it needs`);
		if (sub.read === undefined) throw new Error(`${sub.name} sees every project and all knowledge already`);
		const workplace = await this.#d.workplace();
		const more = this.#granted(parent.subchat?.read, grants, workplace).filter(f => !sub.read!.some(r => within(f, r)));
		if (more.length === 0) return [];
		// While the folders were looked up it may have got a message.
		if (isLive(sub)) throw new Error(`${sub.name} works again; open more when it has ended its turn`);
		sub.read = [...sub.read, ...more];
		if (scopeCovers(sub.tools, 'write') && sub.place) sub.write = writesIn(sub.place, sub.read, workplace);
		this.#remember(sub);
		const {chat} = sub;
		sub.chat = undefined;
		if (chat) await this.#d.end(chat, 'more was opened to it');
		return more;
	}

	/** A message for a subchat: into its running turn when it can take one, else as its next turn. */
	send(sub: Sub, text: string, files: readonly string[] = []): void {
		if (sub.status === 'failed' && sub.session === undefined) throw new Error(`${sub.name} never started; start a new one`);
		delete sub.mark;
		this.#show(sub);
		const session = sub.chat?.opened.session;
		if (files.length === 0 && sub.status === 'working' && session?.state === 'running' && session.steer && session.pendingPermissions.length === 0) {
			session.steer(text);
			this.#phase(sub);
			this.#d.changed?.(sub.main);
			return;
		}
		sub.inbox.push({text, ...(files.length > 0 && {files})});
		if (sub.status !== 'working' && sub.status !== 'starting') sub.status = 'queued';
		this.#phase(sub);
		this.kick();
	}

	async stop(sub: Sub): Promise<void> {
		const live = isLive(sub);
		sub.status = 'stopped';
		sub.inbox = [];
		this.#clock(sub);
		// Who waits for it is told; the user's own chat is not, for the user or its assistant stopped it.
		if (live && sub.onReport) sub.onReport({status: STATUS.interrupted, text: 'It was stopped.', tokens: sub.tokens, ...folderOf(sub)});
		else if (live && this.#giver(sub)) this.#toGiver(sub, {kind: 'report', from: `subchat ${sub.name}`, title: sub.title, status: STATUS.interrupted, text: 'It was stopped.'});
		const chat = sub.chat;
		if (!chat) return;
		sub.chat = undefined;
		// quiet: it is ended below in any case
		await chat.opened.session.interrupt().catch(() => undefined);
		await this.#d.end(chat, 'the subchat was stopped');
	}

	/** The user opened a subchat's session themselves: that chat is the subchat again. */
	claim(chat: SubHeld, session: string): void {
		const sub = this.#every().find(s => s.session === session && !s.chat && s.status !== 'starting');
		if (!sub) return;
		sub.chat = chat;
		chat.subchat = sub;
	}

	/** Its main chat closed: what works for nobody stops. */
	async dropParent(parent: SubHeld): Promise<void> {
		// The people of a subchat whose chat closed stop, and stay for a remark if they had ended.
		const subs = parent.subchat ? this.of(parent).filter(isLive) : new Set([...this.of(parent), ...(this.#shown.get(parent) ?? [])]);
		this.#subs.delete(parent);
		for (const sub of subs) await this.stop(sub).catch(err => this.#d.log.warn('subchat did not stop', {err: errClass(err)}));
		this.#shown.delete(parent);
		this.#past.delete(parent);
	}

	/** The subchat's own chat closed (too many open, its provider reloaded): it opens again when it gets a message. */
	chatClosed(chat: SubHeld, reason: string): void {
		const sub = chat.subchat;
		if (!sub || sub.chat !== chat) return;
		sub.chat = undefined;
		if (sub.status === 'working' || sub.status === 'waiting') this.#finish(sub, 'failed', `Its chat closed: ${reason}`, 'failed');
		this.kick();
	}

	close(): void {
		this.#closed = true;
	}

	onEvent(chat: SubHeld, e: ChatEvent): void {
		const sub = chat.subchat;
		if (sub && sub.chat === chat) this.#track(sub, chat, e);
		if (e.type === 'turn-end' || (e.type === 'state' && e.state !== 'running')) this.kick();
	}

	/** Its provider counts its agents as they go; the count begins anew with each chat it opens. */
	#agentsOf(sub: Sub, chat: SubHeld): void {
		const agents = chat.opened.session.usage?.agents;
		const now = agents ? newTokens(agents) : 0;
		if (now === sub.agentSeen) return;
		const more = now > sub.agentSeen ? now - sub.agentSeen : now;
		sub.agentSeen = now;
		sub.agentTokens += more;
		sub.tokens += more;
		this.#d.changed?.(sub.main);
	}

	#track(sub: Sub, chat: SubHeld, e: ChatEvent): void {
		this.#agentsOf(sub, chat);
		// Its provider should have closed the tool; nobody would see the question, so the model is told where to ask.
		if (e.type === 'permission-requested' && e.request.kind === 'question' && sub.asksUp) {
			chat.opened.session.answerPermission(e.request.id, {kind: 'deny', reason: ASKS_UP});
			return;
		}
		if (e.type === 'permission-requested' || e.type === 'permission-resolved') {
			sub.asking = e.pending > 0;
			this.#phase(sub);
			return this.#d.changed?.(sub.main);
		}
		if (e.type === 'ui' && e.event.kind === 'tool-use') {
			if (SPAWN_TOOLS.has(e.event.name)) sub.called++;
			sub.doing = oneLine(toolOneLiner(e.event.name, e.event.input, chat.opened.scrub));
			return this.#d.changed?.(sub.main);
		}
		if (e.type === 'ui' && e.event.kind === 'plan') {
			const plan = briefOf(e.event.items, chat.opened.scrub);
			if (plan) sub.plan = plan;
			else delete sub.plan;
			return this.#d.changed?.(sub.main);
		}
		if (e.type === 'ui' && e.event.kind === 'session') {
			this.#named(sub, e.event.sessionId);
		} else if (e.type === 'ui' && e.event.kind === 'text') {
			if (e.event.text.trim() === '') return;
			sub.said = e.event.text;
			sub.doing = oneLine(chat.opened.scrub(e.event.text));
			this.#d.changed?.(sub.main);
		} else if (e.type === 'ui' && e.event.kind === 'file') {
			// Its provider keeps the picture where no other chat may read; the shelf has a copy for all.
			const {path: from, name} = e.event.file;
			const kept = theShelf()?.keep(from, name, sub.name);
			if (kept) sub.made.push(kept.catch((err: unknown) => void this.#d.log.warn('picture of a subchat not kept', {err: errClass(err)})));
		} else if (e.type === 'ui' && e.event.kind === 'context') {
			// Every model tells how full its context is, and few tell more: what it grew by is what was read and written anew.
			sub.tokens += e.event.used >= sub.context ? e.event.used - sub.context : e.event.used;
			sub.context = e.event.used;
			this.#d.changed?.(sub.main);
		} else if (e.type === 'state' && e.state === 'running') {
			sub.status = 'working';
			sub.said = undefined;
			this.#clock(sub);
		} else if (e.type === 'turn-end') {
			const text = chat.opened.scrub(sub.said ?? '');
			const error = e.error === undefined ? '' : chat.opened.scrub(e.error);
			const words = [error, text].filter(t => t !== '').join('\n\n') || 'It said nothing.';
			const made = sub.made.splice(0);
			if (made.length === 0) return this.#finish(sub, STATUS[e.outcome], words, 'idle');
			void Promise.all(made).then(files => {
				const there = files.filter(f => f !== undefined);
				// Stopped meanwhile: that was told already.
				if (sub.chat === chat) this.#finish(sub, STATUS[e.outcome], there.length === 0 ? words : `${words}\n\nFiles it made:\n${there.map(f => `- ${f.id} ${f.name}, ${f.path}`).join('\n')}`, 'idle');
				this.kick();
			});
		}
	}

	#finish(sub: Sub, status: string, text: string, next: SubStatus): void {
		sub.status = sub.inbox.length > 0 && next === 'idle' ? 'queued' : next;
		// Its own subchats still work, or their reports wait for it: what it said is not its last word.
		if (next === 'idle' && status === STATUS.ok && (sub.status === 'queued' || (sub.chat && this.busy(sub.chat)))) {
			if (sub.status !== 'queued') sub.status = 'waiting';
			this.#clock(sub);
			if (sub.open) sub.onReport?.({status, text, tokens: sub.tokens, ...folderOf(sub), open: true});
			return;
		}
		this.#clock(sub);
		const place = sub.worktree ? `\n\nWorktree: ${sub.worktree}, branch ${sub.branch ?? 'as before'}` : '';
		sub.report = {status, text: clip(text, REPORT_CHARS) + place};
		if (sub.onReport) return sub.onReport({status, text, tokens: sub.tokens, ...folderOf(sub)});
		this.#toGiver(sub, {kind: 'report', from: `subchat ${sub.name}`, title: sub.title, ...sub.report});
	}

	/** The subchat that gave it the work and may still have a word on it. */
	#giver(sub: Sub): Sub | undefined {
		const giver = sub.up === undefined ? undefined : this.#every().find(s => s.id === sub.up);
		return giver && giver.mark !== 'accepted' && giver.status !== 'stopped' ? giver : undefined;
	}

	/** A subchat takes the report as its next message, the user's chat as its follow-ups allow. */
	#toGiver(sub: Sub, item: FollowUp): void {
		const giver = this.#giver(sub);
		if (giver) this.send(giver, formatFollowUp(item));
		else sub.main.followUps.add(item);
	}

	#named(sub: Sub, session: string | undefined): void {
		if (session === undefined || sub.session === session) return;
		const first = sub.session === undefined;
		sub.session = session;
		this.#remember(sub);
		if (first) sub.provider.rename(session, sub.title).catch(err => this.#d.log.debug('subchat not named', {err: errClass(err)}));
	}

	#remember(sub: Sub): void {
		// After a reload the chat of who gave the work may be closed: its session is known all the same.
		const parent = this.#every().find(s => s.id === sub.up)?.session ?? sub.parent.opened.session.sessionId;
		if (sub.session === undefined || this.#closed) return;
		void this.#d.store
			.put({session: sub.session, provider: sub.provider.id, title: sub.title, write: sub.write, ...(sub.read && {read: sub.read}), at: Date.now(), name: sub.name, ...(parent && {parent}), ...(sub.project && {project: sub.project}), ...(sub.worktree && {worktree: sub.worktree}), ...(sub.tools && {tools: [...sub.tools]}), ...(sub.model && {model: sub.model}), ...(sub.agents && {agents: [...sub.agents]}), ...(sub.role && {role: sub.role}), ...(sub.given && {given: sub.given}), ...(sub.mark && {mark: sub.mark}), ...((sub.status === 'idle' || sub.status === 'failed') && {ended: sub.status}), tokens: sub.tokens, ms: sub.worked, called: sub.called, agentTokens: sub.agentTokens, times: this.took(sub).ms})
			.catch(err => this.#d.log.warn('subchat not recorded', {err: errClass(err)}));
	}

	/** Starts what waits, as far as there are places. */
	kick(): void {
		if (this.#closed) return;
		if (this.#pumping) {
			this.#again = true;
			return;
		}
		this.#pumping = true;
		// Not inside the command that asked: the console runs one command at a time, and a worktree is one more.
		setImmediate(() => {
			this.#again = false;
			for (const sub of this.#every()) {
				if (sub.status !== 'queued' || !this.#ready(sub) || !this.#place(sub)) continue;
				sub.status = 'starting';
				this.#clock(sub);
				void this.#run(sub);
			}
			this.#pumping = false;
			if (this.#again) this.kick();
		});
	}

	#ready(sub: Sub): boolean {
		if (this.#d.ready?.(sub) === false) return false;
		sub.provider = this.#d.provider?.(sub.provider.id) ?? sub.provider;
		return true;
	}

	#place(sub: Sub): boolean {
		const most = chatLimit();
		if (most === undefined) return true;
		const starting = this.#every().filter(s => s.status === 'starting' && s.provider === sub.provider).length;
		return this.#d.working(sub.provider, sub.parent) + starting < Math.max(1, most - 1);
	}

	async #run(sub: Sub): Promise<void> {
		const gone = (): boolean => sub.status === 'stopped' || this.#closed;
		try {
			if (sub.project !== undefined && sub.worktree === undefined) await this.#makeWorktree(sub, gone);
			if (gone()) return;
			if (!sub.chat) {
				const chat = await this.#d.open(
					sub.provider,
					{origin: 'assistant', fresh: sub.session === undefined, workspace: {write: sub.write, ...(sub.read && {read: sub.read})}, ...(sub.tools && {tools: sub.tools}), ...(sub.agents && {agents: sub.agents}), ...(sub.asksUp && {asksUp: true}), ...(sub.model !== undefined && {model: sub.model}), ...(sub.session !== undefined && {resume: sub.session}), ...(sub.mode && {mode: sub.mode})},
					sub,
				);
				if (gone()) return void (await this.#d.end(chat, 'the subchat was stopped'));
				sub.chat = chat;
				sub.agentSeen = 0;
				// Some providers have the session at once and never tell of it again.
				this.#named(sub, chat.opened.session.sessionId);
				chat.opened.session.setTitle?.(sub.title);
			}
			const message = sub.inbox[0];
			if (message === undefined) {
				sub.status = 'idle';
				return;
			}
			const {session} = sub.chat.opened;
			const reads = sub.provider.abilities?.tools !== false && scopeCovers(sub.tools, 'read');
			const workplace = sub.briefed ? undefined : await this.#d.workplace();
			const {text, images} = await withFiles(sub.briefed ? message.text : firstMessage(sub, message.text, p => workplace?.isKnowledge(p) === true), message.files ?? [], {reads, images: session.takesImages === true});
			if (gone() || !sub.chat) return;
			session.send(text, ...(images ? [{images}] : []));
			sub.briefed = true;
			sub.inbox.shift();
			sub.status = 'working';
		} catch (err) {
			if (gone()) return;
			// Its module went away under it: it goes on when that is back.
			if (err instanceof ReloadedError || this.#d.ready?.(sub) === false) {
				sub.status = 'queued';
				this.kick();
				return;
			}
			const message = err instanceof Error ? err.message : String(err);
			// The provider answers in as many chats as it may: the next turn that ends makes a place.
			if (sub.chat && /chats are working right now/.test(message)) {
				sub.status = 'queued';
				setTimeout(() => this.kick(), this.#d.retryMs ?? BUSY_RETRY_MS).unref();
				return;
			}
			this.#d.log.warn('subchat did not start', {err: errClass(err)});
			this.#finish(sub, 'failed', `It did not start: ${sub.provider.redact(message)}`, 'failed');
			sub.inbox = [];
			this.kick();
		}
	}

	async #makeWorktree(sub: Sub, gone: () => boolean): Promise<void> {
		const project = sub.project!;
		const name = `${slug(sub.title)}-${randomBytes(2).toString('hex')}`;
		const line = `project worktree add ${project} ${name}${sub.from === undefined ? '' : ` --from ${sub.from}`}`;
		const until = Date.now() + BUSY_MAX_MS;
		for (;;) {
			// The user agreed to this when the subchat was started with --project; to nothing else.
			const r = await this.#d.bridge!.run({line, caller: 'yena', confirm: async q => q.line === line && q.question === undefined});
			if (r.status === 'ok') break;
			if (gone()) return;
			if (r.status !== 'busy' || Date.now() > until) throw new Error(`the worktree was not made: ${r.output.trim() || r.reason || r.status}`);
			await new Promise(resolve => setTimeout(resolve, this.#d.retryMs ?? BUSY_RETRY_MS));
		}
		const workplace = await this.#d.workplace();
		const place = workplace?.project(project);
		if (!place) throw new Error(`the project ${project} is not isolated any more`);
		const write = place.writes(name);
		sub.write = scopeCovers(sub.tools, 'write') ? writesIn(write, sub.read, workplace) : [];
		sub.worktree = write[0]!;
		sub.place = write;
		sub.branch = name;
	}
}
