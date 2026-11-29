import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import React, {type ReactElement} from 'react';
void React;
import type {MountControl} from '../../../../src/api.js';
import type {OpenedChat} from '../../src/public.js';
import {frameClock, setMotionPref, stripStyles, withColorDepth} from '../../src/kit.js';
import {STARTING_STATUS} from '../../src/chat-start.js';
import {runChatView, type FlowRequest} from '../../src/open-flow.js';
import {BUSY_HINT, MAX_QUEUED} from '../../src/ui/ChatView.js';
import {makeCtx} from '../helpers/fake-ctx.js';
import {makeProvider, type FakeOptions} from '../helpers/fake-provider.js';
import {fakeController, mountHarness, wait} from './testkit.js';

const ENTER = '\r';
const LEFT = '\u001b[D';
const PASTE_START = '\u001b[200~';
const PASTE_END = '\u001b[201~';

let cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup) fn();
	cleanup = [];
	setMotionPref(false);
});

function rig(o: {provider?: FakeOptions; req?: Partial<FlowRequest>} = {}) {
	let release!: () => void;
	const gate = new Promise<void>(r => (release = r));
	const fc = fakeController();
	const events: string[] = [];
	const f = makeProvider({
		...o.provider,
		open: async () => {
			events.push('open-start');
			await gate;
			return {
				session: fc,
				scrub: (s: string) => (o.provider?.redact ?? ((t: string) => t))(s),
				reveal: (s: string) => s,
				projectDir: '/tmp/fake-project',
				detachedWhileRunning: () => false,
				admitSend: () => {},
				close: () => void events.push('close'),
				flush: async () => void events.push('flush'),
				...(o.req?.resume && {resume: o.req.resume}),
			} as unknown as OpenedChat;
		},
	});
	const ctx = makeCtx({mount: false});
	let harness: ReturnType<typeof mountHarness> | undefined;
	let endView = (): void => {};
	let linesAtImmediate = -1;
	ctx.mount = build =>
		new Promise<void>(resolve => {
			const control = {
				close: (endView = () => {
					harness?.unmount();
					resolve();
				}),
				print: (t: string) => void ctx.lines.push(t),
			} as MountControl;
			harness = mountHarness(build(control) as ReactElement);
			events.push('mount');
			setImmediate(() => (linesAtImmediate = ctx.lines.length));
		});
	cleanup.push(() => {
		release();
		endView();
	});
	const done = runChatView(f.provider, {origin: 'user', fresh: true, ...o.req}, ctx, {registerAbort: () => () => {}});
	done.catch(() => {});
	const view = async () => {
		const end = Date.now() + 3000;
		while (!harness && Date.now() < end) await wait(10);
		return harness!;
	};
	const text = () => stripStyles(harness?.lastFrame() ?? '');
	return {release, fc, f, ctx, done, end: () => endView(), events, view, text, lines: () => ctx.lines.map(stripStyles), atImmediate: () => linesAtImmediate};
}

test('keys typed in the same tick as the ready switch are not lost, whatever the timing', async () => {
	for (const delay of [0, 1, 3, 8]) {
		const s = rig();
		const h = await s.view();
		await h.until(() => s.text().includes(STARTING_STATUS));
		h.press('ab');
		await h.until(() => /> ab/.test(s.text()));
		h.press('cd');
		s.release();
		if (delay > 0) await wait(delay);
		h.press('ef');
		await h.until(() => /idle/.test(s.text()));
		h.press('gh');
		await h.until(() => /> abcdefgh/.test(s.text()), 1000);
		assert.match(s.text(), /> abcdefgh/, `delay ${delay}`);
		s.end();
		await s.done;
	}
});

test('the cursor position survives the ready switch', async () => {
	const s = rig();
	const h = await s.view();
	await h.until(() => s.text().includes(STARTING_STATUS));
	h.press('abcd');
	await h.until(() => /> abcd/.test(s.text()));
	h.press(LEFT + LEFT);
	await wait(40);
	s.release();
	await h.until(() => /idle/.test(s.text()));
	h.press('X');
	await h.until(() => /> abXcd/.test(s.text()), 1000);
	assert.match(s.text(), /> abXcd/);
	s.end();
	await s.done;
});

test('a paste while starting is kept after the switch', async () => {
	const s = rig();
	const h = await s.view();
	await h.until(() => s.text().includes(STARTING_STATUS));
	h.press(`${PASTE_START}pasted one${PASTE_END}`);
	await h.until(() => /pasted one/.test(s.text()));
	s.release();
	await h.until(() => /idle/.test(s.text()));
	assert.match(s.text(), /> pasted one/);
	s.end();
	await s.done;
});

test('more than MAX_QUEUED Enter presses while starting show the busy hint and keep the draft; the queue goes out once, in order', async () => {
	const s = rig();
	const h = await s.view();
	await h.until(() => s.text().includes(STARTING_STATUS));
	const name = (i: number) => `msg-${String(i).padStart(2, '0')}`;
	for (let i = 1; i <= MAX_QUEUED; i++) {
		h.press(name(i));
		await h.until(() => s.text().includes(`> ${name(i)}`), 1000);
		h.press(ENTER);
		await h.until(() => !s.text().includes(`> ${name(i)}`), 1000);
	}
	h.press('overflow');
	await h.until(() => /> overflow/.test(s.text()));
	h.press(ENTER);
	await h.until(() => s.text().includes(BUSY_HINT), 1000);
	assert.match(s.text(), /> overflow/);
	assert.deepEqual(s.fc.calls.sent, []);
	s.release();
	await h.until(() => s.fc.calls.sent.length > 0);
	await wait(60);
	const sent: string[] = [...s.fc.calls.sent];
	assert.equal(sent.length, 1);
	assert.deepEqual(
		sent[0]!.split('\n\n'),
		Array.from({length: MAX_QUEUED}, (_, i) => name(i + 1)),
	);
	assert.match(s.text(), /> overflow/);
	const printed = s.lines().join('\n');
	for (let i = 1; i <= MAX_QUEUED; i++) assert.ok((printed.match(new RegExp(name(i), 'g')) ?? []).length <= 1, `${name(i)} printed more than once`);
	assert.ok(!s.text().includes('↳ queued'), 'the queue rows are gone once sent');
	s.end();
	await s.done;
});

