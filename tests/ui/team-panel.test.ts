import assert from 'node:assert/strict';
import {test} from 'node:test';
import {stringCells, stripStyles} from '../../src/deps/core.js';
import type {TeamNode} from '../../src/public.js';
import {TEAM_TITLE, foldTeam, initialTeam, layoutTeam, shortCount, shortTime, teamArrived, whoName, type TeamView} from '../../src/ui/team-panel.js';

const node = (id: string, more: Partial<TeamNode> = {}): TeamNode => ({id, name: id, title: `Work ${id}`, provider: 'Claude Code', model: 'claude-sonnet-5', status: 'working', ms: 60_000, tokens: 1000, agents: 0, session: `session-${id}`, ...more});
const team = (): TeamNode[] => [
	node('lead', {role: 'manager', status: 'waiting', title: 'Team widget', context: 'Show who does what over the chat; no new colours. '.repeat(8), ms: 720_000, tokens: 81_000}),
	node('code', {parent: 'lead', role: 'coder', title: 'draws the tree', provider: 'Gemini CLI', model: 'gemini-2.5-pro', agents: 2}),
	node('asks', {parent: 'lead', role: 'reviewer', status: 'asks', title: 'reads the diff', doing: 'npm test'}),
	node('done', {parent: 'lead', role: 'coder', status: 'done', title: 'the data'}),
	node('scout', {role: 'explorer', status: 'done', title: 'old widgets'}),
	node('later', {role: 'coder', status: 'queued', title: 'docs', ms: 0, tokens: 0, session: undefined as never}),
];
const viewOf = (nodes: TeamNode[], more: Partial<TeamView> = {}): TeamView => ({...initialTeam(), tree: {lead: {provider: 'Claude Code', model: 'claude-opus-5'}, nodes}, ...more});
const look = {columns: 110, rows: 50, maxRows: 24, scrub: (s: string) => s, now: 0};
const rowsOf = (view: TeamView, more = {}): string[] => layoutTeam(view, {...look, ...more}).rows.map(stripStyles);

test('a model is named with its provider, times and tokens are short', () => {
	assert.equal(whoName('Claude Code', 'claude-sonnet-5-20260101'), 'Claude Sonnet');
	assert.equal(whoName('Claude Code', 'opus'), 'Claude Opus');
	assert.equal(whoName('Gemini CLI', 'gemini-2.5-pro'), 'Gemini Pro');
	assert.equal(whoName('Gemini CLI', undefined), 'Gemini');
	assert.equal(whoName('Grok', 'grok-4.5'), 'Grok');
	assert.deepEqual([shortTime(40_000), shortTime(720_000), shortTime(3_900_000)], ['40s', '12m', '1h 05m']);
	assert.deepEqual([shortCount(900), shortCount(81_000), shortCount(1_250_000)], ['900', '81k', '1.3M']);
});

test('the tree: the advisor on top, each branch under who gave it, what does not work is folded', () => {
	const rows = rowsOf(viewOf(team()));
	const text = rows.join('\n');
	assert.match(rows[0]!, /Team ─+ 2 working · 1 asking · 3 folded · 12m · /);
	assert.match(rows[1]!, /◆ Advisor\s+Claude Opus/);
	assert.match(rows[2]!, /├ ● Manager\s+Claude Sonnet\s+Team widget · waits for its people\s+12m\s+81k/);
	assert.match(rows[3]!, /│ ├ ● Coder\s+Gemini Pro\s+draws the tree\s+✦ 2\s+1m\s+1k/);
	assert.match(rows[4]!, /│ ├ \? Reviewer\s+Claude Sonnet\s+asks: npm test/);
	assert.match(rows[5]!, /│ └ ▸ 1 done/);
	assert.match(rows[6]!, /└ ▸ 2 branches do not work: 1 done, 1 queued/);
	assert.equal(rows.length, 8);
	assert.doesNotMatch(text, /Explorer|the data/);
	for (const r of rows) assert.ok(stringCells(r) <= 109);
	assert.match(rowsOf(foldTeam(viewOf(team()), 'rest:root', false)).join('\n'), /▾ 2 branches[^\n]*\n\s+├ ✓ Explorer[^\n]*\n\s+└ ○ Coder\s+Claude Sonnet\s+docs · waits for its turn/);
});

