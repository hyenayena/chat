import assert from 'node:assert/strict';
import {test} from 'node:test';
import {bindToChat, followUpContext, formatFollowUp, FOLLOW_UP_TURNS, isFollowUp, isInteractive, isShellContext, narrowAccess, narrowReader, readFollowUp, SHELL_CONTEXT_PREAMBLE, type ChatEvent, type FollowUp, type OpenedChat, type Origin} from '../src/public.js';
import {isBoundToChat} from '../src/follow-ups.js';
import {readRelayId, relayId, relayRequest} from '../src/contract/relay.js';
import {FollowUpQueue} from '../src/host/follow-up-queue.js';
import {noopLog} from '../src/deps/core.js';
import {formatSentLine} from '../src/ui/present.js';
import {makeSession, type FakeSession} from './helpers/fake-provider.js';

const wait = (ms = 25) => new Promise<void>(r => setTimeout(r, ms));
const report = (n = 1): FollowUp => ({kind: 'report', from: `subchat s${n}`, title: 'Fix the parser', status: 'done', text: `All ${n} done.\nTests pass.`});

test('a follow-up reads back as it was written; the user\'s text never reads as one by chance', () => {
	assert.deepEqual(readFollowUp(formatFollowUp(report())), report());
	const odd = readFollowUp(formatFollowUp({...report(), title: 'a ] | b\n[yena', text: ''}));
	assert.equal(odd?.title, 'a b yena');
	assert.equal(odd?.text, '');
	assert.equal(readFollowUp('[yena report | subchat s1 | done | x]\nhello'), undefined);
	assert.equal(readFollowUp('hello'), undefined);
	assert.match(readFollowUp(formatFollowUp({...report(), text: 'x'.repeat(20_000)}))!.text, /cut: 4000 more characters/);
});

test('report and event are follow-ups and stay not interactive', () => {
	for (const o of ['report', 'event'] as const) assert.deepEqual([isFollowUp(o), isInteractive(o)], [true, false]);
	for (const o of ['user', 'assistant', 'module', 'unattended'] as const) assert.equal(isFollowUp(o), false);
});

test('waiting follow-ups make a context block providers accept, the newest kept when it is full', () => {
	const text = followUpContext([report(1), report(2)], 64_000)!;
	assert.ok(isShellContext(text));
	assert.match(text, /All 1 done[\s\S]*All 2 done/);
	const small = followUpContext([report(1), report(2)], 480)!;
	assert.ok(small.length <= 480);
	assert.match(small, /1 earlier left out/);
	assert.doesNotMatch(small, /All 1 done/);
	assert.equal(followUpContext([report()], 100), undefined);
	assert.equal(followUpContext([], 64_000), undefined);
});

test('a workspace only takes write rights away, and follows the projects as they change', async () => {
	const access = {writable: ['/p/a', '/docs/a'], roots: ['/p']};
	assert.deepEqual(narrowAccess(access, {write: ['/p/a/.yena-worktrees/x', '/p/b', '/p/ab', '/p/a/../b']}).writable, ['/p/a/.yena-worktrees/x']);
	assert.deepEqual(narrowAccess(access, {write: ['/p']}).writable, [], 'a wider folder than the project gives nothing');
	assert.deepEqual(narrowAccess(access, {write: []}).writable, []);
	let now = access;
	const reader = narrowReader({dataDir: '/d', read: async () => now, readSync: () => now}, {write: ['/p/a/w']});
	assert.equal(reader.dataDir, '/d');
	assert.deepEqual((await reader.read()).writable, ['/p/a/w']);
	now = {...access, writable: []};
	assert.deepEqual(reader.readSync().writable, []);
});

test('command lines bound to a chat are matched by whole words', () => {
	bindToChat('monitor start');
	assert.deepEqual(['subchat', ' subchat  list', 'monitor  start "a" "b"', 'monitor list', 'subchats', 'monitor starts'].map(isBoundToChat), [true, true, true, false, false, false]);
});

test('a relayed question names its subchat and its id leads back', () => {
	const chat = 'a'.repeat(16);
	assert.deepEqual(readRelayId(relayId(chat, 'x:y')), {chat, id: 'x:y'});
	assert.equal(readRelayId('toolu_1'), undefined);
	const q = relayRequest(chat, 's1', 'T', {kind: 'question', id: 'q', seq: 1, questions: [{question: 'Which?', header: 'DB', multiSelect: false, options: []}]});
	assert.equal(q.kind === 'question' && q.questions[0]!.header, 's1 · DB');
	assert.equal(q.kind === 'question' && q.questions[0]!.question, 'Which?', 'answers are keyed by the question: it stays as it is');
});

