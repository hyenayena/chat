import {readBrief} from '../contract/validate.js';
import {readFileSync, unlinkSync} from 'node:fs';
import path from 'node:path';
import type {Logger} from '../../../../src/api.js';
import {FOLLOW_UP_KINDS, FOLLOW_UP_LIMITS, type FollowUp} from '../contract/follow-up.js';
import type {ChatMode, PermissionRequest} from '../contract/permission.js';
import {MODE_CYCLE} from '../contract/permission.js';
import {checkProfile, type ChatProfile} from '../contract/profile.js';
import type {ChatProvider, ChatSession, OpenedChat, OpenRequest, Origin} from '../contract/provider.js';
import {isToolName} from '../contract/tool-scope.js';
import {writeFileAtomicSync} from '../deps/host.js';
import {errClass} from '../log.js';
import type {Held} from './held.js';
import {WORK_MARKS, type WorkMark, type WorkTimes} from '../work.js';
import {CHAT_ID, ORIGINS} from './wire.js';
import {isTimes} from './subchat-store.js';
import {noTimes, type SubStatus, TASK_MAX} from './subchats.js';

/**
 * Chats come back after their module, or all of yena, was loaded again: what is open is kept here (in memory while the
 * host lives, else in a file), the sessions are opened again under the same ids, and the assistant is told.
 */

/** The host tells it on its bus when `mod reload` (or an install, update or removal) is done. */
export const MODULES_RELOADED_TOPIC = 'yena.modules-reloaded';

export const OPEN_CHATS_FILE = 'open-chats.json';
/** Chats left by a yena that ended longer ago are not opened: nobody waits for them. */
export const COMEBACK_MAX_AGE_MS = 30 * 60_000;
const FUTURE_SKEW_MS = 60_000;
const FILE_MAX = 16 * 1024 * 1024;

/** A turn that goes on by itself and is cut off again this soon counts; past QUICK_MAX in a row it waits for the user. */
export const QUICK_MS = 30_000;
export const QUICK_MAX = 5;

/** What was loaded again; `restart`: all of yena. */
export type ComebackNews = {restart?: true; loaded: string[]; failed: {name: string; reason: string}[]};

export type SubState = {
	id: string;
	name: string;
	title: string;
	provider: string;
	status: SubStatus;
	write: string[];
	read?: string[];
	inbox: {text: string; files?: string[]}[];
	tokens: number;
	context: number;
	model?: string;
	tools?: string[];
	nested?: true;
	mode?: ChatMode;
	project?: string;
	worktree?: string;
	branch?: string;
	place?: string[];
	// The id of the chat it runs in, and its session.
	chat?: string;
	session?: string;
	role?: string;
	report?: {status: string; text: string};
	briefed?: true;
	asksUp?: true;
	agents?: string[];
	open?: true;
	// The subchat that gave it the work.
	up?: string;
	mark?: WorkMark;
	given?: string;
	doing?: string;
	called: number;
	worked: number;
	agentTokens: number;
	times: WorkTimes;
};

export type ChatState = {
	id: string;
	provider: string;
	origin: Origin;
	mode: ChatMode;
	running: boolean;
	used: boolean;
	// The number of its last event: the numbers go on from it, so its windows join it as after a lost connection.
	seq: number;
	startedAt: number;
	lastActive: number;
	// Somebody shows it, uses it, or has not seen its last answer.
	wanted: boolean;
	unseen: boolean;
	current: boolean;
	// Questions that were open, in words.
	asked: string[];
	waiting: FollowUp[];
	// Notes that only go with the user's next message.
	quiet: FollowUp[];
	quick: number;
	backAt: number;
	session?: string;
	title?: string;
	model?: string;
	write?: string[];
	read?: string[];
	tools?: string[];
	agents?: string[];
	asksUp?: true;
	profile?: ChatProfile;
	subs: SubState[];
};

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v !== '' && v.length <= max;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const SESSION = /^[A-Za-z0-9._-]{1,200}$/;
const PROVIDER = /^[a-z][a-z0-9-]{0,31}$/;
const STATUSES: readonly SubStatus[] = ['queued', 'starting', 'working', 'waiting', 'idle', 'failed', 'stopped'];

