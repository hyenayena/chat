import assert from 'node:assert/strict';
import {afterEach, before, after, test} from 'node:test';
import React, {createElement, type ReactElement} from 'react';
import chalk from 'chalk';
import {makeScrub} from '../../src/contract/scrub.js';
import type {PlanItem} from '../../src/public.js';
import {frameClock, setMotionPref, stripStyles} from '../../src/deps/core.js';
import {ChatView, type ChatViewProps} from '../../src/ui/ChatView.js';
import {clearSentHistory} from '../../src/ui/chat-view/sent-history.js';
import {fakeController, mountHarness, type FakeController} from './testkit.js';

void React;
const scrub = makeScrub(s => s);
const ESC = '\u001b';
const ENTER = '\r';
const INVERSE = `${ESC}[7m`;

before(() => {
	chalk.level = 1;
});
after(() => {
	chalk.level = 0;
});

let cleanup: Array<() => void> = [];
afterEach(() => {
	setMotionPref(false);
	for (const fn of cleanup) fn();
	cleanup = [];
	clearSentHistory();
});

function setup(opts: {lateAck?: boolean} = {}, extra: Partial<ChatViewProps> = {}, size = {columns: 60, rows: 12}) {
	const controller: FakeController = fakeController(opts);
	const printed: string[] = [];
	const h = mountHarness(createElement(ChatView, {controller, print: text => void printed.push(text), close: () => {}, scrub, ...extra}), size);
	cleanup.push(() => h.unmount());
	return {controller, printed, ...h};
}

type T = ReturnType<typeof setup>;

async function type(t: T, text: string) {
	t.press(text);
	await t.settle();
	t.press(ENTER);
	await t.settle();
}

const userLines = (t: T, re: RegExp): string[] => t.printed.filter(p => re.test(stripStyles(p)));
const plain = (t: {lastFrame(): string}): string => stripStyles(t.lastFrame());
const fromBottom = (t: {lastFrame(): string}, row: RegExp): number => {
	const lines = plain(t).split('\n');
	return lines.length - 1 - lines.map(l => row.test(l)).lastIndexOf(true);
};

test('a send the provider has not acknowledged shows a sending row and the running status at once', async () => {
	const t = setup({lateAck: true});
	await t.settle();
	const before = fromBottom(t, /^>\s*$/);
	await type(t, 'hello');
	assert.match(plain(t), /> hello · sending…/);
	assert.doesNotMatch(plain(t), /\bidle\b/);
	assert.equal(userLines(t, /> hello/).length, 0, 'nothing is printed before the acknowledgement');
	t.controller.ack();
	await t.settle();
	assert.equal(userLines(t, /> hello/).length, 1);
	assert.doesNotMatch(plain(t), /sending…/);
	assert.equal(fromBottom(t, /^>\s*$/), before, 'the input keeps its place');
});

test('a refused send drops its row, restores the draft and prints the error', async () => {
	const t = setup({lateAck: true});
	await t.settle();
	await type(t, 'hello');
	assert.match(plain(t), /sending…/);
	t.controller.refuse('Not allowed now');
	await t.settle();
	assert.doesNotMatch(plain(t), /sending…/);
	assert.match(plain(t), /^> hello/m, 'the text is back in the input');
	assert.ok(t.printed.some(p => /Not allowed now/.test(stripStyles(p))));
	assert.equal(userLines(t, /> hello/).length, 0);
});

test('a steer shows a sending row too; the acknowledgement prints it once, a failure queues it', async () => {
	const t = setup({lateAck: true});
	await t.settle();
	t.controller.setState('running');
	await t.settle();
	await type(t, 'also this');
	assert.deepEqual(t.controller.calls.steered, ['also this']);
	assert.match(plain(t), /> also this · sending…/);
	t.controller.ack();
	await t.settle();
	assert.doesNotMatch(plain(t), /sending…/);
	assert.equal(userLines(t, /> also this/).length, 1);
	await type(t, 'lost one');
	assert.match(plain(t), /> lost one · sending…/);
	t.controller.steerFail();
	await t.settle();
	assert.doesNotMatch(plain(t), /sending…/);
	assert.match(plain(t), /↳ queued: lost one/);
});

test('a controller that answers synchronously never shows a sending row', async () => {
	const t = setup();
	await t.settle();
	t.press('hello');
	await t.settle();
	t.press(ENTER);
	assert.doesNotMatch(plain(t), /sending…/);
	await t.settle();
	assert.doesNotMatch(plain(t), /sending…/);
	assert.equal(userLines(t, /> hello/).length, 1);
});

