import {noopLog} from '../src/deps/core.js';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile, chmod} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {HostUnavailable, openOverStream, openViaHost} from '../src/host/client.js';
import {type RemoteChat} from '../src/host/remote-chat.js';
import {ChatHost} from '../src/host/server.js';
import {createLineDecoder, readClientFrame, readHostFrame, scrubDeep} from '../src/host/wire.js';
import {currentChat} from '../src/current.js';
import type {ChatEvent, OpenedChat, PermissionRequest, ShellSnapshot} from '../src/public.js';
import {makeProvider, type Fake} from './helpers/fake-provider.js';
import {createProfileStore, type ProfileStore} from '../src/profile-bindings.js';

const tick = (ms = 30) => new Promise<void>(r => setTimeout(r, ms));

const tool: PermissionRequest = {
	kind: 'tool',
	id: 'p1',
	seq: 1,
	toolName: 'Bash',
	input: {command: 'echo sk-secret'},
	cwd: '/w',
	highlights: [],
	defaultToNo: false,
	always: false,
	oversize: false,
};

async function start(fake: Fake = makeProvider({opened: {scrub: t => t.replaceAll('sk-secret', '[key]')}}), profiles?: ProfileStore) {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'chathost-'));
	await chmod(dir, 0o700);
	const socketPath = path.join(dir, 'chat.sock');
	const host = new ChatHost({providers: id => (id === fake.provider.id ? fake.provider : undefined), ...(profiles && {profiles})});
	await host.listen(socketPath);
	const notices: string[] = [];
	const open = (req: Parameters<typeof openViaHost>[1] = {origin: 'user', fresh: true, attach: true}) => openViaHost('fake', req, {notice: t => notices.push(t)}, {socketPath});
	return {
		fake,
		host,
		socketPath,
		notices,
		open,
		async done() {
			await host.close();
			await rm(dir, {recursive: true, force: true});
		},
	};
}

test('a window opens the chat in the service and drives it; events come back redacted', async () => {
	const t = await start();
	try {
		const opened: OpenedChat = await t.open();
		assert.equal(opened.hosted, true);
		assert.equal(t.fake.opens.length, 1);
		assert.deepEqual(t.fake.opens[0], {origin: 'user', fresh: true, attach: false, keep: false});
		assert.equal(currentChat()?.session, t.fake.sessions[0]);
		const got: ChatEvent[] = [];
		opened.session.subscribe(e => got.push(e));

		opened.session.send('hello', {time: 'Current time: x'});
		await tick();
		assert.deepEqual(t.fake.sessions[0]!.sent, [{text: 'hello', command: false, time: 'Current time: x'}]);

		const s = t.fake.sessions[0]!;
		(s as unknown as {pendingPermissions: PermissionRequest[]}).pendingPermissions = [tool];
		s.emit({type: 'permission-requested', request: tool, pending: 1});
		s.emit({type: 'ui', event: {kind: 'text', messageId: 'm', text: 'key sk-secret here'}});
		await tick();
		assert.equal(opened.session.pendingPermissions.length, 1);
		assert.deepEqual((opened.session.pendingPermissions[0] as typeof tool).input, {command: 'echo [key]'});
		assert.ok(got.some(e => e.type === 'ui' && e.event.kind === 'text' && e.event.text === 'key [key] here'));

		const answers: string[] = [];
		s.answerPermission = (id: string) => {
			answers.push(id);
			return true;
		};
		assert.equal(opened.session.answerPermission('p1', {kind: 'allow'}), true);
		assert.equal(opened.session.answerPermission('nope', {kind: 'allow'}), false);
		await tick();
		assert.deepEqual(answers, ['p1']);

		opened.close();
		await tick();
		assert.equal(t.host.status().open, true, 'closing the window leaves the chat open');
		assert.equal(s.closed, 0);
	} finally {
		await t.done();
	}
});

test('a second window joins a working chat; "continue" joins whatever is open; a new chat opens beside the old one', async () => {
	const t = await start();
	try {
		const first = await t.open();
		const s = t.fake.sessions[0]!;
		s.emit({type: 'sent', text: 'hi'});
		s.state = 'running';
		const second = await t.open();
		assert.equal(t.fake.opens.length, 1, 'joined, not opened again');
		assert.ok(second.reattached);
		assert.equal(second.resume, s.sessionId, 'the joining window shows the messages of the session the chat is in');
		assert.equal(t.host.status().windows, 2);

		s.state = 'idle';
		const third = await t.open({origin: 'user', fresh: false, attach: true});
		assert.equal(t.fake.opens.length, 1);
		third.close();

		const ended: string[] = [];
		first.session.subscribe(e => e.type === 'state' && ended.push(e.state));
		const fourth = await t.open({origin: 'user', fresh: true, attach: false});
		await tick();
		assert.equal(t.fake.opens.length, 2);
		assert.equal(s.closed, 0, 'the first chat stays open');
		assert.deepEqual(ended, []);
		assert.notEqual(first.session.state, 'closed');
		assert.equal(t.host.status().chats, 2);
		assert.equal(currentChat()?.session, t.fake.sessions[1], 'the new chat is the current one');
		second.close();
		fourth.close();
	} finally {
		await t.done();
	}
});

test('"continue" does not join an empty new chat: it opens the last session instead', async () => {
	const t = await start();
	try {
		const first = await t.open();
		const s = t.fake.sessions[0]!;
		(s as unknown as {sessionId: string | undefined}).sessionId = undefined;
		const cont = await t.open({origin: 'user', fresh: false, attach: true});
		assert.equal(t.fake.opens.length, 2, 'opened again, not joined');
		assert.deepEqual(t.fake.opens[1], {origin: 'user', fresh: false, attach: false, keep: false});
		assert.ok(!cont.reattached);
		assert.equal(s.closed, 0, 'the empty chat a window still shows stays');
		first.close();
		cont.close();
	} finally {
		await t.done();
	}
});

