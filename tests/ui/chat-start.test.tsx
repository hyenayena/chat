import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import React, {type ReactElement} from 'react';
void React;
import type {MountControl} from '../../../../src/api.js';
import type {OpenedChat} from '../../src/public.js';
import {stripStyles} from '../../src/kit.js';
import {STARTING_STATUS} from '../../src/chat-start.js';
import {runChatView} from '../../src/open-flow.js';
import {makeCtx} from '../helpers/fake-ctx.js';
import {makeProvider} from '../helpers/fake-provider.js';
import {fakeController, mountHarness, wait} from './testkit.js';

const ENTER = '\r';

let cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup) fn();
	cleanup = [];
});

type Gate = {promise: Promise<void>; release(): void; fail(err: Error): void};
const gate = (): Gate => {
	let release!: () => void;
	let fail!: (err: Error) => void;
	const promise = new Promise<void>((resolve, reject) => {
		release = resolve;
		fail = reject;
	});
	return {promise, release, fail};
};

function start(over: {open?: (g: Gate, env: Parameters<NonNullable<Parameters<typeof makeProvider>[0]>['open'] & {}>[1]) => Promise<void>} = {}) {
	const g = gate();
	const fc = fakeController();
	const events: string[] = [];
	const f = makeProvider({
		open: async (_req, env) => {
			await (over.open ? over.open(g, env) : g.promise);
			return {
				session: fc,
				scrub: (s: string) => s,
				reveal: (s: string) => s,
				projectDir: '/tmp/fake-project',
				detachedWhileRunning: () => false,
				admitSend: () => {},
				close: () => void events.push('close'),
				flush: async () => void events.push('flush'),
			} as unknown as OpenedChat;
		},
	});
	const ctx = makeCtx({mount: false});
	let harness: ReturnType<typeof mountHarness> | undefined;
	let closedView = false;
	let endView = (): void => {};
	ctx.mount = build =>
		new Promise<void>(resolve => {
			const control = {
				close: (endView = () => {
					closedView = true;
					harness?.unmount();
					resolve();
				}),
				print: (t: string) => void ctx.lines.push(t),
			} as MountControl;
			harness = mountHarness(build(control) as ReactElement);
		});
	cleanup.push(() => {
		g.release();
		endView();
	});
	const done = runChatView(f.provider, {origin: 'user', fresh: true}, ctx, {registerAbort: () => () => {}, waitPollMs: 5});
	done.catch(() => {});
	const view = async () => {
		const end = Date.now() + 3000;
		while (!harness && Date.now() < end) await wait(10);
		return harness!;
	};
	const text = () => stripStyles(harness?.lastFrame() ?? '');
	return {g, fc, f, ctx, done, end: () => endView(), events, view, text, closed: () => closedView};
}

test('the first frame has the input row and the starting status, not idle', async () => {
	const s = start();
	const h = await s.view();
	await h.until(() => s.text().includes(STARTING_STATUS));
	assert.match(s.text(), /^>/m);
	assert.doesNotMatch(s.text(), /idle/);
	s.g.release();
	await h.until(() => /idle/.test(s.text()));
	s.end();
	await s.done;
});

test('text typed while starting survives the switch and no frame loses the status row', async () => {
	const s = start();
	const h = await s.view();
	await h.until(() => s.text().includes(STARTING_STATUS));
	h.press('hello');
	await h.until(() => /> hello/.test(s.text()));
	const seen = h.chunks.length;
	s.g.release();
	await h.until(() => /idle/.test(s.text()));
	assert.match(s.text(), /> hello/);
	for (const chunk of h.chunks.slice(Math.max(1, seen))) {
		const plain = stripStyles(chunk);
		if (plain.replace(/\s/g, '') !== '') assert.match(plain, /starting session…|idle/);
	}
	s.end();
	await s.done;
});

test('a message sent while starting is queued and goes out when the session is ready', async () => {
	const s = start();
	const h = await s.view();
	await h.until(() => s.text().includes(STARTING_STATUS));
	h.press('hello');
	await h.until(() => /> hello/.test(s.text()));
	h.press(ENTER);
	await h.until(() => s.text().includes('↳ queued: hello'));
	assert.deepEqual(s.fc.calls.sent, []);
	s.g.release();
	await h.until(() => s.fc.calls.sent.length > 0);
	assert.deepEqual(s.fc.calls.sent, ['hello']);
	s.end();
	await s.done;
});

test('a shell line while starting keeps the draft and says why', async () => {
	const s = start();
	const h = await s.view();
	await h.until(() => s.text().includes(STARTING_STATUS));
	h.press('!ls');
	await h.until(() => /!ls/.test(s.text()));
	h.press(ENTER);
	await h.until(() => s.text().includes('The session is starting'));
	assert.match(s.text(), /!ls/);
	s.g.release();
	s.end();
	await s.done;
});

test('waiting for a busy session and going back to starting keeps the typed text', async () => {
	let free = false;
	let startWaiting!: () => void;
	const typedFirst = new Promise<void>(resolve => (startWaiting = resolve));
	const s = start({
		open: async (g, env) => {
			await typedFirst;
			assert.equal(await env.wait(async () => ({free, title: 'busy one'})), true);
			await g.promise;
		},
	});
	const h = await s.view();
	await h.until(() => s.text().includes(STARTING_STATUS));
	h.press('abc');
	await h.until(() => /> abc/.test(s.text()));
	startWaiting();
	await h.until(() => s.text().includes('Waiting for session'));
	free = true;
	await h.until(() => s.text().includes(STARTING_STATUS));
	await h.until(() => /> abc/.test(s.text()));
	s.g.release();
	await h.until(() => /idle/.test(s.text()));
	assert.match(s.text(), /> abc/);
	s.end();
	await s.done;
});

test('a failed open closes the view and the error rejects', async () => {
	const s = start();
	const h = await s.view();
	await h.until(() => s.text().includes(STARTING_STATUS));
	s.g.fail(new Error('API_KEY_ONLY'));
	await assert.rejects(s.done, /API_KEY_ONLY/);
	assert.equal(s.closed(), true);
	assert.deepEqual(s.events, []);
});