test('Esc while a send is unacknowledged says Interrupting… at once', async () => {
	const t = setup({lateAck: true});
	await t.settle();
	await type(t, 'hello');
	t.press(ESC);
	await t.settle(50);
	assert.equal(t.controller.calls.interrupts, 1);
	assert.match(plain(t), /Interrupting…/);
});

const many: PlanItem[] = Array.from({length: 6}, (_, i) => ({id: String(i + 1), content: `Step ${i + 1}`, status: i < 2 ? 'completed' : 'pending'}));

function headerHostFake(columns = 50) {
	const headers: unknown[] = [];
	const listeners: Array<(e: unknown) => boolean | void> = [];
	const host = {
		isFocused: () => true,
		columns: () => columns,
		subscribe: () => () => {},
		move: () => false,
		isHostKey: () => false,
		setHeader: (element: unknown) => void headers.push(element),
		subscribeMouse: (l: (e: unknown) => boolean | void) => {
			listeners.push(l);
			return () => void listeners.splice(listeners.indexOf(l), 1);
		},
	};
	const press = (x: number, y: number) =>
		listeners.at(-1)!({kind: 'press', button: 'left', shift: false, meta: false, ctrl: false, width: columns, height: 7, x, y, region: 'header'});
	return {host, headers, press};
}

async function mountHeader(headers: unknown[]) {
	const header = mountHarness(headers[0] as ReactElement, {columns: 50, rows: 30});
	cleanup.push(() => header.unmount());
	await header.settle();
	return header;
}

test('a click on the plan header flashes its first row inverse and then lets go', async () => {
	const f = headerHostFake();
	const t = setup({}, {host: f.host as never});
	await t.settle();
	t.controller.ui({kind: 'plan', items: many});
	await t.settle();
	const header = await mountHeader(f.headers);
	assert.equal(header.lastFrame().includes(INVERSE), false);
	assert.equal(f.press(2, 0), true);
	await header.settle(20);
	assert.ok(header.lastFrame().includes(`${INVERSE}`), 'inverse right after the click');
	assert.match(stripStyles(header.lastFrame().split("\n")[0]!), /Plan/);
	await header.settle(300);
	assert.equal(header.lastFrame().includes(INVERSE), false, 'flash is over');
	assert.equal(frameClock.size(), 0);
});

test('a click on an agent row inverts it only for a moment', async () => {
	const f = headerHostFake();
	const t = setup({}, {host: f.host as never});
	await t.settle();
	t.controller.setState('running');
	t.controller.ui({kind: 'tool-use', toolUseId: 'a1', name: 'Agent', input: {subagent_type: 'Explore', prompt: 'Prompt of Explore'}});
	await t.settle();
	const header = await mountHeader(f.headers);
	assert.equal(f.press(3, 0), true);
	await header.settle(20);
	const lines = header.lastFrame().split('\n');
	assert.ok(lines[0]!.startsWith(INVERSE), 'the whole row is inverse');
	assert.equal(lines.slice(1).some(l => l.includes(INVERSE)), false, 'no other row is');
	await header.settle(150);
	assert.equal(header.lastFrame().split('\n')[0]!.startsWith(INVERSE), false, 'only the opened agent name stays inverse');
});

test('with reduced motion a header click does not flash', async () => {
	setMotionPref(true);
	const f = headerHostFake();
	const t = setup({}, {host: f.host as never});
	await t.settle();
	t.controller.ui({kind: 'plan', items: many});
	await t.settle();
	const header = await mountHeader(f.headers);
	assert.equal(f.press(2, 0), true);
	await header.settle(20);
	assert.equal(header.lastFrame().includes(INVERSE), false);
});

const sendingRows = (t: T): string[] => plain(t).split('\n').filter(l => l.includes('sending…'));

test('two sends before any acknowledgement show two rows, which leave in order with exactly two prints', async () => {
	const t = setup({lateAck: true}, {}, {columns: 60, rows: 24});
	await t.settle();
	await type(t, 'one');
	await type(t, 'two');
	assert.equal(sendingRows(t).length, 2);
	assert.match(sendingRows(t)[0]!, /> one · sending…/);
	assert.match(sendingRows(t)[1]!, /> two · sending…/);
	assert.equal(t.printed.length, 0);
	t.controller.ack();
	await t.settle();
	assert.equal(sendingRows(t).length, 1);
	assert.match(sendingRows(t)[0]!, /> two/);
	assert.equal(userLines(t, /> one/).length, 1);
	t.controller.ack();
	await t.settle();
	assert.equal(sendingRows(t).length, 0);
	assert.equal(userLines(t, /> one/).length, 1);
	assert.equal(userLines(t, /> two/).length, 1);
});