test('a refused open reaches the window, and a missing service means HostUnavailable (the window opens it itself)', async () => {
	const t = await start(makeProvider({admit: async () => { throw new Error('An ask is already running'); }}));
	try {
		await assert.rejects(t.open(), /An ask is already running/);
		await assert.rejects(openViaHost('fake', {origin: 'user', fresh: true}, {notice() {}}, {socketPath: path.join(os.tmpdir(), 'no-such-dir-xyz', 'chat.sock')}), HostUnavailable);
		await assert.rejects(openViaHost('other', {origin: 'user', fresh: true}, {notice() {}}, {socketPath: t.socketPath}), /Unknown chat provider/);
	} finally {
		await t.done();
	}
});

test('a send the chat refuses comes back as a notice and a fresh state', async () => {
	const t = await start(makeProvider({session: {send: () => { throw new Error('busy elsewhere'); }}}));
	try {
		const opened = await t.open();
		opened.session.send('x');
		await tick();
		assert.ok(t.notices.includes('busy elsewhere'));
		assert.equal(opened.session.state, 'idle');
		opened.close();
	} finally {
		await t.done();
	}
});

test('the host refuses a folder others can read', async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'chathost-'));
	try {
		await chmod(dir, 0o755);
		const host = new ChatHost({providers: () => undefined});
		await assert.rejects(async () => host.listen(path.join(dir, 'chat.sock')), /not private/);
		await writeFile(path.join(dir, 'x'), '');
	} finally {
		await rm(dir, {recursive: true, force: true});
	}
});

test('frames are checked both ways, lines are capped, and scrubbing reaches every string', () => {
	assert.throws(() => readClientFrame({t: 'open', provider: 'fake', req: {origin: 'root', fresh: true}}), /origin/);
	assert.throws(() => readClientFrame({t: 'open', provider: 'fake', req: {origin: 'user', fresh: true, profile: {}}}), /profile/);
	assert.throws(() => readClientFrame({t: 'rpc', id: '1', op: 'exec'}), /op/);
	assert.equal(readClientFrame({t: 'what'}), undefined);
	assert.deepEqual(readClientFrame({t: 'send', text: 'hi', command: true}), {t: 'send', text: 'hi', command: true});
	assert.throws(() => readHostFrame({t: 'opened', info: {providerId: 'f', projectDir: '/w', admits: ['root']}, snap: {state: 'idle', mode: 'default'}}), /admits/);
	assert.throws(() => readHostFrame({t: 'snap', snap: {state: 'odd', mode: 'default'}}), /state/);
	const decode = createLineDecoder(16);
	assert.deepEqual(decode(Buffer.from('{"a":1}\n{"b"')), [{a: 1}]);
	assert.deepEqual(decode(Buffer.from(':2}\n')), [{b: 2}]);
	assert.throws(() => decode(Buffer.from('x'.repeat(20))), /frame size/);
	assert.deepEqual(scrubDeep({a: ['s', {b: 's', n: 1}]}, s => s.toUpperCase()), {a: ['S', {b: 'S', n: 1}]});
});

test("the chat's console commands run in the window that shows it, with its confirmations; without a window, in the service", async () => {
	const fake = makeProvider();
	const t = await start(fake);
	try {
		const runs: string[] = [];
		const windowBridge = {
			list: () => [{name: 'task', description: 'Tasks', policy: 'safe' as const, subcommands: []}],
			run: async (req: {line: string; confirm?: (r: {line: string; command: string; caller: string; question?: string}) => Promise<boolean>}) => {
				runs.push(req.line);
				const ok = await req.confirm?.({line: req.line, command: 'task', caller: 'yena', question: 'Really?'});
				return {status: ok ? ('ok' as const) : ('declined' as const), output: `ran ${req.line}`, truncated: false, ms: 1};
			},
		};
		const opened = await openViaHost('fake', {origin: 'user', fresh: true}, {notice() {}}, {socketPath: t.socketPath, bridge: windowBridge});
		await tick();
		assert.deepEqual(t.host.bridge.list().map(c => c.name), ['task']);
		const asked: string[] = [];
		const result = await t.host.bridge.run({line: 'task list', caller: 'yena', confirm: async r => (asked.push(r.question ?? ''), true)});
		assert.deepEqual(runs, ['task list']);
		assert.deepEqual(asked, ['Really?']);
		assert.equal(result.status, 'ok');
		assert.equal(result.output, 'ran task list');

		opened.close();
		await tick();
		assert.deepEqual(t.host.bridge.list(), []);
		assert.equal((await t.host.bridge.run({line: 'x', caller: 'yena'})).status, 'off');
	} finally {
		await t.done();
	}
});

test("a provider call reaches the provider in the service; a provider without one refuses", async () => {
	const calls: unknown[] = [];
	const fake = makeProvider();
	(fake.provider as {hostCall?: (op: string, arg: unknown) => Promise<unknown>}).hostCall = async (op, arg) => {
		calls.push([op, arg]);
		return op === 'echo' ? {back: 'sk-secret'} : undefined;
	};
	const t = await start(fake);
	try {
		const opened = await t.open();
		assert.deepEqual(await opened.session.providerCall!('echo', {model: 'x'}), {back: 'sk-secret'});
		assert.deepEqual(calls, [['echo', {model: 'x'}]]);
		await assert.rejects(Promise.resolve().then(() => readClientFrame({t: 'call', id: '1', op: 'bad op'})), /op/);
		opened.close();
	} finally {
		await t.done();
	}
	const plain = await start();
	try {
		const opened = await plain.open();
		await assert.rejects(opened.session.providerCall!('x'), /not supported/);
		opened.close();
	} finally {
		await plain.done();
	}
});

test('a window adds the extras of its provider to a hosted chat and drops them when it leaves', async () => {
	const t = await start();
	const {viaHost} = await import('../src/hub.js');
	let disposed = 0;
	(t.fake.provider as {hostedExtras?: unknown}).hostedExtras = () => ({pin: {current: () => 'work', subscribe: () => () => {}}, dispose: () => void disposed++});
	try {
		const p = viaHost(t.fake.provider, t.socketPath, noopLog);
		const opened = (await p.open({origin: 'user', fresh: true}, {print() {}, notice() {}, wait: async () => false}))!;
		assert.equal(opened.pin?.current(), 'work');
		assert.equal(opened.hosted, true);
		opened.close();
		assert.equal(disposed, 1);
		assert.equal(p.id, 'fake');
	} finally {
		await t.done();
	}
});