test('a secret in the pre-read title and history is redacted in the skeleton frame and in the printed history', async () => {
	const s = rig({
		provider: {
			redact: t => t.replaceAll('hunter2', '***'),
			titles: {'sess-1': 'title hunter2'},
			history: async () => [
				{role: 'user', text: 'my password is hunter2'},
				{role: 'assistant', text: 'ok hunter2 noted'},
			],
		},
		req: {fresh: false, resume: 'sess-1'},
	});
	const h = await s.view();
	await h.until(() => s.text().includes(STARTING_STATUS));
	await wait(40);
	assert.doesNotMatch(s.text(), /hunter2/);
	const printed = s.lines().join('\n');
	assert.doesNotMatch(printed, /hunter2/);
	assert.match(printed, /my password is \*\*\*/);
	s.release();
	await h.until(() => /idle/.test(s.text()));
	assert.doesNotMatch(s.text(), /hunter2/);
	assert.doesNotMatch(s.lines().join('\n'), /hunter2/);
	s.end();
	await s.done;
});

test('resume: the history is printed in the mount tick, before the open starts, and only once', async () => {
	const s = rig({
		provider: {
			history: async () => [
				{role: 'user', text: 'old question'},
				{role: 'assistant', text: 'old answer'},
			],
		},
		req: {fresh: false, resume: 'sess-1'},
	});
	const h = await s.view();
	await h.until(() => s.text().includes(STARTING_STATUS));
	await wait(40);
	assert.ok(s.atImmediate() >= 3, `history lines printed by the next macrotask, got ${s.atImmediate()}`);
	assert.ok(s.events.indexOf('mount') < s.events.indexOf('open-start'));
	const before = s.lines().length;
	s.release();
	await h.until(() => /idle/.test(s.text()));
	await wait(40);
	assert.equal(s.lines().length, before);
	const printed = s.lines().join('\n');
	assert.equal((printed.match(/old question/g) ?? []).length, 1);
	assert.equal((printed.match(/old answer/g) ?? []).length, 1);
	assert.equal((printed.match(/Resumed — earlier messages above\./g) ?? []).length, 1);
	assert.ok(printed.indexOf('old question') < printed.indexOf('old answer'));
	s.end();
	await s.done;
});

const rowsBelowInput = (frame: string): number => {
	const lines = frame.split('\n');
	let at = -1;
	lines.forEach((l, i) => {
		if (/^> /.test(l) || l === '>') at = i;
	});
	return at < 0 ? -1 : lines.length - 1 - at;
};

test('the input row keeps its distance from the bottom and the live area its height across the ready switch', async () => {
	const s = rig();
	const h = await s.view();
	await h.until(() => s.text().includes(STARTING_STATUS));
	await wait(60);
	const seen = h.chunks.length;
	const starting = s.text();
	s.release();
	await h.until(() => /idle/.test(s.text()));
	await wait(60);
	const ready = s.text();
	assert.ok(rowsBelowInput(starting) >= 0);
	assert.equal(rowsBelowInput(ready), rowsBelowInput(starting));
	assert.equal(ready.split('\n').length, starting.split('\n').length);
	for (const chunk of h.chunks.slice(seen)) {
		const plain = stripStyles(chunk);
		if (plain.replace(/\s/g, '') === '') continue;
		assert.equal(rowsBelowInput(plain), rowsBelowInput(starting));
		assert.equal(plain.split('\n').length, starting.split('\n').length);
	}
	s.end();
	await s.done;
});

const statusRows = (chunks: string[]): Set<string> =>
	new Set(chunks.map(c => c.split('\n').find(l => stripStyles(l).includes(STARTING_STATUS))).filter((r): r is string => r !== undefined));

test('with motion the starting status shimmers and holds a clock subscriber', () =>
	withColorDepth('truecolor', async () => {
		setMotionPref(false);
		const s = rig();
		const h = await s.view();
		await h.until(() => s.text().includes(STARTING_STATUS));
		await wait(400);
		assert.ok(statusRows(h.chunks).size > 1, 'the status row changes styling over time');
		assert.ok(frameClock.size() >= 1);
		s.release();
		await h.until(() => /idle/.test(s.text()));
		s.end();
		await s.done;
	}));

test('reduced motion: the starting status has no shimmer and no clock subscriber stays once ready and idle', () =>
	withColorDepth('truecolor', async () => {
		setMotionPref(true);
		const s = rig();
		const h = await s.view();
		await h.until(() => s.text().includes(STARTING_STATUS));
		await wait(400);
		const rows = [...statusRows(h.chunks)].map(r => r.replace(/[⠁-⣿]/gu, ''));
		assert.ok(rows.length >= 1);
		assert.equal(new Set(rows).size, 1, 'one fixed styling of the status row');
		s.release();
		await h.until(() => /idle/.test(s.text()));
		await wait(200);
		assert.equal(frameClock.size(), 0);
		s.end();
		await s.done;
	}));
