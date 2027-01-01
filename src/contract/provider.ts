import type {CommandBridge} from '../../../../src/api.js';
import type {ChatController, ToolPatch} from './events.js';
import type {ChatMode} from './permission.js';
import type {ChatProfile} from './profile.js';
import type {TableEntry} from './table-log.js';
import type {TeamFeed} from './team-tree.js';
import type {ToolScope} from './tool-scope.js';
import type {ShellFeed} from './shell.js';
import type {ChatUsage} from './usage.js';
import type {Workspace} from './workspace.js';

// 'report' and 'event' are follow-ups (contract/follow-up.ts): sent into an open chat, never the origin of one.
export type Origin = 'user' | 'assistant' | 'report' | 'event' | 'unattended' | 'module';

// A value this code does not know (read at runtime) is not interactive: the check fails closed.
export const isInteractive = (o: Origin): boolean => o === 'user' || o === 'assistant';

export type ProviderCommand = {name: string; description?: string; argumentHint?: string};

export type TaskInfo = {
	id: string;
	status: 'running' | 'completed' | 'failed' | 'stopped';
	description: string;
	background: boolean;
	startedAt: number;
	summary?: string;
	taskType?: string;
	toolUseId?: string;
	subagentType?: string;
};

export type RewindResult = {canRewind: boolean; error?: string; filesChanged?: string[]; insertions?: number; deletions?: number};

export type McpServerStatus = {name: string; status: string; error?: string};

export type SessionSummary = {sessionId: string; title: string; modified: number; prompts: number};
export type HistoryMessage = {role: 'user' | 'assistant'; text: string};
export type PromptEntry = {uuid: string; parentUuid: string | null; text: string};

export type DetailFile = {kind: 'file'; name: string; input: unknown; patch?: ToolPatch; isError: boolean};
export type DetailText = {kind: 'text'; text: string};
export type DetailLine = string | DetailFile | DetailText;

export interface ChatSession extends ChatController {
	readonly commands?: readonly ProviderCommand[];
	readonly tasks?: readonly TaskInfo[];
	readonly usage?: ChatUsage;
	stopTask?(id: string): Promise<void>;
	mcpStatus?(): Promise<McpServerStatus[] | undefined>;
	reconnectMcp?(name: string): Promise<void>;
	rewindFiles?(userMessageId: string): Promise<RewindResult>;
	setTitle?(title: string): void;
	setKeep?(keep: boolean): void;
	end?(): void;
	// A chat in yena's service, driven from a window: the provider's own call on it there (`ChatProvider.hostCall`).
	providerCall?(op: string, arg?: unknown): Promise<unknown>;
}

/** What a window adds to a chat that lives in yena's service: the parts that are read where the user looks. */
/**
 * In yena's service: the live parts of the chat open there, read where it runs (the live Bash panel, the account pin);
 * the chat host sends them to every window that shows it (the yena app). `dispose` when the chat closes.
 */
export type HostFeeds = {
	shell?: {feed: ShellFeed; hasTmp: boolean};
	pin?: {current(): string | undefined; subscribe(cb: () => void): () => void};
	dispose(): void;
};

export type HostedExtras = {
	shell?: {feed: ShellFeed; hasTmp: boolean};
	pin?: {current(): string | undefined; subscribe(cb: () => void): () => void};
	dispose(): void;
};

export type OpenRequest = {
	origin: Origin;
	fresh: boolean;
	attach?: boolean;
	model?: string;
	resume?: string;
	fork?: boolean;
	resumeAt?: string;
	historyUntil?: string;
	draft?: string;
	mode?: ChatMode;
	keep?: boolean;
	profile?: ChatProfile;
	// Set by yena's service for a subchat (chat 0.7.58): it may write only here, and
	// with `read` (chat 0.7.75) it sees only those projects and that knowledge. A window cannot send it.
	workspace?: Workspace;
	// Set by yena's service too: the only tools this chat has. A window cannot send it.
	tools?: ToolScope;
	// Set by yena's service for a chat at work (chat 0.7.73): the agents of the provider's own it may call, by the names
	// of their files; none: it calls none. A window cannot send it.
	agents?: readonly string[];
	// Set by yena's service too: its questions go to who gave it the work, so the provider closes the tool that asks the
	// user. Permissions are still the user's.
	asksUp?: boolean;
	// Set by yena's service for a module chat opened again: what was said at its table (`createTableLog`). A window cannot send it.
	table?: readonly TableEntry[];
	// The chat before in short (`formatCarry`); the chat module sends it with the first message, a provider never sees it.
	carry?: string;
};

