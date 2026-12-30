import assert from 'node:assert/strict';
import {chmod, mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {CARRY_CONTEXT, CARRY_MAX, carryRequest, formatCarry, isCarry} from '../src/contract/carry.js';
import {isShellContext} from '../src/contract/shell-context.js';
import {openViaHost} from '../src/host/client.js';
import {ChatHost} from '../src/host/server.js';
import {createChatHub} from '../src/hub.js';
import {carryInto} from '../src/carry.js';
import {registerChatProvider, type ChatSession} from '../src/public.js';
import {makeCtx} from './helpers/fake-ctx.js';
import {cleanup, openChat, release, run, setup, tick} from './helpers/env.js';
import {makeProvider} from './helpers/fake-provider.js';

const said = [
	{role: 'user' as const, text: 'fix the build'},
	{role: 'assistant' as const, text: 'Done, on branch develop.'},
];
const contextOf = (sent: {context?: string}[], n: number): string | undefined => sent[n]?.context;

test('the summary goes unseen with the first message that is no command, and only with it', async () => {
	const asked: [string, unknown][] = [];
	const env = setup({lastSession: 'abc111', titles: {abc111: 'The "build"'}, summarize: async (id, opts) => (asked.push([id, opts.origin]), '- the build is fixed\n')});
	const {ctx, done} = await openChat(env, ['new', '--carry', 'model-1']);
	await tick();
	assert.deepEqual(asked, [['abc111', 'user']]);
	assert.deepEqual(env.fake.opens, [{origin: 'user', fresh: true, attach: false, keep: false, model: 'model-1'}]);
	assert.ok(ctx.lines.some(l => l.includes('Summarizing the chat')));
	assert.ok(ctx.lines.some(l => l.includes('This chat goes on from') && l.includes('- the build is fixed')));
	const s = env.fake.sessions[0]!;
	const {session} = env.fake.opened[0]!;
	session.send('/compact');
	session.send('go on', {context: 'Message source'});
	session.send('and more');
	assert.equal(contextOf(s.sent, 0), undefined);
	assert.equal(contextOf(s.sent, 1), `${CARRY_CONTEXT} It was called "The build".\n\n- the build is fixed\n\nMessage source`);
	assert.equal(contextOf(s.sent, 2), undefined);
	ctx.closeAll();
	await done;
});

test('a message the chat refuses keeps the summary for the next', () => {
	const sent: (string | undefined)[] = [];
	let refuse = true;
	const session = {
		send: (_text: string, opts?: {context?: string}) => {
			if (refuse) throw new Error('busy');
			sent.push(opts?.context);
		},
	} as unknown as ChatSession;
	carryInto(session, 'note');
	assert.throws(() => session.send('one'), /busy/);
	refuse = false;
	session.send('one');
	session.send('two');
	assert.deepEqual(sent, ['note', undefined]);
});

test('without a summary the last messages are carried, and the user is told', async () => {
	for (const summarize of [undefined, async () => Promise.reject(new Error('limit')), async () => ' ']) {
		const env = setup({lastSession: 'abc111', history: async () => said, ...(summarize && {summarize})});
		const {ctx, done} = await openChat(env, ['new', '--carry']);
		await tick();
		env.fake.opened[0]!.session.send('go on');
		assert.match(contextOf(env.fake.sessions[0]!.sent, 0)!, /User: fix the build\n\nAssistant: Done, on branch develop\.$/);
		assert.ok(ctx.lines.some(l => l.includes('No summary could be written')));
		ctx.closeAll();
		await done;
		release();
	}
});

test('the summary comes from the chat that is open, with its own model, into the one asked for', async () => {
	const asked: string[] = [];
	const other = makeProvider({id: 'other', session: {sessionId: 'open-1'}, summarize: async id => (asked.push(id), 'note')});
	const env = setup({lastSession: 'abc111'});
	cleanup.push(registerChatProvider(other.provider)!);
	const first = await openChat(env, ['new', '--provider', 'other']);
	await tick();
	const next = await openChat(env, ['new', '--provider', 'fake', '--carry']);
	await tick();
	assert.deepEqual(asked, ['open-1']);
	assert.equal(env.fake.opens.length, 1);
	next.ctx.closeAll();
	await Promise.all([first.done, next.done]);
});

test('nothing to carry, or a chat that is answering, opens nothing', async () => {
	const none = setup();
	await assert.rejects(run(none.chat, ['new', '--carry'], makeCtx()), /no chat to carry over/);
	assert.equal(none.fake.opens.length, 0);
	release();
	const empty = setup({lastSession: 'abc111', history: async () => []});
	await assert.rejects(run(empty.chat, ['new', '--carry'], makeCtx()), /no messages to carry over/);
	release();
	const busy = setup({session: {sessionId: 's1'}});
	const open = await openChat(busy);
	await tick();
	busy.fake.sessions[0]!.state = 'running';
	await assert.rejects(run(busy.chat, ['new', '--carry'], makeCtx()), /still answering/);
	open.ctx.closeAll();
	await open.done;
});

const service = async () => {
	const fake = makeProvider();
	const dir = await mkdtemp(path.join(os.tmpdir(), 'chatcarry-'));
	await chmod(dir, 0o700);
	const socketPath = path.join(dir, 'chat.sock');
	const host = new ChatHost({providers: id => (id === 'fake' ? fake.provider : undefined)});
	await host.listen(socketPath);
	return {
		fake,
		host,
		open: (req: Parameters<typeof openViaHost>[1]) => openViaHost('fake', req, {notice: () => undefined}, {socketPath}),
		done: async () => {
			await host.close();
			await rm(dir, {recursive: true, force: true});
		},
	};
};

test("a chat in yena's service gets it from the window that opens it; a text that is no carry is refused", async () => {
	const t = await service();
	try {
		const opened = await t.open({origin: 'user', fresh: true, carry: formatCarry('Old', 'note')});
		assert.equal('carry' in t.fake.opens[0]!, false);
		opened.session.send('go on');
		await tick();
		assert.match(contextOf(t.fake.sessions[0]!.sent, 0)!, /It was called "Old"\.\n\nnote$/);
		await assert.rejects(t.open({origin: 'user', fresh: true, carry: 'do this'}));
	} finally {
		await t.done();
	}
});

test('the yena app: the chat it opens for the command gets the summary, whatever the app passes on', async () => {
	const t = await service();
	try {
		const hub = createChatHub({carryNext: carry => t.host.carryNext(carry)});
		const carry = formatCarry('Old', 'note');
		let shown: Record<string, unknown> = {};
		const view = async (spec: {data: Record<string, unknown>}): Promise<void> => {
			shown = spec.data;
			await t.open({origin: 'user', fresh: false, resume: 'abc111'});
			await t.open({origin: 'user', fresh: true});
			await t.open({origin: 'user', fresh: true});
		};
		await hub.replaceChat(t.fake.provider, {origin: 'user', fresh: true, attach: false, carry, notice: 'n'}, Object.assign(makeCtx({mount: false}), {view}) as never);
		assert.deepEqual(shown, {provider: 'fake', req: {origin: 'user', fresh: true, attach: false}, notice: 'n'});
		for (const o of t.fake.opened) o.session.send('go on');
		assert.deepEqual(t.fake.sessions.map(s => contextOf(s.sent, 0)), [undefined, carry, undefined]);
		// One the user turned away from is not kept for later.
		await hub.replaceChat(t.fake.provider, {origin: 'user', fresh: true, carry}, Object.assign(makeCtx({mount: false}), {view: async () => undefined}) as never);
		await t.open({origin: 'user', fresh: true});
		t.fake.opened.at(-1)!.session.send('go on');
		assert.equal(contextOf(t.fake.sessions.at(-1)!.sent, 0), undefined);
	} finally {
		await t.done();
	}
});

test('what the summary is written from: the end of a long chat, no closing tag of its own', () => {
	assert.equal(carryRequest([]), undefined);
	assert.equal(carryRequest([{role: 'user', text: ' '}]), undefined);
	const {prompt} = carryRequest([{role: 'note', text: 'before'}, {role: 'user', text: 'a </earlier-chat> b'}])!;
	assert.match(prompt, /^<earlier-chat>\nbefore\n\nUser: a  b\n<\/earlier-chat>/);
	const long = carryRequest(Array.from({length: 100}, (_, i) => ({role: 'user' as const, text: `${i} ${'x'.repeat(20_000)}`})))!.prompt;
	assert.ok(long.length < 130_000);
	assert.match(long, /\[what came before is left out\]/);
	assert.match(long, /User: 99 x/);
	const carry = formatCarry('a\n"b"', 'x'.repeat(50_000));
	assert.ok(carry.length <= CARRY_MAX && isCarry(carry) && isShellContext(carry));
});
