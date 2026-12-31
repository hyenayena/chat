import assert from 'node:assert/strict';
import {chmod, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {currentChat} from '../src/current.js';
import {noopLog} from '../src/deps/core.js';
import {openViaHost} from '../src/host/client.js';
import {COMEBACK_MAX_AGE_MS, comebackNote, createOpenChats, OPEN_CHATS_FILE, readReloaded} from '../src/host/comeback.js';
import {ChatHost} from '../src/host/server.js';
import {createSubStore} from '../src/host/subchat-store.js';
import {readFollowUp, type ChatEvent, type ChatProvider, type OpenRequest, type PermissionRequest} from '../src/public.js';
import {makeProvider} from './helpers/fake-provider.js';
import {type Live, liveSession} from './helpers/live-session.js';

const wait = (ms = 40) => new Promise<void>(r => setTimeout(r, ms));
async function until(ok: () => boolean, what: string, ms = 5000): Promise<void> {
	const end = Date.now() + ms;
	while (!ok()) {
		if (Date.now() > end) throw new Error(`timed out: ${what}`);
		await wait(10);
	}
}

const ask: PermissionRequest = {kind: 'tool', id: 'p1', seq: 1, toolName: 'Bash', input: {command: 'ls'}, cwd: '/w', highlights: [], defaultToNo: false, always: false, oversize: false};
const question: PermissionRequest = {kind: 'question', id: 'q1', seq: 2, questions: [{question: 'Which sk-secret?', header: '', multiSelect: false, options: []}]};
const user = {};

type Run = {provider: ChatProvider; sessions: Live[]; opens: OpenRequest[]};

/** A yena whose provider module and chat module can be loaded again, as `mod reload` does it. */
async function yena(o: {late?: () => Promise<void>} = {}) {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'comeback-'));
	await chmod(dir, 0o700);
	const socketPath = path.join(dir, 'chat.sock');
	const file = path.join(dir, OPEN_CHATS_FILE);
	let made = 0;
	/** The provider's module, loaded anew: other code, no sessions. */
	const load = (): Run => {
		const run: Run = {provider: undefined as unknown as ChatProvider, sessions: [], opens: []};
		run.provider = makeProvider({
			open: async req => {
				run.opens.push(req);
				await o.late?.();
				const session = liveSession(`session-${++made}`, {mode: req.mode ?? 'default'});
				if (req.resume) (session as {sessionId?: string}).sessionId = req.resume;
				run.sessions.push(session);
				return {session, scrub: t => t.replaceAll('sk-secret', '[key]'), reveal: t => t, projectDir: '/w', detachedWhileRunning: () => false, admitSend: () => undefined, close: () => session.close(), flush: async () => undefined, ...(req.resume && {resume: req.resume})};
			},
		}).provider;
		return run;
	};
	const t = {
		dir,
		file,
		now: load(),
		installed: true,
		host: undefined as unknown as ChatHost,
		notices: [] as string[],
		async up() {
			const open = createOpenChats(dir, noopLog);
			t.host = new ChatHost({
				providers: id => (id === 'fake' && t.installed ? t.now.provider : undefined),
				settleMs: 5,
				open,
				subchats: {store: createSubStore(dir), workplace: async () => undefined, limit: async () => 4},
			});
			const left = open.take();
			if (left) t.host.restore(left.chats);
			await t.host.listen(socketPath);
			return left;
		},
		/** The module of the provider is taken down; its sessions close as its dispose does it. */
		down() {
			const old = t.now;
			t.installed = false;
			t.host.providerGone('fake');
			for (const s of old.sessions) s.close();
			return old;
		},
		back() {
			t.now = load();
			t.installed = true;
		},
		open: (req: OpenRequest = {origin: 'user', fresh: true}) => openViaHost('fake', req, {notice: n => t.notices.push(n)}, {socketPath}),
		async done() {
			await t.host.close();
			await rm(dir, {recursive: true, force: true});
		},
	};
	await t.up();
	return t;
}

const loaded = (...names: string[]) => ({loaded: names, failed: []});