test('identical texts sent twice print twice', async () => {
	const t = setup({lateAck: true}, {}, {columns: 60, rows: 24});
	await t.settle();
	await type(t, 'same');
	await type(t, 'same');
	assert.equal(sendingRows(t).length, 2);
	t.controller.ack();
	await t.settle();
	assert.equal(sendingRows(t).length, 1);
	t.controller.ack();
	await t.settle();
	assert.equal(sendingRows(t).length, 0);
	assert.equal(userLines(t, /> same/).length, 2);
});

test('a sent event for a text this view never tracked prints once and leaves the sending rows alone', async () => {
	const t = setup({lateAck: true});
	await t.settle();
	await type(t, 'mine');
	t.controller.emit({type: 'sent', text: 'from elsewhere'});
	await t.settle();
	assert.equal(userLines(t, /> from elsewhere/).length, 1);
	assert.match(plain(t), /> mine · sending…/);
	assert.equal(userLines(t, /> mine/).length, 0);
});

test('a refusal while a new draft is being typed puts the refused text before the draft and loses nothing', async () => {
	const t = setup({lateAck: true});
	await t.settle();
	await type(t, 'first');
	t.press('second');
	await t.settle();
	t.controller.refuse('Not allowed now');
	await t.settle();
	const lines = plain(t).split('\n');
	const at = lines.findIndex(l => /^> first\s*$/.test(l));
	assert.ok(at >= 0, 'the refused text is back');
	assert.match(lines[at + 1] ?? '', /second/);
	t.press('!');
	await t.settle();
	assert.match(plain(t), /second!/, 'the cursor sits after the old draft');
	assert.doesNotMatch(plain(t), /sending…/);
});

for (const columns of [40, 120]) {
	test(`sending rows stay within ${columns - 1} columns, keep the suffix and never show a secret (${columns} columns)`, async () => {
		const secretScrub = makeScrub(s => s.replace(/sk-[A-Za-z0-9]+/g, '[redacted]'));
		const t = setup({lateAck: true}, {scrub: secretScrub}, {columns, rows: 20});
		await t.settle();
		await type(t, `${'very long message '.repeat(20)}sk-ABCDEF123456`);
		await type(t, 'sk-ABCDEF123456 head');
		t.press('multi');
		await t.settle();
		const rows = sendingRows(t);
		assert.equal(rows.length, 2);
		for (const row of rows) {
			assert.ok([...row].length <= columns - 1, `row too wide: ${row.length}`);
			assert.ok(row.endsWith(' · sending…'), row);
		}
		assert.doesNotMatch(plain(t), /sk-ABCDEF/);
	});
}

test('a multi-line text shows one sending row with an ellipsis and its suffix', async () => {
	const t = setup({lateAck: true}, {}, {columns: 40, rows: 20});
	await t.settle();
	t.press('alpha');
	await t.settle();
	t.press('\u001b\r');
	await t.settle();
	t.press('beta');
	await t.settle();
	t.press(ENTER);
	await t.settle();
	assert.deepEqual(t.controller.calls.sent, ['alpha\nbeta']);
	const rows = sendingRows(t);
	assert.equal(rows.length, 1);
	assert.match(rows[0]!, /^> alpha … · sending…$/);
});

test('the input keeps its distance from the bottom while sending rows come and go', async () => {
	const t = setup({lateAck: true}, {}, {columns: 60, rows: 20});
	await t.settle();
	const idle = fromBottom(t, /^>\s*$/);
	await type(t, 'one');
	const afterOne = fromBottom(t, /^>\s*$/);
	assert.equal(afterOne, idle, 'the live area does not grow the input away from the bottom');
	const height = (): number => plain(t).split('\n').length;
	const h1 = height();
	await type(t, 'two');
	const h2 = height();
	assert.ok(h2 - h1 <= 1, 'one more row for one more sending row');
	assert.equal(fromBottom(t, /^>\s*$/), idle);
	t.controller.ack();
	t.controller.ack();
	await t.settle();
	assert.equal(fromBottom(t, /^>\s*$/), idle);
	assert.ok(height() <= h2, 'the ack frame does not grow the live area');
});

test('unmounting a chat mid-flash leaves no pending clock task', async () => {
	const f = headerHostFake();
	const t = setup({}, {host: f.host as never});
	await t.settle();
	t.controller.ui({kind: 'plan', items: many});
	await t.settle();
	const header = await mountHeader(f.headers);
	assert.equal(f.press(2, 0), true);
	await header.settle(20);
	header.unmount();
	t.unmount();
	await t.settle(200);
	assert.equal(frameClock.size(), 0);
});
