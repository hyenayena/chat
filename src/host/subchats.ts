import {randomBytes} from 'node:crypto';
import type {CommandBridge, Logger} from '../../../../src/api.js';
import type {ChatEvent, TurnOutcome} from '../contract/events.js';
import type {ChatMode} from '../contract/permission.js';
import type {ChatProvider, OpenedChat, OpenRequest} from '../contract/provider.js';
import {scopeCovers, type ToolScope} from '../contract/tool-scope.js';
import {formatFollowUp, type FollowUp} from '../contract/follow-up.js';
import type {Workplace} from '../deps/workplace.js';
import {errClass} from '../log.js';
import {shelfFiles, theShelf, withFiles, type ShelfFile} from '../shelf.js';
import {usageRefusal} from '../usage-notes.js';
import type {WorkFolder, WorkReport} from '../work.js';
import type {FollowUpQueue} from './follow-up-queue.js';
import type {SubStore} from './subchat-store.js';
import {absentProvider, type SubState} from './comeback.js';

/** Subchats of one chat of the user that work or wait for their turn, those of its subchats too. */
export const LIVE_MAX = 6;
// A provider answers in 4 chats at once; one place stays for the main chat.
export const WORKING_MAX = 3;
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
	// Takes its reports; without it they go to the chat that started it.
	onReport?: (report: WorkReport) => void;
	// What its answers took, about (`#count`).
	tokens: number;
	context: number;
	mode?: ChatMode;
	project?: string;
	worktree?: string;
	branch?: string;
	write: string[];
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
	/** Its questions go to the one who gave it the work, not to the user. */
	asksUp?: true;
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
	log: Logger;
	retryMs?: number;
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
	nested?: boolean;
	files?: readonly string[];
	role?: string;
	onReport?: (report: WorkReport) => void;
};

const STATUS: Record<TurnOutcome, string> = {ok: 'done', error: 'failed', interrupted: 'stopped', timeout: 'timed out', 'max-turns': 'out of turns', limit: 'usage limit', context: 'context full'};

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

export const folderOf = (sub: Sub): {folder?: WorkFolder} =>
	sub.worktree !== undefined && sub.project !== undefined ? {folder: {project: sub.project, dir: sub.worktree, write: sub.place ?? sub.write, ...(sub.branch !== undefined && {branch: sub.branch})}} : {};

function firstMessage(sub: Sub, task: string): string {
	const place = sub.worktree && !scopeCovers(sub.tools, 'write')
		? `Your folder is ${sub.worktree}, a git worktree of ${sub.project} on the branch ${sub.branch}; you may not change it.`
		: sub.worktree
		? `You work in ${sub.worktree}, a git worktree of ${sub.project} on the branch ${sub.branch}: change files only there (the project's docs too), commit there, and do not push or merge.`
		: 'You may read, and write no project files; say so if the task needs it.';
	return `${task}\n\n(This is a subchat, ${sub.name}, of a chat where the user goes on with other things. ${place} The last message of each of your turns goes to that chat as your report: say what is done, what you checked, and what needs ${sub.parent.subchat ? 'an answer from it' : 'the user'}.${sub.nested ? ' You may give parts of the work to chats of your own; end your turn after that, their reports come to you by themselves, and your report goes up only when all of them have ended.' : ''})`;
}

/**
 * Subchats: chats a chat starts for one task each, so that it stays free. A subchat works beside it, asks its questions
 * in it, and its last words of every turn come back as a report (`FollowUpQueue`).
 */
export class Subchats {
	readonly #d: SubDeps;
	readonly #subs = new Map<SubHeld, Sub[]>();
	#pumping = false;
	#again = false;
	#closed = false;

	constructor(deps: SubDeps) {
		this.#d = deps;
	}

	/** The chat of the user a chat works for: itself, unless it is a subchat. */
	mainOf(chat: SubHeld): SubHeld {
		let at = chat;
		while (at.subchat?.chat === at) at = at.subchat.parent;
		return at;
	}

	/** The subchats of a chat and theirs, each after the one that started it. */
	allOf(chat: SubHeld): Sub[] {
		return this.of(chat).flatMap(s => [s, ...(s.chat ? this.allOf(s.chat) : [])]);
	}

