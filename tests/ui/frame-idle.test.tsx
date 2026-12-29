import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import React, {createElement, useState} from 'react';
void React;
import {makeScrub} from '../../src/contract/scrub.js';
import {frameClock, setMotionPref, stripStyles, withColorDepth} from '../../src/deps/core.js';
import {AgentPanel} from '../../src/ui/AgentPanel.js';
import {initialAgents, reduceAgents} from '../../src/ui/agents.js';
import {PlanWidget} from '../../src/ui/PlanWidget.js';
import {createAgentStore} from '../../src/ui/agent-store.js';
import {createStore} from '../../src/ui/store.js';
import {LiveTools} from '../../src/ui/LiveTools.js';
import {ChatStatusBar} from '../../src/ui/ChatStatusBar.js';
import {ChatView} from '../../src/ui/ChatView.js';
import {ShellActivity} from '../../src/ui/ShellActivity.js';
import {fakeController, mountHarness, wait} from './testkit.js';

const scrub = makeScrub(s => s);

let cleanup: Array<() => void> = [];
afterEach(() => {
	setMotionPref(false);
	for (const fn of cleanup) fn();
	cleanup = [];
});

function mountChat() {
	const controller = fakeController();
	const h = mountHarness(createElement(ChatView, {controller, print() {}, close() {}, scrub}));
	cleanup.push(() => h.unmount());
	return {controller, h};
}

test('an idle chat view keeps no subscriber and the frame clock does not tick', async () => {
	const t = mountChat();
	await t.h.settle(100);
	assert.equal(frameClock.size(), 0);
	const before = frameClock.tick();
	await wait(250);
	assert.equal(frameClock.tick(), before);
});

test('after a streamed turn ends the frame clock goes quiet again', async () => {
	const t = mountChat();
	t.controller.setState('running');
	t.controller.ui({kind: 'text-delta', text: 'a'});
	t.controller.ui({kind: 'text-delta', text: 'b'});
	await t.h.settle(150);
	t.controller.setState('idle');
	await t.h.settle(150);
	assert.equal(frameClock.size(), 0);
	const before = frameClock.tick();
	await wait(250);
	assert.equal(frameClock.tick(), before);
});

test('a non-streaming update renders at once and drops the pending frame request', async () => {
	const t = mountChat();
	t.controller.setState('running');
	t.controller.ui({kind: 'text-delta', text: 'first'});
	t.controller.ui({kind: 'text-delta', text: ' more'});
	t.controller.setState('idle');
	await t.h.settle(20);
	const quiet = frameClock.tick();
	await wait(250);
	assert.ok(frameClock.tick() - quiet <= 1);
	assert.equal(frameClock.size(), 0);
});

const BACKLOG = `${Array.from({length: 30}, (_, i) => `word${i}`).join(' ')} `;

async function runningWithBacklog() {
	const t = mountChat();
	t.controller.setState('running');
	await t.h.settle(60);
	const idle = frameClock.size();
	t.controller.ui({kind: 'text-delta', text: 'intro '});
	t.controller.ui({kind: 'text-delta', text: BACKLOG});
	await t.h.settle(30);
	return {...t, idle};
}

test('the frame clock drops the pace subscriber after a backlog drains', async () => {
	const t = await runningWithBacklog();
	assert.equal(frameClock.size(), t.idle + 1);
	await t.h.until(() => frameClock.size() === t.idle, 2000);
	assert.equal(frameClock.size(), t.idle);
});

test('a key press flushes the paced backlog and drops the pace subscriber', async () => {
	const t = await runningWithBacklog();
	assert.equal(frameClock.size(), t.idle + 1);
	t.h.press('x');
	await t.h.settle(40);
	assert.equal(frameClock.size(), t.idle);
});

test('ShellActivity without calls starts no timer', async () => {
	const watch = {get: () => ({calls: []}), subscribe: () => () => {}};
	const h = mountHarness(createElement(ShellActivity, {watch: watch as never}));
	cleanup.push(() => h.unmount());
	await h.settle(100);
	assert.equal(frameClock.size(), 0);
	const before = frameClock.tick();
	await wait(200);
	assert.equal(frameClock.tick(), before);
});

