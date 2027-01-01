import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ChatEvent, UiEvent} from '../../src/public.js';
import {makeScrub} from '../../src/contract/scrub.js';
import {ROW_BREAKPOINTS, stringCells, type SpanRow} from '../../src/deps/core.js';
import {foldAgents, layoutPanel, navigate, PANEL, revealAgent} from '../../src/ui/agent-panel.js';
import {focusAgent, initialAgents, reduceAgents, type AgentsState} from '../../src/ui/agents.js';

const SECRET = 'sk-ant-oat-PANELSECRET0123456789abcdef';
const scrub = makeScrub(s => s.split(SECRET).join('[redacted]'));
const ui = (event: UiEvent): ChatEvent => ({type: 'ui', event});
const spawn = (id: string, input: Record<string, unknown> = {}): ChatEvent => ui({kind: 'tool-use', toolUseId: id, name: 'Agent', input});
const run = (events: ChatEvent[], from: AgentsState = initialAgents()): AgentsState => events.reduce(reduceAgents, from);
const text = (row: SpanRow): string => row.map(s => s.text).join('');
const cells = (row: SpanRow): number => stringCells(text(row));
const all = (rows: SpanRow[]): string => rows.map(text).join('\n');
const share = (rows: number): number => Math.floor(rows * 0.4);

const agents = (n: number): AgentsState => {
	let s = initialAgents();
	for (let i = 0; i < n; i++) s = reduceAgents(s, spawn(`a${i}`, {subagent_type: `Worker${i}`}));
	return s;
};

test('no panel without boxes, on a tiny screen or without room for a row', () => {
	assert.equal(layoutPanel(initialAgents(), {columns: 100, rows: 40, maxRows: share(40), scrub}).height, 0);
	assert.equal(layoutPanel(agents(1), {columns: 100, rows: ROW_BREAKPOINTS.short - 1, maxRows: 20, scrub}).height, 0);
	assert.equal(layoutPanel(agents(1), {columns: 100, rows: 40, maxRows: 0, scrub}).height, 0);
	assert.equal(layoutPanel(agents(1), {columns: 100, rows: 40, maxRows: PANEL.tinyHeight, scrub}).height, 1);
	assert.equal(layoutPanel(agents(1), {columns: 5, rows: 40, maxRows: share(40), scrub}).height, 0);
});

test('every row is exactly columns - 1 cells wide and the panel stays within maxRows', () => {
	for (const n of [1, 2, 3, 5, 9, 32]) {
		for (const columns of [13, 20, 29, 40, 57, 80, 121, 200]) {
			for (const rows of [12, 20, 37, 60]) {
				let s = agents(n);
				s = reduceAgents(s, {type: 'ui', event: {kind: 'agent-message', agentId: 'a0', items: [{type: 'text', text: '日本語のテキスト '.repeat(20)}]}});
				const p = layoutPanel(s, {columns, rows, maxRows: share(rows), scrub});
				assert.ok(p.height <= share(rows), `${n}/${columns}/${rows}: ${p.height}`);
				assert.equal(p.rows.length, p.height);
				for (const row of p.rows) {
					if (row.length === 1 && /^[↑↓]/.test(row[0]!.text)) assert.ok(cells(row) <= columns - 1);
					else assert.equal(cells(row), columns - 1, `${n}/${columns}/${rows}: ${text(row)}`);
				}
			}
		}
	}
});

test('one row per agent; too many scroll with more-indicators', () => {
	const two = layoutPanel(agents(2), {columns: 81, rows: 40, maxRows: share(40), scrub});
	assert.equal(two.height, 2);
	const scrolled = layoutPanel(agents(20), {columns: 81, rows: 30, maxRows: share(30), scrub});
	assert.ok(scrolled.height <= 12);
	assert.match(text(scrolled.rows.at(-1)!), /^↓ \d+ more$/);
	assert.ok(scrolled.visibleIds.length < 20);
	assert.equal(scrolled.ids.length, 20);
	const down = layoutPanel({...agents(20), scroll: 2}, {columns: 81, rows: 30, maxRows: share(30), scrub});
	assert.match(text(down.rows[0]!), /^↑ 2 more +▾$/);
	assert.equal(down.scroll, 2);
	const clamped = layoutPanel({...agents(20), scroll: 99}, {columns: 81, rows: 30, maxRows: share(30), scrub});
	assert.equal(clamped.scroll, clamped.maxScroll);
	assert.ok(!/↓/.test(all(clamped.rows)));
});