	of(parent: SubHeld): readonly Sub[] {
		return this.#subs.get(parent) ?? [];
	}

	/** Its subchats work or wait to: the chat must stay open. */
	busy(parent: SubHeld): boolean {
		return this.of(parent).some(isLive);
	}

	/** A chat opened again gets back the subchats it had. */
	async adopt(parent: SubHeld, session: string): Promise<void> {
		const records = await this.#d.store.ofParent(session);
		const had = this.of(parent);
		const back = records.flatMap((r): Sub[] => {
			const provider = r.provider === parent.provider.id ? parent.provider : this.#d.provider?.(r.provider);
			if (r.name === undefined || !provider || had.some(s => s.name === r.name || s.session === r.session)) return [];
			return [{id: newId(), tokens: 0, context: 0, name: r.name, title: r.title, parent, provider, ...(r.tools && {tools: r.tools}), ...(r.model && {model: r.model}), write: r.write, status: 'idle', session: r.session, inbox: [], made: [], briefed: true, ...(r.project && {project: r.project}), ...(r.worktree && {worktree: r.worktree})}];
		});
		if (back.length > 0) this.#subs.set(parent, [...back, ...had]);
	}

	/** The subchats of a chat, as the next host needs them. */
	states(parent: SubHeld): SubState[] {
		return this.of(parent).map(s => ({
			id: s.id,
			name: s.name,
			title: s.title,
			provider: s.provider.id,
			status: s.status,
			write: [...s.write],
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
		}));
	}

