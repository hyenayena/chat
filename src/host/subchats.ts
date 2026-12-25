import {randomBytes} from 'node:crypto';
import path from 'node:path';
import type {CommandBridge, Logger} from '../../../../src/api.js';
import type {ChatEvent, TurnOutcome} from '../contract/events.js';
import type {ChatMode} from '../contract/permission.js';
import type {ChatProvider, OpenedChat, OpenRequest} from '../contract/provider.js';
import type {Workplace} from '../deps/workplace.js';
import {errClass} from '../log.js';
import type {FollowUpQueue} from './follow-up-queue.js';
import type {SubStore} from './subchat-store.js';

/** Subchats of one chat that work or wait for their turn. */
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

export type SubStatus = 'queued' | 'starting' | 'working' | 'idle' | 'failed' | 'stopped';

export type Sub = {
	name: string;
	title: string;
	parent: SubHeld;
	provider: ChatProvider;
	mode?: ChatMode;
	project?: string;
	worktree?: string;
	branch?: string;
	write: string[];
	status: SubStatus;
	chat?: SubHeld;
	session?: string;
	// Messages for it, in order: the task, then what the main chat sends.
	inbox: string[];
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
	store: SubStore;
	workplace: () => Promise<Workplace | undefined>;
	bridge?: CommandBridge;
	log: Logger;
	retryMs?: number;
};

export type StartRequest = {title: string; task: string; provider: ChatProvider; project?: string};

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

/** What a subchat may write in its worktree's repository: commits on a branch, never hooks or the config. */
export const worktreeWrites = (project: {dir: string; docs: string}, name: string): string[] => {
	const git = path.join(project.dir, '.git');
	return [path.join(project.dir, '.yena-worktrees', name), project.docs, path.join(git, 'objects'), path.join(git, 'refs'), path.join(git, 'logs'), path.join(git, 'worktrees', name)];
};

