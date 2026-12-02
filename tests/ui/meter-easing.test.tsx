import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import React, {createElement, useState} from 'react';
void React;
import {frameClock, paintTone, setMotionPref, stringCells, stripStyles, withColorDepth} from '../../src/kit.js';
import {ChatStatusBar} from '../../src/ui/ChatStatusBar.js';
import {chatStatusRow, type StatusInput} from '../../src/ui/status-bar.js';
import {mountHarness, wait} from './testkit.js';

let cleanup: Array<() => void> = [];
afterEach(() => {
	setMotionPref(false);
	for (const fn of cleanup) fn();
	cleanup = [];
});

const pct = (frame: string): number => Number(/(\d+)%/.exec(stripStyles(frame))![1]);

function mountBar(context: (n: number) => {used: number; limit?: number} | undefined) {
	let set: (n: number) => void = () => {};
	function Host() {
		const [n, setN] = useState(0);
		set = setN;
		return createElement(ChatStatusBar, {phase: 'idle', status: null, pending: 0, since: 0, columns: 80, context: context(n)} as never);
	}
	const h = mountHarness(createElement(Host));
	cleanup.push(() => h.unmount());
	return {h, set: (n: number) => set(n)};
}

test('the context vanishing mid-tween drops the meter and leaves no subscriber', async () => {
	const {h, set} = mountBar(n => (n === 0 ? {used: 40_000, limit: 200_000} : n === 1 ? {used: 180_000, limit: 200_000} : {used: 180_000}));
	await h.settle(100);
	set(1);
	await h.settle(60);
	assert.ok(frameClock.size() >= 1);
	set(2);
	await h.settle(50);
	assert.doesNotMatch(stripStyles(h.lastFrame()), /▰|▱|%/);
	await h.until(() => frameClock.size() === 0, 1000);
	assert.equal(frameClock.size(), 0);
	const before = frameClock.tick();
	await wait(250);
	assert.equal(frameClock.tick(), before);
});

test('reduced motion switched on mid-tween shows the target and releases the subscriber', async () => {
	const {h, set} = mountBar(n => ({used: n === 0 ? 40_000 : 160_000, limit: 200_000}));
	await h.settle(100);
	set(1);
	await h.settle(60);
	assert.ok(frameClock.size() >= 1);
	setMotionPref(true);
	await h.settle(100);
	assert.equal(pct(h.lastFrame()), 80);
	assert.equal(frameClock.size(), 0);
});

const BASE: StatusInput = {
	phase: 'idle',
	status: null,
	awaiting: false,
	elapsedMs: 0,
	quietMs: 0,
	verb: 'Sniffing',
	model: 'claude-opus-4-5-20251101',
	route: 'task: light · chat: strong',
	context: {used: 96_000, limit: 200_000},
	account: 'work',
	limit: '5h 82%',
	tasks: [{status: 'running', background: true, taskType: 'local_agent'}],
	project: 'yena',
	branch: 'develop',
	scrub: s => s,
};

test('the status row stays within columns - 1 at any shown fraction', () => {
	for (const columns of [40, 80, 160]) {
		for (let i = 0; i <= 20; i++) {
			const fraction = i / 20;
			const row = withColorDepth('none', () => chatStatusRow({...BASE, contextShown: {fraction, toneAt: fraction}}, columns - 1, {frame: '⣾', depth: 'none'}));
			assert.ok(stringCells(stripStyles(row)) <= columns - 1, `${columns} cols, fraction ${fraction}: ${stringCells(stripStyles(row))}`);
		}
	}
});

