import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {PlanItem} from '../../src/public.js';
import {ROW_BREAKPOINTS, styledCells, stripStyles, withColorDepth} from '../../src/deps/core.js';
import {formatOut, formatToolBlock, toolHeader} from '../../src/ui/present.js';
import {PLAN, planDone, planListRows, planViewerRows, planVisible, planWidgetRows, type PlanView} from '../../src/ui/plan-widget.js';

const id = (s: string) => s;
const ESC = String.fromCharCode(27);

const items: PlanItem[] = [
	{id: '1', content: 'Read the code', status: 'completed'},
	{id: '2', content: 'Write tests', status: 'in_progress', activeForm: 'Writing tests'},
	{id: '3', content: 'Update the docs', status: 'pending'},
	{id: '4', content: 'Ship', status: 'pending'},
];
const view = (patch: Partial<PlanView> = {}): PlanView => ({items, running: true, stale: false, ...patch});
const look = (patch: Partial<Parameters<typeof planWidgetRows>[1]> = {}) => ({columns: 80, rows: 30, maxRows: 10, scrub: id, spinner: '⠹', now: 0, ...patch});
const rows = (v: PlanView, l = look()): string[] => withColorDepth('none', () => planWidgetRows(v, l).map(stripStyles));

const done = items.map(i => ({...i, status: 'completed' as const}));
const list = (v: PlanView, maxRows = 10, columns = 40, now = 0): string[] => withColorDepth('none', () => planListRows(v, {columns, maxRows, scrub: id, now, spinner: '◼'}).map(r => stripStyles(r).trimEnd()));

test('visibility: no plan, a stale and a finished one are hidden', () => {
	assert.equal(planVisible(view()), true);
	assert.equal(planVisible(view({items: []})), false);
	assert.equal(planVisible(view({stale: true})), false);
	assert.equal(planDone(done), true);
	assert.equal(planVisible(view({items: done})), false, 'one line in the conversation says that it is done');
	assert.equal(planVisible(view({running: false})), true, 'an open plan stays while idle');
});

test('the row over the conversation: one at any height, none while the tab shows the plan', () => {
	for (const r of [ROW_BREAKPOINTS.short, 24, 60]) assert.deepEqual(rows(view(), look({rows: r, columns: 100})), ['Plan 1/4 · ◼ Writing tests · next: Update the docs']);
	assert.deepEqual(rows(view({inTab: true})), []);
	assert.deepEqual(rows(view(), look({rows: ROW_BREAKPOINTS.short - 1})), []);
	assert.deepEqual(rows(view(), look({columns: PLAN.minColumns - 1})), []);
	assert.deepEqual(rows(view(), look({maxRows: 0})), []);
	assert.equal(rows(view(), look({columns: PLAN.minColumns})).length, 1);
});

test('the mark of the step at work blinks only while the turn runs', () => {
	assert.match(rows(view(), look({spinner: ' '}))[0]!, /Plan 1\/4 · {3}Writing/);
	assert.match(rows(view({running: false}), look({spinner: ' '}))[0]!, /◼ Writing/);
});

test('the flash shows what was done until it expires', () => {
	const flash = {text: 'Read the code', until: 1000};
	assert.match(rows(view({flash}), look({now: 999}))[0]!, /✓ Read the code/);
	assert.doesNotMatch(rows(view({flash}), look({now: 1000}))[0]!, /Read the code/);
});

test('the list: marks, times at the right, what is done now under its step', () => {
	const timed = items.map(i => ({...i, ...(i.id === '1' && {ms: 125_000}), ...(i.id === '2' && {ms: 30_000, at: 1000})}));
	assert.deepEqual(list(view({items: timed, doing: 'Edit a.ts'}), 10, 40, 31_000), ['✔ Read the code                       2m', '◼ Writing tests                       1m', '  Edit a.ts', '◻ Update the docs', '◻ Ship']);
	assert.deepEqual(list(view({doing: 'Edit a.ts'}), 3), ['✔ 1 done', '◼ Writing tests', '▸ 2 more'], 'short of rows: no row for what is done now');
});

