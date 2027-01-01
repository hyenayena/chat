import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {isToolName} from '../contract/tool-scope.js';
import {WORK_MARKS, type WorkMark, type WorkTimes} from '../work.js';
import {writeFileAtomic} from '../deps/host.js';

/** What stays of a subchat after its chat closed: whose it was, and what it may write when it is opened again. */
export type SubRecord = {
	session: string;
	provider: string;
	// The main chat's session, and the subchat's name in it; a fork of a subchat keeps only the rights.
	parent?: string;
	name?: string;
	title: string;
	project?: string;
	worktree?: string;
	write: string[];
	// The projects and the knowledge it sees; none said (before chat 0.7.75): all.
	read?: string[];
	// The only tools it has; none said: all.
	tools?: string[];
	model?: string;
	// The provider's own agents it may call; none said: none.
	agents?: string[];
	// For the widget: how its work went.
	role?: string;
	given?: string;
	mark?: WorkMark;
	ended?: 'idle' | 'failed';
	tokens?: number;
	ms?: number;
	called?: number;
	agentTokens?: number;
	times?: WorkTimes;
	at: number;
};

const FILE = 'subchats.json';
const MAX = 1000;
const ID = /^[A-Za-z0-9._-]{1,200}$/;

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
export const isTimes = (v: unknown): v is WorkTimes => {
	const t = v as Partial<WorkTimes> | null | undefined;
	return typeof t === 'object' && t !== null && [t.work, t.people, t.answer, t.queue].every(isCount);
};
const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v !== '' && v.length <= max;

function parse(v: unknown): SubRecord | undefined {
	const r = v as Partial<SubRecord> | null;
	if (typeof r !== 'object' || r === null) return undefined;
	if (!isStr(r.session, 200) || !ID.test(r.session) || !isStr(r.provider, 32) || typeof r.title !== 'string' || typeof r.at !== 'number') return undefined;
	// A list this code cannot read gives no rights.
	const folders = (v: unknown): string[] => (Array.isArray(v) && v.every(w => isStr(w, 4096) && path.isAbsolute(w)) ? (v as string[]) : []);
	const write = folders(r.write);
	return {
		session: r.session,
		provider: r.provider,
		title: r.title.slice(0, 200),
		write,
		...(r.read !== undefined && {read: folders(r.read)}),
		at: r.at,
		...(isStr(r.parent, 200) && {parent: r.parent}),
		...(isStr(r.name, 20) && {name: r.name}),
		...(isStr(r.project, 64) && {project: r.project}),
		...(isStr(r.worktree, 4096) && {worktree: r.worktree}),
		// A list this code cannot read gives no tools.
		...(r.tools !== undefined && {tools: Array.isArray(r.tools) ? r.tools.filter(isToolName) : []}),
		...(isStr(r.model, 200) && {model: r.model}),
		...(Array.isArray(r.agents) && {agents: r.agents.filter(a => isStr(a, 64))}),
		...(isStr(r.role, 64) && {role: r.role}),
		...(isStr(r.given, 1000) && {given: r.given}),
		...(WORK_MARKS.includes(r.mark as WorkMark) && {mark: r.mark!}),
		...((r.ended === 'idle' || r.ended === 'failed') && {ended: r.ended}),
		...(isCount(r.tokens) && {tokens: r.tokens}),
		...(isCount(r.ms) && {ms: r.ms}),
		...(isCount(r.called) && {called: r.called}),
		...(isCount(r.agentTokens) && {agentTokens: r.agentTokens}),
		...(isTimes(r.times) && {times: {work: r.times.work, people: r.times.people, answer: r.times.answer, queue: r.times.queue}}),
	};
}

export type SubStore = {
	get(session: string): Promise<SubRecord | undefined>;
	ofParent(session: string): Promise<SubRecord[]>;
	/** Those of the chat and theirs, on every level. */
	under(session: string): Promise<SubRecord[]>;
	/** The sessions of every subchat, for lists of the user's own chats. */
	sessions(): Promise<ReadonlySet<string>>;
	put(record: SubRecord): Promise<void>;
	/** After what is being written. */
	settled(): Promise<void>;
};

export function createSubStore(dataDir: string): SubStore {
	const file = path.join(dataDir, FILE);
	let busy: Promise<unknown> = Promise.resolve();
	const serial = <T>(fn: () => Promise<T>): Promise<T> => {
		const run = busy.then(fn, fn);
		// quiet: only the order matters here; the caller gets the failure
		busy = run.catch(() => undefined);
		return run;
	};
	const read = async (): Promise<SubRecord[]> => {
		let text: string;
		try {
			text = await readFile(file, 'utf8');
		} catch (err) {
			if ((err as {code?: unknown}).code === 'ENOENT') return [];
			throw err;
		}
		const raw = JSON.parse(text) as {v?: unknown; subchats?: unknown};
		if (raw?.v !== 1 || !Array.isArray(raw.subchats)) throw new Error(`${FILE} is damaged; move it away to go on`);
		return raw.subchats.flatMap(r => parse(r) ?? []);
	};
	return {
		get: session => serial(async () => (await read()).find(r => r.session === session)),
		ofParent: session => serial(async () => (await read()).filter(r => r.parent === session)),
		under: session =>
			serial(async () => {
				const all = await read();
				const seen = new Set([session]);
				const from = (s: string): SubRecord[] => all.filter(r => r.parent === s && !seen.has(r.session)).flatMap(r => (seen.add(r.session), [r, ...from(r.session)]));
				return from(session);
			}),
		sessions: () => serial(async () => new Set((await read()).filter(r => r.parent !== undefined).map(r => r.session))),
		settled: () => serial(async () => undefined),
		put: record =>
			serial(async () => {
				const next = [...(await read()).filter(r => r.session !== record.session), record].slice(-MAX);
				await writeFileAtomic(file, `${JSON.stringify({v: 1, subchats: next})}\n`);
			}),
	};
}
