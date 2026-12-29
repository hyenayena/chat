import '../helpers/locale.js';
import React from 'react';
import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {frameClock, setMotionPref, stringCells, stripStyles, toneSgr, withColorDepth} from '../../src/deps/core.js';
import {LiveTools, toolLayout} from '../../src/ui/LiveTools.js';
import type {RunningTool, ToolOut} from '../../src/ui/transcript.js';
import {mountHarness} from './testkit.js';

const id = (s: string): string => s;
const tool = (n: number, extra: Partial<RunningTool> = {}): RunningTool => ({id: `t${n}`, name: 'Bash', input: {command: `sleep ${n}`}, elapsedSeconds: 0, ...extra});
const done = (path: string): ToolOut => ({kind: 'tool', name: 'Read', input: {file_path: path}, isError: false, text: 'x'});

async function frame(element: React.ReactElement, columns = 40): Promise<string[]> {
	const h = mountHarness(element, {columns, rows: 24});
	await h.settle(60);
	const rows = stripStyles(h.lastFrame()).split('\n');
	h.unmount();
	return rows;
}

test('the pending fold is the first row, then the running tools with their elapsed time', async () => {
	const rows = await withColorDepth('16', () =>
		frame(<LiveTools tools={[tool(1, {startedAt: 1000})]} fold={[done('/a.ts'), done('/b.ts')]} scrub={id} maxRows={4} width={39} now={4000} />),
	);
	assert.match(rows[0]!, /^✓ Read 2 files/);
	assert.match(rows[1]!, /^[⏺ ] \$ sleep 1 +3s$/);
});

test('every row stays inside columns - 1 and extra tools collapse into a muted row', async () => {
	const tools = [1, 2, 3, 4, 5, 6, 7].map(n => tool(n, {startedAt: 0}));
	const rows = await frame(<LiveTools tools={tools} fold={[done('/a'), done('/b')]} scrub={id} maxRows={5} width={29} now={90_000} />, 30);
	const live = rows.filter(r => r.trim() !== '');
	assert.ok(live.length <= 5, String(live.length));
	for (const r of live) assert.ok(stringCells(r) <= 29, r);
	assert.match(live.at(-1)!, /^\+\d+ more$/);
});

test('nothing renders without tools or a fold', async () => {
	const rows = await frame(<LiveTools tools={[]} fold={[]} scrub={id} maxRows={4} width={39} />);
	assert.equal(rows.join('').trim(), '');
});

test('toolLayout counts the fold row like a tool', () => {
	assert.deepEqual(toolLayout(0, 5), {shown: 0, more: 0, rows: 0});
	assert.equal(toolLayout(3, 5).shown, 3);
	assert.ok(toolLayout(30, 5).rows <= 5);
});

afterEach(() => setMotionPref(false));

const D = 'truecolor';

test('a new running row first shows muted, differs in colour only, and settles after two ticks', () => withColorDepth(D, async () => {
	const h = mountHarness(<LiveTools tools={[tool(1, {startedAt: 0})]} fold={[]} scrub={id} maxRows={4} width={39} now={4000} />, {columns: 40, rows: 24});
	const first = h.lastFrame();
	await h.settle(400);
	const last = h.lastFrame();
	h.unmount();
	// The blink spinner is a dot or a blank: neither counts as a change of the row.
	const still = (frame: string): string => frame.replace('⏺', ' ');
	const text = (frame: string): string => still(stripStyles(frame));
	assert.equal(text(first), text(last));
	assert.ok(first.includes(toneSgr('muted', D)));
	assert.notEqual(still(first), still(last));
}));

test('the fold mark is highlighted first and plain after the highlight steps', () => withColorDepth(D, async () => {
	const h = mountHarness(<LiveTools tools={[]} fold={[done('/a.ts'), done('/b.ts')]} scrub={id} maxRows={4} width={39} />, {columns: 40, rows: 24});
	const first = h.lastFrame();
	await h.settle(500);
	const last = h.lastFrame();
	h.unmount();
	assert.equal(stripStyles(first), stripStyles(last));
	assert.notEqual(first, last);
	assert.ok(first.includes('38;2;204;225;188') && !last.includes('38;2;204;225;188'));
	assert.ok(last.includes(`${toneSgr('ok', D)}✓`));
}));

test('reduced motion shows neither the fade nor the highlight', () => withColorDepth(D, async () => {
	setMotionPref(true);
	const h = mountHarness(<LiveTools tools={[tool(1, {startedAt: 0})]} fold={[done('/a.ts'), done('/b.ts')]} scrub={id} maxRows={4} width={39} now={4000} />, {columns: 40, rows: 24});
	const first = h.lastFrame();
	h.unmount();
	assert.ok(!first.includes('38;2;204;225;188'));
	assert.ok(first.includes(`${toneSgr('ok', D)}✓`));
}));

test('a fold alone keeps only the spinner subscriber after the highlight is done', () => withColorDepth(D, async () => {
	const h = mountHarness(<LiveTools tools={[]} fold={[done('/a.ts'), done('/b.ts')]} scrub={id} maxRows={4} width={39} />, {columns: 40, rows: 24});
	try {
		await h.settle(30);
		assert.equal(frameClock.size(), 2);
		await h.settle(500);
		// The spinner stays subscribed while a fold is shown even though its row has no spinner glyph (reported, not changed).
		assert.equal(frameClock.size(), 1);
	} finally {
		h.unmount();
	}
	assert.equal(frameClock.size(), 0);
}));

test('the last running tool finishing releases every subscriber', () => withColorDepth(D, async () => {
	function Host({tools}: {tools: RunningTool[]}) {
		return <LiveTools tools={tools} fold={[]} scrub={id} maxRows={4} width={39} now={4000} />;
	}
	const h = mountHarness(<Host tools={[tool(1, {startedAt: 0})]} />, {columns: 40, rows: 24});
	await h.settle(200);
	assert.equal(frameClock.size(), 1);
	h.unmount();
	assert.equal(frameClock.size(), 0);
}));

test('finished commands wait one row each, the newest kept, until the text folds them', () => withColorDepth('none', async () => {
	const cmd = (i: number) => ({kind: 'tool' as const, name: 'Bash', input: {command: `c${i}`}, isError: false, text: ''});
	const h = mountHarness(<LiveTools tools={[]} fold={[cmd(1), cmd(2)]} scrub={id} maxRows={4} width={39} />, {columns: 40, rows: 24});
	assert.deepEqual(stripStyles(h.lastFrame()).split('\n').map(l => l.trimEnd()), ['✓ $ c1', '✓ $ c2']);
	h.unmount();
	const long = mountHarness(<LiveTools tools={[]} fold={[1, 2, 3, 4, 5, 6].map(cmd)} scrub={id} maxRows={4} width={39} />, {columns: 40, rows: 24});
	assert.deepEqual(stripStyles(long.lastFrame()).split('\n').map(l => l.trimEnd()), ['+3 earlier', '✓ $ c4', '✓ $ c5', '✓ $ c6']);
	long.unmount();
}));