const isMode = (v: unknown): v is ChatMode => (MODE_CYCLE as readonly unknown[]).includes(v);
const isSession = (v: unknown): v is string => typeof v === 'string' && SESSION.test(v);
// A list this code cannot read gives no rights and no tools.
const folders = (v: unknown): string[] => (Array.isArray(v) && v.every(w => isStr(w, 4096) && path.isAbsolute(w)) ? (v as string[]) : []);
const tools = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isToolName) : []);
const strings = (v: unknown, max: number, count: number): string[] => (Array.isArray(v) ? v.filter((s): s is string => isStr(s, max)).slice(0, count) : []);

function readSub(v: unknown): SubState | undefined {
	if (!isRec(v) || !isStr(v['id'], 32) || !isStr(v['name'], 40) || typeof v['title'] !== 'string' || typeof v['provider'] !== 'string' || !PROVIDER.test(v['provider'])) return undefined;
	const status = v['status'] as SubStatus;
	if (!STATUSES.includes(status)) return undefined;
	const report = v['report'];
	return {
		id: v['id'],
		name: v['name'],
		title: v['title'].slice(0, 200),
		provider: v['provider'],
		status,
		write: folders(v['write']),
		...(v['read'] !== undefined && {read: folders(v['read'])}),
		inbox: (Array.isArray(v['inbox']) ? v['inbox'] : []).flatMap(m => (isRec(m) && isStr(m['text'], TASK_MAX * 2) ? [{text: m['text'], ...(m['files'] !== undefined && {files: strings(m['files'], 200, 50)})}] : [])).slice(0, 100),
		tokens: isNum(v['tokens']) ? v['tokens'] : 0,
		context: isNum(v['context']) ? v['context'] : 0,
		...(isStr(v['model'], 200) && {model: v['model']}),
		...(v['tools'] !== undefined && {tools: tools(v['tools'])}),
		...(v['nested'] === true && {nested: true as const}),
		...(isMode(v['mode']) && {mode: v['mode']}),
		...(isStr(v['project'], 64) && {project: v['project']}),
		...(isStr(v['worktree'], 4096) && {worktree: v['worktree']}),
		...(isStr(v['branch'], 200) && {branch: v['branch']}),
		...(v['place'] !== undefined && {place: folders(v['place'])}),
		...(typeof v['chat'] === 'string' && CHAT_ID.test(v['chat']) && {chat: v['chat']}),
		...(isSession(v['session']) && {session: v['session']}),
		...(isStr(v['role'], 64) && {role: v['role']}),
		...(isRec(report) && typeof report['status'] === 'string' && typeof report['text'] === 'string' && {report: {status: report['status'].slice(0, 40), text: report['text'].slice(0, 16_000)}}),
		...(v['briefed'] === true && {briefed: true as const}),
		...(v['asksUp'] === true && {asksUp: true as const}),
		...(v['agents'] !== undefined && {agents: strings(v['agents'], 64, 100)}),
		...(v['open'] === true && {open: true as const}),
		...(isStr(v['up'], 32) && {up: v['up']}),
		...((WORK_MARKS as readonly unknown[]).includes(v['mark']) && {mark: v['mark'] as WorkMark}),
		...(isStr(v['given'], 2000) && {given: v['given']}),
		...(isStr(v['doing'], 2000) && {doing: v['doing']}),
		...(readBrief(v['plan']) && {plan: readBrief(v['plan'])!}),
		called: isNum(v['called']) ? v['called'] : 0,
		worked: isNum(v['worked']) ? v['worked'] : 0,
		agentTokens: isNum(v['agentTokens']) ? v['agentTokens'] : 0,
		times: isTimes(v['times']) ? v['times'] : noTimes(),
	};
}