	/** Puts back the subchats an earlier host had. Who took their reports is gone with it: they go to the chat. */
	restore(parent: SubHeld, states: readonly SubState[], chatOf: (id: string) => SubHeld | undefined): void {
		const subs = states.map(({provider, chat: id, status, ...s}): Sub => {
			const chat = id === undefined ? undefined : chatOf(id);
			const lost = status === 'starting' || ((status === 'working' || status === 'waiting') && !chat);
			const sub: Sub = {...s, parent, provider: this.#d.provider?.(provider) ?? absentProvider(provider), status: lost ? 'queued' : status, made: [], ...(chat && {chat})};
			if (chat) chat.subchat = sub;
			return sub;
		});
		if (subs.length > 0) this.#subs.set(parent, subs);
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
		const live = this.allOf(this.mainOf(parent)).filter(isLive);
		if (live.length >= LIVE_MAX) throw new Error(`${LIVE_MAX} subchats work or wait already; wait for a report or stop one (subchat list)`);
		if (req.folder !== undefined) {
			if (req.provider.workspaces !== true) throw new Error(`The chat provider "${req.provider.id}" cannot keep a subchat to one worktree; update its module`);
		} else if (req.project !== undefined) {
			if (req.provider.workspaces !== true) throw new Error(`The chat provider "${req.provider.id}" cannot keep a subchat to one worktree; update its module`);
			if (!this.#d.bridge) throw new Error('No console here to make a worktree with');
			if (!(await this.#d.workplace())?.project(req.project)) throw new Error(`The project ${req.project} is not isolated; isolate it first (project isolate ${req.project})`);
		} else if (req.provider.workspaces !== true) {
			throw new Error(`The chat provider "${req.provider.id}" cannot limit what a subchat writes; update its module`);
		}
		const refused = usageRefusal('work', req.provider.id);
		if (refused !== undefined) throw new Error(refused);
		await shelfFiles(req.files ?? []);
		const all = this.#subs.get(parent) ?? [];
		const next = all.reduce((n, s) => Math.max(n, Number(s.name.split('.').at(-1)!.replace('s', '')) || 0), 0) + 1;
		const mode = parent.opened.session.mode;
		const sub: Sub = {
			id: newId(),
			name: parent.subchat ? `${parent.subchat.name}.${next}` : `s${next}`,
			title: [...req.title.replace(/\s+/g, ' ').trim()].slice(0, TITLE_MAX).join(''),
			parent,
			provider: req.provider,
			tokens: 0,
			context: 0,
			...(req.model !== undefined && {model: req.model}),
			...(req.tools && {tools: req.tools}),
			...(req.nested && {nested: true}),
			...(req.onReport && {onReport: req.onReport}),
			// A plan is not work: a subchat of a chat in plan mode asks before it changes anything.
			mode: mode !== 'plan' && req.provider.modes.includes(mode) ? mode : 'default',
			...(req.folder ? {project: req.folder.project, worktree: req.folder.dir, ...(req.folder.branch !== undefined && {branch: req.folder.branch})} : req.project !== undefined && {project: req.project}),
			write: req.folder && scopeCovers(req.tools, 'write') ? [...req.folder.write] : [],
			...(req.folder && {place: [...req.folder.write]}),
			status: 'queued',
			inbox: [{text: req.task, ...(req.files?.length && {files: req.files})}],
			made: [],
			...(req.role !== undefined && {role: req.role}),
		};
		this.#subs.set(parent, [...all, sub]);
		this.#d.log.info('subchat asked for', {provider: req.provider.id, worktree: req.project !== undefined, live: live.length + 1});
		this.kick();
		return sub;
	}

	/** A message for a subchat: into its running turn when it can take one, else as its next turn. */
	send(sub: Sub, text: string, files: readonly string[] = []): void {
		if (sub.status === 'failed' && sub.session === undefined) throw new Error(`${sub.name} never started; start a new one`);
		const session = sub.chat?.opened.session;
		if (files.length === 0 && sub.status === 'working' && session?.state === 'running' && session.steer && session.pendingPermissions.length === 0) {
			session.steer(text);
			return;
		}
		sub.inbox.push({text, ...(files.length > 0 && {files})});
		if (sub.status !== 'working' && sub.status !== 'starting') sub.status = 'queued';
		this.kick();
	}

	async stop(sub: Sub): Promise<void> {
		const live = isLive(sub);
		sub.status = 'stopped';
		sub.inbox = [];
		// Who waits for it is told; the user's own chat is not, for the user or its assistant stopped it.
		if (live && sub.onReport) sub.onReport({status: STATUS.interrupted, text: 'It was stopped.', tokens: sub.tokens, ...folderOf(sub)});
		else if (live && sub.parent.subchat?.chat === sub.parent) this.report(sub.parent, {kind: 'report', from: `subchat ${sub.name}`, title: sub.title, status: STATUS.interrupted, text: 'It was stopped.'});
		const chat = sub.chat;
		if (!chat) return;
		sub.chat = undefined;
		// quiet: it is ended below in any case
		await chat.opened.session.interrupt().catch(() => undefined);
		await this.#d.end(chat, 'the subchat was stopped');
	}

	/** The user opened a subchat's session themselves: that chat is the subchat again. */
	claim(chat: SubHeld, session: string): void {
		const sub = [...this.#subs.values()].flat().find(s => s.session === session && !s.chat && s.status !== 'starting');
		if (!sub) return;
		sub.chat = chat;
		chat.subchat = sub;
	}

	/** Its main chat closed: what works for nobody stops. */
	async dropParent(parent: SubHeld): Promise<void> {
		const subs = this.#subs.get(parent) ?? [];
		this.#subs.delete(parent);
		for (const sub of subs) await this.stop(sub).catch(err => this.#d.log.warn('subchat did not stop', {err: errClass(err)}));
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

	#track(sub: Sub, chat: SubHeld, e: ChatEvent): void {
		if (e.type === 'ui' && e.event.kind === 'session') {
			this.#named(sub, e.event.sessionId);
		} else if (e.type === 'ui' && e.event.kind === 'text') {
			if (e.event.text.trim() !== '') sub.said = e.event.text;
		} else if (e.type === 'ui' && e.event.kind === 'file') {
			// Its provider keeps the picture where no other chat may read; the shelf has a copy for all.
			const {path: from, name} = e.event.file;
			const kept = theShelf()?.keep(from, name, sub.name);
			if (kept) sub.made.push(kept.catch((err: unknown) => void this.#d.log.warn('picture of a subchat not kept', {err: errClass(err)})));
		} else if (e.type === 'ui' && e.event.kind === 'context') {
			// Every model tells how full its context is, and few tell more: what it grew by is what was read and written anew.
			sub.tokens += e.event.used >= sub.context ? e.event.used - sub.context : e.event.used;
			sub.context = e.event.used;
		} else if (e.type === 'state' && e.state === 'running') {
			sub.status = 'working';
			sub.said = undefined;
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
			return;
		}
		const place = sub.worktree ? `\n\nWorktree: ${sub.worktree}, branch ${sub.branch ?? 'as before'}` : '';
		sub.report = {status, text: clip(text, REPORT_CHARS) + place};
		if (sub.onReport) return sub.onReport({status, text, tokens: sub.tokens, ...folderOf(sub)});
		this.report(sub.parent, {kind: 'report', from: `subchat ${sub.name}`, title: sub.title, ...sub.report});
	}

	/** A report for a chat: a subchat takes it as its next message, the user's chat as its follow-ups allow. */
	report(to: SubHeld, item: FollowUp): void {
		if (to.subchat?.chat === to) this.send(to.subchat, formatFollowUp(item));
		else to.followUps.add(item);
	}

	#named(sub: Sub, session: string | undefined): void {
		if (session === undefined || sub.session === session) return;
		const first = sub.session === undefined;
		sub.session = session;
		this.#remember(sub);
		if (first) sub.provider.rename(session, sub.title).catch(err => this.#d.log.debug('subchat not named', {err: errClass(err)}));
	}

	#remember(sub: Sub): void {
		const parent = sub.parent.opened.session.sessionId;
		if (sub.session === undefined) return;
		void this.#d.store
			.put({session: sub.session, provider: sub.provider.id, title: sub.title, write: sub.write, at: Date.now(), name: sub.name, ...(parent && {parent}), ...(sub.project && {project: sub.project}), ...(sub.worktree && {worktree: sub.worktree}), ...(sub.tools && {tools: [...sub.tools]}), ...(sub.model && {model: sub.model})})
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
			for (const sub of [...this.#subs.values()].flat()) {
				if (sub.status !== 'queued' || !this.#ready(sub) || !this.#place(sub)) continue;
				sub.status = 'starting';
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
		const starting = [...this.#subs.values()].flat().filter(s => s.status === 'starting' && s.provider === sub.provider).length;
		return this.#d.working(sub.provider, sub.parent) + starting < WORKING_MAX;
	}

	async #run(sub: Sub): Promise<void> {
		const gone = (): boolean => sub.status === 'stopped' || this.#closed;
		try {
			if (sub.project !== undefined && sub.worktree === undefined) await this.#makeWorktree(sub, gone);
			if (gone()) return;
			if (!sub.chat) {
				const chat = await this.#d.open(
					sub.provider,
					{origin: 'assistant', fresh: sub.session === undefined, workspace: {write: sub.write}, ...(sub.tools && {tools: sub.tools}), ...(sub.model !== undefined && {model: sub.model}), ...(sub.session !== undefined && {resume: sub.session}), ...(sub.mode && {mode: sub.mode})},
					sub,
				);
				if (gone()) return void (await this.#d.end(chat, 'the subchat was stopped'));
				sub.chat = chat;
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
			const {text, images} = await withFiles(sub.briefed ? message.text : firstMessage(sub, message.text), message.files ?? [], {reads, images: session.takesImages === true});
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
		const line = `project worktree add ${project} ${name}`;
		const until = Date.now() + BUSY_MAX_MS;
		for (;;) {
			// The user agreed to this when the subchat was started with --project; to nothing else.
			const r = await this.#d.bridge!.run({line, caller: 'yena', confirm: async q => q.line === line && q.question === undefined});
			if (r.status === 'ok') break;
			if (gone()) return;
			if (r.status !== 'busy' || Date.now() > until) throw new Error(`the worktree was not made: ${r.output.trim() || r.reason || r.status}`);
			await new Promise(resolve => setTimeout(resolve, this.#d.retryMs ?? BUSY_RETRY_MS));
		}
		const place = (await this.#d.workplace())?.project(project);
		if (!place) throw new Error(`the project ${project} is not isolated any more`);
		const write = place.writes(name);
		sub.write = scopeCovers(sub.tools, 'write') ? write : [];
		sub.worktree = write[0]!;
		sub.place = write;
		sub.branch = name;
	}
}