test('a window talks only to a socket in a private folder of its own user', async () => {
	const {trustedSocket} = await import('../src/host/client.js');
	const t = await start();
	try {
		assert.equal(trustedSocket(t.socketPath), undefined);
		await chmod(path.dirname(t.socketPath), 0o755);
		assert.equal(trustedSocket(t.socketPath), 'folder');
		await assert.rejects(openViaHost('fake', {origin: 'user', fresh: true}, {notice() {}}, {socketPath: t.socketPath}), HostUnavailable);
		await chmod(path.dirname(t.socketPath), 0o700);
		assert.equal(trustedSocket(t.socketPath, (process.getuid?.() ?? 0) + 1), 'folder');
	} finally {
		await t.done();
	}
});

test('an empty provider (the yena app) means the open chat, else the one in the Chat settings', async () => {
	const fake = makeProvider();
	const dir = await mkdtemp(path.join(os.tmpdir(), 'chathost-'));
	await chmod(dir, 0o700);
	const socketPath = path.join(dir, 'chat.sock');
	let asked = 0;
	const host = new ChatHost({providers: id => (id === fake.provider.id ? fake.provider : undefined), defaultProvider: async () => (asked++, fake.provider.id)});
	await host.listen(socketPath);
	try {
		const a = await openViaHost('', {origin: 'user', fresh: false, attach: true}, {notice: () => {}}, {socketPath});
		assert.equal(fake.opens.length, 1);
		assert.equal(asked, 1, 'nothing was open: the settings chose');
		fake.sessions[0]!.emit({type: 'sent', text: 'hi'});
		const b = await openViaHost('', {origin: 'user', fresh: false, attach: true}, {notice: () => {}}, {socketPath});
		assert.equal(fake.opens.length, 1, 'joined the open chat');
		assert.equal(asked, 1, 'the open chat chose');
		assert.ok(b.reattached);
		a.close();
		b.close();
	} finally {
		await host.close();
		await rm(dir, {recursive: true, force: true});
	}
});

test('history: the last messages of the open chat, redacted and cut, for a window without its files (the yena app)', async () => {
	const {connect} = await import('node:net');
	const asked: {id: string; limit?: number}[] = [];
	const t = await start(
		makeProvider({
			opened: {scrub: x => x.replaceAll('sk-secret', '[key]')},
			history: async (id, o) => (asked.push({id, ...(o?.limit !== undefined && {limit: o.limit})}), [{role: 'user', text: 'hi sk-secret'}, {role: 'assistant', text: 'x'.repeat(20_000)}]),
		}),
	);
	try {
		const sock = connect(t.socketPath);
		const frames: Record<string, unknown>[] = [];
		const decode = createLineDecoder();
		sock.on('data', (d: Buffer) => frames.push(...(decode(d) as Record<string, unknown>[])));
		const send = (f: object) => sock.write(`${JSON.stringify(f)}\n`);
		const until = async (pred: () => boolean) => {
			for (let i = 0; i < 100 && !pred(); i++) await tick(10);
		};
		send({t: 'hello', v: 1});
		send({t: 'open', provider: 'fake', req: {origin: 'user', fresh: false, attach: true}});
		await until(() => frames.some(f => f.t === 'opened'));
		send({t: 'rpc', id: 'h1', op: 'history', arg: '2'});
		send({t: 'rpc', id: 'h2', op: 'history', arg: '500'});
		await until(() => frames.filter(f => f.t === 'rpc').length === 2);
		const rpcs = frames.filter(f => f.t === 'rpc') as {id: string; ok: boolean; value?: {role: string; text: string}[]; error?: string}[];
		const h1 = rpcs.find(r => r.id === 'h1');
		const h2 = rpcs.find(r => r.id === 'h2');
		assert.deepEqual(asked, [{id: 'aaaaaaaa-1111', limit: 2}]);
		assert.equal(h1?.ok, true);
		assert.equal(h1?.value?.[0]?.text, 'hi [key]');
		assert.equal(h1?.value?.[1]?.text.length, 16 * 1024 + 1);
		assert.equal(h2?.ok, false);
		assert.match(String(h2?.error), /1 to 100/);
		sock.destroy();
	} finally {
		await t.done();
	}
});

