import assert from 'node:assert/strict';
import {chmod, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {CommandBridge, CommandContext, CommandRunRequest, CommandRunResult} from '../../../src/api.js';
import {setChatLimit} from '../src/chat-limit.js';
import {currentChat} from '../src/current.js';
import {hostChats, openViaHost} from '../src/host/client.js';
import {ChatHost} from '../src/host/server.js';
import {createSubStore} from '../src/host/subchat-store.js';
import {createRecentChats} from '../src/recent-chats.js';
import {createProfileStore, type ProfileStore} from '../src/profile-bindings.js';
import {isFollowUp, isInteractive, readFollowUp, type ChatEvent, type HistoryMessage, type OpenEnv, type OpenRequest, type Origin, type PermissionRequest} from '../src/public.js';
import type {TeamTree} from '../src/contract/team-tree.js';
import type {WorkReport} from '../src/work.js';
import {setShelf, type ShelfFile} from '../src/shelf.js';
import {onUsage, setUsageGate, type UsageNote} from '../src/usage-notes.js';
import {makeProvider} from './helpers/fake-provider.js';
import {type Live, liveSession} from './helpers/live-session.js';

const wait = (ms = 40) => new Promise<void>(r => setTimeout(r, ms));
const user: Pick<CommandContext, 'signal' | 'caller' | 'origin'> = {};
const assistant = {signal: new AbortController().signal, caller: 'yena'};

// The projects are below /work, the hub is /docs.
const knowledge = {
	folders: ({read = [], know = []}: {read?: readonly string[]; know?: readonly string[]}) => [...read.map(n => `/work/${n}`), ...know.map(n => `/docs/${n}`)].map(f => {
		if (f.includes('nowhere')) throw new Error('There is no folder "nowhere"');
		return f;
	}),
	isKnowledge: (p: string) => p.startsWith('/docs/'),
	places: () => ({read: ['app', 'shop'], know: ['app', 'guides']}),
};

const ask: PermissionRequest = {kind: 'tool', id: 'p1', seq: 1, toolName: 'Bash', input: {command: 'ls'}, cwd: '/w', highlights: [], defaultToNo: false, always: false, oversize: false};

async function setup(o: {limit?: number; isolated?: boolean; bridge?: (req: CommandRunRequest) => Promise<CommandRunResult>; mode?: string; profiles?: ProfileStore; history?: HistoryMessage[]} = {}) {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'subchats-'));
	await chmod(dir, 0o700);
	const socketPath = path.join(dir, 'chat.sock');
	const sessions: Live[] = [];
	const opens: OpenRequest[] = [];
	const envs: OpenEnv[] = [];
	const renamed: string[] = [];
	const fake = makeProvider({
		open: async (req, env) => {
			opens.push(req);
			envs.push(env);
			const session = liveSession(`session-${sessions.length + 1}`, {mode: req.mode ?? o.mode ?? 'default'});
			if (req.resume) (session as {sessionId?: string}).sessionId = req.resume;
			sessions.push(session);
			return {
				session,
				scrub: t => t.replaceAll('sk-secret', '[key]'),
				reveal: t => t,
				projectDir: '/w',
				detachedWhileRunning: () => false,
				admitSend: (origin: Origin) => {
					if (!isInteractive(origin) && !isFollowUp(origin)) throw new Error('needs an API key');
				},
				close: () => session.close(),
				flush: async () => undefined,
				...(req.resume && {resume: req.resume}),
			};
		},
	});
	if (o.history) fake.provider.history = async () => o.history!;
	fake.provider.rename = async (id, name) => void renamed.push(`${id}=${name}`);
	const lines: string[] = [];
	const commandBridge: CommandBridge = {
		list: () => [],
		run: async req => {
			lines.push(req.line);
			return o.bridge ? o.bridge(req) : {status: 'ok', output: '', truncated: false, ms: 1};
		},
	};
	const store = createSubStore(dir);
	let isolated = o.isolated !== false;
	const host = new ChatHost({
		providers: id => (id === 'fake' ? fake.provider : undefined),
		commandBridge,
		settleMs: 5,
		recent: createRecentChats(dir),
		...(o.profiles && {profiles: o.profiles}),
		subchats: {store, limit: async () => o.limit, workplace: async () => ({...knowledge, project: name => (isolated && name === 'app' ? {dir: '/work/app', writes: (tree: string) => [`/work/app/.yena-worktrees/${tree}`, '/docs/app', ...['objects', 'refs', 'logs', `worktrees/${tree}`].map(d => `/work/app/.git/${d}`)]} : undefined)})},
	});
	await host.listen(socketPath);
	const notices: string[] = [];
	const open = (req: OpenRequest = {origin: 'user', fresh: true}) => openViaHost('fake', req, {notice: t => notices.push(t)}, {socketPath});
	return {host, fake, sessions, opens, envs, lines, notices, open, store, renamed, dir, setIsolated: (v: boolean) => (isolated = v), done: async () => {
		await host.close();
		setChatLimit(undefined);
		await rm(dir, {recursive: true, force: true});
	}};
}

