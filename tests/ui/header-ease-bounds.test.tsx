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

const plan: PlanItem[] = Array.from({length: 10}, (_, i) => ({
	id: String(i + 1),
	content: `Step ${i + 1}`,
	status: i < 2 ? 'completed' : i === 2 ? 'in_progress' : 'pending',
	...(i === 2 && {activeForm: 'Doing step 3'}),
}));

const COLUMNS = 60;

function hostFake() {
	const headers: unknown[] = [];
	const listeners: Array<(e: unknown) => boolean | void> = [];
	const host = {
		isFocused: () => true,
		columns: () => COLUMNS,
		subscribe: () => () => {},
		move: () => false,
		isHostKey: () => false,
		setHeader: (element: unknown) => void headers.push(element),
		subscribeMouse: (l: (e: unknown) => boolean | void) => {
			listeners.push(l);
			return () => void listeners.splice(listeners.indexOf(l), 1);
		},
	};
	const send = (e: Record<string, unknown>) =>
		listeners.at(-1)!({kind: 'press', button: 'left', shift: false, meta: false, ctrl: false, width: COLUMNS, ...e});
	return {host, headers, send};
}

async function mountBoth(rows: number) {
	const f = hostFake();
	const controller = fakeController();
	const view = mountHarness(createElement(ChatView, {controller, print: () => {}, close: () => {}, scrub, host: f.host as never, initialModel: 'opus-4-5'}), {columns: COLUMNS, rows});
	cleanup.push(() => view.unmount());
	await view.settle(40);
	const header = mountHarness(f.headers.at(-1) as ReactElement, {columns: COLUMNS, rows});
	cleanup.push(() => header.unmount());
	await header.settle(40);
	return {f, controller, view, header, rows};
}

type Both = Awaited<ReturnType<typeof mountBoth>>;

const lines = (frame: string): string[] => {
	const out = stripStyles(frame).replace(/\n+$/, '').split('\n');
	return out.length === 1 && out[0]!.trim() === '' ? [] : out;
};

const spawn = (controller: Both['controller'], id: string, type: string) =>
	controller.ui({kind: 'tool-use', toolUseId: id, name: 'Agent', input: {subagent_type: type, prompt: `Prompt of ${type}`}});

// Header and live area share one Ink tree in the app, so their rows add up against the cap.
async function watch(b: Both, ms: number, each?: () => void): Promise<number[]> {
	const cap = liveRowCap(b.rows);
	const heights: number[] = [];
	for (let t = 0; t < ms; t += 10) {
		const header = lines(b.header.lastFrame()).length;
		const live = lines(b.view.lastFrame()).length;
		assert.ok(header + live <= cap, `${b.rows} rows: header ${header} + live ${live} > cap ${cap}`);
		assert.ok(header < b.rows && live < b.rows, `${b.rows} rows: a frame reaches the screen height (full clear)`);
		heights.push(header);
		each?.();
		await b.header.settle(10);
	}
	return heights;
}

for (const rows of [12, 24, 50]) {
	test(`${rows} rows: every frame of a plan expand and collapse stays within the live cap`, async () => {
		const b = await mountBoth(rows);
		b.controller.ui({kind: 'plan', items: plan});
		await b.view.settle(300);
		await watch(b, 100);
		assert.equal(b.f.send({x: 2, y: 0, height: rows, region: 'header'}), true);
		await watch(b, 400);
		assert.equal(b.f.send({x: 2, y: 0, height: rows, region: 'header'}), true);
		await watch(b, 400);
		assert.equal(frameClock.size(), 0);
	});

	test(`${rows} rows: every frame of agent boxes added and removed stays within the live cap`, async () => {
		const b = await mountBoth(rows);
		b.controller.ui({kind: 'plan', items: plan});
		await b.view.settle(300);
		const ids = ['a1', 'a2', 'a3', 'a4'];
		for (const id of ids) spawn(b.controller, id, `Agent ${id}`);
		const grow = await watch(b, 400);
		assert.ok(grow.at(-1)! >= grow[0]!);
		for (const id of ids) b.controller.ui({kind: 'tool-result', toolUseId: id, isError: false, text: 'done'});
		await watch(b, 200);
		b.controller.emit({type: 'sent', text: 'next'});
		const shrink = await watch(b, 400);
		assert.ok(shrink.at(-1)! <= grow.at(-1)!, `${grow.at(-1)} -> ${shrink.at(-1)}`);
		assert.equal(frameClock.size(), 0);
	});
}

test('a draft click below the live area lands on the right row on every frame of a plan animation', async () => {
	const b = await mountBoth(40);
	b.controller.ui({kind: 'plan', items: plan});
	await b.view.settle(300);
	b.view.press('alpha');
	await b.view.settle(30);
	b.view.press('\u001b[200~one\ntwo\nthree\u001b[201~');
	await b.view.settle(30);
	const rowOf = (needle: string): number => lines(b.view.lastFrame()).findIndex(l => l.includes(needle));
	for (const delay of [0, 20, 60, 100, 150, 250]) {
		b.f.send({x: 2, y: 0, height: 40, region: 'header'});
		await b.header.settle(delay);
		const frame = lines(b.view.lastFrame());
		const y = rowOf('two');
		assert.ok(y >= 0, 'the draft is shown');
		const before = stripStyles(b.view.lastFrame());
		assert.equal(b.f.send({x: frame[y]!.indexOf('two') + 1, y, height: frame.length}), true, `delay ${delay}`);
		b.view.press('X');
		await b.view.settle(40);
		assert.match(stripStyles(b.view.lastFrame()), /tXwo/, `delay ${delay}: ${before}`);
		b.view.press('\u007f');
		await b.view.settle(30);
		await b.header.settle(300);
		b.f.send({x: 2, y: 0, height: 40, region: 'header'});
		await b.header.settle(300);
	}
});

test('a click on the boundary between the plan and the agent panel during the animation', async () => {
	const b = await mountBoth(40);
	spawn(b.controller, 'a1', 'Explore');
	b.controller.ui({kind: 'plan', items: plan});
	await b.view.settle(400);
	const collapsedTop = lines(b.header.lastFrame()).findIndex(l => /^. Explore\b/u.test(l));
	b.f.send({x: 2, y: 0, height: 40, region: 'header'});
	await b.header.settle(80);
	const frame = lines(b.header.lastFrame());
	const top = frame.findIndex(l => /^. Explore\b/u.test(l));
	assert.ok(top > collapsedTop, frame.join('|'));

	assert.equal(b.f.send({x: 3, y: top - 1, height: 40, region: 'header'}), true);
	await b.view.settle(60);
	assert.doesNotMatch(stripStyles(b.view.lastFrame()), /Subagent Explore/, 'the last plan row only finished the animation');
	await b.header.settle(300);
	const settled = lines(b.header.lastFrame());
	assert.ok(settled.findIndex(l => /^. Explore\b/u.test(l)) > top - 1, 'the plan stayed expanded: the click did not toggle it');

	b.f.send({x: 2, y: 0, height: 40, region: 'header'});
	await b.header.settle(300);
	b.f.send({x: 2, y: 0, height: 40, region: 'header'});
	await b.header.settle(80);
	const top2 = lines(b.header.lastFrame()).findIndex(l => /^. Explore\b/u.test(l));
	assert.equal(b.f.send({x: 3, y: top2, height: 40, region: 'header'}), true);
	await b.view.settle(60);
	assert.match(stripStyles(b.view.lastFrame()), /Subagent Explore · read-only/, 'the first panel row opens the box under the pointer');
});
