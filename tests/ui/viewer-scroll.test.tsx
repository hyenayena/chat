import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import React, {createElement} from 'react';
import {makeScrub} from '../../src/contract/scrub.js';
import {ChatView, type ChatViewProps} from '../../src/ui/ChatView.js';
import {clearSentHistory} from '../../src/ui/chat-view/sent-history.js';
import {frameClock, setMotionPref} from '../../src/deps/core.js';
import {fakeController, mountHarness, type FakeController} from './testkit.js';

void React;
const scrub = makeScrub(s => s);
const ESC = '\u001b';
const ENTER = '\r';
const DOWN = `${ESC}[B`;
const PG_UP = `${ESC}[5~`;
const PG_DOWN = `${ESC}[6~`;
const CTRL_O = '\u000f';

let cleanup: Array<() => void> = [];
beforeEach(() => setMotionPref(false));
afterEach(() => {
	setMotionPref(false);
	for (const fn of cleanup) fn();
	cleanup = [];
	clearSentHistory();
});

function mouseHost(columns = 80) {
	const listeners: Array<(e: unknown) => boolean | void> = [];
	const host = {
		isFocused: () => true,
		columns: () => columns,
		subscribe: () => () => {},
		move: () => false,
		isHostKey: () => false,
		subscribeMouse: (l: (e: unknown) => boolean | void) => {
			listeners.push(l);
			return () => void listeners.splice(listeners.indexOf(l), 1);
		},
	};
	const wheel = (direction: 'up' | 'down') =>
		listeners.at(-1)!({kind: 'wheel', wheel: direction, button: 'none', shift: false, meta: false, ctrl: false, x: 3, y: 3, width: columns, height: 24});
	const click = () => listeners.at(-1)!({kind: 'press', button: 'left', shift: false, meta: false, ctrl: false, x: 3, y: 3, width: columns, height: 24});
	return {host, wheel, click};
}

function setup(extra: Partial<ChatViewProps> = {}) {
	const controller: FakeController = fakeController();
	const h = mountHarness(createElement(ChatView, {controller, print: () => {}, close: () => {}, scrub, ...extra}), {columns: 80, rows: 24});
	cleanup.push(() => h.unmount());
	return {controller, ...h};
}

const topOf = (frame: string, tag: string): number => {
	const found = [...frame.matchAll(new RegExp(`${tag} (\\d+)\\b`, 'g'))].map(m => Number(m[1]));
	return found.length === 0 ? -1 : Math.min(...found);
};

const rows = Array.from({length: 120}, (_v, i) => `row ${i}`);

async function openViewer() {
	const m = mouseHost();
	const t = setup({host: m.host as never, loadTranscript: async () => rows});
	await t.settle();
	t.press(CTRL_O);
	await t.settle(80);
	return {m, t, top: () => topOf(t.lastFrame(), 'row')};
}

test('a wheel burst in the Ctrl+O viewer moves over several frames and ends accelerated', async () => {
	const {m, t, top} = await openViewer();
	const start = top();
	for (let i = 0; i < 6; i++) assert.equal(m.wheel('up'), true);
	await t.settle(10);
	const early = start - top();
	assert.ok(early >= 1 && early < 12, `after the first frame: ${early}`);
	await t.settle(300);
	assert.equal(start - top(), 12);
});

test('PgUp and PgDn ease in the viewer and Esc cancels the ease', async () => {
	const {t, top} = await openViewer();
	const start = top();
	t.press(PG_UP);
	await t.settle(300);
	const page = start - top();
	assert.ok(page > 5);
	t.press(PG_DOWN);
	await t.settle(10);
	const early = top() - (start - page);
	assert.ok(early >= 1 && early < page, `${early} of ${page}`);
	await t.settle(300);
	assert.equal(top(), start);
	t.press(PG_UP);
	await t.settle(10);
	t.press(ESC);
	await t.settle(300);
	assert.doesNotMatch(t.lastFrame(), /Transcript/);
});

test('another key finishes the ease at once; a click does too', async () => {
	const {m, t, top} = await openViewer();
	const start = top();
	t.press(PG_UP);
	await t.settle(10);
	t.press('x');
	await t.settle(10);
	const page = start - top();
	await t.settle(300);
	assert.equal(start - top(), page);
	assert.ok(page > 5);
	t.press(PG_DOWN);
	await t.settle(10);
	m.click();
	await t.settle(10);
	assert.equal(top(), start);
});