test('a subchat works beside the main chat; its last words come back as a report and the main chat answers them', async () => {
	const t = await setup();
	try {
		const main = await t.open();
		main.session.send('do two things');
		await wait();
		t.sessions[0]!.end();
		const {subs, main: held} = t.host.subchats(user);
		const sub = await subs.start(held, {title: 'Fix  the parser', task: 'Fix it.', provider: t.fake.provider});
		await wait();
		assert.equal(sub.name, 's1');
		assert.deepEqual(t.opens[1], {origin: 'assistant', fresh: true, workspace: {write: [], read: []}, mode: 'default', attach: false, keep: false}, 'no project: nothing writable');
		assert.match(t.sessions[1]!.sent[0]!.text, /^Fix it\.\n\n\(This is a subchat, s1/);
		assert.equal(currentChat()?.session, t.sessions[0], 'the main chat stays the current one');
		assert.deepEqual(t.renamed, ['session-2=Fix the parser']);
		assert.equal(sub.status, 'working');

		t.sessions[1]!.say('looking');
		t.sessions[1]!.say('Fixed, the key was sk-secret.');
		t.sessions[1]!.end();
		await wait();
		const got = readFollowUp(t.sessions[0]!.sent[1]!.text);
		assert.deepEqual(got, {kind: 'report', from: 'subchat s1', title: 'Fix the parser', status: 'done', text: 'Fixed, the key was [key].'});
		assert.equal(sub.status, 'idle');
		assert.equal(held.followUps.userTurn, false, 'the answer to a report is no turn of the user');
		assert.deepEqual(t.host.list().map(c => c.subchat), [undefined, 's1']);
	} finally {
		await t.done();
	}
});

test('a subchat asks in the main chat; the answer reaches it, and "stop" stops only the subchat', async () => {
	const t = await setup();
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const {subs, main: held} = t.host.subchats(user);
		await subs.start(held, {title: 'T', task: 'x', provider: t.fake.provider});
		await wait();
		const child = t.sessions[1]!;
		const seen: ChatEvent[] = [];
		main.session.subscribe(e => seen.push(e));
		child.ask(ask);
		await wait();
		const [shown] = main.session.pendingPermissions;
		assert.match(shown!.id, /^sub:[0-9a-f]{16}:p1$/);
		assert.equal(shown!.kind === 'tool' && shown!.highlights[0]!.text, 'Subchat s1: T');
		assert.equal(t.host.status().waiting, 1);

		const second = await t.open({origin: 'user', fresh: false, attach: true});
		assert.equal(second.session.pendingPermissions.length, 1, 'a window that joins the main chat sees it');
		main.session.answerPermission(shown!.id, {kind: 'allow'});
		await wait();
		assert.deepEqual(child.answers, ['p1:allow']);
		assert.equal(main.session.pendingPermissions.length, 0);
		assert.equal(second.session.pendingPermissions.length, 0);

		child.ask({...ask, id: 'p2'});
		await wait();
		main.session.answerPermission(main.session.pendingPermissions[0]!.id, {kind: 'deny', stop: true});
		await wait();
		assert.equal(child.interrupts, 1);
		assert.equal(t.sessions[0]!.interrupts, 0);
		assert.equal(readFollowUp(t.sessions[0]!.steered[0]!)?.status, 'stopped');
	} finally {
		await t.done();
	}
});

test('what waits for the user has a subchat\'s permission once, and its question only when nobody above it answers', async () => {
	const t = await setup();
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const {subs, main: held} = t.host.subchats(user);
		const sub = await subs.start(held, {title: 'T', task: 'work', provider: t.fake.provider});
		await wait();
		const s = t.sessions[1]!;
		s.ask(ask);
		s.ask({kind: 'question', id: 'q1', seq: 2, questions: [{question: 'Which?', header: '', multiSelect: false, options: []}]});
		assert.deepEqual(t.host.waiting().map(w => [w.request.kind, w.windows]), [['tool', 1], ['question', 1]]);
		sub.asksUp = true;
		const [only, ...more] = t.host.waiting();
		assert.equal(more.length, 0);
		assert.equal(only!.answer({kind: 'allow'}), true);
		assert.deepEqual(s.answers, ['p1:allow']);
		assert.equal(only!.answer({kind: 'allow'}), false, 'answered already');
	} finally {
		await t.done();
	}
});

test('without a limit every subchat works at once', async () => {
	const t = await setup();
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const {subs, main: held} = t.host.subchats(user);
		const all = [];
		for (let i = 1; i <= 9; i++) all.push(await subs.start(held, {title: `T${i}`, task: 'x', provider: t.fake.provider}));
		await wait(80);
		assert.ok(all.every(s => s.status === 'working'), 'more than the service keeps idle, too');
	} finally {
		await t.done();
	}
});

test('with a limit of the user the next one waits for a place, and one place stays for the main chat', async () => {
	const t = await setup({limit: 4});
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const {subs, main: held} = t.host.subchats(user);
		const all = [];
		for (let i = 1; i <= 6; i++) all.push(await subs.start(held, {title: `T${i}`, task: 'x', provider: t.fake.provider}));
		await wait();
		assert.deepEqual(all.map(s => s.status), ['working', 'working', 'working', 'queued', 'queued', 'queued']);
		t.sessions[2]!.end();
		await wait();
		assert.deepEqual(all.map(s => s.status), ['working', 'idle', 'working', 'working', 'queued', 'queued']);
		subs.send(all[1]!, 'one more thing');
		subs.send(all[0]!, 'also this');
		await wait();
		assert.deepEqual(t.sessions[1]!.steered, ['also this'], 'a working one takes it in its turn');
		assert.equal(all[1]!.status, 'queued');
		await subs.stop(all[3]!);
		await wait();
		assert.equal(all[1]!.status, 'working');
		assert.equal(t.sessions[2]!.sent.at(-1)!.text, 'one more thing');
	} finally {
		await t.done();
	}
});

