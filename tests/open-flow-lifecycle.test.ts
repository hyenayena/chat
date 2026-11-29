import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ChatProvider, OpenedChat} from '../src/public.js';
import {runChatView} from '../src/open-flow.js';
import {makeCtx} from './helpers/fake-ctx.js';
import {makeProvider, type FakeOptions} from './helpers/fake-provider.js';
import {makeUi} from './helpers/fake-ui.js';

const tick = (ms = 20) => new Promise<void>(r => setTimeout(r, ms));

// A provider whose opened chat records close and flush into one list.
function rig(open?: (gate: Promise<void>, env: Parameters<ChatProvider['open']>[1]) => Promise<OpenedChat | undefined>, over: FakeOptions = {}) {
	let release!: () => void;
	const gate = new Promise<void>(r => (release = r));
	const events: string[] = [];
	const base = makeProvider({
		...over,
		open: async (req, env) => {
			if (open) {
				const got = await open(gate, env);
				return got && {...got, close: () => void events.push('close'), flush: async () => void events.push('flush')};
			}
			await gate;
			const o = await makeProvider(over).provider.open(req, env);
			return o && {...o, close: () => void events.push('close'), flush: async () => void events.push('flush')};
		},
	});
	const fu = makeUi();
	const ctx = makeCtx();
	const unhandled: unknown[] = [];
	const onUnhandled = (e: unknown): void => void unhandled.push(e);
	process.on('unhandledRejection', onUnhandled);
	const run = () => runChatView(base.provider, {origin: 'user', fresh: true}, ctx, {loadUi: async () => fu.ui, registerAbort: () => () => {}, waitPollMs: 5});
	const settle = async (): Promise<void> => {
		await tick(30);
		process.off('unhandledRejection', onUnhandled);
		assert.deepEqual(unhandled, []);
	};
	return {base, fu, ctx, events, release, run, settle};
}

test('lifecycle: a normal end closes and flushes exactly once, in that order', async () => {
	const r = rig();
	const done = r.run();
	r.release();
	await tick();
	r.ctx.closeAll();
	await done;
	assert.deepEqual(r.events, ['close', 'flush']);
	await r.settle();
});

test('lifecycle: quitting while starting closes and flushes exactly once after the late open', async () => {
	const r = rig();
	const done = r.run();
	await tick();
	r.ctx.closeAll();
	await tick();
	assert.deepEqual(r.events, []);
	r.release();
	await done;
	assert.deepEqual(r.events, ['close', 'flush']);
	assert.equal(r.fu.chats.length, 0);
	assert.match(r.ctx.lines.at(-1)!, /^\[chat/);
	await r.settle();
});

test('lifecycle: an open that rejects closes nothing, rethrows and leaves no unhandled rejection', async () => {
	const r = rig(async () => {
		await tick();
		throw new Error('NO_LOGIN');
	});
	await assert.rejects(r.run(), /NO_LOGIN/);
	assert.deepEqual(r.events, []);
	await r.settle();
});

test('lifecycle: an open that returns nothing ends the view without close, flush or a closing line', async () => {
	const r = rig(async () => undefined);
	await r.run();
	assert.deepEqual(r.events, []);
	assert.equal(r.ctx.lines.some(l => l.startsWith('[chat')), false);
	await r.settle();
});

test('lifecycle: a mount that rejects before the open never opens and leaves no unhandled rejection', async () => {
	const r = rig();
	r.ctx.mount = () => Promise.reject(new Error('A view is already mounted'));
	await assert.rejects(r.run(), /already mounted/);
	r.release();
	assert.deepEqual(r.events, []);
	assert.equal(r.base.opens.length, 0);
	await r.settle();
});

test('lifecycle: a mount that rejects while the open is pending still closes and flushes the late chat once', async () => {
	const r = rig();
	r.ctx.mount = () => new Promise<void>((_, reject) => setTimeout(() => reject(new Error('view crashed')), 10));
	const done = r.run();
	done.catch(() => {});
	await tick(40);
	r.release();
	await assert.rejects(done, /view crashed/);
	assert.deepEqual(r.events, ['close', 'flush']);
	assert.equal(r.fu.chats.length, 0);
	await r.settle();
});

test('lifecycle: a mount that rejects after the chat is ready closes and flushes once', async () => {
	const r = rig();
	let crash!: (err: Error) => void;
	r.ctx.mount = build =>
		new Promise<void>((_, reject) => {
			crash = reject;
			build({close: () => {}} as never);
		});
	const done = r.run();
	done.catch(() => {});
	r.release();
	await tick();
	assert.equal(r.fu.chats.length, 1);
	crash(new Error('view crashed'));
	await assert.rejects(done, /view crashed/);
	assert.deepEqual(r.events, ['close', 'flush']);
	await r.settle();
});

test('lifecycle: cancelling the wait ends without close or flush and the store returns to starting', async () => {
	let outcome: boolean | undefined;
	const r = rig(async (_gate, env) => {
		outcome = await env.wait(async () => ({free: false, title: 'busy'}));
		return undefined;
	});
	const done = r.run();
	await tick();
	assert.equal(r.fu.starts[0]!.store.get().kind, 'waiting');
	r.fu.waits[0]!.onCancel();
	await done;
	assert.equal(outcome, false);
	assert.equal(r.fu.starts[0]!.store.get().kind, 'starting');
	assert.deepEqual(r.events, []);
	await r.settle();
});