test('a folded branch still shows who asks; the selected row shows what it was given', () => {
	const folded = rowsOf(foldTeam(viewOf(team()), 'lead', true));
	assert.match(folded.join('\n'), /Manager ▸3/);
	assert.match(folded.join('\n'), /Reviewer/);
	assert.doesNotMatch(folded.join('\n'), /draws the tree/);
	const chosen = rowsOf(viewOf(team(), {selected: 'lead'}));
	assert.match(chosen[3]!, /│ │ context: Show who does what/);
	assert.match(chosen[4]!, /…$/);
	assert.match(chosen.at(-2)!, /↑↓ select {3}Enter open its chat/);
	assert.match(rowsOf(viewOf(team(), {selected: 'scout', folds: new Map([['rest:root', false]])})).at(-2)!, /x accept and close/);
});

test('when all has ended, and in the window of one of them, the tree is one line', () => {
	const ended = viewOf([node('a', {status: 'done'}), node('b', {status: 'failed'})]);
	assert.match(rowsOf(ended)[0]!, /Team · 1 done, 1 failed · 1m · 2k · ▸ show the tree/);
	assert.ok(rowsOf(foldTeam(ended, 'root', false)).length > 3);
	const inside = viewOf(team());
	assert.match(rowsOf({...inside, tree: {...inside.tree, self: 'code'}})[0]!, /Team · 2 working · 1 asking/);
	assert.deepEqual(rowsOf(viewOf([])), []);
});

test('low windows keep who asks and who works; heights do not depend on the clock and stay within the room', () => {
	for (const view of [viewOf(team()), viewOf(team(), {selected: 'code'}), viewOf(Array.from({length: 60}, (_, i) => node(`n${i}`, i > 0 && i % 3 === 0 ? {parent: `n${i - 1}`} : {})))]) {
		for (let max = 1; max <= 30; max++) {
			const at = layoutTeam(view, {...look, maxRows: max});
			assert.ok(at.height <= max && at.rows.length === at.height);
			assert.equal(layoutTeam(view, {...look, maxRows: max, now: 9e6, spinner: '●'}).height, at.height);
			if (view.selected) assert.match(at.rows.map(stripStyles).join('\n'), /Coder/, `the selected row is shown in ${max}`);
		}
	}
	assert.match(rowsOf(viewOf(team()), {maxRows: 3}).join('\n'), /Reviewer/);
	assert.deepEqual(rowsOf(viewOf(team()), {rows: 10}), []);
	for (const columns of [41, 60, 79, 200]) for (const r of rowsOf(viewOf(team()), {columns})) assert.ok(stringCells(r) < columns);
});

test('a click finds its row; clocks go on between the trees; what is gone is not selected', () => {
	const view = viewOf(team(), {at: 0});
	const at = layoutTeam(view, look);
	assert.equal(at.hit(5, 2), 'lead');
	assert.equal(at.hit(5, 0), TEAM_TITLE, 'the title folds the tree');
	assert.match(rowsOf(view)[0]!, /^▾ Team /);
	assert.match(rowsOf(view, {now: 60_000})[2]!, /13m/);
	const next = teamArrived({...view, selected: 'scout', folds: new Map([['lead', true], ['scout', true]])}, {nodes: team().filter(n => n.id !== 'scout')}, 5);
	assert.equal(next.selected, undefined);
	assert.deepEqual([...next.folds.keys()], ['lead']);
});

test('what the agents took stands beside them when there is room; who waits long says how long', () => {
	const nodes = [node('code', {role: 'coder', agents: 2, tokens: 30_000, agentTokens: 12_000}), node('asks', {role: 'coder', status: 'asks', doing: 'npm test', waits: 720_000}), node('new', {role: 'coder', status: 'asks', doing: 'ls', waits: 60_000})];
	const wide = rowsOf(viewOf(nodes)).join('\n');
	assert.match(wide, /✦ 2 12k\s+1m\s+30k/);
	assert.match(wide, /asks for 12m: npm test/);
	assert.match(wide, /asks: ls/);
	assert.match(rowsOf(viewOf(nodes), {now: 300_000}).join('\n'), /asks for 6m: ls/);
	assert.doesNotMatch(rowsOf(viewOf(nodes), {columns: 85}).join('\n'), /12k/);
	for (const r of rowsOf(viewOf(nodes))) assert.ok(stringCells(r) <= 109);
	assert.equal(rowsOf(viewOf(nodes)).length, rowsOf(viewOf(nodes), {now: 300_000}).length);
});
