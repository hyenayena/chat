import type {ToolScope} from './contract/tool-scope.js';
import type {CallerContext} from './follow-ups.js';

/** The folder work is done in: a git worktree of an isolated project. */
export type WorkFolder = {project: string; dir: string; branch?: string; write: readonly string[]};

export type WorkReport = {
	/** `done`, `failed`, `stopped`, `timed out`, `usage limit`…: how the turn ended, not whether the work is good. */
	status: string;
	text: string;
	folder?: WorkFolder;
	/** Roughly what it took so far, counted the same way for every model. */
	tokens: number;
};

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
	/** It may give work itself. */
	nested?: boolean;
	/** Files of the shelf that go with the task. */
	files?: readonly string[];
	/** The role it works as, for the count of tokens. */
	role?: string;
	/** Each turn's end comes here and not into the chat. */
	onReport?: (report: WorkReport) => void;
};

/** One chat at work for another. */
export type WorkItem = {
	/** Stays the same for as long as the work is known; the asker's `self` is this id. */
	readonly id: string;
	readonly name: string;
	readonly tokens: number;
	readonly folder: WorkFolder | undefined;
	/** Its sign-in takes messages that no user wrote: reports, work sent back. False: ask the user first. */
	readonly followUps: boolean;
	send(text: string, files?: readonly string[]): void;
	stop(): Promise<void>;
};

/** The chat a command came from, as a place that gives work. */
export type WorkPlace = {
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