function readFollowUpItem(v: unknown): FollowUp[] {
	if (!isRec(v) || !(FOLLOW_UP_KINDS as readonly unknown[]).includes(v['kind'])) return [];
	const {from, title, status, text} = v;
	if (typeof from !== 'string' || typeof title !== 'string' || typeof status !== 'string' || typeof text !== 'string') return [];
	const max = FOLLOW_UP_LIMITS;
	return [{kind: v['kind'] as FollowUp['kind'], from: from.slice(0, max.from), title: title.slice(0, max.title), status: status.slice(0, max.status), text: text.slice(0, max.text)}];
}

function readChat(v: unknown): ChatState | undefined {
	if (!isRec(v) || typeof v['id'] !== 'string' || !CHAT_ID.test(v['id']) || typeof v['provider'] !== 'string' || !PROVIDER.test(v['provider'])) return undefined;
	if (!(ORIGINS as readonly unknown[]).includes(v['origin'])) return undefined;
	let profile: ChatProfile | undefined;
	if (v['profile'] !== undefined) {
		try {
			profile = checkProfile(v['profile']);
		} catch {
			// quiet: without its agents and limits a module chat is not opened at all
			return undefined;
		}
	}
	const num = (k: string): number => (isNum(v[k]) ? (v[k] as number) : 0);
	return {
		id: v['id'],
		provider: v['provider'],
		origin: v['origin'] as Origin,
		mode: isMode(v['mode']) ? v['mode'] : 'default',
		running: v['running'] === true,
		used: v['used'] === true,
		seq: Math.floor(num('seq')),
		startedAt: num('startedAt'),
		lastActive: num('lastActive'),
		wanted: v['wanted'] === true,
		unseen: v['unseen'] === true,
		current: v['current'] === true,
		asked: strings(v['asked'], 2000, 64),
		waiting: (Array.isArray(v['waiting']) ? v['waiting'] : []).flatMap(readFollowUpItem).slice(0, 20),
		quiet: (Array.isArray(v['quiet']) ? v['quiet'] : []).flatMap(readFollowUpItem).slice(0, 20),
		quick: num('quick'),
		backAt: num('backAt'),
		subs: (Array.isArray(v['subs']) ? v['subs'] : []).flatMap(s => readSub(s) ?? []),
		...(isSession(v['session']) && {session: v['session']}),
		...(isStr(v['title'], 1000) && {title: v['title']}),
		...(isStr(v['model'], 200) && {model: v['model']}),
		...(v['write'] !== undefined && {write: folders(v['write'])}),
		...(v['read'] !== undefined && {read: folders(v['read'])}),
		...(v['tools'] !== undefined && {tools: tools(v['tools'])}),
		...(v['agents'] !== undefined && {agents: strings(v['agents'], 64, 100)}),
		...(v['asksUp'] === true && {asksUp: true as const}),
		...(profile && {profile}),
	};
}

export type OpenChats = {
	/** `reload`: the chat module is loaded again in this process, and the host tells when it is done. */
	save(chats: readonly ChatState[], why: 'reload' | 'open'): void;
	/** What the host before this one left; the file is gone after it, so a chat that breaks yena is not opened for ever. */
	take(): {chats: ChatState[]; why: 'reload' | 'open'} | undefined;
};

