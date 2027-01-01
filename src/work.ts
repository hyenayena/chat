import type {ToolScope} from './contract/tool-scope.js';
import type {Grants, Places} from './contract/workspace.js';
import type {CallerContext} from './follow-ups.js';

/** The folder work is done in: a git worktree of an isolated project. */
export type WorkFolder = {project: string; dir: string; branch?: string; write: readonly string[]};

/** Where the time of work went, in ms: at work, for the chats it gave work to, for an answer or a permission, for its turn. */
export type WorkTimes = {work: number; people: number; answer: number; queue: number};
/** What work took so far. `agentTokens`: the part of `tokens` that its provider's own agents took. */
export type WorkTook = {tokens: number; agentTokens: number; ms: WorkTimes};

export type WorkReport = {
	/** `done`, `failed`, `stopped`, `timed out`, `usage limit`…: how the turn ended, not whether the work is good. */
	status: string;
	text: string;
	folder?: WorkFolder;
	/** Roughly what it took so far, counted the same way for every model. */
	tokens: number;
	/** Chats it gave work to still work: a word in between, not its last one. Only for who asked for it (`WorkRequest.open`). */
	open?: boolean;
};

export const WORK_MARKS = ['asks', 'done', 'failed', 'accepted'] as const;
/** What a report means to who reads it: chat only knows how the turn ended. `accepted` is set by `WorkItem.accept`. */
export type WorkMark = (typeof WORK_MARKS)[number];

export type WorkRequest = {
	title: string;
	task: string;
	/** The id of the provider; any that can keep to a workspace. */
	provider: string;
	model?: string;
	tools?: ToolScope;
	/** A new worktree of this isolated project, or the folder of earlier work. */
	project?: string;
	folder?: WorkFolder;
	/** The branch a new worktree starts from; without it from what the project has now. */
	from?: string;
	/** It may give work itself. */
	nested?: boolean;
	/** Files of the shelf that go with the task. */
	files?: readonly string[];
	/** The role it works as, for the count of tokens. */
	role?: string;
	/** What the widget shows of the task; without it the start of the task. */
	context?: string;
	/** Agents of the provider's own that it may call, by name; without it none. */
	agents?: readonly string[];
	/** Its questions go to who gives the work: it cannot ask the user past them. Permissions stay the user's. */
	asksUp?: boolean;
	/** Reports of turns that end while its own work still goes on come too, with `open`. */
	open?: boolean;
	/** Each turn's end comes here and not into the chat. */
	onReport?: (report: WorkReport) => void;
	/**
	 * What it sees besides its own project, by name: projects or folders in them (`app`, `app/docs`), and folders of knowledge
	 * in the hub (`projects/app`). Everything else of these is closed to it.
	 */
} & Grants;

/** One chat at work for another. */
export type WorkItem = {
	/** Stays the same for as long as the work is known; the asker's `self` is this id. */
	readonly id: string;
	readonly name: string;
	readonly tokens: number;
	readonly took: WorkTook;
	readonly folder: WorkFolder | undefined;
	/** Its sign-in takes messages that no user wrote: reports, work sent back. False: ask the user first. */
	readonly followUps: boolean;
	send(text: string, files?: readonly string[]): void;
	/** Opens more to it, when it does not work; its next message finds it open. Gives back the folders that were closed before. */
	grant(more: Grants): Promise<string[]>;
	/** Tells the widget what its report means. */
	mark(mark: Exclude<WorkMark, 'accepted'>): void;
	/**
	 * The work is good: its chat closes and leaves the widget. Its session and its worktree stay, and a message (`send`)
	 * opens it again with all it knew.
	 */
	accept(): Promise<void>;
	stop(): Promise<void>;
};

/** The chat a command came from, as a place that gives work. */
export type WorkPlace = {
	/** The user's own chat the work is for in the end: the same for as long as it is open. */
	readonly chat: string;
	/** The id of the work the chat itself does; undefined for the user's own chat. */
	readonly self: string | undefined;
	/** The assistant asks, and not the user. */
	readonly assistant: boolean;
	/** The turn began with the user's words (or with the task, for a chat at work). */
	readonly asked: boolean;
	/** The provider and the mode of the chat. */
	readonly provider: string;
	/** The session of the user's own chat, once it has one. */
	readonly session: string | undefined;
	start(req: WorkRequest): Promise<WorkItem>;
	/** What can be opened to work given from here (`WorkRequest.read`, `know`), by name. */
	places(): Promise<Places>;
	/** Where its workspace lets a subchat write; undefined for the user's own chat, which the rules alone limit. */
	readonly write: readonly string[] | undefined;
	/** Shows a picture in the user's chat. */
	show(file: {name: string; path: string}): Promise<void>;
	/** Puts a report into the user's chat. */
	report(item: {from: string; title: string; status: string; text: string}): void;
	/** Called once when the user's own chat ends: the work given from it has ended too. */
	onClosed(cb: () => void): () => void;
};

type Source = (ctx: CallerContext) => WorkPlace;
let source: Source | undefined;

/** Set by the chat host, so only where one runs (yena's service). */
export function setWorkSource(next: Source | undefined): void {
	source = next;
}

/** The place to give work from: the chat whose assistant runs the command, or the user's current one. */
export function workFrom(ctx: CallerContext): WorkPlace {
	if (!source) throw new Error("Work is given from a chat in yena's service; none runs here");
	return source(ctx);
}
