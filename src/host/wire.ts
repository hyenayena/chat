import {MODE_CYCLE, type ChatMode, type PermissionDecision, type PermissionRequest} from '../contract/permission.js';
import type {PlanItem} from '../contract/plan.js';
import type {ChatEvent, ChatState, ContextInfo, RouteInfo} from '../contract/events.js';
import type {OpenRequest, Origin, ProviderCommand, TaskInfo} from '../contract/provider.js';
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
};

export type RpcOp = 'backgroundTasks' | 'stopTask' | 'mcpStatus' | 'reconnectMcp' | 'rewindFiles';
const RPC_OPS: readonly RpcOp[] = ['backgroundTasks', 'stopTask', 'mcpStatus', 'reconnectMcp', 'rewindFiles'];

export type HostOpenRequest = Omit<OpenRequest, 'profile'>;

export type ClientFrame =
	| {t: 'hello'; v: number}
	| {t: 'open'; provider: string; req: HostOpenRequest}
	| {t: 'send'; text: string; command?: boolean; context?: string; time?: string}
	| {t: 'steer'; text: string}
	| {t: 'interrupt'}
	| {t: 'mode'; mode: ChatMode}
	| {t: 'answer'; id: string; decision: PermissionDecision}
	| {t: 'reset'}
	| {t: 'queue'; lines: string[]}
	| {t: 'title'; title: string}
	| {t: 'end'}
	| {t: 'rpc'; id: string; op: RpcOp; arg?: string};

export type HostFrame =
	| {t: 'hello'; v: number}
	| {t: 'opened'; info: OpenedInfo; snap: Snapshot}
	| {t: 'refused'; message: string}
	| {t: 'event'; event: ChatEvent}
	| {t: 'snap'; snap: Snapshot}
	| {t: 'notice'; text: string}
	| {t: 'rpc'; id: string; ok: boolean; value?: unknown; error?: string}
	| {t: 'bye'; reason: string};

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
		admits: list(v['admits'] ?? [], 'admits', x => {
			if (!ORIGINS.includes(x as Origin)) throw new ContractError('admits');
			return x as Origin;
		}, 4),
	};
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
			return event ? {t: 'event', event} : undefined;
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
		default:
			return undefined;
	}
}

function readOpenRequest(v: unknown): HostOpenRequest {
	if (!isRec(v)) throw new ContractError('req');
	if (v['profile'] !== undefined) throw new ContractError('profile');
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
			return {t: 'send', text: str(v['text'], 'text'), ...(v['command'] === true && {command: true}), ...(context !== undefined && {context}), ...(time !== undefined && {time})};
		}
		case 'steer':
			return {t: 'steer', text: str(v['text'], 'text')};
		case 'interrupt':
		case 'reset':
		case 'end':
			return {t: v['t']};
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
