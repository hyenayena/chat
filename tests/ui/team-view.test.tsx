import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import React from 'react';
import {relayRequest} from '../../src/contract/relay.js';
import {stripStyles} from '../../src/deps/core.js';
import type {TeamNode, TeamTree} from '../../src/public.js';
import {makeReveal} from '../../src/contract/reveal.js';
import {ChatView} from '../../src/ui/ChatView.js';
import {fakeController, mountHarness, toolReq} from './testkit.js';

let cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup) fn();
	cleanup = [];
});

const UP = '\u001b[A';
const DOWN = '\u001b[B';
const LEFT = '\u001b[D';
const RIGHT = '\u001b[C';
const node = (id: string, more: Partial<TeamNode> = {}): TeamNode => ({id, name: id, title: `Work ${id}`, role: id, provider: 'Claude Code', model: 'claude-sonnet-5', status: 'working', ms: 1000, tokens: 10, agents: 0, session: `session-${id}`, ...more});

async function mount(tree: TeamTree) {
	const controller = fakeController();
	const lines: string[] = [];
	const subs = new Set<() => void>();
	let current = tree;
	const feed = {current: () => current, subscribe: (cb: () => void) => (subs.add(cb), () => void subs.delete(cb))};
	const host = {isFocused: () => true, columns: () => 110, subscribe: () => () => {}, move: () => false, isHostKey: () => false, runLine: (l: string) => (lines.push(l), true), listCommands: () => []};
	const h = mountHarness(<ChatView controller={controller} print={() => {}} close={() => {}} scrub={s => s} reveal={makeReveal(s => s)} armMs={20} team={feed} host={host as never} />, {columns: 110, rows: 44});
	cleanup.push(() => h.unmount());
	await h.settle(60);
	return {
		controller, h, lines,
		frame: () => stripStyles(h.lastFrame()),
		press: async (...keys: string[]) => {
			for (const k of keys) {
				h.press(k);
				await h.settle(40);
			}
		},
		show: async (next: TeamTree) => {
			current = next;
			for (const s of subs) s();
			await h.settle(400);
		},
	};
}

test('the widget comes with the team and goes with it; the arrows and Enter open a chat, Esc gives the keys back', async () => {
	const v = await mount({nodes: []});
	assert.doesNotMatch(v.frame(), /Advisor/);
	await v.show({nodes: [node('lead'), node('coder', {parent: 'lead'})]});
	assert.match(v.frame(), /◆ Advisor[\s\S]*Lead[\s\S]*Coder/);
	await v.press(DOWN, DOWN, '\r');
	assert.deepEqual(v.lines, ['chat resume session-coder']);
	await v.press(DOWN, LEFT);
	assert.match(v.frame(), /Lead ▸1/);
	assert.doesNotMatch(v.frame(), /Coder/);
	await v.press(RIGHT, UP, '\u001b');
	assert.match(v.frame(), /Coder/);
	assert.doesNotMatch(v.frame(), /Enter open its chat/);
	await v.press('h', 'i');
	assert.match(v.frame(), /\nhi|❯ hi|> hi|hi/);
	await v.show({nodes: []});
	assert.doesNotMatch(v.frame(), /Advisor/);
});

test('x accepts work that ended; the first row of a subchat\'s window goes back to the main chat', async () => {
	const v = await mount({nodes: [node('lead', {status: 'done'}), node('other')]});
	await v.press(DOWN, DOWN, RIGHT, DOWN, 'x');
	assert.deepEqual(v.lines, ['subchat accept lead']);
	const inside = await mount({self: 'lead', main: 'session-main', nodes: [node('lead')]});
	assert.match(inside.frame(), /Team · 1 working[^\n]*show the tree/);
	await inside.press(DOWN, '\r');
	assert.deepEqual(inside.lines, ['chat resume session-main']);
});

test('a subchat\'s question never takes the keys from a message being written; Ctrl+P puts it aside and brings it back', async () => {
	const v = await mount({nodes: []});
	await v.press('h', 'e', 'y');
	const theirs = relayRequest('a'.repeat(16), 's1', 'Fix', toolReq({id: 'theirs'}));
	v.controller.request(theirs);
	await v.h.settle(80);
	assert.match(v.frame(), /hey/);
	assert.match(v.frame(), /A subchat asks · Ctrl\+P shows it/);
	await v.press('y');
	assert.equal(v.controller.calls.answers.length, 0);
	await v.press('\u0010');
	assert.match(v.frame(), /Subchat s1: Fix/);
	assert.match(v.frame(), /Ctrl\+P later/);
	await v.press('\u0010');
	assert.match(v.frame(), /heyy/);
	// The chat's own question still comes at once.
	v.controller.request(toolReq({id: 'own'}));
	await v.h.settle(80);
	await v.press('y');
	assert.deepEqual(v.controller.calls.answers.map(a => a.id), ['own']);
	await v.press('\u0010');
	await v.h.settle(60);
	await v.press('y');
	assert.deepEqual(v.controller.calls.answers.map(a => a.id), ['own', theirs.id]);
	assert.match(v.frame(), /heyy/);
});

test('the title folds the tree to one row; Ctrl+F does it with a key and brings it back', async () => {
	const v = await mount({nodes: [node('lead'), node('coder', {parent: 'lead', plan: {done: 3, total: 5, now: 'Write the tests', next: 'Run them'}})]});
	await v.h.settle(300);
	assert.match(v.frame(), /▾ Team/);
	assert.match(v.frame(), /Coder[^\n]*3\/5 +Write the tests/);
	await v.press(DOWN, DOWN);
	assert.match(v.frame(), /✔ 3 done +◼ Write the tests +◻ Run them/);
	await v.press('\u0006');
	await v.h.settle(300);
	assert.match(v.frame(), /Team · 2 working[^\n]*▸ show the tree/);
	assert.doesNotMatch(v.frame(), /Coder/);
	await v.show({nodes: [node('lead'), node('coder', {parent: 'lead'}), node('new')]});
	assert.match(v.frame(), /Team · 3 working/, 'new work does not unfold it');
	await v.press('\u0006');
	await v.h.settle(300);
	assert.match(v.frame(), /Coder/);
});