test('revealAgent scrolls the selected or open row into view', () => {
	const look = {columns: 81, rows: 30, maxRows: share(30), scrub};
	const s = revealAgent(focusAgent(agents(20), {selected: 'a19'}), look);
	assert.ok(layoutPanel(s, look).visibleIds.includes('a19'));
	const back = revealAgent({...focusAgent(agents(40), {open: 'a0'}), scroll: 5}, look);
	assert.equal(back.scroll, 0);
	assert.ok(layoutPanel(back, look).visibleIds.includes('a0'));
	const unfocused = {...agents(40), scroll: 3};
	assert.equal(revealAgent(unfocused, look), unfocused);
});

test('the layout only clamps the scroll, so the wheel can move away from an open or selected row', () => {
	const look = {columns: 81, rows: 30, maxRows: share(30), scrub};
	for (const focus of [{open: 'a0'}, {selected: 'a0'}]) {
		const p = layoutPanel({...focusAgent(agents(40), focus), scroll: 5}, look);
		assert.equal(p.scroll, 5);
		assert.ok(!p.visibleIds.includes('a0'));
	}
});

test('a callee is indented under its caller', () => {
	const s = run([
		spawn('solo', {subagent_type: 'Lone'}),
		spawn('root', {subagent_type: 'Planner'}),
		{type: 'ui', event: {kind: 'agent-message', agentId: 'root', items: [{type: 'tool-use', toolUseId: 'kid', name: 'Agent', input: {subagent_type: 'Coder'}}]}},
	]);
	const p = layoutPanel(s, {columns: 121, rows: 60, maxRows: share(60), scrub});
	assert.deepEqual(p.ids, ['solo', 'root', 'kid']);
	assert.match(text(p.rows[1]!), /^\S Planner/);
	assert.match(text(p.rows[2]!), /^ {2}\S Coder/);
});

test('row content: spinner, name and the latest one-liner; the outcome word when finished', () => {
	let s = run([
		spawn('a', {subagent_type: 'Explore', model: 'claude-haiku-4-5-20251001'}),
		{type: 'ui', event: {kind: 'agent-message', agentId: 'a', items: [{type: 'text', text: `First line ${SECRET}\nsecond`}]}},
	]);
	const said = all(layoutPanel(s, {columns: 81, rows: 40, maxRows: share(40), scrub, spinner: '⣻'}).rows);
	assert.match(said, /⣻ Explore · First line \[redacted\]/);
	assert.ok(!said.includes(SECRET));
	assert.ok(!said.includes('second'));
	assert.match(all(layoutPanel(s, {columns: 81, rows: 40, maxRows: share(40), scrub}).rows), /⏺ Explore/);
	s = reduceAgents(s, {type: 'ui', event: {kind: 'agent-message', agentId: 'a', items: [{type: 'tool-use', toolUseId: 't', name: 'Read', input: {file_path: 'foo.ts'}}]}});
	assert.match(all(layoutPanel(s, {columns: 81, rows: 40, maxRows: share(40), scrub}).rows), /Explore · Read foo\.ts/);
	for (const [outcome, word, mark] of [
		[{kind: 'tool-result', toolUseId: 'a', isError: false, text: ''}, 'done', '✓'],
		[{kind: 'tool-result', toolUseId: 'a', isError: true, text: ''}, 'failed', '✗'],
	] as const) {
		const rows = layoutPanel(reduceAgents(s, {type: 'ui', event: outcome}), {columns: 81, rows: 40, maxRows: share(40), scrub}).rows;
		assert.match(all(rows), new RegExp(`${mark} Explore · ${word}`));
		assert.ok(rows.flat().filter(sp => sp.text.trim() !== '').every(sp => sp.tone === 'dim'), 'a finished row is grey');
	}
	s = reduceAgents(s, {type: 'turn-end', outcome: 'interrupted'});
	assert.match(all(layoutPanel(s, {columns: 81, rows: 40, maxRows: share(40), scrub}).rows), /Explore · stopped/);
});

test('selected and open rows are highlighted', () => {
	const sel = layoutPanel(focusAgent(agents(2), {selected: 'a1'}), {columns: 81, rows: 40, maxRows: share(40), scrub});
	assert.ok(sel.rows[1]!.some(sp => sp.tone === 'info' && sp.bold === true && sp.text.includes('Worker1')));
	assert.ok(!sel.rows[0]!.some(sp => sp.tone === 'info' && sp.text.includes('Worker0')));
	const open = layoutPanel(focusAgent(agents(2), {open: 'a0'}), {columns: 81, rows: 40, maxRows: share(40), scrub});
	assert.ok(open.rows.flat().some(sp => sp.inverse === true && sp.text.includes('Worker0')));
});

