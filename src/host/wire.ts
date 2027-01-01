import {MODE_CYCLE, type ChatMode, type PermissionDecision, type PermissionRequest} from '../contract/permission.js';
import {readImages, type ChatImage} from '../contract/images.js';
import type {PlanItem} from '../contract/plan.js';
import type {ChatEvent, ChatState, ContextInfo, RouteInfo} from '../contract/events.js';
import type {CommandConfirmRequest, CommandInfo, CommandInfoSub, CommandRunResult, CommandRunStatus} from '../../../../src/api.js';
import type {OpenRequest, Origin, ProviderCommand, TaskInfo} from '../contract/provider.js';
import type {ShellSnapshot} from '../contract/shell.js';
import {TEAM_LINE, TEAM_NODES, TEAM_STATUS, type TeamNode, type TeamStatus, type TeamTree} from '../contract/team-tree.js';
import {checkProfile} from '../contract/profile.js';
import type {NewRecord} from '../profile-store.js';
import {CARRY_MAX, isCarry} from '../contract/carry.js';
import {SHELL_LIMITS, type ShellOutcome, type ShellRun} from '../contract/shell-context.js';
import {
	ContractError,
	readChatEvent,
	readContextInfo,
	readPermissionDecision,
	readPermissionRequest,
	readPlanItems,
	readProviderCommand,
	readRouteInfo,
	readTaskInfo,
	readBrief,
} from '../contract/validate.js';

/** Version of the chat host protocol: NDJSON frames between a window and the chat in yena's service. */
export const HOST_V = 1;
export const MAX_FRAME = 4 * 1024 * 1024;
export const MAX_TEXT = 1024 * 1024;
const MAX_LIST = 500;
const MAX_QUEUE = 16;

export const hostSocketPath = (uid: number): string => `/tmp/yena-serve-${uid}/chat.sock`;

export const ORIGINS: readonly Origin[] = ['user', 'assistant', 'unattended', 'module'];

export type Snapshot = {
	state: ChatState;
	sessionId?: string;
	model?: string;
	needsNewSession: boolean;
	mode: ChatMode;
	title?: string;
	route?: RouteInfo;
	context?: ContextInfo;
	plan: PlanItem[];
	tasks: TaskInfo[];
	pendingPermissions: PermissionRequest[];
	queued: string[];
	commands: ProviderCommand[];
	// The chat takes pictures (since chat 0.7.54).
	images?: true;
};

export type OpenedInfo = {
	providerId: string;
	projectDir: string;
	model?: string;
	account?: string;
	resume?: string;
	reattached?: {startedAt: number};
	// Origins whose messages this chat takes (`admitSend`), checked when it opened.
	admits: Origin[];
	// The live parts the host sends with `shell` and `pin` frames (chat 0.7.43).
	feeds?: {shell?: {hasTmp: boolean}; pin?: true};
	// The host's id of this chat and the number of its last event the window has (chat 0.7.52): a window that lost its
	// connection opens again with them (`chat`, `since`). `back`: it came back and gets the events it missed, then a
	// snapshot (`replay`), or more were missed than the host keeps (`gap`).
	chat?: string;
	seq?: number;
	back?: 'replay' | 'gap';
	// The service's clock when it answered: the times of its events (`at`) are told by it (chat 0.7.69).
	now?: number;
};

export const CHAT_ID = /^[0-9a-f]{16}$/;

export type RpcOp = 'backgroundTasks' | 'stopTask' | 'mcpStatus' | 'reconnectMcp' | 'rewindFiles' | 'history' | 'detail' | 'branch' | 'files' | 'lines' | 'file';
const RPC_OPS: readonly RpcOp[] = ['backgroundTasks', 'stopTask', 'mcpStatus', 'reconnectMcp', 'rewindFiles', 'history', 'detail', 'branch', 'files', 'lines', 'file'];
/** `history`: the last messages of the open chat (at most this many, each cut), for a window that joins it without its files. */
export const HISTORY_MAX = 100;
export const HISTORY_TEXT = 16 * 1024;