function firstMessage(sub: Sub, task: string): string {
	const place = sub.worktree
		? `You work in ${sub.worktree}, a git worktree of ${sub.project} on the branch ${sub.branch}: change files only there (the project's docs too), commit there, and do not push or merge.`
		: 'You may read, and write no project files; say so if the task needs it.';
	return `${task}\n\n(This is a subchat, ${sub.name}, of a chat where the user goes on with other things. ${place} The last message of each of your turns goes to that chat as your report: say what is done, what you checked, and what needs the user.)`;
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

	/** The main chat of a chat: itself, unless it is a subchat. */
	mainOf(chat: SubHeld): SubHeld {
		return chat.subchat?.parent ?? chat;
	}

	of(parent: SubHeld): readonly Sub[] {
		return this.#subs.get(parent) ?? [];
	}

	/** Its subchats work or wait to: the chat must stay open. */
	busy(parent: SubHeld): boolean {
		return this.of(parent).some(s => s.status === 'queued' || s.status === 'starting' || s.status === 'working');
	}

	/** A chat opened again gets back the subchats it had. */
	async adopt(parent: SubHeld, session: string): Promise<void> {
		const records = await this.#d.store.ofParent(session);
		const had = this.of(parent);
		const back = records.flatMap((r): Sub[] => {
			if (r.name === undefined || r.provider !== parent.provider.id || had.some(s => s.name === r.name || s.session === r.session)) return [];
			return [{name: r.name, title: r.title, parent, provider: parent.provider, write: r.write, status: 'idle', session: r.session, inbox: [], briefed: true, ...(r.project && {project: r.project}), ...(r.worktree && {worktree: r.worktree})}];
		});
		if (back.length > 0) this.#subs.set(parent, [...back, ...had]);
	}

	/** Takes a task; it starts at once or when a place is free. */
	async start(parent: SubHeld, req: StartRequest): Promise<Sub> {
		if (parent.subchat) throw new Error('A subchat has no subchats of its own');
		const live = this.of(parent).filter(s => s.status === 'queued' || s.status === 'starting' || s.status === 'working');
		if (live.length >= LIVE_MAX) throw new Error(`${LIVE_MAX} subchats work or wait already; wait for a report or stop one (subchat list)`);
		if (req.project !== undefined) {
			if (req.provider.workspaces !== true) throw new Error(`The chat provider "${req.provider.id}" cannot keep a subchat to one worktree; update its module`);
			if (!this.#d.bridge) throw new Error('No console here to make a worktree with');
			if (!(await this.#d.workplace())?.project(req.project)) throw new Error(`The project ${req.project} is not isolated; isolate it first (project isolate ${req.project})`);
		} else if (req.provider.workspaces !== true) {
			throw new Error(`The chat provider "${req.provider.id}" cannot limit what a subchat writes; update its module`);
		}
		const all = this.#subs.get(parent) ?? [];
		const next = all.reduce((n, s) => Math.max(n, Number(s.name.slice(1)) || 0), 0) + 1;
		const mode = parent.opened.session.mode;
		const sub: Sub = {
			name: `s${next}`,
			title: [...req.title.replace(/\s+/g, ' ').trim()].slice(0, TITLE_MAX).join(''),
			parent,
			provider: req.provider,
			// A plan is not work: a subchat of a chat in plan mode asks before it changes anything.
			mode: mode !== 'plan' && req.provider.modes.includes(mode) ? mode : 'default',
			...(req.project !== undefined && {project: req.project}),
			write: [],
			status: 'queued',
			inbox: [req.task],
		};
		this.#subs.set(parent, [...all, sub]);
		this.#d.log.info('subchat asked for', {provider: req.provider.id, worktree: req.project !== undefined, live: live.length + 1});
		this.kick();
		return sub;
	}

	/** A message for a subchat: into its running turn when it can take one, else as its next turn. */
	send(sub: Sub, text: string): void {
		if (sub.status === 'failed' && sub.session === undefined) throw new Error(`${sub.name} never started; start a new one`);
		const session = sub.chat?.opened.session;
		if (sub.status === 'working' && session?.state === 'running' && session.steer && session.pendingPermissions.length === 0) {
			session.steer(text);
			return;
		}
		sub.inbox.push(text);
		if (sub.status !== 'working' && sub.status !== 'starting') sub.status = 'queued';
		this.kick();
	}

	async stop(sub: Sub): Promise<void> {
		sub.status = 'stopped';
		sub.inbox = [];
		const chat = sub.chat;
		if (!chat) return;
		sub.chat = undefined;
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
		if (sub.status === 'working') this.#finish(sub, 'failed', `Its chat closed: ${reason}`, 'failed');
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
		} else if (e.type === 'state' && e.state === 'running') {
			sub.status = 'working';
			sub.said = undefined;
		} else if (e.type === 'turn-end') {
			const text = chat.opened.scrub(sub.said ?? '');
			const error = e.error === undefined ? '' : chat.opened.scrub(e.error);
			this.#finish(sub, STATUS[e.outcome], [error, text].filter(t => t !== '').join('\n\n') || 'It said nothing.', 'idle');
		}
	}

	#finish(sub: Sub, status: string, text: string, next: SubStatus): void {
		sub.status = sub.inbox.length > 0 && next === 'idle' ? 'queued' : next;
		const place = sub.worktree ? `\n\nWorktree: ${sub.worktree}, branch ${sub.branch ?? 'as before'}` : '';
		sub.report = {status, text: clip(text, REPORT_CHARS) + place};
		sub.parent.followUps.add({kind: 'report', from: `subchat ${sub.name}`, title: sub.title, ...sub.report});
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
			.put({session: sub.session, provider: sub.provider.id, title: sub.title, write: sub.write, at: Date.now(), name: sub.name, ...(parent && {parent}), ...(sub.project && {project: sub.project}), ...(sub.worktree && {worktree: sub.worktree})})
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
				if (sub.status !== 'queued' || !this.#place(sub)) continue;
				sub.status = 'starting';
				void this.#run(sub);
			}
			this.#pumping = false;
			if (this.#again) this.kick();
		});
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
					{origin: 'assistant', fresh: sub.session === undefined, workspace: {write: sub.write}, ...(sub.session !== undefined && {resume: sub.session}), ...(sub.mode && {mode: sub.mode})},
					sub,
				);
				if (gone()) return void (await this.#d.end(chat, 'the subchat was stopped'));
				sub.chat = chat;
				// Some providers have the session at once and never tell of it again.
				this.#named(sub, chat.opened.session.sessionId);
				chat.opened.session.setTitle?.(sub.title);
			}
			const text = sub.inbox[0];
			if (text === undefined) {
				sub.status = 'idle';
				return;
			}
			sub.chat.opened.session.send(sub.briefed ? text : firstMessage(sub, text));
			sub.briefed = true;
			sub.inbox.shift();
			sub.status = 'working';
		} catch (err) {
			if (gone()) return;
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
		sub.write = worktreeWrites(place, name);
		sub.worktree = sub.write[0]!;
		sub.branch = name;
	}
}