test('the module of the model is loaded again in the middle of a turn: the window stays, the same session goes on and the assistant is told', async () => {
	const t = await yena();
	try {
		const w = await t.open({origin: 'user', fresh: true, model: 'm2'});
		const seen: ChatEvent[] = [];
		w.session.subscribe(e => seen.push(e));
		w.session.send('fix the module');
		await wait();
		const old = t.down();
		await wait();
		assert.equal(w.session.state, 'running', 'nothing closes while the module is away');
		t.back();
		await t.host.bringBack(loaded('fake 0.2.0'));
		await until(() => t.now.sessions[0]?.sent.length === 1, 'the turn goes on');
		assert.equal(old.sessions.length, 1);
		assert.equal(t.now.opens.length, 1);
		assert.equal(t.now.opens[0]!.resume, 'session-1');
		assert.equal(t.now.opens[0]!.model, 'm2');
		assert.equal(t.now.opens[0]!.fresh, false);
		const note = readFollowUp(t.now.sessions[0]!.sent[0]!.text)!;
		assert.equal(note.from, 'yena');
		assert.equal(note.status, 'reloaded');
		assert.match(note.text, /fake 0\.2\.0/);
		assert.match(note.text, /cut off/);
		await wait();
		assert.ok(seen.some(e => e.type === 'turn-end' && e.outcome === 'interrupted'));
		assert.ok(!seen.some(e => e.type === 'state' && e.state === 'closed'));
		assert.equal(currentChat()?.session, t.now.sessions[0]);
		// The window drives the new session.
		t.now.sessions[0]!.end();
		await wait();
		w.session.send('and now?');
		await until(() => t.now.sessions[0]!.sent.length === 2, 'a message reaches the new session');
		assert.equal(t.host.status().chats, 1);
	} finally {
		await t.done();
	}
});

test('a chat that was idle comes back without a turn; the note goes with the next message of the user', async () => {
	const t = await yena();
	try {
		const w = await t.open();
		w.session.send('hi');
		await wait();
		t.now.sessions[0]!.end();
		await wait();
		t.down();
		// Written while the module is away.
		w.session.send('next');
		await wait();
		t.back();
		await t.host.bringBack(loaded('fake 0.2.0'));
		await until(() => t.now.sessions[0]?.sent.length === 1, 'the message goes out');
		const sent = t.now.sessions[0]!.sent[0]!;
		assert.equal(sent.text, 'next');
		assert.match(sent.context ?? '', /fake 0\.2\.0/);
		assert.doesNotMatch(sent.context ?? '', /cut off/);
		assert.equal(t.now.sessions[0]!.sent.length, 1, 'the note starts no turn of its own');
	} finally {
		await t.done();
	}
});

test('the chat module itself is loaded again: the window joins the same chat in the new host, numbers go on, the turn goes on', async () => {
	const t = await yena();
	try {
		const w = await t.open();
		const seen: ChatEvent[] = [];
		w.session.subscribe(e => seen.push(e));
		w.session.send('go');
		await wait();
		t.now.sessions[0]!.say('one');
		await wait();
		const id = t.host.list()[0]!.id;
		await t.host.close({keep: true});
		assert.equal(t.now.sessions[0]!.closed, 1);
		assert.notEqual(w.session.state, 'closed');
		t.back();
		const left = await t.up();
		assert.equal(left?.why, 'reload');
		await assert.rejects(readFile(t.file), /ENOENT/, 'read once');
		await t.host.bringBack(loaded('chat 0.8.0', 'fake 0.1.0'));
		await until(() => t.now.sessions[0]?.sent.length === 1, 'the turn goes on');
		assert.equal(t.host.list()[0]!.id, id);
		assert.equal(t.now.opens[0]!.resume, 'session-1');
		t.now.sessions[0]!.say('two');
		const texts = (): string[] => seen.flatMap(e => (e.type === 'ui' && e.event.kind === 'text' ? [e.event.text] : []));
		await until(() => texts().length === 2, 'the window hears the new session');
		assert.deepEqual(texts(), ['one', 'two']);
		assert.ok(seen.some(e => e.type === 'turn-end' && e.outcome === 'interrupted'));
		assert.ok(!t.notices.some(n => /is not shown here/.test(n)), t.notices.join('|'));
		t.now.sessions[0]!.end();
		await wait();
		w.session.send('more');
		await until(() => t.now.sessions[0]!.sent.length === 2, 'the window drives it');
		w.close();
	} finally {
		await t.done();
	}
});

test('all of yena starts again: chats left open come back also with no window, and the first window is told', async () => {
	const t = await yena();
	try {
		const w = await t.open();
		w.session.send('go');
		await wait();
		t.host.saveOpen();
		const kept = await readFile(t.file, 'utf8');
		// The process ends here; nothing of it is closed in order.
		await t.host.close();
		await writeFile(t.file, kept);
		t.back();
		const left = await t.up();
		assert.equal(left?.why, 'open');
		await t.host.bringBack({restart: true, loaded: [], failed: []});
		await until(() => t.now.sessions[0]?.sent.length === 1, 'it goes on with no window');
		assert.equal(readFollowUp(t.now.sessions[0]!.sent[0]!.text)!.status, 'restarted');
		assert.match(t.now.sessions[0]!.sent[0]!.text, /All of yena was started again/);
	} finally {
		await t.done();
	}
});