test('hit test maps panel rows to agents', () => {
	const p = layoutPanel(agents(2), {columns: 81, rows: 40, maxRows: share(40), scrub});
	assert.equal(p.hit(0, 0), 'a0');
	assert.equal(p.hit(77, 0), 'a0');
	assert.equal(p.hit(78, 0), PANEL.fold);
	assert.equal(p.hit(79, 0), PANEL.fold);
	assert.equal(p.hit(79, 1), 'a1');
	assert.equal(p.hit(0, 1), 'a1');
	assert.equal(p.hit(80, 0), undefined);
	assert.equal(p.hit(0, 2), undefined);
	assert.equal(p.hit(-1, 0), undefined);
	const scrolled = layoutPanel({...agents(20), scroll: 1}, {columns: 81, rows: 30, maxRows: share(30), scrub});
	assert.equal(scrolled.hit(0, 0), undefined, 'the indicator row is not an agent');
	assert.equal(scrolled.hit(0, 1), 'a1');
});

test('navigate moves along the list; up from the top row leaves the panel', () => {
	const p = layoutPanel(agents(3), {columns: 81, rows: 60, maxRows: share(60), scrub});
	assert.equal(navigate(p, 'a0', 'down'), 'a1');
	assert.equal(navigate(p, 'a1', 'right'), 'a2');
	assert.equal(navigate(p, 'a1', 'left'), 'a0');
	assert.equal(navigate(p, 'a0', 'up'), undefined);
	assert.equal(navigate(p, 'a2', 'down'), 'a2');
});

test('pressed inverts only that row', () => {
	const state = agents(2);
	const look = {columns: 80, rows: 40, maxRows: share(40), scrub};
	const plainLayout = layoutPanel(state, look);
	const layout = layoutPanel(state, {...look, pressed: 'a0'});
	assert.equal(all(layout.rows), all(plainLayout.rows));
	assert.ok(layout.rows[0]!.every(s => s.inverse === true));
	assert.equal(layout.rows[1]!.some(s => s.inverse === true), false);
	assert.equal(plainLayout.rows.some(r => r.some(s => s.inverse === true)), false);
});

test('entering fades only that row and every row stays columns - 1', () => {
	const s = agents(2);
	const plain = layoutPanel(s, {columns: 80, rows: 40, maxRows: share(40), scrub});
	const faded = layoutPanel(s, {columns: 80, rows: 40, maxRows: share(40), scrub, entering: new Map([[s.order[0]!, 1]])});
	assert.deepEqual(faded.rows.map(text), plain.rows.map(text));
	for (const row of faded.rows) assert.equal(cells(row), 79);
	assert.ok(faded.rows[0]!.every(x => x.fade === 1));
	assert.ok(faded.rows[1]!.every(x => x.fade === undefined));
	assert.ok(plain.rows.flat().every(x => x.fade === undefined));
});

test('the list folds to one row that says who works, and back', () => {
	const look = {columns: 81, rows: 40, maxRows: share(40), scrub, spinner: '⏺'};
	const state = focusAgent(agents(3), {selected: 'a1'});
	const open = layoutPanel(state, look);
	assert.match(text(open.rows[0]!), /▾$/);
	assert.ok(!all(open.rows.slice(1)).includes('▾'));
	const folded = foldAgents(reduceAgents(state, ui({kind: 'tool-result', toolUseId: 'a0', isError: false, text: 'ok'})), true);
	assert.equal(folded.selected, undefined);
	const p = layoutPanel(folded, look);
	assert.equal(p.height, 1);
	assert.match(text(p.rows[0]!), /^⏺ 3 agents · 2 working · ▸ *$/);
	assert.equal(cells(p.rows[0]!), 80);
	assert.equal(p.hit(5, 0), PANEL.fold);
	assert.deepEqual(p.visibleIds, [], 'the keys do not go to rows that are not shown');
	assert.equal(reduceAgents(folded, spawn('new', {subagent_type: 'New'})).folded, true, 'another agent does not unfold it');
	assert.equal(focusAgent(folded, {open: 'a1'}).folded, true);
	assert.deepEqual(layoutPanel(focusAgent(folded, {open: 'a1'}), look).ids, ['a0', 'a1', 'a2'], 'an open agent still goes to the others');
	assert.equal(layoutPanel(foldAgents(folded, false), look).height, 3);
	assert.equal(layoutPanel(foldAgents(agents(1), true), look).height, 1);
	assert.match(text(layoutPanel(foldAgents(agents(1), true), look).rows[0]!), /Worker0/, 'one agent is one row already');
});
