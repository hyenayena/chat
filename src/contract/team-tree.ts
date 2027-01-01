import type {PlanBrief} from './plan.js';

/** What the chats at work for a chat of the user do now, for the widget over the conversation. */

export const TEAM_STATUS = ['queued', 'working', 'waiting', 'asks', 'done', 'failed', 'stopped'] as const;
/** `waiting`: for the chats it gave work to. `asks`: for an answer or a permission. */
export type TeamStatus = (typeof TEAM_STATUS)[number];

export type TeamNode = {
	/** The same for as long as the work is known. */
	id: string;
	/** As the console names it: s1.2. */
	name: string;
	/** Who gave it the work; none: the chat of the user. */
	parent?: string;
	title: string;
	role?: string;
	provider: string;
	model?: string;
	status: TeamStatus;
	/** The last thing it did or said, one line. */
	doing?: string;
	/** What it was given: the start of its task. */
	context?: string;
	/** How long it works, or worked. Not a time of day: a window may run on another computer. */
	ms: number;
	/** With those of its agents. */
	tokens: number;
	/** Agents of its own that it called. */
	agents: number;
	/** What those agents took of `tokens`. */
	agentTokens?: number;
	/** How long it waits now for an answer, or for its turn. */
	waits?: number;
	session?: string;
	/** The plan it keeps: how far it is, its step now and the next one. */
	plan?: PlanBrief;
};

export type TeamTree = {
	/** The chat of the window is this node; none: it is the chat of the user. */
	self?: string;
	/** The session of the chat of the user, to go back to. */
	main?: string;
	/** The model of the chat of the user. */
	lead?: {provider: string; model?: string};
	nodes: readonly TeamNode[];
};

/** The feed a window reads the tree from. */
export type TeamFeed = {current(): TeamTree; subscribe(cb: () => void): () => void};

export const NO_TEAM: TeamTree = {nodes: []};
export const TEAM_NODES = 200;
export const TEAM_LINE = 300;

export const isWorking = (n: TeamNode): boolean => n.status === 'working' || n.status === 'waiting' || n.status === 'asks';