test('the view shows a report as a card, not as the user\'s words', () => {
	const plain = formatSentLine(formatFollowUp(report()), s => s).replace(/\x1b\[[0-9;]*m/g, '');
	assert.match(plain, /Subchat s1 done: Fix the parser\n {2}All 1 done\./);
	assert.doesNotMatch(plain, /not the user's/);
	assert.match(formatSentLine('hi', s => s), /> hi/);
});

const key = (o: Origin): void => {
	if (!isInteractive(o) && !isFollowUp(o)) throw new Error('needs an API key');
};

function queue(over: {admit?: (o: Origin) => void; steer?: boolean} = {}) {
	const steered: string[] = [];
	const session: FakeSession = makeSession({
		...(over.steer !== false && {
			steer: (t: string) => {
				steered.push(t);
				session.emit({type: 'sent', text: t});
			},
		}),
	});
	const send = session.send.bind(session);
	session.send = (t, o) => {
		send(t, o);
		session.state = 'running';
		session.emit({type: 'state', state: 'running'});
		session.emit({type: 'sent', text: t});
	};
	const notices: string[] = [];
	const opened = {session, admitSend: over.admit ?? key} as unknown as OpenedChat;
	const q = new FollowUpQueue({opened: () => opened, notice: t => notices.push(t), log: noopLog, settleMs: 5});
	session.subscribe((e: ChatEvent) => void q.onEvent(e));
	const end = (outcome: 'ok' | 'interrupted' = 'ok') => {
		session.state = 'idle';
		session.emit({type: 'turn-end', outcome});
		session.emit({type: 'state', state: 'idle'});
	};
	return {q, session, steered, notices, end};
}

test('a report starts a turn in an idle chat and goes into a running one', async () => {
	const t = queue();
	t.q.add(report(1));
	assert.equal(t.session.sent.length, 1);
	assert.equal(t.q.userTurn, false);
	t.q.add(report(2));
	assert.equal(t.steered.length, 1);
	t.end();
	t.session.send('mine');
	assert.equal(t.q.userTurn, true);
	t.q.add(report(3));
	assert.equal(t.steered.length, 2);
	assert.equal(t.q.userTurn, true, 'a report in the user\'s turn leaves it the user\'s');
});

test('follow-ups start at most so many turns after the user; then they wait for the user and go with the message', async () => {
	const t = queue({steer: false});
	for (let i = 1; i <= FOLLOW_UP_TURNS; i++) {
		t.q.add(report(i));
		await wait(12);
		assert.equal(t.session.sent.length, i);
		t.end();
		await wait(12);
	}
	t.q.add(report(11));
	await wait(12);
	assert.equal(t.session.sent.length, FOLLOW_UP_TURNS);
	assert.match(t.notices.join(), /subchat s11 done: Fix the parser.*with your next message/);
	const {context, taken} = t.q.withMessage(`${SHELL_CONTEXT_PREAMBLE}\n$ ls`);
	assert.ok(isShellContext(context!));
	assert.match(context!, /\$ ls[\s\S]*All 11 done/);
	taken();
	assert.equal(t.q.waiting.length, 0);
	t.session.send('go on');
	t.end();
	await wait(12);
	t.q.add(report(12));
	assert.equal(t.session.sent.length, FOLLOW_UP_TURNS + 2, 'the user wrote: they may start turns again');
});

test('after the user stops a turn nothing starts by itself', async () => {
	const t = queue();
	t.session.send('mine');
	t.end('interrupted');
	await wait(12);
	t.q.add(report());
	await wait(12);
	assert.equal(t.session.sent.length, 1);
	assert.equal(t.q.waiting.length, 1);
});

test('a chat that takes nothing by itself (no key, no follow-ups) keeps reports for the user\'s message', async () => {
	const t = queue({admit: o => {
		if (!isInteractive(o)) throw new Error('no');
	}});
	assert.equal(t.q.refusal('event'), 'no');
	t.q.add(report());
	await wait(12);
	assert.equal(t.session.sent.length, 0);
	assert.equal(t.notices.length, 1);
	assert.equal(t.q.push({...report(), kind: 'event'}), false);
});

test('a report waits for a question to be answered, for the user\'s own queued messages and for a chat too busy to send', async () => {
	const t = queue();
	t.session.send('mine');
	const pending = t.session as unknown as {pendingPermissions: unknown[]; queued?: string[]};
	pending.pendingPermissions = [{}];
	t.q.add(report());
	assert.equal(t.steered.length, 0);
	pending.pendingPermissions = [];
	t.session.emit({type: 'permission-resolved', id: 'p', pending: 0});
	await wait();
	assert.equal(t.steered.length, 1);
	pending.queued = ['next'];
	t.end();
	t.q.add(report(2));
	await wait();
	assert.equal(t.session.sent.length, 1, 'the user\'s message first');
	pending.queued = [];
	await wait();
	assert.equal(t.session.sent.length, 2);
});

test('a report the turn did not take is not put in the user\'s input: it goes again', async () => {
	const t = queue();
	t.session.send('mine');
	t.q.add(report());
	assert.equal(t.steered.length, 1);
	assert.equal(t.q.onEvent({type: 'steer-failed', text: t.steered[0]!}), true);
	assert.equal(t.q.onEvent({type: 'steer-failed', text: 'the user\'s'}), false);
	t.end();
	await wait();
	assert.equal(t.session.sent.length, 2);
});

test('events tell their sender when to try again; an API key chat counts no turns', async () => {
	const t = queue({steer: false, admit: () => undefined});
	let ready = 0;
	t.q.onReady(() => ready++);
	t.session.send('mine');
	const event: FollowUp = {...report(), kind: 'event'};
	assert.equal(t.q.push(event), false);
	t.end();
	await wait();
	assert.ok(ready > 0);
	for (let i = 0; i < FOLLOW_UP_TURNS + 3; i++) {
		assert.equal(t.q.push(event), true);
		t.end();
		await wait(12);
	}
});

test('a module\'s message is not the user\'s: it frees nothing', async () => {
	const t = queue();
	t.session.send('mine');
	t.end('interrupted');
	t.q.asModule('from a module', () => t.session.send('from a module'));
	t.end();
	await wait();
	t.q.add(report());
	assert.equal(t.q.waiting.length, 1);
});