test('a long list folds what is done first, then the far steps; the step at work stays', () => {
	const many: PlanItem[] = Array.from({length: 25}, (_, i) => ({id: String(i), content: `Step ${i}`, status: i < 10 ? 'completed' : i === 10 ? 'in_progress' : 'pending'}));
	const out = list(view({items: many}), 6);
	assert.deepEqual(out, ['✔ 10 done', '◼ Step 10', '◻ Step 11', '◻ Step 12', '◻ Step 13', '▸ 11 more']);
	const nearEnd = many.map((i, n) => ({...i, status: n < 22 ? ('completed' as const) : n === 22 ? ('in_progress' as const) : ('pending' as const)}));
	assert.deepEqual(list(view({items: nearEnd}), 6), ['✔ 20 done', '✔ Step 20', '✔ Step 21', '◼ Step 22', '◻ Step 23', '◻ Step 24']);
	for (let room = 1; room <= 30; room++) {
		for (const at of [0, 1, 12, 23, 24]) {
			const v = view({items: many.map((i, n) => ({...i, status: n < at ? ('completed' as const) : n === at ? ('in_progress' as const) : ('pending' as const)})), doing: 'x'});
			const shown = list(v, room);
			assert.ok(shown.length <= room, `${room}/${at}: ${shown.length}`);
			assert.ok(shown.some(r => r === `◼ Step ${at}`), `${room}/${at}: ${shown.join('|')}`);
			const counted = shown.reduce((n, r) => n + Number(/^✔ (\d+) done$/.exec(r)?.[1] ?? /^▸ (\d+) more$/.exec(r)?.[1] ?? (/ Step \d+$/.test(r) ? 1 : 0)), 0);
			assert.ok(room < 3 || counted === 25, `${room}/${at}: ${shown.join('|')}`);
		}
	}
});

test('every row fits the width, wide text included, in colour', () => {
	const wide: PlanItem[] = [
		{id: '1', content: '漢字'.repeat(60), status: 'completed', ms: 4_000_000},
		{id: '2', content: 'x', status: 'in_progress', activeForm: '界'.repeat(120), ms: 90_000},
		{id: '3', content: 'y'.repeat(300), status: 'pending'},
	];
	withColorDepth('16', () => {
		for (const columns of [12, 30, 40, 80, 200]) {
			for (const row of planListRows(view({items: wide, doing: '漢'.repeat(99)}), {columns, maxRows: 9, scrub: id, now: 0})) assert.ok(styledCells(row) <= columns, `${columns}: ${styledCells(row)}`);
			for (const row of planWidgetRows(view({items: wide, flash: {text: '漢字'.repeat(40), until: 1}}), look({columns}))) assert.ok(styledCells(row) <= columns - 1, `${columns}: ${styledCells(row)}`);
		}
	});
});

test('item text is scrubbed and colour depth is honoured', () => {
	const hostile: PlanItem[] = [{content: `a${ESC}[31mred`, status: 'in_progress'}];
	const out = withColorDepth('none', () => planWidgetRows(view({items: hostile}), look({scrub: s => s.split(ESC).join('?')})));
	assert.ok(out.join('').includes('a?[31mred'));
	assert.ok(!/38;|\[9[0-9]m/.test(out.join('')));
	assert.ok(withColorDepth('16', () => planWidgetRows(view(), look())).join('').includes(`${ESC}[`));
});

test('the viewer lists every item at the width', () => {
	const out = withColorDepth('none', () => planViewerRows(items, 60, id).map(r => stripStyles(r).trimEnd()));
	assert.deepEqual(out, ['Plan 1/4', '✔ Read the code', '◼ Writing tests', '◻ Update the docs', '◻ Ship']);
	assert.deepEqual(planViewerRows([], 60, id), []);
});

test('of a plan the conversation gets one line, at its end', () => {
	const text = withColorDepth('none', () =>
		stripStyles(
			formatOut(
				{
					kind: 'plan-note',
					notes: [
						{kind: 'new', steps: 7},
						{kind: 'added', steps: 1},
						{kind: 'done', text: 'Write tests'},
						{kind: 'more-done', count: 2},
						{kind: 'finished', done: 7, total: 7, ms: 671_000},
					],
				},
				id,
			),
		),
	);
	assert.equal(text, '✓ Plan done · 7/7 · 11m');
});

test('plan tool rows: one-liners and the TodoWrite summary', () => {
	assert.equal(toolHeader('TaskCreate', {subject: 'Write tests', description: 'd'}, id), 'TaskCreate(Write tests)');
	assert.equal(toolHeader('TaskUpdate', {taskId: '3', status: 'completed'}, id), 'TaskUpdate(Task #3 → completed)');
	assert.equal(toolHeader('TaskUpdate', {taskId: '3', subject: 'New'}, id), 'TaskUpdate(Task #3: New)');
	const todos = [{content: 'a', status: 'completed'}, {content: 'b', status: 'pending'}];
	assert.equal(toolHeader('TodoWrite', {todos}, id), 'TodoWrite(2 items)');
	const block = stripStyles(formatToolBlock({name: 'TodoWrite', input: {todos}, isError: false, text: 'Todos have been modified'}, id));
	assert.match(block, /TodoWrite 2 items +· 1\/2 done/);
});