test('with a project a subchat gets a worktree and may write only there; a line the user did not agree to is declined', async () => {
	const asked: boolean[] = [];
	let busy = 1;
	const t = await setup({
		bridge: async req => {
			if (busy-- > 0) return {status: 'busy', output: '', truncated: false, ms: 0};
			asked.push(await req.confirm!({line: req.line, command: 'project', caller: 'yena'}), await req.confirm!({line: 'project isolate app', command: 'project', caller: 'yena'}), await req.confirm!({line: req.line, command: 'project', caller: 'yena', question: 'Else?'}));
			return {status: 'ok', output: '', truncated: false, ms: 1};
		},
	});
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const {subs, main: held} = t.host.subchats(user);
		await assert.rejects(subs.start(held, {title: 'T', task: 'x', provider: t.fake.provider, project: 'other'}), /not isolated/);
		const sub = await subs.start(held, {title: 'Fix Parser!', task: 'x', provider: t.fake.provider, project: 'app'});
		await wait(2100);
		assert.match(t.lines[1]!, /^project worktree add app fix-parser-[0-9a-f]{4}$/);
		assert.deepEqual(asked, [true, false, false]);
		const write = t.opens[1]!.workspace!.write;
		assert.equal(write[0], `/work/app/.yena-worktrees/${sub.branch}`);
		assert.ok(!write.some(w => w === '/work/app/.git' || w.includes('hooks') || w.endsWith('config')));
		t.sessions[1]!.end();
		await wait();
		assert.match(readFollowUp(t.sessions[0]!.steered[0]!)!.text, /It said nothing\.\n\nWorktree: \/work\/app/);
		assert.deepEqual((await t.store.get('session-2'))?.write, write);
	} finally {
		await t.done();
	}
});

test('a worktree that fails is a failed report, not a chat with more rights', async () => {
	const t = await setup({bridge: async () => ({status: 'error', output: 'Error: no commits yet', truncated: false, ms: 1})});
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const {subs, main: held} = t.host.subchats(user);
		const sub = await subs.start(held, {title: 'T', task: 'x', provider: t.fake.provider, project: 'app'});
		await wait();
		assert.equal(sub.status, 'failed');
		assert.equal(t.opens.length, 1);
		assert.match(readFollowUp(t.sessions[0]!.steered[0]!)!.text, /did not start: the worktree was not made: Error: no commits yet/);
	} finally {
		await t.done();
	}
});

test('a command bound to its chat knows it, whichever chat is current; unattended callers get nothing', async () => {
	const seen: (string | undefined)[] = [];
	const t = await setup({
		bridge: async req => {
			const ctx = {signal: assistant.signal, caller: req.caller};
			try {
				const h = t.host.subchats(ctx);
				seen.push(`${h.main.opened.session.sessionId}${h.inSubchat ? ' from a subchat' : ''}`);
			} catch (err) {
				seen.push((err as Error).message);
			}
			return {status: 'ok', output: '', truncated: false, ms: 1};
		},
	});
	try {
		const a = await t.open();
		a.session.send('a');
		const b = await t.open();
		b.session.send('b');
		await wait();
		assert.equal(currentChat()?.session, t.sessions[1]);
		await t.envs[0]!.commandBridge!.run({line: 'subchat list', caller: 'yena'});
		const {subs, main} = t.host.subchats(user);
		await subs.start(main, {title: 'T', task: 'x', provider: t.fake.provider});
		await wait();
		await t.envs[2]!.commandBridge!.run({line: 'subchat list', caller: 'yena'});
		assert.deepEqual(seen, ['session-1', 'session-2 from a subchat']);
		const child = main.opened.session === t.sessions[1] ? subs.of(main)[0]!.chat! : undefined;
		await assert.rejects(subs.start(child!, {title: 'T', task: 'x', provider: t.fake.provider}), /no subchats of its own/);
		assert.throws(() => t.host.subchats({signal: assistant.signal, caller: 'scheduler'}), /Only the user/);
		assert.throws(() => t.host.subchats(assistant), /no such chat/);
		assert.equal(t.host.followUpTarget({signal: assistant.signal, caller: 'scheduler'}), undefined);
		assert.ok('channel' in t.host.followUpTarget(user)!);
	} finally {
		await t.done();
	}
});

test('a stopped subchat reports nothing; a main chat that ends stops its subchats', async () => {
	const t = await setup();
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const {subs, main: held} = t.host.subchats(user);
		const one = await subs.start(held, {title: 'A', task: 'x', provider: t.fake.provider});
		await subs.start(held, {title: 'B', task: 'x', provider: t.fake.provider});
		await wait();
		await subs.stop(one);
		await wait();
		assert.equal(t.sessions[1]!.closed, 1);
		assert.deepEqual(t.sessions[0]!.steered, []);
		main.session.end?.();
		await wait();
		assert.equal(t.host.status().chats, 0);
		assert.equal(t.sessions[2]!.interrupts, 1);
	} finally {
		await t.done();
	}
});

test('a subchat opened again keeps its rights, a fork of it too; "continue" goes to the main chat', async () => {
	const t = await setup();
	try {
		await t.store.put({session: 'old-sub', provider: 'fake', parent: 'old-main', name: 's4', title: 'Old', write: ['/work/app/.yena-worktrees/x'], at: 1});
		await t.open({origin: 'user', fresh: false, resume: 'old-sub'});
		assert.deepEqual(t.opens[0]!.workspace, {write: ['/work/app/.yena-worktrees/x']});
		await t.open({origin: 'user', fresh: false, resume: 'old-sub', fork: true});
		assert.deepEqual(t.opens[1]!.workspace, {write: ['/work/app/.yena-worktrees/x']});
		t.sessions[1]!.emit({type: 'ui', event: {kind: 'session', sessionId: 'forked'}});
		await wait();
		assert.deepEqual((await t.store.get('forked'))?.write, ['/work/app/.yena-worktrees/x']);

		t.fake.provider.lastSession = async () => 'old-sub';
		const main = await t.open({origin: 'user', fresh: false});
		assert.equal(t.opens[2]!.resume, 'old-main');
		assert.equal(t.opens[2]!.workspace, undefined);
		const {subs, main: held} = t.host.subchats(user);
		assert.deepEqual(subs.of(held).map(s => [s.name, s.status]), [['s4', 'idle']]);
		const next = await subs.start(held, {title: 'N', task: 'x', provider: t.fake.provider});
		assert.equal(next.name, 's5');
		main.close();
	} finally {
		await t.done();
	}
});