// A module profile (chat 0.7.45) is plain data, checked as chat checks a module's (`checkProfile`).
// `chat`, `since`: a window that lost its connection joins its chat again and gets the events after `since` (chat 0.7.52).
// `view`: a window that shows the chat; it gets the turn at work from its start and tells what it has shown (chat 0.7.69).
export type HostOpenRequest = OpenRequest & {chat?: string; since?: number; view?: boolean};

export type ClientFrame =
	| {t: 'hello'; v: number}
	// Which chats of the user are open and what they do, asked before one is opened (chat 0.7.73).
	| {t: 'chats'}
	| {t: 'open'; provider: string; req: HostOpenRequest}
	| {t: 'send'; text: string; command?: boolean; context?: string; time?: string; images?: ChatImage[]}
	| {t: 'steer'; text: string; images?: ChatImage[]}
	| {t: 'interrupt'}
	| {t: 'mode'; mode: ChatMode}
	| {t: 'answer'; id: string; decision: PermissionDecision}
	| {t: 'reset'}
	| {t: 'queue'; lines: string[]}
	| {t: 'title'; title: string}
	| {t: 'end'}
	// The window has shown the end of a turn: the number of that event (chat 0.7.69).
	| {t: 'seen'; seq: number}
	| {t: 'rpc'; id: string; op: RpcOp; arg?: string}
	// A provider's own call on its chat in the service (live settings): `ChatProvider.hostCall`.
	| {t: 'call'; id: string; op: string; arg?: unknown}
	// The window's console commands; the chat's console tools run them in this window while it shows the chat.
	| {t: 'bridge'; list: CommandInfo[]}
	| {t: 'ran'; id: string; result: CommandRunResult}
	| {t: 'ask'; id: string; cid: string; req: CommandConfirmRequest}
	// A `!` line of the window's chat, run in the chat's project folder in the service (chat 0.7.43).
	| {t: 'shell.run'; id: string; command: string}
	| {t: 'shell.stop'; id: string}
	// What the window's view showed of a module chat's agents, kept with its session in the service (chat 0.7.45).
	| {t: 'record'; record: NewRecord};

/** An open chat of the user as the chat menu needs it. */
export type OpenChat = {session: string; provider: string; title: string; at: number; pending: number; working: boolean};

export type HostFrame =
	| {t: 'hello'; v: number}
	| {t: 'opened'; info: OpenedInfo; snap: Snapshot}
	| {t: 'refused'; message: string}
	| {t: 'event'; event: ChatEvent; seq?: number; at?: number}
	| {t: 'snap'; snap: Snapshot}
	| {t: 'notice'; text: string}
	| {t: 'rpc'; id: string; ok: boolean; value?: unknown; error?: string}
	| {t: 'bye'; reason: string}
	| {t: 'run'; id: string; line: string; caller: string; timeoutMs?: number}
	| {t: 'abort'; id: string}
	| {t: 'answer'; id: string; cid: string; ok: boolean}
	| {t: 'shell'; snap: ShellSnapshot}
	| {t: 'pin'; name?: string}
	// The chats at work for the window's chat (chat 0.7.73).
	| {t: 'team'; tree: TeamTree}
	| {t: 'chats'; list: OpenChat[]}
	| {t: 'shell.out'; id: string; stream: 'stdout' | 'stderr'; text: string}
	| {t: 'shell.done'; id: string; run: ShellRun};

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

const str = (v: unknown, field: string, max = MAX_TEXT): string => {
	if (typeof v !== 'string' || v.length > max) throw new ContractError(field);
	return v;
};

const optStr = (v: unknown, field: string, max = MAX_TEXT): string | undefined => (v === undefined ? undefined : str(v, field, max));

const list = <T>(v: unknown, field: string, read: (x: unknown) => T, max = MAX_LIST): T[] => {
	if (!Array.isArray(v) || v.length > max) throw new ContractError(field);
	return v.map(read);
};

const pictures = (v: unknown): ChatImage[] | undefined => {
	try {
		return readImages(v);
	} catch {
		throw new ContractError('images');
	}
};

const mode = (v: unknown): ChatMode => {
	if (!MODE_CYCLE.includes(v as ChatMode)) throw new ContractError('mode');
	return v as ChatMode;
};

const STATES: readonly ChatState[] = ['idle', 'running', 'closed'];