export function createOpenChats(dataDir: string, log: Logger, now: () => number = Date.now): OpenChats {
	const file = path.join(dataDir, OPEN_CHATS_FILE);
	const remove = (): void => {
		try {
			unlinkSync(file);
		} catch (err) {
			if ((err as {code?: unknown}).code !== 'ENOENT') log.warn('open chats file not removed', {err: errClass(err)});
		}
	};
	return {
		save: (chats, why) => {
			if (chats.length === 0) return remove();
			try {
				writeFileAtomicSync(file, `${JSON.stringify({v: 1, at: now(), why, chats})}\n`);
			} catch (err) {
				log.warn('open chats not kept', {err: errClass(err)});
			}
		},
		take: () => {
			let raw: unknown;
			try {
				const text = readFileSync(file, 'utf8');
				raw = text.length > FILE_MAX ? undefined : JSON.parse(text);
			} catch (err) {
				if ((err as {code?: unknown}).code === 'ENOENT') return undefined;
				log.warn('open chats not read', {err: errClass(err)});
			}
			remove();
			if (!isRec(raw) || raw['v'] !== 1 || !isNum(raw['at']) || !Array.isArray(raw['chats'])) return undefined;
			const age = now() - raw['at'];
			if (age > COMEBACK_MAX_AGE_MS || age < -FUTURE_SKEW_MS) return undefined;
			return {chats: raw['chats'].flatMap(c => readChat(c) ?? []), why: raw['why'] === 'reload' ? 'reload' : 'open'};
		},
	};
}

/** A question that was open, in words the assistant knows it by. */
export function askedWords(r: PermissionRequest): string {
	const words = r.kind === 'question' ? `a question: ${r.questions.map(q => q.question).join(' / ')}` : `a permission for ${r.kind === 'tool' ? r.toolName : 'the plan'}`;
	return words.replace(/\s+/g, ' ').slice(0, 500);
}

const COMING = 'yena loads the module of this chat again; try again in a moment';

/** Stands for the session while it is away: it looks as it was left, and takes nothing. */
export function awaySession(was: {state: 'idle' | 'running'; mode: ChatMode; session?: string; model?: string; title?: string}): ChatSession {
	const no = (): never => {
		throw new Error(COMING);
	};
	return {
		state: was.state,
		sessionId: was.session,
		model: was.model,
		title: was.title,
		mode: was.mode,
		needsNewSession: false,
		pendingPermissions: [],
		subscribe: () => () => undefined,
		send: no,
		interrupt: () => Promise.reject(new Error(COMING)),
		setMode: no,
		answerPermission: () => false,
		reset: no,
		close: () => undefined,
	} as ChatSession;
}

export function awayChat(session: ChatSession, as: Pick<OpenedChat, 'scrub' | 'reveal' | 'projectDir' | 'admitSend'> & Pick<Partial<OpenedChat>, 'account'>): OpenedChat {
	return {
		session,
		scrub: as.scrub,
		reveal: as.reveal,
		projectDir: as.projectDir,
		admitSend: as.admitSend,
		...(as.account !== undefined && {account: as.account}),
		...(session.model !== undefined && {model: session.model}),
		...(session.sessionId !== undefined && {resume: session.sessionId}),
		detachedWhileRunning: () => false,
		close: () => undefined,
		flush: () => Promise.resolve(),
	};
}

/** Stands for a provider whose module has not loaded (yet). */
export const absentProvider = (id: string): ChatProvider => ({id, label: id, modes: ['default'], redact: (t: string) => t}) as unknown as ChatProvider;

/** What opens the same chat again; the mode and the session are read when it is needed. */
export type Reopen = Pick<OpenRequest, 'model' | 'workspace' | 'tools' | 'agents' | 'asksUp' | 'profile'>;

export const reopenOf = ({model, workspace, tools: scope, agents, asksUp, profile}: OpenRequest): Reopen => ({
	...(model !== undefined && {model}),
	...(workspace && {workspace}),
	...(scope && {tools: scope}),
	...(agents && {agents}),
	...(asksUp && {asksUp}),
	...(profile && {profile}),
});

/** A chat whose session is away while its module is loaded again. */
export type Away = {
	running: boolean;
	asked: string[];
	/** The old session has ended and let go of what it held. */
	ended: Promise<void>;
	/** What its windows sent meanwhile. */
	frames: (() => void)[];
};

/** The session to open again. One nobody wrote in is not kept by its model, and a cleared chat has none: a new one takes its place. */
export const sessionOf = (held: Held): string | undefined => (held.used ? held.opened.session.sessionId : undefined);