test('"continue" opens neither a module chat nor its subchat: the last chat of the user, or a new one', async () => {
	const data = await mkdtemp(path.join(os.tmpdir(), 'clanprof-'));
	const profiles = createProfileStore({dataDir: data});
	const t = await setup({profiles});
	try {
		await profiles.bind('clan-main', {id: 'clan', owner: 'clan'});
		await t.store.put({session: 'clan-sub', provider: 'fake', parent: 'clan-main', name: 's1', title: 'Sub', write: [], at: 1});
		t.fake.provider.lastSession = async () => 'clan-sub';
		await t.open({origin: 'user', fresh: false});
		assert.equal(t.opens[0]!.resume, undefined);
		assert.equal(t.opens[0]!.fresh, true);
		t.fake.provider.sessions = async () => ['clan-sub', 'clan-main', 'mine'].map(sessionId => ({sessionId, title: sessionId, modified: 1, prompts: 1}));
		await t.open({origin: 'user', fresh: false});
		assert.equal(t.opens[1]!.resume, 'mine');
	} finally {
		await t.done();
		await rm(data, {recursive: true, force: true});
	}
});

test('the chats the user writes in are noted for "continue", not what a subchat or a module chat gets', async () => {
	const data = await mkdtemp(path.join(os.tmpdir(), 'clanprof-'));
	const t = await setup({profiles: createProfileStore({dataDir: data})});
	try {
		const recent = createRecentChats(t.dir);
		const a = await t.open();
		await wait();
		assert.deepEqual(await recent.list(), [], 'opening a chat notes nothing');
		a.session.send('hi');
		await wait();
		assert.deepEqual((await recent.list()).map(c => [c.provider, c.session]), [['fake', 'session-1']]);
		const {subs, main} = t.host.subchats(user);
		await subs.start(main, {title: 'T', task: 'x', provider: t.fake.provider});
		const c = await t.open({origin: 'user', fresh: true, profile: clan});
		c.session.send('to the clan');
		await wait();
		assert.deepEqual((await recent.list()).map(r => r.session), ['session-1']);
		const b = await t.open();
		b.session.send('second');
		await wait();
		assert.deepEqual((await recent.list()).map(r => r.session), ['session-4', 'session-1']);
		a.session.steer!('more');
		await wait();
		assert.deepEqual((await recent.list()).map(r => r.session), ['session-1', 'session-4']);
	} finally {
		await t.done();
		await rm(data, {recursive: true, force: true});
	}
});

test('a damaged list of rights opens no subchat session with full rights', async () => {
	const t = await setup();
	try {
		await t.store.put({session: 's', provider: 'fake', title: 'x', write: ['/a'], at: 1});
		const {writeFile} = await import('node:fs/promises');
		const file = path.join(t.dir, 'subchats.json');
		await writeFile(file, (await readFile(file, 'utf8')).replace('["/a"]', '"all"'));
		assert.deepEqual((await t.store.get('s'))?.write, []);
		await writeFile(file, '{"v":2}');
		await assert.rejects(t.open({origin: 'user', fresh: false, resume: 's'}), /damaged/);
	} finally {
		await t.done();
	}
});

const clan = {id: 'clan', owner: 'clan', noun: 'clan', args: ['skeptic'], agentInput: 'turn' as const, appendSystemPrompt: 'M.', mainTools: ['Agent'], agents: {skeptic: {description: 'd', prompt: 'p', label: 'Skeptic', tone: 'teal' as const}}};

test('the user gives a task from a module chat to a subchat; the report comes back to it, and its assistant starts none', async () => {
	const data = await mkdtemp(path.join(os.tmpdir(), 'clanprof-'));
	const profiles = createProfileStore({dataDir: data});
	const t = await setup({profiles});
	try {
		assert.throws(() => t.host.profileTable('clan', user), /No clan chat is open/);
		const main = await t.open({origin: 'user', fresh: true, profile: clan});
		main.session.send('what do we do?');
		await wait();
		t.sessions[0]!.end();
		await profiles.addLine('session-1', {n: 1, agent: 'skeptic', text: 'Fix the parser'});
		assert.throws(() => t.host.profileTable('clan', assistant), /Only the user/);
		assert.throws(() => t.host.profileTable('other', user), /No other chat is open/);
		const table = t.host.profileTable('clan', user);
		assert.deepEqual(table.args, ['skeptic']);
		assert.deepEqual(await table.lines(), [{agent: 'skeptic', text: 'Fix the parser'}]);
		await assert.rejects(table.start({title: 'x', task: ' '}), /cannot be empty/);
		await assert.rejects(table.start({title: 'x', task: 'y'.repeat(20_001)}), /longer than/);
		assert.equal(await table.start({title: 'Fix the parser', task: 'Do it.'}), 's1');
		await wait();
		assert.equal(t.opens[1]!.profile, undefined, 'the work is an ordinary subchat');
		assert.deepEqual(t.opens[1]!.workspace, {write: [], read: []});
		t.sessions[1]!.say('Done, one test fails.');
		t.sessions[1]!.end();
		await wait(80);
		const got = readFollowUp(t.sessions[0]!.sent.at(-1)!.text);
		assert.deepEqual([got?.kind, got?.status, got?.title, got?.text], ['report', 'done', 'Fix the parser', 'Done, one test fails.']);
		assert.equal(t.host.subchats(user).subs.of(t.host.subchats(user).main).length, 1, 'the user sees it in subchat list');
	} finally {
		await t.done();
		await rm(data, {recursive: true, force: true});
	}
});