export function readSnapshot(v: unknown): Snapshot {
	if (!isRec(v)) throw new ContractError('snap');
	if (!STATES.includes(v['state'] as ChatState)) throw new ContractError('state');
	const sessionId = optStr(v['sessionId'], 'sessionId', 200);
	const model = optStr(v['model'], 'model', 200);
	const title = optStr(v['title'], 'title', 2000);
	return {
		state: v['state'] as ChatState,
		...(sessionId !== undefined && {sessionId}),
		...(model !== undefined && {model}),
		needsNewSession: v['needsNewSession'] === true,
		mode: mode(v['mode']),
		...(title !== undefined && {title}),
		...(v['route'] !== undefined && {route: readRouteInfo(v['route'])}),
		...(isRec(v['context']) && {context: readContextInfo(v['context'])}),
		plan: v['plan'] === undefined ? [] : readPlanItems(v['plan']),
		tasks: v['tasks'] === undefined ? [] : list(v['tasks'], 'tasks', readTaskInfo, 100),
		pendingPermissions: list(v['pendingPermissions'] ?? [], 'pendingPermissions', readPermissionRequest, 64),
		queued: list(v['queued'] ?? [], 'queued', x => str(x, 'queued', 64 * 1024), MAX_QUEUE),
		commands: list(v['commands'] ?? [], 'commands', readProviderCommand),
		...(v['images'] === true && {images: true as const}),
	};
}

function readInfo(v: unknown): OpenedInfo {
	if (!isRec(v)) throw new ContractError('info');
	const model = optStr(v['model'], 'model', 200);
	const account = optStr(v['account'], 'account', 200);
	const resume = optStr(v['resume'], 'resume', 200);
	const r = v['reattached'];
	if (r !== undefined && !(isRec(r) && typeof r['startedAt'] === 'number' && Number.isFinite(r['startedAt']))) throw new ContractError('reattached');
	return {
		providerId: str(v['providerId'], 'providerId', 32),
		projectDir: str(v['projectDir'], 'projectDir', 4096),
		...(model !== undefined && {model}),
		...(account !== undefined && {account}),
		...(resume !== undefined && {resume}),
		...(r !== undefined && {reattached: {startedAt: (r as Rec)['startedAt'] as number}}),
		...(isRec(v['feeds']) && {feeds: readFeeds(v['feeds'])}),
		...(v['chat'] !== undefined && {chat: chatId(v['chat'])}),
		...(v['seq'] !== undefined && {seq: count(v['seq'], 'seq')}),
		...((v['back'] === 'replay' || v['back'] === 'gap') && {back: v['back']}),
		...(v['now'] !== undefined && {now: count(v['now'], 'now')}),
		admits: list(v['admits'] ?? [], 'admits', x => {
			if (!ORIGINS.includes(x as Origin)) throw new ContractError('admits');
			return x as Origin;
		}, 4),
	};
}

const chatId = (v: unknown): string => {
	if (typeof v !== 'string' || !CHAT_ID.test(v)) throw new ContractError('chat');
	return v;
};

const count = (v: unknown, field: string): number => {
	if (!Number.isSafeInteger(v) || (v as number) < 0) throw new ContractError(field);
	return v as number;
};

const RECORD_TEXT = 8 * 1024;

/** A module chat's record from a window: one of the shapes the profile store keeps (it checks them again). */
export function readNewRecord(v: unknown): NewRecord {
	if (!isRec(v)) throw new ContractError('record');
	const n = v['n'];
	if (!Number.isSafeInteger(n) || (n as number) < 0) throw new ContractError('n');
	switch (v['kind']) {
		case undefined:
		case 'line':
			return {n: n as number, kind: 'line', agent: str(v['agent'], 'agent', 32), text: str(v['text'], 'text', RECORD_TEXT)};
		case 'direction':
			return {n: n as number, kind: 'direction', text: str(v['text'], 'text', RECORD_TEXT)};
		case 'silence':
			return {n: n as number, kind: 'silence'};
		default:
			throw new ContractError('kind');
	}
}