function mountBar(props: (used: number) => never) {
	let set: (used: number) => void = () => {};
	function Host() {
		const [used, setUsed] = useState(40_000);
		set = setUsed;
		return createElement(ChatStatusBar, props(used));
	}
	const h = mountHarness(createElement(Host));
	cleanup.push(() => h.unmount());
	return {h, set: (used: number) => set(used)};
}

test('an idle status bar eases a context change on the frame clock and then goes quiet', async () => {
	const props = (used: number) => ({phase: 'idle', status: null, pending: 0, since: 0, columns: 80, context: {used, limit: 200_000}}) as never;
	const {h, set} = mountBar(props);
	await h.settle(100);
	assert.equal(frameClock.size(), 0);
	set(160_000);
	await h.settle(30);
	assert.ok(frameClock.size() >= 1);
	await h.settle(600);
	assert.equal(frameClock.size(), 0);
	assert.match(stripStyles(h.lastFrame()), /80%/);
	const before = frameClock.tick();
	await wait(250);
	assert.equal(frameClock.tick(), before);
});

test('reduced motion: a context change subscribes nothing', async () => {
	setMotionPref(true);
	const props = (used: number) => ({phase: 'idle', status: null, pending: 0, since: 0, columns: 80, context: {used, limit: 200_000}}) as never;
	const {h, set} = mountBar(props);
	await h.settle(100);
	set(160_000);
	await h.settle(50);
	assert.equal(frameClock.size(), 0);
	assert.match(stripStyles(h.lastFrame()), /80%/);
});

test('the status bar stops animating when reduced motion is switched on live', async () => {
	const props = {phase: 'running', status: null, pending: 0, since: 0, columns: 80, now: () => 5000} as never;
	const h = mountHarness(createElement(ChatStatusBar, props));
	cleanup.push(() => h.unmount());
	await h.settle(200);
	setMotionPref(true);
	await h.settle(100);
	const frozen = stripStyles(h.lastFrame());
	await h.settle(300);
	assert.equal(stripStyles(h.lastFrame()), frozen);
});

const planView = {items: [{id: '1', content: 'Write tests', status: 'pending' as const}], running: false, stale: false, expanded: false};
const finishedAgents = () =>
	[
		{type: 'ui', event: {kind: 'tool-use', toolUseId: 'a1', name: 'Agent', input: {subagent_type: 'coder'}}},
		{type: 'ui', event: {kind: 'tool-result', toolUseId: 'a1', isError: false, text: 'done'}},
	].reduce((s, e) => reduceAgents(s, e as never), initialAgents());

function mountEntering() {
	const plan = mountHarness(createElement(PlanWidget, {store: createStore(planView), scrub: (s: string) => s, rows: 30, maxRows: 10}));
	const agents = mountHarness(createElement(AgentPanel, {store: createAgentStore(finishedAgents()), scrub: (s: string) => s, rows: 40, maxRows: 16}));
	cleanup.push(() => plan.unmount(), () => agents.unmount());
	return {plan, agents};
}

test('an agent row and a plan appearing subscribe while entering and leave the clock quiet', () => withColorDepth('truecolor', async () => {
	const t = mountEntering();
	await t.plan.settle(20);
	assert.ok(frameClock.size() >= 1);
	await t.plan.settle(300);
	assert.equal(frameClock.size(), 0);
	const before = frameClock.tick();
	await wait(150);
	assert.equal(frameClock.tick(), before);
}));

test('a tool start subscribes while entering', () => withColorDepth('truecolor', async () => {
	const tools = [{id: 't1', name: 'Read', input: {file_path: 'a.ts'}, elapsedSeconds: 0, startedAt: 0}];
	const h = mountHarness(createElement(LiveTools, {tools, fold: [], scrub: (s: string) => s, maxRows: 4, width: 39, now: 1000}));
	cleanup.push(() => h.unmount());
	await h.settle(20);
	assert.ok(frameClock.size() >= 1);
}));

test('reduced motion: an agent row and a plan never subscribe', async () => {
	setMotionPref(true);
	const t = mountEntering();
	await t.plan.settle(100);
	assert.equal(frameClock.size(), 0);
});
