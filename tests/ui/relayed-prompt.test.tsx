import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import React from 'react';
import {relayRequest} from '../../src/contract/relay.js';
import {makeReveal} from '../../src/contract/reveal.js';
import {formatFollowUp} from '../../src/public.js';
import {ChatView} from '../../src/ui/ChatView.js';
import {fakeController, mountHarness, toolReq} from './testkit.js';

const ARM = 40;
let cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup) fn();
	cleanup = [];
});

const mount = async () => {
	const controller = fakeController();
	const printed: string[] = [];
	const h = mountHarness(<ChatView controller={controller} print={t => void printed.push(t)} close={() => {}} scrub={s => s} reveal={makeReveal(s => s)} armMs={ARM} projectDir="/app" />, {columns: 100, rows: 40});
	cleanup.push(() => h.unmount());
	await h.settle();
	return {controller, h, printed};
};
const relayed = () => relayRequest('a'.repeat(16), 's1', 'Fix the parser', toolReq({id: 'theirs'}));

test('a subchat\'s question names it, also while the main chat is idle; "stop" stops neither the main turn nor its own questions', async () => {
	const {controller, h} = await mount();
	const first = relayed();
	await h.asked(() => {
		controller.request(first);
		controller.request(toolReq({id: 'own'}));
	}, ARM + 60);
	assert.match(h.lastFrame(), /Subchat s1: Fix the parser/);
	h.press('s');
	await h.settle(ARM + 60);
	assert.deepEqual(controller.calls.answers.map(a => a.id), [first.id]);
	assert.equal(controller.calls.interrupts, 0);
});

test('"stop" on the main chat\'s own question leaves the subchat\'s waiting', async () => {
	const {controller, h} = await mount();
	const theirs = relayed();
	await h.asked(() => {
		controller.request(toolReq({id: 'own'}));
		controller.request(toolReq({id: 'own2'}));
		controller.request(theirs);
	}, ARM + 60);
	h.press('s');
	await h.settle(ARM + 60);
	assert.deepEqual(controller.calls.answers.map(a => a.id), ['own', 'own2']);
	assert.equal(controller.calls.interrupts, 1);
});

test('a report is printed as a card', async () => {
	const {controller, h, printed} = await mount();
	controller.emit({type: 'sent', text: formatFollowUp({kind: 'report', from: 'subchat s1', status: 'done', title: 'T', text: 'All good'})});
	await h.settle();
	assert.match(printed.join('\n').replace(/\x1b\[[0-9;]*m/g, ''), /Subchat s1 done: T\n {2}All good/);
});