test('a module chat opened again gets what was said at its table, and its subchats', async () => {
	const data = await mkdtemp(path.join(os.tmpdir(), 'clanprof-'));
	const profiles = createProfileStore({dataDir: data});
	const t = await setup({profiles, history: [{role: 'user', text: 'one'}, {role: 'assistant', text: '.'}, {role: 'user', text: 'two'}] as HistoryMessage[]});
	try {
		await profiles.bind('old-session', {id: 'clan', owner: 'clan'});
		await profiles.addLine('old-session', {n: 1, agent: 'skeptic', text: 'No'});
		await profiles.addRecord('old-session', {n: 2, kind: 'silence'});
		await t.store.put({session: 'work', provider: 'fake', title: 'Fix', write: [], at: 1, name: 's1', parent: 'old-session'});
		await t.open({origin: 'user', fresh: false, resume: 'old-session', profile: clan});
		assert.deepEqual(t.opens[0]!.table, [{who: 'user', text: 'one'}, {who: 'agent', agent: 'skeptic', text: 'No'}, {who: 'user', text: 'two'}]);
		const {subs, main} = t.host.subchats(user);
		assert.deepEqual(subs.of(main).map(s => s.name), ['s1']);
	} finally {
		await t.done();
		await rm(data, {recursive: true, force: true});
	}
});

test('work is given on several levels: names, tools, reports to who asked, and the last word when all has ended', async () => {
	const t = await setup();
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const place = t.host.workPlace(user);
		assert.equal(place.self, undefined);
		const reports: string[] = [];
		const lead = await place.start({title: 'Lead', task: 'x', provider: 'fake', tools: ['read', 'yena:team'], nested: true, onReport: r => reports.push(`${r.status}: ${r.text}`)});
		await wait();
		assert.deepEqual(t.opens[1]!.tools, ['read', 'yena:team']);
		assert.equal((await t.envs[1]!.commandBridge!.run({line: 'account list', caller: 'yena'})).status, 'denied');
		assert.deepEqual(t.lines, []);

		const {subs, main: held} = t.host.subchats(user);
		const top = subs.of(held)[0]!;
		const got: string[] = [];
		await subs.start(top.chat!, {title: 'Part', task: 'y', provider: t.fake.provider, tools: ['read'], onReport: r => got.push(r.text)});
		await wait();
		assert.deepEqual(subs.allOf(held).map(s => s.name), ['s1', 's1.1']);
		assert.equal(t.envs[2]!.commandBridge, undefined, 'no console in its tools: none in its context');

		// The leader ends its turn while a part works: not its last word yet.
		t.sessions[1]!.say('given out');
		t.sessions[1]!.end();
		await wait();
		assert.equal(top.status, 'waiting');
		assert.deepEqual(reports, []);
		t.sessions[2]!.ask(ask);
		await wait();
		assert.equal(main.session.pendingPermissions.length, 1, 'a question of any level is shown to the user');
		main.session.answerPermission(main.session.pendingPermissions[0]!.id, {kind: 'deny'});
		await wait();
		t.sessions[2]!.say('part done');
		t.sessions[2]!.emit({type: 'ui', event: {kind: 'context', used: 900, max: 1000}} as never);
		t.sessions[2]!.end();
		await wait();
		assert.deepEqual(got, ['part done']);
		assert.equal(subs.allOf(held)[1]!.tokens, 900);
		lead.send('the part is done');
		await wait();
		t.sessions[1]!.say('all done');
		t.sessions[1]!.end();
		await wait();
		assert.deepEqual(reports, ['done: all done']);
		assert.equal(t.sessions[0]!.sent.length, 1, 'the main chat hears of it from who asked for the work');

		let closed = 0;
		place.onClosed(() => void closed++);
		main.session.end?.();
		await wait();
		assert.equal(closed, 1);
		await assert.rejects(place.start({title: 'x', task: 'x', provider: 'fake'}), /ended meanwhile/);
	} finally {
		await t.done();
	}
});

test('a subchat stopped while someone waits for it tells them', async () => {
	const t = await setup();
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const reports: string[] = [];
		await t.host.workPlace(user).start({title: 'A', task: 'x', provider: 'fake', onReport: r => reports.push(r.status)});
		await wait();
		const {subs, main: held} = t.host.subchats(user);
		await subs.stop(subs.of(held)[0]!);
		assert.deepEqual(reports, ['stopped']);
	} finally {
		await t.done();
	}
});

test('files go to a subchat with its task, and a picture it makes comes back with its report', async () => {
	const t = await setup();
	const kept: string[] = [];
	const file = (id: string, name: string): ShelfFile => ({id, name, path: `/shelf/${id}-${name}`, size: 1});
	const off = setShelf({get: async id => (id === 'f1' ? file('f1', 'a.txt') : undefined), read: async () => Buffer.from('x'), keep: async (source, name) => (kept.push(source), file('f2', name))});
	try {
		const main = await t.open();
		main.session.send('draw');
		await wait();
		t.sessions[0]!.end();
		const {subs, main: held} = t.host.subchats(user);
		await assert.rejects(subs.start(held, {title: 'x', task: 'x', provider: t.fake.provider, files: ['f9']}), /There is no file f9/);
		await subs.start(held, {title: 'Draw', task: 'Draw it.', provider: t.fake.provider, files: ['f1']});
		await wait();
		assert.match(t.sessions[1]!.sent[0]!.text, /- f1 a\.txt, \/shelf\/f1-a\.txt/);
		t.sessions[1]!.emit({type: 'ui', event: {kind: 'file', file: {id: 'p', name: 'cat.png', path: '/w/cat.png', mediaType: 'image/png', size: 1}}});
		t.sessions[1]!.say('Here it is.');
		t.sessions[1]!.end();
		await wait();
		assert.deepEqual(kept, ['/w/cat.png']);
		assert.match(readFollowUp(t.sessions[0]!.sent[1]!.text)?.text ?? '', /Here it is\.\n\nFiles it made:\n- f2 cat\.png/);
	} finally {
		off();
		await t.done();
	}
});