export function stateOf(held: Held, o: {current: boolean; unseen: boolean; busy: boolean; subs: SubState[]}): ChatState {
	const {session: s, scrub} = held.opened;
	const {away, reopen} = held;
	const running = away ? away.running : s.state === 'running';
	const {quiet, waiting: all} = held.followUps;
	const waiting = all.filter(f => !quiet.includes(f));
	const clean = (f: FollowUp): FollowUp => ({...f, title: scrub(f.title), text: scrub(f.text)});
	const session = sessionOf(held);
	return {
		id: held.id,
		provider: held.provider.id,
		origin: held.origin,
		mode: s.mode,
		running,
		used: held.used,
		seq: held.log.seq,
		startedAt: held.startedAt,
		lastActive: held.lastActive,
		wanted: running || o.current || o.unseen || o.busy || held.clients.size > 0 || waiting.length > 0,
		unseen: o.unseen,
		current: o.current,
		asked: away ? away.asked : s.pendingPermissions.map(r => scrub(askedWords(r))),
		waiting: waiting.map(clean),
		quiet: quiet.map(clean),
		quick: held.quick ?? 0,
		backAt: held.backAt ?? 0,
		subs: o.subs,
		...(session !== undefined && {session}),
		...(s.title !== undefined && {title: scrub(s.title).slice(0, 1000)}),
		...(reopen.model !== undefined && {model: reopen.model}),
		...(reopen.workspace && {write: [...reopen.workspace.write], ...(reopen.workspace.read && {read: [...reopen.workspace.read]})}),
		...(reopen.tools && {tools: [...reopen.tools]}),
		...(reopen.agents && {agents: [...reopen.agents]}),
		...(reopen.asksUp && {asksUp: true as const}),
		...(reopen.profile && {profile: reopen.profile}),
	};
}

const oneLine = (s: string, max: number): string => s.replace(/\s+/g, ' ').trim().slice(0, max);

/** What the assistant is told when its chat is back. */
export function comebackNote(news: ComebackNews, was: {running: boolean; asked: readonly string[]}): FollowUp {
	const failed = news.failed.map(f => `${f.name} did not load: ${oneLine(f.reason, 500)}`);
	const names = news.loaded.join(', ');
	const what = news.restart ? 'All of yena was started again, with every module as it is on the disk now.' : names === '' ? 'The module of this chat was loaded again.' : `yena loaded these modules again from their files: ${names}.`;
	const lines = [what, ...failed.map(f => `${f}.`), 'This is the same conversation. The console commands and tools may have changed.'];
	if (was.running) {
		lines.push(
			"Your turn was cut off by it: the tool or command that was running gave no result, and this chat's background commands and agents ended. If you asked for the reload yourself, this is its result; do not ask for it again for the same change.",
			'What the user asked for before still stands: check what is done, then go on from where you stopped.',
		);
	}
	if (was.asked.length > 0) lines.push(`These waited for the user and are gone; ask again if you still need the answer:\n${was.asked.map(a => `- ${a}`).join('\n')}`);
	return {
		kind: 'event',
		from: 'yena',
		status: news.restart ? 'restarted' : 'reloaded',
		title: news.restart ? 'all of yena' : oneLine(names === '' ? 'the module of this chat' : names, FOLLOW_UP_LIMITS.title),
		text: lines.join('\n'),
	};
}

/** The host's word about a reload; anything else on the topic is a reload that names nothing. */
export function readReloaded(v: unknown): ComebackNews {
	const r = isRec(v) ? v : {};
	return {
		loaded: strings(r['loaded'], 100, 100),
		failed: (Array.isArray(r['failed']) ? r['failed'] : []).flatMap(f => (isRec(f) && isStr(f['name'], 64) && typeof f['reason'] === 'string' ? [{name: f['name'], reason: f['reason'].slice(0, 2000)}] : [])),
	};
}