export function readHostFrame(v: unknown): HostFrame | undefined {
	if (!isRec(v)) throw new ContractError('frame');
	switch (v['t']) {
		case 'hello':
			return {t: 'hello', v: Number(v['v'])};
		case 'opened':
			return {t: 'opened', info: readInfo(v['info']), snap: readSnapshot(v['snap'])};
		case 'refused':
			return {t: 'refused', message: str(v['message'], 'message', 2000)};
		case 'event': {
			const event = readChatEvent(v['event']);
			return event ? {t: 'event', event, ...(v['seq'] !== undefined && {seq: count(v['seq'], 'seq')}), ...(v['at'] !== undefined && {at: count(v['at'], 'at')})} : undefined;
		}
		case 'snap':
			return {t: 'snap', snap: readSnapshot(v['snap'])};
		case 'notice':
			return {t: 'notice', text: str(v['text'], 'text', 64 * 1024)};
		case 'rpc': {
			const error = optStr(v['error'], 'error', 2000);
			return {t: 'rpc', id: str(v['id'], 'id', 64), ok: v['ok'] === true, ...(v['value'] !== undefined && {value: v['value']}), ...(error !== undefined && {error})};
		}
		case 'bye':
			return {t: 'bye', reason: str(v['reason'], 'reason', 2000)};
		case 'run': {
			const timeoutMs = v['timeoutMs'];
			if (timeoutMs !== undefined && !(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0)) throw new ContractError('timeoutMs');
			return {t: 'run', id: str(v['id'], 'id', 64), line: str(v['line'], 'line', 64 * 1024), caller: str(v['caller'], 'caller', 64), ...(timeoutMs !== undefined && {timeoutMs: timeoutMs as number})};
		}
		case 'abort':
			return {t: 'abort', id: str(v['id'], 'id', 64)};
		case 'answer':
			return {t: 'answer', id: str(v['id'], 'id', 64), cid: str(v['cid'], 'cid', 64), ok: v['ok'] === true};
		case 'shell':
			return {t: 'shell', snap: readShellSnapshot(v['snap'])};
		case 'pin': {
			const name = optStr(v['name'], 'name', 200);
			return {t: 'pin', ...(name !== undefined && {name})};
		}
		case 'chats':
			return {
				t: 'chats',
				list: list(v['list'], 'list', (c): OpenChat => {
					if (!isRec(c)) throw new ContractError('chat');
					return {session: str(c['session'], 'session', 200), provider: str(c['provider'], 'provider', 200), title: str(c['title'], 'title', 2000), at: amount(c['at'], 'at'), pending: amount(c['pending'], 'pending'), working: c['working'] === true};
				}),
			};
		case 'team':
			return {t: 'team', tree: readTeamTree(v['tree'])};
		case 'shell.out':
			if (v['stream'] !== 'stdout' && v['stream'] !== 'stderr') throw new ContractError('stream');
			return {t: 'shell.out', id: str(v['id'], 'id', 64), stream: v['stream'], text: str(v['text'], 'text', SHELL_LIMITS.streamChars * 4)};
		case 'shell.done':
			return {t: 'shell.done', id: str(v['id'], 'id', 64), run: readShellRun(v['run'])};
		default:
			return undefined;
	}
}

const amount = (v: unknown, field: string): number => {
	if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new ContractError(field);
	return v;
};

export function readTeamTree(v: unknown): TeamTree {
	if (!isRec(v)) throw new ContractError('tree');
	const self = optStr(v['self'], 'self', 64);
	const main = optStr(v['main'], 'main', 200);
	const lead = v['lead'];
	const leadModel = isRec(lead) ? optStr(lead['model'], 'model', 200) : undefined;
	const nodes = list(v['nodes'], 'nodes', (n): TeamNode => {
		if (!isRec(n)) throw new ContractError('node');
		if (!TEAM_STATUS.includes(n['status'] as TeamStatus)) throw new ContractError('status');
		const out: TeamNode = {
			id: str(n['id'], 'id', 64),
			name: str(n['name'], 'name', 64),
			title: str(n['title'], 'title', TEAM_LINE),
			provider: str(n['provider'], 'provider', 200),
			status: n['status'] as TeamStatus,
			ms: amount(n['ms'], 'ms'),
			tokens: amount(n['tokens'], 'tokens'),
			agents: amount(n['agents'], 'agents'),
		};
		for (const key of ['parent', 'role', 'model', 'doing', 'context', 'session'] as const) {
			const s = optStr(n[key], key, TEAM_LINE);
			if (s !== undefined) out[key] = s;
		}
		const plan = readBrief(n['plan']);
		if (plan) out.plan = plan;
		for (const key of ['agentTokens', 'waits'] as const) if (n[key] !== undefined) out[key] = amount(n[key], key);
		return out;
	}, TEAM_NODES);
	return {...(self !== undefined && {self}), ...(main !== undefined && {main}), ...(isRec(lead) && {lead: {provider: str(lead['provider'], 'provider', 200), ...(leadModel !== undefined && {model: leadModel})}}), nodes};
}