test('what a turn took is told with its purpose, role and the chat of the user', async () => {
	const t = await setup();
	const notes: UsageNote[] = [];
	const off = onUsage(n => notes.push(n));
	const usage = {calls: 1, input: 10, cacheWrite: 0, cacheRead: 0, output: 5};
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		t.sessions[0]!.emit({type: 'turn-end', outcome: 'ok', usage: {...usage, model: 'big'}});
		const {subs, main: held} = t.host.subchats(user);
		await subs.start(held, {title: 'x', task: 'x', provider: t.fake.provider, role: 'coder'});
		await wait();
		t.sessions[1]!.emit({type: 'turn-end', outcome: 'ok', usage});
		assert.deepEqual(notes.map(({provider, purpose, role, session, model, input}) => ({provider, purpose, role, session, model, input}))[0], {provider: 'fake', purpose: 'chat', role: undefined, session: 'session-1', model: 'big', input: 10});
		assert.deepEqual([notes[1]!.purpose, notes[1]!.role, notes[1]!.session, notes[1]!.work], ['subchat', 'coder', 'session-1', 's1']);
		// Its agents apart, on their own model.
		const runs = {runs: 2, failed: 1, stopped: 0, tools: 9, ms: 5000};
		t.sessions[1]!.emit({type: 'turn-end', outcome: 'ok', usage: {...usage, agents: [{...usage, input: 70, type: 'Explore', model: 'small', ...runs}]}});
		assert.deepEqual(notes.slice(2).map(n => [n.model, n.input, n.work, n.agent]), [[t.sessions[1]!.model, 10, 's1', undefined], ['small', 70, 's1', {type: 'Explore', ...runs}]]);
		assert.ok(!('agents' in notes[2]!));
	} finally {
		off();
		await t.done();
	}
});

test('at a limit of the user no subchat starts and a report waits; the user\'s own message goes', async () => {
	const t = await setup();
	let full = false;
	const off = setUsageGate(what => (full && what !== 'router' ? `no more ${what}` : undefined));
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		t.sessions[0]!.end();
		const {subs, main: held} = t.host.subchats(user);
		await subs.start(held, {title: 'x', task: 'x', provider: t.fake.provider});
		await wait();
		full = true;
		await assert.rejects(subs.start(held, {title: 'y', task: 'y', provider: t.fake.provider}), /no more work/);
		t.sessions[1]!.say('ready');
		t.sessions[1]!.end();
		await wait();
		assert.equal(t.sessions[0]!.sent.length, 1, 'the report starts no turn');
		main.session.send('and now?');
		await wait();
		assert.equal(t.sessions[0]!.sent.length, 2);
		assert.match(t.sessions[0]!.sent[1]!.context ?? '', /ready/, 'it goes with that message');
	} finally {
		off();
		await t.done();
	}
});

test('a module shows a picture in the chat of the user', async () => {
	const t = await setup();
	try {
		const main = await t.open();
		const seen: ChatEvent[] = [];
		main.session.subscribe(e => void seen.push(e));
		const from = path.join(t.dir, 'cat.png');
		await writeFile(from, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
		await t.host.workPlace(user).show({name: 'cat.png', path: from});
		await wait();
		const shown = seen.flatMap(e => (e.type === 'ui' && e.event.kind === 'file' ? [e.event.file] : []));
		assert.deepEqual(shown.map(f => [f.name, f.mediaType]), [['cat.png', 'image/png']]);
	} finally {
		await t.done();
	}
});

test('work tells what its agents took and where its time went: at work, for its people, for an answer', async () => {
	const t = await setup();
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const {subs, main: held} = t.host.subchats(user);
		const sub = await subs.start(held, {title: 'x', task: 'x', provider: t.fake.provider, nested: true});
		await wait();
		const s = t.sessions[1]!;
		const agents = {calls: 1, input: 100, cacheWrite: 200, cacheRead: 9000, output: 50};
		Object.assign(s, {usage: {main: agents, agents}});
		s.say('reading');
		s.say('reading on');
		assert.deepEqual([subs.took(sub).tokens, subs.took(sub).agentTokens], [350, 350], 'each token once, without what came from the cache');
		s.ask(ask);
		// The window is told at most every 250 ms.
		await wait(330);
		assert.ok(treeOf(main).nodes[0]!.waits! >= 150);
		assert.equal(treeOf(main).nodes[0]!.agentTokens, 350);
		s.answerPermission('p1', {kind: 'allow'} as never);
		const waited = subs.took(sub).ms;
		assert.ok(waited.answer >= 100 && waited.work >= 20 && waited.people === 0, JSON.stringify(waited));
		await wait(60);
		const later = subs.took(sub).ms;
		assert.equal(later.answer, waited.answer);
		assert.ok(later.work >= waited.work + 50);
		const child = await subs.start(sub.chat!, {title: 'y', task: 'y', provider: t.fake.provider});
		await wait();
		s.say('waiting');
		s.end();
		await wait(100);
		assert.ok(subs.took(sub).ms.people >= 80);
		await subs.stop(child);
		await subs.stop(sub);
		const end = subs.took(sub);
		await wait(50);
		assert.deepEqual(subs.took(sub), end, 'nothing runs on after the end');
	} finally {
		await t.done();
	}
});

const treeOf = (main: {team?: {current(): TeamTree}}) => main.team!.current();

