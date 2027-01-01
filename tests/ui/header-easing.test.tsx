import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import React, {createElement, type ReactElement} from 'react';
import {liveRowCap, setMotionPref, stripStyles} from '../../src/deps/core.js';
import {makeScrub} from '../../src/contract/scrub.js';
import {ChatView} from '../../src/ui/ChatView.js';
import {clearSentHistory} from '../../src/ui/chat-view/sent-history.js';
import {fakeController, mountHarness} from './testkit.js';

void React;
const scrub = makeScrub(s => s);

let cleanup: Array<() => void> = [];
afterEach(() => {
	setMotionPref(false);
	for (const fn of cleanup) fn();
	cleanup = [];
	clearSentHistory();
});

function hostFake(columns: number) {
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
		listeners.at(-1)!({kind: 'press', button: 'left', shift: false, meta: false, ctrl: false, width: columns, height: 60, x, y, region: 'header'});
	return {host, headers, press};
}

const spawn = (controller: ReturnType<typeof fakeController>, id: string, type: string) =>
	controller.ui({kind: 'tool-use', toolUseId: id, name: 'Agent', input: {subagent_type: type, prompt: `Prompt of ${type}`}});

async function mountBoth(rows: number, columns = 60) {
	const f = hostFake(columns);
	const controller = fakeController();
	const view = mountHarness(createElement(ChatView, {controller, print: () => {}, close: () => {}, scrub, host: f.host as never}), {columns, rows});
	cleanup.push(() => view.unmount());
	await view.settle(40);
	const header = mountHarness(f.headers.at(-1) as ReactElement, {columns, rows});
	cleanup.push(() => header.unmount());
	await header.settle(40);
	return {f, controller, view, header};
}

const WIDTH = 60;
/** A click on the mark at the end of the first agent's row: folds and unfolds the list. */
const fold = (b: Both): boolean | void => b.f.press(WIDTH - 2, 0);
const many = async (b: Both): Promise<void> => {
	for (let i = 1; i <= 6; i++) spawn(b.controller, `a${i}`, `Worker${i}`);
	await b.view.settle(400);
};

type Both = Awaited<ReturnType<typeof mountBoth>>;

const lineCount = (frame: string): number => (stripStyles(frame).trim() === '' ? 0 : stripStyles(frame).replace(/\n+$/, '').split('\n').length);

async function sample(b: Both, rows: number, ms: number): Promise<number[]> {
	const heights: number[] = [];
	for (let t = 0; t < ms; t += 10) {
		const header = lineCount(b.header.lastFrame());
		const live = lineCount(b.view.lastFrame());
		assert.ok(header + live <= Math.max(liveRowCap(rows), 1) + 1, `${rows} rows: ${header} + ${live}`);
		heights.push(header);
		await b.header.settle(10);
	}
	return heights;
}

const distinct = (list: number[]): number => new Set(list).size;

for (const rows of [24, 50]) {
	test(`${rows} rows: the agents fold and unfold in at most 4 header heights each, within the live cap`, async () => {
		const b = await mountBoth(rows);
		await many(b);
		const open = lineCount(b.header.lastFrame());
		assert.ok(open > 1);
		assert.equal(fold(b), true);
		const shrink = await sample(b, rows, 400);
		assert.equal(shrink.at(-1), 1);
		assert.match(stripStyles(b.header.lastFrame()), /6 agents · 6 working · ▸/);
		assert.deepEqual(shrink, [...shrink].sort((a, c) => c - a));
		assert.ok(distinct(shrink.filter(h => h !== open && h !== 1)) <= 3, shrink.join(','));
		assert.equal(fold(b), true);
		const grow = await sample(b, rows, 400);
		assert.equal(grow.at(-1), open);
		assert.deepEqual(grow, [...grow].sort((a, c) => a - c));
		assert.ok(distinct(grow.filter(h => h !== open && h !== 1)) <= 3, grow.join(','));
	});
}

test('a key finishes the header animation', async () => {
	const b = await mountBoth(40);
	await many(b);
	fold(b);
	await b.header.settle(20);
	b.view.press('a');
	await b.header.settle(20);
	assert.equal(lineCount(b.header.lastFrame()), 1);
	await b.header.settle(300);
	assert.equal(lineCount(b.header.lastFrame()), 1);
});

test('Ctrl+F folds what is over the conversation and brings it back', async () => {
	const b = await mountBoth(40);
	await many(b);
	const open = lineCount(b.header.lastFrame());
	b.view.press('\u0006');
	await b.header.settle(300);
	assert.equal(lineCount(b.header.lastFrame()), 1);
	spawn(b.controller, 'late', 'Late');
	await b.header.settle(300);
	assert.match(stripStyles(b.header.lastFrame()), /7 agents/, 'it stays folded');
	b.view.press('\u0006');
	await b.header.settle(300);
	assert.equal(lineCount(b.header.lastFrame()), open + 1);
});

test('an agent click while the list unfolds opens the agent under the pointer', async () => {
	const b = await mountBoth(40);
	await many(b);
	fold(b);
	await b.view.settle(400);
	fold(b);
	await b.header.settle(15);
	assert.match(stripStyles(b.header.lastFrame()).split('\n')[0]!, /Worker1/);
	b.f.press(3, 0);
	await b.view.settle(60);
	assert.match(stripStyles(b.view.lastFrame()), /Subagent Worker1 · read-only/);
});

test('an added agent row grows the panel in at most 4 heights', async () => {
	const b = await mountBoth(40);
	spawn(b.controller, 'a1', 'Explore');
	await b.view.settle(400);
	const before = lineCount(b.header.lastFrame());
	for (const [id, type] of [['a2', 'Coder'], ['a3', 'Tester'], ['a4', 'Writer'], ['a5', 'Review']] as const) spawn(b.controller, id, type);
	const heights = await sample(b, 40, 400);
	assert.ok(heights.at(-1)! > before, `${before} -> ${heights.at(-1)}`);
	assert.ok(distinct(heights.filter(h => h !== before && h !== heights.at(-1))) <= 3, heights.join(','));
});

test('reduced motion changes the header at once', async () => {
	setMotionPref(true);
	const b = await mountBoth(40);
	await many(b);
	fold(b);
	await b.header.settle(30);
	assert.equal(lineCount(b.header.lastFrame()), 1);
});