function readFeeds(v: Rec): NonNullable<OpenedInfo['feeds']> {
	const shell = v['shell'];
	return {
		...(isRec(shell) && {shell: {hasTmp: shell['hasTmp'] === true}}),
		...(v['pin'] === true && {pin: true as const}),
	};
}

const SNAP_CALLS = 32;
const SNAP_LINES = 500;
const SNAP_LINE = 4000;

/** The live Bash panel's snapshot from the service: bounded in calls, lines and line length. */
export function readShellSnapshot(v: unknown): ShellSnapshot {
	if (!isRec(v)) throw new ContractError('snap');
	return {
		calls: list(v['calls'], 'calls', c => {
			if (!isRec(c)) throw new ContractError('call');
			const num = (x: unknown, field: string): number => {
				if (typeof x !== 'number' || !Number.isFinite(x) || x < 0) throw new ContractError(field);
				return x;
			};
			if (c['bound'] !== 'file' && c['bound'] !== 'task') throw new ContractError('bound');
			return {
				toolUseId: str(c['toolUseId'], 'toolUseId', 200),
				command: str(c['command'], 'command', 8192),
				startedAt: num(c['startedAt'], 'startedAt'),
				lines: list(c['lines'], 'lines', x => str(x, 'line', SNAP_LINE), SNAP_LINES),
				bytes: num(c['bytes'], 'bytes'),
				bound: c['bound'],
			};
		}, SNAP_CALLS),
	};
}

const OUTCOMES: readonly ShellOutcome[] = ['exited', 'stopped', 'timed-out', 'failed'];

export function readShellRun(v: unknown): ShellRun {
	if (!isRec(v)) throw new ContractError('run');
	if (!OUTCOMES.includes(v['outcome'] as ShellOutcome)) throw new ContractError('outcome');
	const exitCode = v['exitCode'];
	if (exitCode !== undefined && !Number.isSafeInteger(exitCode)) throw new ContractError('exitCode');
	const ms = v['ms'];
	if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) throw new ContractError('ms');
	const signal = optStr(v['signal'], 'signal', 32);
	const error = optStr(v['error'], 'error', 2000);
	const cap = SHELL_LIMITS.contextChars * 2;
	return {
		command: str(v['command'], 'command', SHELL_LIMITS.commandChars),
		stdout: str(v['stdout'], 'stdout', cap),
		stderr: str(v['stderr'], 'stderr', cap),
		outcome: v['outcome'] as ShellOutcome,
		...(exitCode !== undefined && {exitCode: exitCode as number}),
		...(signal !== undefined && {signal}),
		...(error !== undefined && {error}),
		truncated: v['truncated'] === true,
		ms,
	};
}

const POLICIES = ['safe', 'confirm', 'deny'] as const;
const policy = (v: unknown): CommandInfo['policy'] => {
	if (!POLICIES.includes(v as (typeof POLICIES)[number])) throw new ContractError('policy');
	return v as CommandInfo['policy'];
};

function readSub(v: unknown, depth: number): CommandInfoSub {
	if (!isRec(v) || depth > 4) throw new ContractError('subcommand');
	const subs = v['subcommands'];
	return {
		name: str(v['name'], 'name', 64),
		aliases: list(v['aliases'] ?? [], 'aliases', x => str(x, 'alias', 64), 16),
		usage: str(v['usage'] ?? '', 'usage', 1000),
		description: str(v['description'] ?? '', 'description', 2000),
		policy: policy(v['policy']),
		...(subs !== undefined && {subcommands: list(subs, 'subcommands', x => readSub(x, depth + 1), 200)}),
	};
}

