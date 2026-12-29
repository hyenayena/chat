import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import React, {createElement, type ReactElement} from 'react';
import {frameClock, liveRowCap, setMotionPref, stripStyles} from '../../src/deps/core.js';
import {makeScrub} from '../../src/contract/scrub.js';
import type {PlanItem} from '../../src/public.js';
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

const plan: PlanItem[] = Array.from({length: 8}, (_, i) => ({
	id: String(i + 1),
	content: `Step ${i + 1}`,
	status: i < 2 ? 'completed' : i === 2 ? 'in_progress' : 'pending',
	...(i === 2 && {activeForm: 'Doing step 3'}),
}));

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
	test(`${rows} rows: the plan expands and collapses back in at most 4 header heights each, within the live cap`, async () => {
		const b = await mountBoth(rows);
		b.controller.ui({kind: 'plan', items: plan});
		await b.view.settle(400);
		const collapsed = lineCount(b.header.lastFrame());
		assert.ok(collapsed >= 1);
		assert.equal(b.f.press(2, 0), true);
		const grow = await sample(b, rows, 400);
		const expanded = grow.at(-1)!;
		assert.ok(expanded > collapsed, `${collapsed} -> ${expanded}`);
		assert.ok(distinct(grow.filter(h => h !== collapsed && h !== expanded)) <= 3, grow.join(','));
		assert.deepEqual(grow, [...grow].sort((a, c) => a - c));
		assert.equal(b.f.press(2, 0), true);
		const shrink = await sample(b, rows, 400);
		assert.equal(shrink.at(-1), collapsed);
		assert.deepEqual(shrink, [...shrink].sort((a, c) => c - a));
		assert.ok(distinct(shrink.filter(h => h !== collapsed && h !== expanded)) <= 3, shrink.join(','));
		assert.equal(frameClock.size(), 0);
	});
}

test('a second plan click during the animation only finishes it', async () => {
	const b = await mountBoth(30);
	b.controller.ui({kind: 'plan', items: plan});
	await b.view.settle(400);
	const collapsed = lineCount(b.header.lastFrame());
	b.f.press(2, 0);
	await b.header.settle(20);
	b.f.press(2, 0);
	await b.header.settle(20);
	const finished = lineCount(b.header.lastFrame());
	assert.ok(finished > collapsed);
	await b.header.settle(300);
	assert.equal(lineCount(b.header.lastFrame()), finished, 'still expanded: the second click did not toggle');
});

test('a key finishes the header animation', async () => {
	const b = await mountBoth(30);
	b.controller.ui({kind: 'plan', items: plan});
	await b.view.settle(400);
	const collapsed = lineCount(b.header.lastFrame());
	b.f.press(2, 0);
	await b.header.settle(20);
	const mid = lineCount(b.header.lastFrame());
	b.view.press('a');
	await b.header.settle(20);
	const after = lineCount(b.header.lastFrame());
	assert.ok(after > collapsed && after >= mid);
	await b.header.settle(300);
	assert.equal(lineCount(b.header.lastFrame()), after);
});

test('an agent click during the plan animation opens the agent under the pointer', async () => {
	const b = await mountBoth(40);
	spawn(b.controller, 'a1', 'Explore');
	b.controller.ui({kind: 'plan', items: plan});
	await b.view.settle(400);
	b.f.press(2, 0);
	await b.header.settle(15);
	const lines = stripStyles(b.header.lastFrame()).split('\n');
	const top = lines.findIndex(l => /^. Explore\b/u.test(l));
	assert.ok(top > 0, lines.join('|'));
	b.f.press(3, top);
	await b.view.settle(60);
	assert.match(stripStyles(b.view.lastFrame()), /Subagent Explore · read-only/);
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
	const b = await mountBoth(30);
	b.controller.ui({kind: 'plan', items: plan});
	await b.view.settle(100);
	const collapsed = lineCount(b.header.lastFrame());
	b.f.press(2, 0);
	await b.header.settle(30);
	assert.ok(lineCount(b.header.lastFrame()) > collapsed);
	await b.header.settle(20);
	assert.equal(frameClock.size(), 0);
});