test('notes an idle chat holds stay notes over the next reloads: they start no turn, and the same one is not told twice', async () => {
	const t = await yena();
	try {
		const w = await t.open();
		w.session.send('hi');
		await wait();
		t.now.sessions[0]!.end();
		await wait();
		for (const v of ['0.2.0', '0.2.0', '0.3.0']) {
			t.down();
			t.back();
			await t.host.bringBack(loaded(`fake ${v}`));
		}
		await t.host.close({keep: true});
		t.back();
		await t.up();
		await t.host.bringBack({restart: true, loaded: [], failed: []});
		await wait(150);
		assert.equal(t.now.sessions[0]!.sent.length, 0);
		await until(() => w.session.state === 'idle', 'the window is back');
		w.session.send('next');
		await until(() => t.now.sessions[0]!.sent.length === 1, 'the message goes out');
		const context = t.now.sessions[0]!.sent[0]!.context ?? '';
		assert.equal(context.split('yena loaded these modules again').length - 1, 2);
		assert.match(context, /All of yena was started again/);
	} finally {
		await t.done();
	}
});

test('questions that waited are taken from the windows and named in the note, redacted', async () => {
	const t = await yena();
	try {
		const w = await t.open();
		w.session.send('go');
		await wait();
		t.now.sessions[0]!.ask(ask);
		t.now.sessions[0]!.ask(question);
		await wait();
		assert.equal(w.session.pendingPermissions.length, 2);
		t.down();
		await wait();
		assert.equal(w.session.pendingPermissions.length, 0);
		t.back();
		await t.host.bringBack(loaded('fake 0.2.0'));
		await until(() => t.now.sessions[0]?.sent.length === 1, 'the turn goes on');
		const {text} = t.now.sessions[0]!.sent[0]!;
		assert.match(text, /a permission for Bash/);
		assert.match(text, /a question: Which \[key\]\?/);
		assert.doesNotMatch(text, /sk-secret/);
	} finally {
		await t.done();
	}
});

for (const whole of [false, true]) {
	test(`subchats go on after a reload of ${whole ? 'the chat module' : 'their module'}: the working one with a note, the queued one starts, a report still comes`, async () => {
		const t = await yena();
		try {
			const w = await t.open();
			w.session.send('go');
			await wait();
			const {subs, main} = t.host.subchats(user);
			for (let i = 1; i <= 4; i++) await subs.start(main, {title: `T${i}`, task: `task ${i}`, provider: t.now.provider});
			await wait();
			assert.deepEqual(subs.of(main).map(s => s.status), ['working', 'working', 'working', 'queued']);
			// One is idle by then, one asks.
			t.now.sessions[2]!.say('done two');
			t.now.sessions[2]!.end();
			await until(() => subs.of(main)[3]!.status === 'working', 'the fourth starts');
			t.now.sessions[1]!.ask(ask);
			await wait();
			assert.equal(w.session.pendingPermissions.length, 1);
			if (whole) {
				await t.host.close({keep: true});
				t.back();
				await t.up();
			} else {
				t.down();
				await wait();
				assert.equal(w.session.pendingPermissions.length, 0, 'the question of a subchat goes from the main chat');
				t.back();
			}
			await t.host.bringBack(loaded('fake 0.2.0'));
			await until(() => t.now.sessions.filter(s => s.sent.length > 0).length === 4, 'the main chat and three subchats go on');
			const again = t.host.subchats(user);
			const all = again.subs.of(again.main);
			assert.deepEqual(all.map(s => [s.name, s.status]), [['s1', 'working'], ['s2', 'idle'], ['s3', 'working'], ['s4', 'working']]);
			const one = t.now.sessions.find(s => s.sessionId === 'session-2')!;
			assert.match(one.sent[0]!.text, /cut off/);
			assert.match(one.sent[0]!.text, /a permission for Bash/);
			const mainNow = t.now.sessions.find(s => s.sessionId === 'session-1')!;
			one.say('finished one');
			one.end();
			await until(() => mainNow.steered.length > 0, 'its report comes');
			assert.equal(readFollowUp(mainNow.steered.at(-1)!)!.text, 'finished one');
			w.close();
		} finally {
			await t.done();
		}
	});
}