export const readCommandList = (v: unknown): CommandInfo[] =>
	list(v, 'list', x => {
		if (!isRec(x)) throw new ContractError('command');
		const usage = optStr(x['usage'], 'usage', 1000);
		return {
			name: str(x['name'], 'name', 64),
			description: str(x['description'] ?? '', 'description', 2000),
			...(usage !== undefined && {usage}),
			policy: policy(x['policy']),
			subcommands: list(x['subcommands'] ?? [], 'subcommands', s => readSub(s, 1), 200),
		};
	}, 1000);

const RUN_STATUS: readonly CommandRunStatus[] = ['ok', 'error', 'invalid', 'unknown', 'denied', 'declined', 'off', 'busy', 'timeout', 'aborted'];

export function readRunResult(v: unknown): CommandRunResult {
	if (!isRec(v) || !RUN_STATUS.includes(v['status'] as CommandRunStatus)) throw new ContractError('result');
	const ms = v['ms'];
	const reason = optStr(v['reason'], 'reason', 2000);
	return {
		status: v['status'] as CommandRunStatus,
		output: str(v['output'], 'output'),
		truncated: v['truncated'] === true,
		ms: typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : 0,
		...(reason !== undefined && {reason}),
	};
}

function readConfirm(v: unknown): CommandConfirmRequest {
	if (!isRec(v)) throw new ContractError('req');
	const subcommand = optStr(v['subcommand'], 'subcommand', 64);
	const question = optStr(v['question'], 'question', 4000);
	return {
		line: str(v['line'], 'line', 64 * 1024),
		command: str(v['command'], 'command', 64),
		...(subcommand !== undefined && {subcommand}),
		caller: str(v['caller'], 'caller', 64),
		...(question !== undefined && {question}),
	};
}

const CALL_OP = /^[a-z][A-Za-z]{0,31}$/;

function readOpenRequest(v: unknown): HostOpenRequest {
	if (!isRec(v)) throw new ContractError('req');
	if (!ORIGINS.includes(v['origin'] as Origin)) throw new ContractError('origin');
	const req: HostOpenRequest = {origin: v['origin'] as Origin, fresh: v['fresh'] === true};
	if (v['attach'] !== undefined) req.attach = v['attach'] === true;
	if (v['fork'] !== undefined) req.fork = v['fork'] === true;
	if (v['keep'] !== undefined) req.keep = v['keep'] === true;
	if (v['mode'] !== undefined) req.mode = mode(v['mode']);
	for (const key of ['model', 'resume', 'resumeAt', 'historyUntil'] as const) {
		const s = optStr(v[key], key, 200);
		if (s !== undefined) req[key] = s;
	}
	const draft = optStr(v['draft'], 'draft', 64 * 1024);
	if (draft !== undefined) req.draft = draft;
	const carry = optStr(v['carry'], 'carry', CARRY_MAX);
	if (carry !== undefined) {
		if (!isCarry(carry)) throw new ContractError('carry');
		req.carry = carry;
	}
	if (v['chat'] !== undefined) req.chat = chatId(v['chat']);
	if (v['since'] !== undefined) req.since = count(v['since'], 'since');
	if (v['view'] === true) req.view = true;
	if (v['profile'] !== undefined) {
		try {
			req.profile = checkProfile(v['profile']);
		} catch {
			throw new ContractError('profile');
		}
	}
	return req;
}

