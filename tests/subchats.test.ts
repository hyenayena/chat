import assert from 'node:assert/strict';
import {chmod, mkdtemp, readFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {CommandBridge, CommandContext, CommandRunRequest, CommandRunResult} from '../../../src/api.js';
import {currentChat} from '../src/current.js';
import {openViaHost} from '../src/host/client.js';
import {ChatHost} from '../src/host/server.js';
import {createSubStore} from '../src/host/subchat-store.js';
import {createRecentChats} from '../src/recent-chats.js';
import {createProfileStore, type ProfileStore} from '../src/profile-bindings.js';
import {isFollowUp, isInteractive, readFollowUp, type ChatEvent, type HistoryMessage, type OpenEnv, type OpenRequest, type Origin, type PermissionRequest} from '../src/public.js';
import {makeProvider, makeSession, type FakeSession} from './helpers/fake-provider.js';

const wait = (ms = 40) => new Promise<void>(r => setTimeout(r, ms));
const user: Pick<CommandContext, 'signal' | 'caller' | 'origin'> = {};
const assistant = {signal: new AbortController().signal, caller: 'yena'};

const ask: PermissionRequest = {kind: 'tool', id: 'p1', seq: 1, toolName: 'Bash', input: {command: 'ls'}, cwd: '/w', highlights: [], defaultToNo: false, always: false, oversize: false};

type Live = FakeSession & {steered: string[]; interrupts: number; answers: string[]; ask(r: PermissionRequest): void; say(text: string): void; end(outcome?: 'ok' | 'error' | 'interrupted'): void};

function liveSession(id: string, over: object = {}): Live {
	const s = makeSession({sessionId: undefined as unknown as string, ...over}) as Live & {sessionId: string | undefined; pendingPermissions: PermissionRequest[]};
	const send = s.send.bind(s);
	Object.assign(s, {steered: [], interrupts: 0, answers: []});
	s.send = (text, o) => {
		send(text, o);
		s.state = 'running';
		s.emit({type: 'state', state: 'running'});
		s.emit({type: 'sent', text});
		if (s.sessionId === undefined) {
			s.sessionId = id;
			s.emit({type: 'ui', event: {kind: 'session', sessionId: id}});
		}
	};
	s.steer = text => {
		s.steered.push(text);
		s.emit({type: 'sent', text});
	};
	s.say = text => s.emit({type: 'ui', event: {kind: 'text', messageId: 'm', text}});
	s.end = (outcome: 'ok' | 'error' | 'interrupted' = 'ok') => {
		s.state = 'idle';
		s.emit({type: 'turn-end', outcome});
		s.emit({type: 'state', state: 'idle'});
	};
	s.ask = r => {
		s.pendingPermissions = [...s.pendingPermissions, r];
		s.emit({type: 'permission-requested', request: r, pending: s.pendingPermissions.length});
	};
	s.answerPermission = (pid, d) => {
		if (!s.pendingPermissions.some(r => r.id === pid)) return false;
		s.answers.push(`${pid}:${d.kind}`);
		s.pendingPermissions = s.pendingPermissions.filter(r => r.id !== pid);
		s.emit({type: 'permission-resolved', id: pid, pending: s.pendingPermissions.length});
		return true;
	};
	s.interrupt = async () => {
		s.interrupts++;
		if (s.state === 'running') s.end('interrupted');
	};
	return s;
}

async function setup(o: {isolated?: boolean; bridge?: (req: CommandRunRequest) => Promise<CommandRunResult>; mode?: string; profiles?: ProfileStore; history?: HistoryMessage[]} = {}) {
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
		subchats: {store, workplace: async () => ({project: name => (isolated && name === 'app' ? {dir: '/work/app', docs: '/docs/app'} : undefined)})},
	});
	await host.listen(socketPath);
	const notices: string[] = [];
	const open = (req: OpenRequest = {origin: 'user', fresh: true}) => openViaHost('fake', req, {notice: t => notices.push(t)}, {socketPath});
	return {host, fake, sessions, opens, envs, lines, notices, open, store, renamed, dir, setIsolated: (v: boolean) => (isolated = v), done: async () => {
		await host.close();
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
		assert.deepEqual(t.opens[1], {origin: 'assistant', fresh: true, workspace: {write: []}, mode: 'default', attach: false, keep: false}, 'no project: nothing writable');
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

test('three subchats work at once, the next waits for a place; no more than six live', async () => {
	const t = await setup();
	try {
		const main = await t.open();
		main.session.send('go');
		await wait();
		const {subs, main: held} = t.host.subchats(user);
		const all = [];
		for (let i = 1; i <= 6; i++) all.push(await subs.start(held, {title: `T${i}`, task: 'x', provider: t.fake.provider}));
		await assert.rejects(subs.start(held, {title: 'T7', task: 'x', provider: t.fake.provider}), /6 subchats/);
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
		assert.deepEqual(t.opens[1]!.workspace, {write: []});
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