test('work on two levels goes on after a reload of the chat module: who gave it, its agents, its marks and its past stay', async () => {
	const t = await yena();
	try {
		const w = await t.open();
		w.session.send('go');
		await wait();
		const {subs, main} = t.host.subchats(user);
		const lead = await subs.start(main, {title: 'Lead', task: 'lead', provider: t.now.provider, nested: true, agents: ['explore'], asksUp: true, role: 'leader', context: 'the whole job'});
		await wait();
		const coder = await subs.start(lead.chat!, {title: 'Coder', task: 'code', provider: t.now.provider, agents: [], asksUp: true, role: 'coder'});
		await wait();
		subs.mark(coder, 'asks');
		Object.assign(coder, {tokens: 900, agentTokens: 400});
		const before = subs.took(coder);
		await t.host.close({keep: true});
		t.back();
		await t.up();
		await t.host.bringBack(loaded('chat'));
		await until(() => t.now.sessions.filter(s => s.sent.length > 0).length === 3, 'all three go on');
		const again = t.host.subchats(user);
		assert.deepEqual(again.subs.of(again.main).map(s => s.name), ['s1']);
		const [one, two] = again.subs.allOf(again.main);
		assert.deepEqual([one!.name, two!.name, two!.up === one!.id, two!.parent === one!.chat, two!.mark], ['s1', 's1.1', true, true, 'asks']);
		const after = again.subs.took(two!);
		assert.deepEqual([after.tokens, after.agentTokens], [900, 400]);
		assert.ok(before.ms.work > 0 && after.ms.work >= before.ms.work, 'its times go on');
		assert.deepEqual(again.subs.tree(again.main).map(n => [n.name, n.role, n.context]), [['s1', 'leader', 'the whole job'], ['s1.1', 'coder', 'code']]);
		const opened = t.now.opens.filter(r => r.asksUp);
		assert.deepEqual(opened.map(r => r.agents), [['explore'], undefined]);
		// Its report goes to who gave the work, not to the user's chat.
		const mainNow = t.now.sessions.find(s => s.sessionId === 'session-1')!;
		const [leadNow, coderNow] = ['session-2', 'session-3'].map(id => t.now.sessions.find(s => s.sessionId === id)!);
		coderNow!.say('coded');
		coderNow!.end();
		await until(() => leadNow!.steered.length > 0, 'its report comes');
		assert.match(leadNow!.steered[0]!, /coded/);
		assert.equal(mainNow.steered.length, 0);
		w.close();
	} finally {
		await t.done();
	}
});

test('a module that does not load: the chat waits, the window is told why, and it goes on after the next reload', async () => {
	const t = await yena();
	try {
		const w = await t.open();
		w.session.send('go');
		await wait();
		t.down();
		await t.host.bringBack({loaded: [], failed: [{name: 'fake', reason: 'SyntaxError: x'}]});
		await wait();
		assert.ok(t.notices.some(n => /fake did not load: SyntaxError: x/.test(n)), t.notices.join('|'));
		assert.notEqual(w.session.state, 'closed');
		t.back();
		await t.host.bringBack(loaded('fake 0.2.1'));
		await until(() => t.now.sessions[0]?.sent.length === 1, 'it goes on');
	} finally {
		await t.done();
	}
});

test('a module that was removed ends its chats', async () => {
	const t = await yena();
	try {
		const w = await t.open();
		w.session.send('go');
		await wait();
		t.down();
		await t.host.bringBack(loaded());
		await until(() => w.session.state === 'closed', 'the window is told');
		assert.equal(t.host.status().chats, 0);
	} finally {
		await t.done();
	}
});

test('a stop pressed while the module is away holds: the chat comes back and waits', async () => {
	const t = await yena();
	try {
		const w = await t.open();
		w.session.send('go');
		await wait();
		t.down();
		void w.session.interrupt();
		await wait();
		t.back();
		await t.host.bringBack(loaded('fake 0.2.0'));
		await wait(100);
		assert.equal(t.now.sessions[0]!.sent.length, 0);
		assert.equal(w.session.state, 'idle');
	} finally {
		await t.done();
	}
});

test('a chat that reloads again and again right after it comes back stops going on by itself', async () => {
	const t = await yena();
	try {
		const w = await t.open();
		w.session.send('go');
		await wait();
		let went = 0;
		for (let i = 0; i < 8; i++) {
			t.down();
			t.back();
			await t.host.bringBack(loaded('fake 0.2.0'));
			await wait();
			went += t.now.sessions[0]!.sent.length;
		}
		assert.ok(went >= 4 && went <= 5, `went on ${went} times`);
		assert.equal(w.session.state, 'idle');
	} finally {
		await t.done();
	}
});