test('over a stream already open (the yena app\'s tunnel) the chat opens at once; its transcript, branch and files come from the service', async () => {
	const {connect} = await import('node:net');
	const project = await mkdtemp(path.join(os.tmpdir(), 'chatproj-'));
	await writeFile(path.join(project, 'a.ts'), 'x');
	await import('node:fs/promises').then(fs => fs.mkdir(path.join(project, '.git'))).then(() => writeFile(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/feature/x\n'));
	const t = await start(
		makeProvider({
			projectDir: project,
			opened: {scrub: x => x.replaceAll('sk-secret', '[key]')},
			detail: async () => ['said sk-secret', {kind: 'text', text: 'y'.repeat(300_000)}, ...Array.from({length: 10}, () => 'z'.repeat(300_000))],
		}),
	);
	try {
		const sock = connect(t.socketPath);
		await new Promise<void>(r => sock.once('connect', () => r()));
		let chat: RemoteChat | undefined;
		const opened = await openOverStream(sock, 'fake', {origin: 'user', fresh: true, attach: true}, {notice: () => {}}, {onChat: c => (chat = c)});
		assert.ok(chat);
		assert.equal(opened.session, chat);
		assert.equal(await chat.branch(), 'feature/x');
		assert.deepEqual(await chat.files(), ['a.ts']);
		const detail = (await chat.detail()) as unknown[];
		assert.ok(JSON.stringify(detail).length < 2.2 * 1024 * 1024);
		assert.match(String(detail[0]), /earlier part of this chat is too long/);
		assert.ok(!JSON.stringify(detail).includes('sk-secret'));
		opened.close();
	} finally {
		await t.done();
		await rm(project, {recursive: true, force: true});
	}
});

test('the yena app\'s window: the live Bash panel and the pin come from the service, `!` lines run in the project folder there', async () => {
	const {connect} = await import('node:net');
	const project = await mkdtemp(path.join(os.tmpdir(), 'chatproj-'));
	const subs = new Set<() => void>();
	let snap: ShellSnapshot = {calls: []};
	let pinName: string | undefined = 'work';
	const pinSubs = new Set<() => void>();
	let disposed = 0;
	const t = await start(
		makeProvider({
			projectDir: project,
			opened: {scrub: x => x.replaceAll('sk-secret', '[key]')},
			hostFeeds: () => ({
				shell: {feed: {get: () => snap, subscribe: cb => (subs.add(cb), () => void subs.delete(cb))}, hasTmp: true},
				pin: {current: () => pinName, subscribe: cb => (pinSubs.add(cb), () => void pinSubs.delete(cb))},
				dispose: () => void disposed++,
			}),
		}),
	);
	try {
		const sock = connect(t.socketPath);
		await new Promise<void>(r => sock.once('connect', () => r()));
		let chat: RemoteChat | undefined;
		const opened = await openOverStream(sock, 'fake', {origin: 'user', fresh: true, attach: true}, {notice: () => {}}, {onChat: c => (chat = c)});
		assert.ok(chat && opened.shell && opened.pin);
		assert.equal(opened.shell.hasTmp, true);
		await waitFor(() => opened.pin!.current() === 'work');

		let shown = 0;
		opened.shell.feed.subscribe(() => shown++);
		snap = {calls: [{toolUseId: 't1', command: 'echo sk-secret', startedAt: 1, lines: ['a', 'sk-secret'], bytes: 10, bound: 'file'}]};
		for (const cb of subs) cb();
		for (const cb of subs) cb();
		await waitFor(() => opened.shell!.feed.get().calls.length === 1);
		assert.deepEqual(opened.shell.feed.get().calls[0]!.lines, ['a', '[key]']);
		assert.equal(shown, 1);
		pinName = undefined;
		for (const cb of pinSubs) cb();
		await waitFor(() => opened.pin!.current() === undefined);

		const out: string[] = [];
		const run = await chat.runShell({command: 'pwd; echo sk-secret; exit 3', signal: new AbortController().signal, onOutput: (_s, text) => out.push(text)});
		assert.equal(run.outcome, 'exited');
		assert.equal(run.exitCode, 3);
		assert.match(run.stdout, new RegExp(path.basename(project)));
		assert.ok(!run.stdout.includes('sk-secret') && !out.join('').includes('sk-secret'));
		const ac = new AbortController();
		const slow = chat.runShell({command: 'sleep 30', signal: ac.signal});
		setTimeout(() => ac.abort(), 100);
		assert.equal((await slow).outcome, 'stopped');

		opened.close();
		assert.equal(disposed, 0, 'the chat stays open in the service when a window leaves');
	} finally {
		await t.done();
		await rm(project, {recursive: true, force: true});
	}
	assert.equal(disposed, 1, 'its live parts end with the chat');
});

async function waitFor(ok: () => boolean, ms = 3000): Promise<void> {
	const end = Date.now() + ms;
	while (!ok()) {
		if (Date.now() > end) throw new Error('timed out waiting');
		await new Promise(r => setTimeout(r, 10));
	}
}

test('a module chat opens in the service from the yena app: the host binds its session, keeps what the view showed, gives it back', async () => {
	const {connect} = await import('node:net');
	const data = await mkdtemp(path.join(os.tmpdir(), 'chatprof-'));
	const store = createProfileStore({dataDir: data});
	const profile = {id: 'clan', owner: 'clan', noun: 'clan', args: ['skeptic'], appendSystemPrompt: 'M.', mainTools: ['Agent'], agents: {skeptic: {description: 'd', prompt: 'p', label: 'Skeptic', tone: 'teal' as const}}};
	const t = await start(makeProvider({session: {sessionId: 'abcdef01-0000-4000-8000-000000000001'}}), store);
	try {
		const sock = connect(t.socketPath);
		await new Promise<void>(r => sock.once('connect', () => r()));
		let chat: RemoteChat | undefined;
		const opened = await openOverStream(sock, 'fake', {origin: 'user', fresh: true, attach: false, profile}, {notice: () => {}}, {onChat: c => (chat = c)});
		assert.ok(chat);
		assert.deepEqual(t.fake.opens[0]?.profile, profile, 'the provider opens it with the profile');
		assert.equal(currentChat()?.profile?.id, 'clan', 'the service\'s commands know it is a module chat');
		const s = t.fake.sessions[0]!;
		s.emit({type: 'ui', event: {kind: 'session', sessionId: s.sessionId!}} as never);
		let bound: Awaited<ReturnType<ProfileStore['lookup']>>;
		const until = Date.now() + 2000;
		while (!(bound = await store.lookup(s.sessionId!)) && Date.now() < until) await new Promise(r => setTimeout(r, 10));
		assert.deepEqual({id: bound?.id, owner: bound?.owner, args: bound?.args}, {id: 'clan', owner: 'clan', args: ['skeptic']});
		chat.record({n: 1, kind: 'line', agent: 'skeptic', text: 'I doubt it'});
		chat.record({n: 1, kind: 'silence'});
		let lines = await chat.lines();
		for (let i = 0; i < 100 && lines.length < 2; i++) lines = (await new Promise(r => setTimeout(r, 10)), await chat.lines());
		assert.deepEqual(lines.map(l => ('agent' in l ? l.agent : l.kind)), ['skeptic', 'silence']);
		opened.close();

		const bad = connect(t.socketPath);
		await new Promise<void>(r => bad.once('connect', () => r()));
		await assert.rejects(openOverStream(bad, 'fake', {origin: 'unattended', fresh: true, profile}, {notice: () => {}}), /only from the user/);
	} finally {
		await t.done();
		await rm(data, {recursive: true, force: true});
	}
	assert.throws(() => readClientFrame({t: 'open', provider: 'x', req: {origin: 'user', fresh: true, profile: {id: 'Bad'}}}), /profile/);
	assert.throws(() => readClientFrame({t: 'record', record: {n: -1, kind: 'silence'}}), /n/);
});

test('without a profile store the host refuses a module chat', async () => {
	const {connect} = await import('node:net');
	const t = await start();
	try {
		const sock = connect(t.socketPath);
		await new Promise<void>(r => sock.once('connect', () => r()));
		const profile = {id: 'clan', owner: 'clan', appendSystemPrompt: 'M.', mainTools: ['Agent'], agents: {a: {description: 'd', prompt: 'p', label: 'A', tone: 'teal' as const}}};
		await assert.rejects(openOverStream(sock, 'fake', {origin: 'user', fresh: true, profile}, {notice: () => {}}), /Module chats do not open here/);
	} finally {
		await t.done();
	}
});

const ids = ['aaaaaaaa-0001', 'aaaaaaaa-0002', 'aaaaaaaa-0003', 'aaaaaaaa-0004', 'aaaaaaaa-0005', 'aaaaaaaa-0006', 'aaaaaaaa-0007', 'aaaaaaaa-0008', 'aaaaaaaa-0009', 'aaaaaaaa-0010'];

/** A fake whose every open gets a session of its own (the resume's id, else the next of `ids`). */
function parallelFake(): Fake {
	let n = 0;
	const fake = makeProvider({opened: {scrub: t => t.replaceAll('sk-secret', '[key]')}});
	const open = fake.provider.open.bind(fake.provider);
	fake.provider.open = async (req, env) => {
		const opened = await open(req, env);
		const s = opened!.session as unknown as {sessionId: string | undefined};
		s.sessionId = req.resume ?? ids[n++];
		return opened;
	};
	return fake;
}

test('chats run side by side: a resume of a held session joins it; the list shows each with its questions', async () => {
	const t = await start(parallelFake());
	try {
		const a = await t.open({origin: 'user', fresh: true, attach: false});
		const sa = t.fake.sessions[0]!;
		sa.state = 'running';
		const b = await t.open({origin: 'user', fresh: true, attach: false});
		assert.equal(t.fake.opens.length, 2, 'a new chat opens while the first works');
		const sb = t.fake.sessions[1]!;
		(sa as unknown as {pendingPermissions: PermissionRequest[]}).pendingPermissions = [tool];
		sa.emit({type: 'permission-requested', request: tool, pending: 1});
		await tick();
		const list = t.host.list();
		assert.equal(list.length, 2);
		assert.equal(list[0]!.sessionId, sb.sessionId, 'the current chat first');
		assert.deepEqual(list.map(c => c.pending), [0, 1]);
		assert.equal(t.host.status().waiting, 1);

		a.close();
		b.close();
		const again = await t.open({origin: 'user', fresh: false, resume: sa.sessionId!});
		assert.equal(t.fake.opens.length, 2, 'the held session is joined, never opened a second time');
		assert.ok(again.reattached);
		assert.equal(again.session.pendingPermissions.length, 1, 'its question waits for the window');
		const fork = await t.open({origin: 'user', fresh: false, resume: sa.sessionId!, fork: true});
		assert.equal(t.fake.opens.length, 3, 'a fork is a new session');
		again.close();
		fork.close();

		// At the start of the app ("chat": fresh, attach) the chat with a question is joined first.
		sa.state = 'idle';
		const atStart = await t.open({origin: 'user', fresh: true, attach: true});
		assert.equal(atStart.session.pendingPermissions.length, 1);
		atStart.close();
	} finally {
		await t.done();
	}
});

test('a chat nobody wrote in ends when another opens, also one that has a session id from its start (Grok, Gemini)', async () => {
	const t = await start(parallelFake());
	try {
		const fresh = {origin: 'user', fresh: true, attach: false} as const;
		const empty = await t.open(fresh);
		assert.notEqual(empty.session.sessionId, undefined);
		const written = await t.open(fresh);
		const resumed = await t.open({origin: 'user', fresh: false, attach: false, resume: 'bbbbbbbb-2222'});
		const shown = await t.open(fresh);
		t.fake.sessions[1]!.emit({type: 'sent', text: 'hi'});
		for (const w of [empty, written, resumed]) w.close();
		await tick();
		await t.open(fresh);
		assert.deepEqual(t.fake.sessions.map(s => s.closed), [1, 0, 0, 0, 0], 'only the empty one no window shows');
		assert.equal(shown.session.state, 'idle');
		const back = await t.open({origin: 'user', fresh: false, attach: true});
		assert.equal(back.session.sessionId, t.fake.sessions[1]!.sessionId, '"continue" joins the one written in, not a newer empty one');
	} finally {
		await t.done();
	}
});

test('past the most chats the oldest idle one without a window ends; chats that work or are shown are never too many', async () => {
	const {MAX_CHATS} = await import('../src/host/server.js');
	const t = await start(parallelFake());
	try {
		const windows: OpenedChat[] = [];
		for (let i = 0; i < MAX_CHATS; i++) windows.push(await t.open({origin: 'user', fresh: true, attach: false}));
		for (const s of t.fake.sessions) s.emit({type: 'sent', text: 'hi'});
		assert.equal(t.host.status().chats, MAX_CHATS);
		windows[0]!.close();
		windows[1]!.close();
		await tick();
		await t.open({origin: 'user', fresh: true, attach: false});
		assert.equal(t.host.status().chats, MAX_CHATS);
		assert.equal(t.fake.sessions[0]!.closed, 1, 'the oldest idle chat without a window ended');
		assert.equal(t.fake.sessions[1]!.closed, 0);
		for (let i = 0; i < 3; i++) await t.open({origin: 'user', fresh: true, attach: false});
		assert.equal(t.host.status().chats, MAX_CHATS + 2, 'one more idle one ended, the shown ones stay');
	} finally {
		await t.done();
	}
});

/** A window over a stream that the test can cut, which makes it again when let (the yena app's tunnel). */
async function streamWindow(t: Awaited<ReturnType<typeof start>>, req: Parameters<typeof openOverStream>[2] = {origin: 'user', fresh: true, attach: true}) {
	const {connect} = await import('node:net');
	const made = async () => {
		const sock = connect(t.socketPath);
		await new Promise<void>(r => sock.once('connect', () => r()));
		return sock;
	};
	let current = await made();
	let gate: Promise<void> = Promise.resolve();
	let open: () => void = () => {};
	let remakes = 0;
	const notices: string[] = [];
	let chat: RemoteChat | undefined;
	const opened = await openOverStream(current, 'fake', req, {notice: n => notices.push(n)}, {
		onChat: c => (chat = c),
		reconnect: async () => {
			await gate;
			remakes++;
			current = await made();
			return current;
		},
	});
	return {
		opened,
		chat: chat!,
		notices,
		get remakes() {
			return remakes;
		},
		/** Cuts the stream; the window joins again only once `let` is called. */
		cut() {
			gate = new Promise(r => (open = r));
			current.destroy();
		},
		let: () => open(),
	};
}

test('a window that lost its stream joins its chat again: what it missed comes in order, questions too, and what it wrote meanwhile goes out', async () => {
	const t = await start(parallelFake());
	try {
		const w = await streamWindow(t);
		const s = t.fake.sessions[0]!;
		const got: ChatEvent[] = [];
		const caught: boolean[] = [];
		w.opened.session.subscribe(e => {
			got.push(e);
			caught.push(w.chat.catchingUp);
		});
		s.emit({type: 'ui', event: {kind: 'text', messageId: 'm', text: 'one'}});
		await tick();
		w.cut();
		await tick();
		assert.notEqual(w.chat.state, 'closed', 'the chat waits to join again instead of ending');
		assert.equal(w.chat.reconnecting, true);
		s.state = 'running';
		s.emit({type: 'state', state: 'running'});
		s.emit({type: 'ui', event: {kind: 'text', messageId: 'm', text: 'two sk-secret'}});
		(s as unknown as {pendingPermissions: PermissionRequest[]}).pendingPermissions = [tool];
		s.emit({type: 'permission-requested', request: tool, pending: 1});
		w.chat.setMode('plan');
		w.let();
		await tick(800);
		assert.equal(w.chat.reconnecting, false);
		assert.equal(w.remakes, 1);
		const texts = got.flatMap(e => (e.type === 'ui' && e.event.kind === 'text' ? [e.event.text] : []));
		assert.deepEqual(texts, ['one', 'two [key]'], 'each event once, in order, redacted');
		assert.equal(caught[0], false);
		assert.ok(caught.length > 2 && caught.slice(1).every(c => c), 'what it missed comes at once, marked so the view shows it unpaced');
		assert.equal(w.chat.catchingUp, false);
		assert.ok(got.some(e => e.type === 'permission-requested'));
		assert.equal(w.chat.state, 'running');
		assert.equal(w.chat.pendingPermissions.length, 1);
		assert.deepEqual(s.modes, ['plan'], 'what the window wrote while away went out once it was back');
		assert.equal(t.fake.opens.length, 1, 'joined, never opened again');
		assert.deepEqual(w.notices, []);

		// Answered elsewhere while away: the question goes away in this window too.
		w.cut();
		await tick();
		(s as unknown as {pendingPermissions: PermissionRequest[]}).pendingPermissions = [];
		s.emit({type: 'permission-resolved', id: 'p1', pending: 0});
		w.let();
		await tick(800);
		assert.equal(w.chat.pendingPermissions.length, 0);
		assert.ok(got.some(e => e.type === 'permission-resolved'));
		w.opened.close();
	} finally {
		await t.done();
	}
});

test('a window away longer than the chat\'s log is told it missed some; a chat that ended meanwhile ends in the window', async () => {
	const {LOG_LIMITS} = await import('../src/host/event-log.js');
	const limits = LOG_LIMITS as {events: number};
	const kept = limits.events;
	const t = await start(parallelFake());
	try {
		limits.events = 2;
		const w = await streamWindow(t);
		const s = t.fake.sessions[0]!;
		w.cut();
		await tick();
		for (const text of ['a', 'b', 'c', 'd']) s.emit({type: 'ui', event: {kind: 'text', messageId: 'm', text}});
		w.let();
		await tick(800);
		assert.ok(w.notices.some(n => n.includes('not shown here')), 'told it missed some');
		assert.notEqual(w.chat.state, 'closed');

		w.cut();
		await tick();
		await new Promise<void>(r => setTimeout(r, 10));
		s.state = 'closed';
		s.emit({type: 'state', state: 'closed'});
		await tick();
		w.let();
		await tick(800);
		assert.equal(w.chat.state, 'closed');
		assert.ok(w.notices.some(n => n.includes('ended')));
	} finally {
		limits.events = kept;
		await t.done();
	}
});

test('pictures reach the session with their message, and a made file comes back', async () => {
	const image = {mediaType: 'image/png' as const, data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'};
	const {makeSession} = await import('./helpers/fake-provider.js');
	const got: unknown[] = [];
	const session = makeSession({takesImages: true, file: async id => (id === 'f1' ? image : undefined)});
	session.send = (text, o) => void got.push([text, o?.images]);
	const t = await start(makeProvider({session}));
	try {
		const chat = (await t.open()).session as RemoteChat;
		assert.equal(chat.takesImages, true);
		chat.send('see [Image #1]', {images: [image]});
		await tick();
		assert.deepEqual(got, [['see [Image #1]', [image]]]);
		assert.deepEqual(await chat.file('f1'), image);
		await assert.rejects(chat.file('f2'), /not there/);
	} finally {
		await t.done();
	}
});

test('a session that takes no pictures: the window refuses the send', async () => {
	const t = await start();
	try {
		const chat = (await t.open()).session as RemoteChat;
		assert.equal(chat.takesImages, false);
		assert.throws(() => chat.send('see', {images: [{mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'}]}), /does not take pictures/);
	} finally {
		await t.done();
	}
});

test('a message into a running answer: a session with no steering gives it back for the queue; one with steering takes it', async () => {
	const {makeSession} = await import('./helpers/fake-provider.js');
	const steered: string[] = [];
	const late = () => { throw new Error('the turn just ended'); };
	for (const [over, back] of [[{}, true], [{steer: (text: string) => void steered.push(text)}, false], [{steer: late}, true]] as const) {
		const session = makeSession({state: 'running', ...over});
		if (!('steer' in over)) delete session.steer;
		const t = await start(makeProvider({session}));
		try {
			const chat = (await t.open()).session as RemoteChat;
			const events: unknown[] = [];
			chat.subscribe(e => void events.push(e));
			chat.steer('and this too');
			await tick();
			assert.deepEqual(events.filter(e => (e as {type: string}).type === 'steer-failed'), back ? [{type: 'steer-failed', text: 'and this too'}] : []);
			assert.deepEqual(t.notices.filter(n => /message while/.test(n)), []);
		} finally {
			await t.done();
		}
	}
	assert.deepEqual(steered, ['and this too']);
});

test('what waits in every chat is offered to the outputs, redacted, and answered from there', async () => {
	const t = await start();
	try {
		const opened = await t.open();
		const s = t.fake.sessions[0]!;
		const question: PermissionRequest = {kind: 'question', id: 'q1', seq: 2, questions: [{question: 'Use sk-secret?', header: 'Key', multiSelect: false, options: []}]};
		(s as unknown as {pendingPermissions: PermissionRequest[]}).pendingPermissions = [tool, question];
		const answers: unknown[] = [];
		s.answerPermission = (id, d) => (answers.push([id, d]), true);
		const [first, second] = t.host.waiting();
		assert.equal(first!.windows, 1);
		assert.deepEqual((first!.request as typeof tool).input, {command: 'echo [key]'});
		opened.close();
		await tick();
		assert.equal(t.host.waiting()[0]!.windows, 0);
		assert.equal(second!.answer({kind: 'answers', answers: {'Use [key]?': 'no'}}), true);
		assert.deepEqual(answers, [['q1', {kind: 'answers', answers: {'Use sk-secret?': 'no'}}]], 'under the words the session asked with');
	} finally {
		await t.done();
	}
});

const ui = (event: Extract<ChatEvent, {type: 'ui'}>['event']): ChatEvent => ({type: 'ui', event});
const joinReq = {origin: 'user' as const, fresh: true, attach: true};

/** A window that shows the chat (the yena app's): it listens once `listen` is called, as its view does once drawn. */
async function viewWindow(t: Awaited<ReturnType<typeof start>>, req: Parameters<typeof openViaHost>[1] = joinReq) {
	const notices: string[] = [];
	const opened = await openViaHost('fake', req, {notice: n => notices.push(n), view: true}, {socketPath: t.socketPath});
	const chat = opened.session as RemoteChat;
	const got: ChatEvent[] = [];
	const told: {late: boolean; at: number | undefined}[] = [];
	return {
		opened,
		chat,
		got,
		told,
		notices,
		listen() {
			chat.subscribe(e => {
				got.push(e);
				told.push({late: chat.catchingUp, at: chat.eventAt});
			});
			chat.listening();
		},
		text: () => got.flatMap(e => (e.type === 'ui' && e.event.kind === 'text-delta' ? [e.event.text] : [])).join(''),
		sent: () => got.flatMap(e => (e.type === 'sent' ? [e.text] : [])),
	};
}

const begin = (s: Fake['sessions'][number], text: string): void => {
	s.state = 'running';
	s.emit({type: 'state', state: 'running'});
	s.emit({type: 'sent', text});
};
const finish = (s: Fake['sessions'][number]): void => {
	s.state = 'idle';
	s.emit({type: 'state', state: 'idle'});
	s.emit({type: 'turn-end', outcome: 'ok'});
};

test('a console closed in the middle of a turn and opened again shows the turn from its start, once, with the time it began', async () => {
	const saved = [
		{role: 'user' as const, text: 'first'},
		{role: 'assistant' as const, text: 'old answer'},
		{role: 'user' as const, text: 'go'},
		{role: 'assistant' as const, text: 'part one, saved already'},
	];
	const t = await start({...makeProvider({history: async () => saved})});
	try {
		const w = await viewWindow(t);
		w.listen();
		const s = t.fake.sessions[0]!;
		begin(s, 'first');
		finish(s);
		await tick();
		const began = Date.now();
		begin(s, 'go');
		s.emit(ui({kind: 'text-delta', text: 'part one'}));
		w.opened.close();
		await tick(60);
		s.emit(ui({kind: 'tool-use', toolUseId: 't1', name: 'Bash', input: {command: 'ls'}}));
		s.emit(ui({kind: 'text-delta', text: ', part'}));
		s.emit(ui({kind: 'text-delta', text: ' two'}));

		const back = await viewWindow(t);
		assert.equal(t.fake.opens.length, 1, 'the chat at work, not a new one');
		// It reads the history before its view is there; the chat goes on meanwhile.
		const history = await back.chat.history(40);
		assert.deepEqual(history.map(m => m.text), ['first', 'old answer'], 'the saved history ends where the turn begins');
		s.emit(ui({kind: 'text-delta', text: ', part three'}));
		await tick();
		back.listen();
		assert.deepEqual(back.sent(), ['go']);
		assert.equal(back.text(), 'part one, part two, part three', 'nothing lost, nothing twice');
		assert.ok(back.got.some(e => e.type === 'ui' && e.event.kind === 'tool-use'));
		assert.ok(back.told[0]!.late && Math.abs(back.told[0]!.at! - began) < 40, 'told as it was then');
		s.emit(ui({kind: 'text-delta', text: '!'}));
		await tick();
		assert.deepEqual(back.told.at(-1), {late: false, at: undefined}, 'what comes now is live');
		finish(s);
		await tick();
		back.opened.close();
		await tick();
		await t.open();
		assert.equal(t.fake.opens.length, 2, 'an answer that was seen: a new chat opens, as before');
	} finally {
		await t.done();
	}
});

test('the host keeps the times of the steps: a window that comes later has them, and they stand while no turn runs', async () => {
	const t = await start();
	try {
		const first = await viewWindow(t);
		first.listen();
		const s = t.fake.sessions[0]!;
		const steps = (a: 'in_progress' | 'completed', b: 'pending' | 'in_progress') => {
			const items = [{id: '1', content: 'Read', status: a}, {id: '2', content: 'Write', status: b}];
			(s as unknown as {plan: unknown}).plan = items;
			s.emit(ui({kind: 'plan', items}));
		};
		begin(s, 'go');
		steps('in_progress', 'pending');
		await tick(120);
		steps('completed', 'in_progress');
		await tick(60);
		const told = first.got.flatMap(e => (e.type === 'ui' && e.event.kind === 'plan' ? [e.event.items] : [])).at(-1)!;
		assert.ok(told[0]!.ms! >= 100, JSON.stringify(told));
		assert.ok(told.every(i => i.at === undefined), 'a clock of the host is not sent');
		const second = await t.open({origin: 'user', fresh: false, resume: s.sessionId!});
		const plan = second.session.plan!;
		assert.ok(plan[0]!.ms! >= 100 && plan[1]!.ms! >= 40, JSON.stringify(plan));
		finish(s);
		await tick();
		const a = (await t.open({origin: 'user', fresh: false, resume: s.sessionId!})).session.plan!;
		await tick(60);
		const b = (await t.open({origin: 'user', fresh: false, resume: s.sessionId!})).session.plan!;
		assert.equal(a[1]!.ms, b[1]!.ms);
	} finally {
		await t.done();
	}
});

test('work that ended while the console was closed is shown when it opens, then a new chat opens as before', async () => {
	const t = await start();
	try {
		const w = await viewWindow(t);
		w.listen();
		const s = t.fake.sessions[0]!;
		begin(s, 'go');
		await tick();
		w.opened.close();
		await tick();
		s.emit(ui({kind: 'text', messageId: 'm', text: 'the answer'}));
		finish(s);

		const back = await viewWindow(t);
		back.listen();
		await tick();
		assert.equal(t.fake.opens.length, 1);
		assert.deepEqual(back.sent(), ['go']);
		assert.ok(back.got.some(e => e.type === 'turn-end'));
		assert.ok(back.told.every(x => x.late), 'nothing of it is news');
		assert.equal(back.chat.state, 'idle');
		back.opened.close();
		await tick();
		await viewWindow(t);
		assert.equal(t.fake.opens.length, 2);
	} finally {
		await t.done();
	}
});

test('a turn longer than the log is shown with its message and a note; a question asked meanwhile comes too', async () => {
	const {LOG_LIMITS} = await import('../src/host/event-log.js');
	const limits = LOG_LIMITS as {events: number};
	const kept = limits.events;
	const t = await start();
	try {
		limits.events = 3;
		const w = await viewWindow(t);
		w.listen();
		const s = t.fake.sessions[0]!;
		begin(s, 'go');
		await tick();
		w.opened.close();
		for (const id of ['a', 'b', 'c', 'd']) s.emit(ui({kind: 'text', messageId: id, text: id}));
		(s as unknown as {pendingPermissions: PermissionRequest[]}).pendingPermissions = [tool];
		s.emit({type: 'permission-requested', request: tool, pending: 1});
		const back = await viewWindow(t);
		back.listen();
		await tick();
		assert.deepEqual(back.sent(), ['go']);
		assert.equal(back.got[0]?.type, 'state');
		assert.equal(back.got.filter(e => e.type === 'permission-requested').length, 1);
		assert.ok(back.notices.some(n => n.includes('too long to show')));
	} finally {
		limits.events = kept;
		await t.done();
	}
});

test('events that come late (the computer slept, the link went on) are told with their own time, not as live ones', async () => {
	const {RemoteChat: Remote} = await import('../src/host/remote-chat.js');
	const snap = {state: 'idle' as const, needsNewSession: false, mode: 'default' as const, plan: [], tasks: [], pendingPermissions: [], queued: [], commands: []};
	const socket = {write: () => true, destroy: () => undefined, destroyed: false, writable: true, on: () => undefined};
	// The service's clock is an hour ahead.
	const hour = 3_600_000;
	const chat = new Remote(socket as never, snap, noopLog, () => {}, undefined, {chat: 'a'.repeat(16), seq: 0, now: Date.now() + hour});
	const told: [boolean, number | undefined][] = [];
	chat.subscribe(() => told.push([chat.catchingUp, chat.eventAt]));
	chat.onFrame({t: 'event', event: ui({kind: 'text-delta', text: 'a'}), seq: 1, at: Date.now() + hour - 60_000});
	chat.onFrame({t: 'event', event: ui({kind: 'text-delta', text: 'b'}), seq: 2, at: Date.now() + hour});
	assert.equal(told[0]![0], true);
	assert.ok(Math.abs(told[0]![1]! - (Date.now() - 60_000)) < 200);
	assert.deepEqual(told[1], [false, undefined]);
});

test('the saved history is cut where the shown events begin, also with the same words sent before and none saved yet', async () => {
	const {historyBefore} = await import('../src/host/turns.js');
	const h = (...texts: string[]) => texts.map(x => (x.startsWith('>') ? {role: 'user' as const, text: x.slice(1)} : {role: 'assistant' as const, text: x}));
	const sent = (...texts: string[]) => texts.map((text, i) => ({seq: i + 1, text, frame: {t: 'hello' as const, v: 1}}));
	const cut = (m: ReturnType<typeof h>, s: ReturnType<typeof sent>, from: number) => historyBefore(m, s, from, x => x).length;
	assert.equal(cut(h('>x', 'a', '>go', 'b', '>go', 'c'), sent('x', 'go', 'go'), 2), 4);
	assert.equal(cut(h('>x', 'a', '>go', 'b'), sent('x', 'go', 'go'), 2), 4, 'the new one is not saved yet: the old one stays');
	assert.equal(cut(h('>go', 'b'), sent('go', 'and\nthis'), 0), 0, 'the second one is not saved yet');
	assert.equal(cut(h('>x', 'a'), sent('x'), 1), 2);
	assert.equal(cut(h('>earlier', 'a', '>go', 'b'), sent('go'), 0), 2, 'a chat opened again: nothing sent here before');
});