test('the window sees the whole tree: who does what, for how long, who asks; ended work stays until new work begins', async () => {
	const t = await setup();
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const {subs, main: held} = t.host.subchats(user);
		assert.deepEqual(treeOf(main).nodes, []);
		const lead = await subs.start(held, {title: 'Lead', task: 'Lead it.', context: 'Two files, sk-secret', provider: t.fake.provider, model: 'big', nested: true, role: 'lead'});
		await wait();
		const child = await subs.start(lead.chat!, {title: 'Code', task: 'Code it.', provider: t.fake.provider, role: 'coder'});
		await wait();
		t.sessions[2]!.emit({type: 'ui', event: {kind: 'tool-use', toolUseId: 'a', name: 'Bash', input: {command: 'npm test sk-secret'}}});
		t.sessions[2]!.emit({type: 'ui', event: {kind: 'tool-use', toolUseId: 'b', name: 'Agent', input: {description: 'look', subagent_type: 'investigate'}}});
		t.sessions[2]!.emit({type: 'ui', event: {kind: 'context', used: 1200}});
		t.sessions[1]!.end();
		await wait(320);
		let tree = treeOf(main);
		assert.equal(tree.main, 'session-1');
		assert.deepEqual(tree.nodes.map(({ms: _ms, ...n}) => n), [
			{id: lead.id, name: 's1', title: 'Lead', role: 'lead', provider: t.fake.provider.label, model: 'big', status: 'waiting', context: 'Two files, [key]', tokens: 0, agents: 0, session: 'session-2'},
			{id: child.id, name: 's1.1', parent: lead.id, title: 'Code', role: 'coder', provider: t.fake.provider.label, status: 'working', doing: 'Agent investigate: look', context: 'Code it.', tokens: 1200, agents: 1, session: 'session-3'},
		].map(n => ({...n, ...(n.name === 's1.1' && tree.nodes[1]!.model !== undefined && {model: tree.nodes[1]!.model})})));
		assert.ok(tree.nodes[0]!.ms > 200);
		t.sessions[2]!.emit({type: 'ui', event: {kind: 'plan', items: [{content: 'Read', status: 'completed'}, {content: 'Write sk-secret', status: 'in_progress'}, {content: 'Test', status: 'pending'}]}});
		t.sessions[2]!.ask(ask);
		await wait(320);
		assert.equal(treeOf(main).nodes[1]!.status, 'asks');
		assert.deepEqual(treeOf(main).nodes[1]!.plan, {done: 1, total: 3, now: 'Write [key]', next: 'Test'});
		t.sessions[2]!.answerPermission('p1', {kind: 'allow'} as never);
		t.sessions[2]!.say('Coded');
		t.sessions[2]!.end();
		await wait();
		t.sessions[1]!.say('All done');
		t.sessions[1]!.end();
		await wait(320);
		tree = treeOf(main);
		assert.deepEqual(tree.nodes.map(n => n.status), ['done', 'done']);
		const over = tree.nodes[1]!.ms;
		subs.mark(child, 'failed');
		await wait(320);
		assert.deepEqual([treeOf(main).nodes[1]!.status, treeOf(main).nodes[1]!.ms], ['failed', over], 'its clock stands');

		// The window of a chat at work sees the same tree and its own place in it.
		const inside = await t.open({origin: 'user', fresh: false, resume: 'session-3'});
		await wait();
		assert.deepEqual([treeOf(inside).self, treeOf(inside).nodes.length], [child.id, 2]);

		// New work leaves in the tree what nobody accepted yet; what is accepted closes and leaves it.
		await subs.start(held, {title: 'Next', task: 'x', provider: t.fake.provider});
		await wait(320);
		assert.deepEqual(treeOf(main).nodes.map(n => n.title), ['Lead', 'Code', 'Next']);
		await subs.accept(lead);
		await wait(320);
		assert.deepEqual(treeOf(main).nodes.map(n => n.title), ['Next']);
		assert.deepEqual(t.host.list().map(c => c.subchat), [undefined, 's2']);

		// A remark opens the same chat again; its report comes to the main chat, for its giver has closed.
		subs.send(child, 'One more test, please');
		await wait(320);
		assert.equal(t.opens.at(-1)!.resume, 'session-3');
		assert.equal(t.sessions.at(-1)!.sent[0]!.text, 'One more test, please');
		assert.deepEqual(treeOf(main).nodes.map(n => [n.title, n.status]), [['Code', 'working'], ['Next', 'working']]);
		t.sessions.at(-1)!.ask(ask);
		await wait();
		assert.equal(t.host.openChats()[0]!.pending, 1, 'its question is still the main chat\'s');
		await assert.rejects(subs.accept(child), /still works/);
	} finally {
		await t.done();
	}
});

test('a chat opened again shows the work it had, on every level', async () => {
	const t = await setup();
	try {
		await t.store.put({session: 'a', provider: 'fake', parent: 'old', name: 's1', title: 'Lead', write: [], at: 1, role: 'lead', ended: 'idle', tokens: 10, ms: 60_000, called: 2});
		await t.store.put({session: 'b', provider: 'fake', parent: 'a', name: 's1.1', title: 'Code', write: [], at: 2, mark: 'failed'});
		await t.store.put({session: 'c', provider: 'fake', parent: 'a', name: 's1.2', title: 'Cut off', write: [], at: 3});
		const main = await t.open({origin: 'user', fresh: false, resume: 'old'});
		await wait();
		const {nodes} = treeOf(main);
		assert.deepEqual(nodes.map(n => [n.name, n.status, n.ms, n.agents, nodes.find(x => x.id === n.parent)?.name]), [['s1', 'done', 60_000, 2, undefined], ['s1.1', 'failed', 0, 0, 's1'], ['s1.2', 'stopped', 0, 0, 's1']]);
		assert.deepEqual([...(await t.store.sessions())], ['a', 'b', 'c']);
		const {subs, main: held} = t.host.subchats(user);
		assert.equal(await subs.acceptNamed(held, 's1.1'), true);
		await wait(320);
		assert.deepEqual(treeOf(main).nodes.map(n => n.name), ['s1', 's1.2']);
		assert.equal(await subs.acceptNamed(held, 's1'), true);
		await wait(320);
		assert.deepEqual(treeOf(main).nodes, []);
		assert.equal((await t.store.get('b'))?.mark, 'accepted');
	} finally {
		await t.done();
	}
});