test('the module goes once more while the chat opens: it waits for the last one', async () => {
	let hold: Promise<void> | undefined;
	const t = await yena({late: () => hold ?? Promise.resolve()});
	try {
		const w = await t.open();
		w.session.send('go');
		await wait();
		t.down();
		t.back();
		let release = (): void => undefined;
		hold = new Promise(r => (release = r));
		const first = t.host.bringBack(loaded('fake 0.2.0'));
		await wait();
		const middle = t.down();
		t.back();
		hold = undefined;
		release();
		await first;
		await t.host.bringBack(loaded('fake 0.3.0'));
		await until(() => t.now.sessions[0]?.sent.length === 1, 'it goes on in the last one');
		assert.equal(middle.sessions[0]!.sent.length, 0);
		assert.ok(middle.sessions[0]!.closed > 0);
		assert.equal(w.session.state, 'running');
	} finally {
		await t.done();
	}
});

test('a chat nobody wrote in comes back as a new one, with no note', async () => {
	const t = await yena();
	try {
		const w = await t.open();
		t.down();
		t.back();
		await t.host.bringBack(loaded('fake 0.2.0'));
		assert.equal(t.now.opens[0]!.resume, undefined);
		assert.equal(t.now.opens[0]!.fresh, true);
		w.session.send('first');
		await until(() => t.now.sessions[0]!.sent.length === 1, 'it takes messages');
		assert.equal(t.now.sessions[0]!.sent[0]!.context, undefined);
	} finally {
		await t.done();
	}
});

test('a local window gives up when the service does not come back; an ordinary stop ends it at once', async () => {
	const t = await yena();
	try {
		const w = await openViaHost('fake', {origin: 'user', fresh: true}, {notice: n => t.notices.push(n)}, {socketPath: path.join(t.dir, 'chat.sock'), rejoinMs: 100});
		w.session.send('go');
		await wait();
		await t.host.close({keep: true});
		await until(() => w.session.state === 'closed', 'it gives up');
		await t.up();
		await t.host.bringBack(loaded('chat 0.8.0'));
		const other = await t.open();
		await t.host.close();
		await until(() => other.session.state === 'closed', 'told at once', 300);
	} finally {
		await t.done();
	}
});

test('the file of open chats: read once, not when old, and what does not fit is left out', async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'openchats-'));
	try {
		let now = 1_000_000_000;
		const open = createOpenChats(dir, noopLog, () => now);
		const chat = {id: '0123456789abcdef', provider: 'fake', origin: 'user' as const, mode: 'default' as const, running: true, used: true, seq: 7, startedAt: 1, lastActive: 2, wanted: true, unseen: false, current: true, asked: [], waiting: [], quiet: [], quick: 0, backAt: 0, session: 's-1', write: ['/w'], subs: []};
		open.save([chat], 'reload');
		assert.deepEqual(open.take(), {chats: [chat], why: 'reload'});
		assert.equal(open.take(), undefined);
		open.save([chat], 'open');
		now += COMEBACK_MAX_AGE_MS + 1;
		assert.equal(open.take(), undefined);
		const file = path.join(dir, OPEN_CHATS_FILE);
		await writeFile(file, '{');
		assert.equal(open.take(), undefined);
		await writeFile(file, JSON.stringify({v: 1, at: now, why: 'open', chats: [{...chat, id: '../x'}, {...chat, session: '../../etc'}, {...chat, write: ['relative'], tools: 'all'}, {...chat, profile: {bad: true}}]}));
		const read = open.take()!.chats;
		assert.equal(read.length, 2, 'a bad id and a bad profile are left out');
		assert.equal(read[0]!.session, undefined);
		assert.deepEqual(read[1]!.write, []);
		assert.deepEqual(read[1]!.tools, []);
		open.save([chat], 'open');
		open.save([], 'open');
		assert.equal(open.take(), undefined, 'nothing open leaves no file');
	} finally {
		await rm(dir, {recursive: true, force: true});
	}
});

test('the note names what was loaded and what was not; an unknown word of the host names nothing', () => {
	const note = comebackNote({loaded: ['chat 0.8.0', 'claude 0.9.0'], failed: [{name: 'web', reason: 'no\nfile'}]}, {running: false, asked: []});
	assert.match(note.text, /chat 0\.8\.0, claude 0\.9\.0/);
	assert.match(note.text, /web did not load: no file/);
	assert.doesNotMatch(note.text, /cut off/);
	assert.deepEqual(readReloaded('x'), {loaded: [], failed: []});
	assert.deepEqual(readReloaded({loaded: ['a 1', 3], failed: [{name: 'b', reason: 'r'}, {name: 1}]}), {loaded: ['a 1'], failed: [{name: 'b', reason: 'r'}]});
});