export type OpenEnv = {
	print: (text: string) => void;
	notice: (text: string) => void;
	wait: (check: () => Promise<{free: boolean; title?: string}>) => Promise<boolean>;
	commandBridge?: CommandBridge;
	/** A view shows the chat: a hosted one brings the turn at work from its start, and holds its events until `listening`. */
	view?: true;
};

export type OpenedChat = {
	session: ChatSession;
	scrub: (s: string) => string;
	reveal: (s: string) => string;
	projectDir: string;
	model?: string;
	account?: string;
	resume?: string;
	reattached?: {startedAt: number};
	// The chat lives in yena's service: closing the view leaves it open there.
	hosted?: boolean;
	detachedWhileRunning(): boolean;
	shell?: {feed: ShellFeed; hasTmp: boolean};
	pin?: {current(): string | undefined; subscribe(cb: () => void): () => void};
	// The chats at work for this one; only of a chat in yena's service.
	team?: TeamFeed;
	admitSend(origin: Origin): void;
	close(): void;
	flush(): Promise<void>;
};

export type RunningInfo = {
	kind: 'chat' | 'ask';
	where: 'local' | 'background';
	state?: 'running' | 'idle' | 'waiting-permission';
	title?: string;
	session8?: string;
	startedAt: number;
	pid: number;
	pending: number;
	queued: number;
	attached?: boolean;
};

export type RunningState = {sessions: RunningInfo[]; starting: boolean};

export type StopResult = {kind: 'chat' | 'ask'; via: 'socket' | 'signal'};

export type AskRequest = {origin: Origin; text: string; fresh: boolean};
export type AskEnv = {print: (text: string) => void; signal?: AbortSignal};

export type DescribeRow = {label: string; value: string};

export type LegacyChatPrefs = {permissionMode?: 'acceptEdits' | 'plan' | 'auto'; inputMode?: 'vim'; keepRunning?: boolean};

/**
 * What a model can do, so that work is given to one that can do it. `tools`: it acts (files, commands, yena's console,
 * agents); without them it only writes text. `images`: it takes pictures.
 */
export type Abilities = {tools: boolean; images: boolean};

export interface ChatProvider {
	/** Not said (a provider older than chat 0.7.64): ask the opened chat. */
	readonly abilities?: Abilities;
	/** It keeps `OpenRequest.workspace` (chat 0.7.58); subchats open only with a provider that does. */
	readonly workspaces?: true;
	/** It keeps `Workspace.read` too (chat 0.7.75): what was not opened to the chat is closed to its tools and its commands. */
	readonly closesReads?: true;
	readonly id: string;
	readonly label: string;
	readonly modes: readonly ChatMode[];
	readonly profiles?: true;
	redact(text: string): string;
	admit(origin: Origin): Promise<void>;
	open(req: OpenRequest, env: OpenEnv): Promise<OpenedChat | undefined>;
	/** A hint for the first frame, shown before `open` resolves; the opened chat's model replaces it. */
	openingModel?(req: OpenRequest): Promise<string | undefined>;
	lastSession(): Promise<string | undefined>;
	sessions(limit?: number): Promise<SessionSummary[]>;
	history(id: string, opts?: {limit?: number; until?: string}): Promise<HistoryMessage[]>;
	prompts(id: string): Promise<PromptEntry[]>;
	detail(id: string): Promise<DetailLine[]>;
	title(id: string): Promise<string | undefined>;
	rename(id: string, name: string): Promise<void>;
	projectDir(): string;
	running(): Promise<RunningState>;
	stop(id?: string): Promise<StopResult | undefined>;
	commandHints(): readonly ProviderCommand[];
	describe(session?: ChatSession): Promise<DescribeRow[]>;
	ask(req: AskRequest, env: AskEnv): Promise<void>;
	/** The chat in short, for a new one to go on from (`carryRequest`, asked of a small model without tools); undefined when it holds nothing. */
	summarize?(id: string, opts: {origin: Origin; signal?: AbortSignal}): Promise<string | undefined>;
	validModel(model: string): boolean;
	// In yena's service: a call a window sends for the chat open here (live settings); throws on an unknown op.
	// `session`: the chat it is for (the service holds several, chat 0.7.52).
	hostCall?(op: string, arg: unknown, session?: ChatSession): Promise<unknown>;
	// In a window: the parts of a hosted chat read where the user looks (live shell, account pin); `dispose` on close.
	hostedExtras?(session: ChatSession): HostedExtras | undefined;
	// In yena's service: the live parts of its open chat the chat host sends to the windows.
	hostFeeds?(session: ChatSession): HostFeeds | undefined;
	legacyPrefs?(): Promise<LegacyChatPrefs>;
	clearLegacyPrefs?(): Promise<void>;
}