test('a turn that ends while its own people work is told only to who asked for it, as open', async () => {
	const t = await setup();
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const {subs, main: held} = t.host.subchats(user);
		const got: WorkReport[] = [];
		const lead = await subs.start(held, {title: 'Lead', task: 'x', provider: t.fake.provider, nested: true, open: true, onReport: r => void got.push(r), agents: ['investigate'], asksUp: true});
		await wait();
		assert.deepEqual([t.opens[1]!.agents, t.opens[1]!.asksUp], [['investigate'], true]);
		t.sessions[1]!.ask({kind: 'question', id: 'q1', seq: 1, questions: [{question: 'Which?', header: '', multiSelect: false, options: []}]});
		assert.deepEqual(t.sessions[1]!.answers, ['q1:deny'], 'it is told to ask who gave it the work');
		await subs.start(lead.chat!, {title: 'Code', task: 'x', provider: t.fake.provider});
		await wait();
		t.sessions[1]!.say('Which colour?');
		t.sessions[1]!.end();
		await wait();
		assert.deepEqual(got.map(r => [r.text, r.open]), [['Which colour?', true]]);
		assert.equal(lead.status, 'waiting');
	} finally {
		await t.done();
	}
});

test('a window asks which chats of the user are open: subchats are not among them, their questions and work are', async () => {
	const t = await setup();
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const {subs, main: held} = t.host.subchats(user);
		await subs.start(held, {title: 'T', task: 'x', provider: t.fake.provider});
		await wait();
		t.sessions[0]!.end();
		await wait();
		const [chat, ...rest] = await hostChats(path.join(t.dir, 'chat.sock'));
		assert.deepEqual([chat!.session, chat!.pending, chat!.working, rest], ['session-1', 0, true, []]);
		t.sessions[1]!.ask(ask);
		await wait();
		assert.equal((await hostChats(path.join(t.dir, 'chat.sock')))[0]!.pending, 1);
		assert.deepEqual(await hostChats(path.join(t.dir, 'none.sock')), []);
	} finally {
		await t.done();
	}
});

test('a subchat sees its own project and what was opened to it by name, and writes the docs only when they are', async () => {
	const t = await setup();
	try {
		await t.open();
		const {subs, main} = t.host.subchats(user);
		const give = async (more: object) => {
			const sub = await subs.start(main, {title: 'T', task: 'x', provider: t.fake.provider, ...more});
			await wait();
			return {sub, workspace: t.opens.at(-1)!.workspace!, told: t.sessions.at(-1)!.sent[0]!.text};
		};
		const closed = await give({project: 'app'});
		assert.ok(closed.workspace.read!.includes('/work/app'));
		assert.ok(!closed.workspace.read!.some(r => r.startsWith('/docs')));
		assert.ok(!closed.workspace.write.includes('/docs/app'));
		assert.match(closed.told, /you see only \/work\/app[^;]*; the rest is closed/);
		assert.doesNotMatch(closed.told, /docs too/);

		const opened = await give({project: 'app', read: ['shop/src'], know: ['app']});
		for (const r of ['/work/shop/src', '/docs/app']) assert.ok(opened.workspace.read!.includes(r), r);
		assert.ok(opened.workspace.write.includes('/docs/app'));
		assert.match(opened.told, /docs too/);
		await assert.rejects(give({read: ['nowhere']}), /no folder "nowhere"/);
		assert.deepEqual((await t.store.get(opened.sub.session!))?.read, opened.workspace.read, 'kept with the session');
	} finally {
		await t.done();
	}
});

test('who leads opens no more than they see', async () => {
	const t = await setup();
	try {
		await t.open();
		const {subs, main} = t.host.subchats(user);
		const lead = await subs.start(main, {title: 'Lead', task: 'x', provider: t.fake.provider, nested: true, read: ['app'], know: ['guides']});
		await wait();
		const part = {title: 'Part', task: 'y', provider: t.fake.provider};
		await assert.rejects(subs.start(lead.chat!, {...part, know: ['app']}), /\/docs\/app is closed to you too/);
		await assert.rejects(subs.start(lead.chat!, {...part, read: ['app-two']}), /closed to you too/);
		await subs.start(lead.chat!, {...part, read: ['app/src'], know: ['guides/style']});
		await wait();
		assert.deepEqual(t.opens.at(-1)!.workspace!.read, ['/work/app/src', '/docs/guides/style']);
	} finally {
		await t.done();
	}
});

test('more is opened between two turns: the chat closes and its next message finds it open', async () => {
	const t = await setup();
	try {
		await t.open();
		const {subs, main} = t.host.subchats(user);
		const sub = await subs.start(main, {title: 'T', task: 'x', provider: t.fake.provider, project: 'app'});
		await wait();
		t.sessions[1]!.emit({type: 'ui', event: {kind: 'session', sessionId: 'session-2'}});
		await assert.rejects(subs.open(main, sub, {know: ['app']}), /still works/);
		t.sessions[1]!.say('I need the docs');
		t.sessions[1]!.end();
		await wait();
		assert.deepEqual(await subs.open(main, sub, {know: ['app']}), ['/docs/app']);
		assert.deepEqual(await subs.open(main, sub, {know: ['app']}), [], 'open already');
		subs.send(sub, 'now');
		await wait();
		const again = t.opens.at(-1)!;
		assert.equal(again.resume, 'session-2');
		assert.ok(again.workspace!.read!.includes('/docs/app'));
		assert.ok(again.workspace!.write.includes('/docs/app'));
		assert.equal(sub.chat !== undefined && t.opens.length, 3);
	} finally {
		await t.done();
	}
});

test('work from before sees what it saw; a provider that cannot close reads gets no work', async () => {
	const t = await setup();
	try {
		await t.store.put({session: 'new-sub', provider: 'fake', parent: 'old-main', name: 's4', title: 'New', write: [], read: ['/work/app'], at: 1});
		await t.open({origin: 'user', fresh: false, resume: 'new-sub'});
		assert.deepEqual(t.opens[0]!.workspace, {write: [], read: ['/work/app']});
		await t.open({origin: 'user', fresh: true});
		const {subs, main} = t.host.subchats(user);
		const {closesReads: _, ...old} = t.fake.provider;
		await assert.rejects(subs.start(main, {title: 'T', task: 'x', provider: old}), /cannot keep a subchat to the folders/);
	} finally {
		await t.done();
	}
});