export function readClientFrame(v: unknown): ClientFrame | undefined {
	if (!isRec(v)) throw new ContractError('frame');
	switch (v['t']) {
		case 'hello':
			return {t: 'hello', v: Number(v['v'])};
		case 'open':
			return {t: 'open', provider: str(v['provider'], 'provider', 32), req: readOpenRequest(v['req'])};
		case 'send': {
			const context = optStr(v['context'], 'context');
			const time = optStr(v['time'], 'time', 160);
			const images = pictures(v['images']);
			return {t: 'send', text: str(v['text'], 'text'), ...(v['command'] === true && {command: true}), ...(context !== undefined && {context}), ...(time !== undefined && {time}), ...(images && {images})};
		}
		case 'steer': {
			const images = pictures(v['images']);
			return {t: 'steer', text: str(v['text'], 'text'), ...(images && {images})};
		}
		case 'chats':
		case 'interrupt':
		case 'reset':
		case 'end':
			return {t: v['t']};
		case 'seen':
			return {t: 'seen', seq: count(v['seq'], 'seq')};
		case 'mode':
			return {t: 'mode', mode: mode(v['mode'])};
		case 'answer':
			return {t: 'answer', id: str(v['id'], 'id', 200), decision: readPermissionDecision(v['decision'])};
		case 'queue':
			return {t: 'queue', lines: list(v['lines'], 'lines', x => str(x, 'lines', 64 * 1024), MAX_QUEUE)};
		case 'title':
			return {t: 'title', title: str(v['title'], 'title', 2000)};
		case 'rpc': {
			if (!RPC_OPS.includes(v['op'] as RpcOp)) throw new ContractError('op');
			const arg = optStr(v['arg'], 'arg', 400);
			return {t: 'rpc', id: str(v['id'], 'id', 64), op: v['op'] as RpcOp, ...(arg !== undefined && {arg})};
		}
		case 'call': {
			const op = str(v['op'], 'op', 32);
			if (!CALL_OP.test(op)) throw new ContractError('op');
			if (v['arg'] !== undefined && JSON.stringify(v['arg']).length > 64 * 1024) throw new ContractError('arg');
			return {t: 'call', id: str(v['id'], 'id', 64), op, ...(v['arg'] !== undefined && {arg: v['arg']})};
		}
		case 'bridge':
			return {t: 'bridge', list: readCommandList(v['list'])};
		case 'ran':
			return {t: 'ran', id: str(v['id'], 'id', 64), result: readRunResult(v['result'])};
		case 'ask':
			return {t: 'ask', id: str(v['id'], 'id', 64), cid: str(v['cid'], 'cid', 64), req: readConfirm(v['req'])};
		case 'shell.run': {
			const command = str(v['command'], 'command', SHELL_LIMITS.commandChars);
			if (command.trim() === '') throw new ContractError('command');
			return {t: 'shell.run', id: str(v['id'], 'id', 64), command};
		}
		case 'shell.stop':
			return {t: 'shell.stop', id: str(v['id'], 'id', 64)};
		case 'record':
			return {t: 'record', record: readNewRecord(v['record'])};
		default:
			return undefined;
	}
}

export const encode = (frame: ClientFrame | HostFrame): string => `${JSON.stringify(frame)}\n`;

/** NDJSON lines from a socket; a line over the cap or one that is not JSON throws (the caller closes). */
export function createLineDecoder(max = MAX_FRAME): (chunk: Buffer) => unknown[] {
	let parts: Buffer[] = [];
	let size = 0;
	return chunk => {
		const out: unknown[] = [];
		let from = 0;
		for (;;) {
			const nl = chunk.indexOf(0x0a, from);
			if (nl < 0) break;
			const piece = chunk.subarray(from, nl);
			if (size + piece.length > max) throw new ContractError('frame size');
			const line = Buffer.concat([...parts, piece]).toString('utf8');
			parts = [];
			size = 0;
			from = nl + 1;
			if (line.trim() === '') continue;
			try {
				out.push(JSON.parse(line));
			} catch {
				throw new ContractError('json');
			}
		}
		const rest = chunk.subarray(from);
		if (rest.length > 0) {
			size += rest.length;
			if (size > max) throw new ContractError('frame size');
			parts.push(Buffer.from(rest));
		}
		return out;
	};
}

/** Every string of a value passed through the scrubber (the chat's redaction), for what leaves the service. */
export function scrubDeep<T>(value: T, scrub: (s: string) => string, depth = 0): T {
	if (typeof value === 'string') return scrub(value) as T;
	if (depth > 32 || typeof value !== 'object' || value === null) return value;
	if (Array.isArray(value)) return value.map(v => scrubDeep(v, scrub, depth + 1)) as T;
	const out: Rec = {};
	for (const [k, v] of Object.entries(value as Rec)) out[k] = scrubDeep(v, scrub, depth + 1);
	return out as T;
}