test('g eases to the top of the viewer', async () => {
	const {t, top} = await openViewer();
	t.press('g');
	await t.settle(400);
	assert.equal(top(), 0);
	t.press('G');
	await t.settle(400);
	assert.ok(top() > 80);
});

test('with reduced motion a wheel notch moves one row and PgUp a whole page at once', async () => {
	setMotionPref(true);
	const {m, t, top} = await openViewer();
	const start = top();
	for (let i = 0; i < 6; i++) m.wheel('up');
	await t.settle(10);
	assert.equal(start - top(), 6);
	t.press(PG_UP);
	await t.settle(10);
	assert.ok(start - top() > 11);
});

const spawn = (c: FakeController) =>
	c.ui({kind: 'tool-use', toolUseId: 'a1', name: 'Agent', input: {subagent_type: 'Explore', prompt: 'Prompt of Explore'}});

async function openAgentView() {
	const m = mouseHost();
	const t = setup({host: m.host as never});
	await t.settle();
	t.controller.setState('running');
	spawn(t.controller);
	t.controller.ui({kind: 'agent-message', agentId: 'a1', items: Array.from({length: 120}, (_v, i) => ({type: 'text' as const, text: `line ${i}`}))});
	await t.settle();
	t.press(DOWN);
	await t.settle();
	t.press(ENTER);
	await t.settle(80);
	assert.match(t.lastFrame(), /Subagent Explore/);
	return {m, t, top: () => topOf(t.lastFrame(), 'line')};
}

test('a wheel burst in the agent view eases and PgUp finishes on another key', async () => {
	const {m, t, top} = await openAgentView();
	const start = top();
	assert.ok(start > 0);
	for (let i = 0; i < 6; i++) assert.equal(m.wheel('up'), true);
	await t.settle(10);
	const early = start - top();
	await t.settle(300);
	const full = start - top();
	assert.ok(full >= 5, `shifted by ${full} lines`);
	assert.ok(early < full, `${early} of ${full}`);
	await t.settle(300);
	assert.equal(start - top(), full);
	t.press(PG_UP);
	await t.settle(10);
	t.press('x');
	await t.settle(10);
	const now = top();
	await t.settle(300);
	assert.equal(top(), now);
});

test('G followed at once by g turns back to the top without a step the wrong way', async () => {
	const {t, top} = await openViewer();
	t.press('g');
	await t.settle(400);
	assert.equal(top(), 0);
	t.press('G');
	await t.settle(30);
	assert.ok(top() > 0);
	t.press('g');
	const seen: number[] = [top()];
	for (let i = 0; i < 20; i++) {
		await t.settle(15);
		seen.push(top());
	}
	assert.ok(seen.every(n => n >= 0), seen.join(','));
	assert.ok(seen.every((n, i) => i === 0 || n <= seen[i - 1]!), `no step down: ${seen.join(',')}`);
	assert.equal(seen.at(-1), 0);
});

test('End then Home reverses the same way and Home then End ends at the bottom', async () => {
	const {t, top} = await openViewer();
	t.press(`${ESC}[H`);
	await t.settle(400);
	assert.equal(top(), 0);
	t.press(`${ESC}[F`);
	await t.settle(20);
	t.press(`${ESC}[H`);
	await t.settle(400);
	assert.equal(top(), 0);
	t.press(`${ESC}[F`);
	await t.settle(20);
	t.press(`${ESC}[H`);
	t.press(`${ESC}[F`);
	await t.settle(400);
	assert.ok(top() > 80);
});

test('closing the viewer in the middle of an ease leaves no frame clock subscriber', async () => {
	const {t, top} = await openViewer();
	const before = frameClock.size();
	t.press('g');
	await t.settle(10);
	assert.ok(frameClock.size() > before, 'the ease subscribed to the clock');
	t.press(CTRL_O);
	await t.settle(30);
	assert.equal(frameClock.size(), before);
	t.press(CTRL_O);
	await t.settle(80);
	const reopened = top();
	assert.ok(reopened > 80, 'a reopened viewer starts at the bottom, the dropped ease did not move it');
	await t.settle(300);
	assert.equal(top(), reopened);
});
