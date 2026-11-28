import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import React, {createElement} from 'react';
void React;
import {makeScrub} from '../../src/contract/scrub.js';
import {
	ENTERING_STEPS,
	HIGHLIGHT_STEPS,
	THEME_TONES,
	fadeStyled,
	fadeTone,
	frameClock,
	highlightTone,
	paintSpanRow,
	setMotionPref,
	styledCells,
	stringCells,
	stripStyles,
	toneSgr,
	withColorDepth,
	type SpanRow,
} from '../../src/kit.js';
import {layoutPanel} from '../../src/ui/agent-panel.js';
import {initialAgents, reduceAgents, type AgentsState} from '../../src/ui/agents.js';
import {formatToolCard, formatToolGroup} from '../../src/ui/tool-card.js';
import {planWidgetRows, type PlanView} from '../../src/ui/plan-widget.js';
import {LiveTools} from '../../src/ui/LiveTools.js';
import {ChatView} from '../../src/ui/ChatView.js';
import type {RunningTool, ToolOut} from '../../src/ui/transcript.js';
import {fakeController, mountHarness, wait} from './testkit.js';

const scrub = makeScrub(s => s);
const ESC = String.fromCharCode(27);
const RAW_ESC_FRAGMENT = new RegExp('(?:^|[^\\u001b])\\[[0-9;]*m');
const TAIL_FRAGMENT = new RegExp('\\u001b(?!\\[[0-9;]*m)');

afterEach(() => setMotionPref(false));

const tool = (n: number, extra: Partial<RunningTool> = {}): RunningTool => ({id: `t${n}`, name: 'Bash', input: {command: `sleep ${n}`}, elapsedSeconds: 0, startedAt: 0, ...extra});
const done = (path: string, text = 'x'): ToolOut => ({kind: 'tool', name: 'Read', input: {file_path: path}, isError: false, text});

const planView: PlanView = {
	items: [
		{id: '1', content: 'Write tests', status: 'in_progress'},
		{id: '2', content: 'Update the docs', status: 'pending'},
		{id: '3', content: 'Done 日本語 😀', status: 'completed'},
	],
	running: true,
	stale: false,
	expanded: true,
};

function agentsState(): AgentsState {
	return [
		{type: 'ui', event: {kind: 'tool-use', toolUseId: 'a1', name: 'Agent', input: {subagent_type: 'coder'}}},
		{type: 'ui', event: {kind: 'tool-use', toolUseId: 'a2', name: 'Agent', input: {subagent_type: 'tester 日本語'}}},
		{type: 'ui', event: {kind: 'tool-result', toolUseId: 'a1', isError: false, text: 'done'}},
	].reduce((s, e) => reduceAgents(s, e as never), initialAgents());
}

function realRows(width: number): string[] {
	const rows: string[] = [];
	for (const t of [
		{name: 'Bash', input: {command: 'ls -la'}, isError: false, text: 'a\nb\nc', durationMs: 4000},
		{name: 'Bash', input: {command: 'false'}, isError: true, text: 'Exit code 1\nno such file', durationMs: 1200},
		{name: 'Read', input: {file_path: '/a/b.ts'}, isError: false, text: 'x'},
		{name: 'Edit', input: {file_path: '/a/日本語.ts', old_string: 'a', new_string: 'b'}, isError: false, text: 'ok'},
	]) {
		rows.push(...formatToolCard(t, scrub, width, 0).split('\n'));
		rows.push(...formatToolCard(t, scrub, width).split('\n'));
	}
	for (let lift = 0; lift < HIGHLIGHT_STEPS; lift++) rows.push(...formatToolGroup([done('/a.ts'), done('/b.ts')], scrub, width, lift).split('\n'));
	rows.push(...planWidgetRows(planView, {columns: width + 1, rows: 40, maxRows: 10, scrub, spinner: '⠹', now: 1000, meter: 0.4}));
	const layout = layoutPanel(agentsState(), {columns: width + 1, rows: 40, maxRows: 16, scrub, entering: new Map([['a1', 0], ['a2', 1]])});
	for (const row of layout.rows) rows.push(paintSpanRow(row, 'truecolor'));
	rows.push(`${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;${ESC}\\ ${ESC}[1;38;2;1;2;3mbold${ESC}[0m`);
	return rows;
}

test('fadeStyled on real chat rows keeps text, cells and escape integrity at every step', () =>
	withColorDepth('truecolor', () => {
		for (const width of [29, 60, 99]) {
			for (const row of realRows(width)) {
				for (let step = 0; step < ENTERING_STEPS; step++) {
					const out = fadeStyled(row, step, 'truecolor');
					assert.equal(stripStyles(out), stripStyles(row));
					assert.equal(styledCells(out), styledCells(row));
					assert.ok(styledCells(out) <= width, `${styledCells(out)} > ${width}`);
					assert.ok(!TAIL_FRAGMENT.test(out.replace(new RegExp(`${ESC}\\]8;;[^${ESC}]*${ESC}\\\\`, 'g'), '')), JSON.stringify(out));
					assert.ok(!RAW_ESC_FRAGMENT.test(stripStyles(out)));
					assert.equal(fadeStyled(row, undefined, 'truecolor'), row);
				}
			}
		}
	}));

test('fadeStyled on a faded row is stable text after the tone steps and agents boxes stay inside columns - 1', () =>
	withColorDepth('truecolor', () => {
		for (const columns of [20, 40, 80]) {
			const layout = layoutPanel(agentsState(), {columns, rows: 40, maxRows: 16, scrub, entering: new Map([['a1', 0], ['a2', 1]])});
			for (const row of layout.rows) {
				const painted = paintSpanRow(row, 'truecolor');
				assert.equal(stripStyles(painted), row.map(s => s.text).join(''));
				assert.ok(stringCells(stripStyles(painted)) <= columns - 1);
				assert.ok(!TAIL_FRAGMENT.test(painted));
			}
		}
	}));

test('none depth: no entering subscriber and the output equals the settled output', () =>
	withColorDepth('none', async () => {
		const h = mountHarness(<LiveTools tools={[]} fold={[done('/a.ts'), done('/b.ts')]} scrub={scrub} maxRows={5} width={39} />, {columns: 40, rows: 24});
		try {
			const first = h.lastFrame();
			assert.equal(frameClock.size(), 1, 'only the spinner subscription, no entering one');
			await h.settle(400);
			assert.equal(frameClock.size(), 1);
			assert.ok(!first.includes('38;2;'));
			assert.ok(!first.includes('38;5;'));
			assert.equal(h.lastFrame(), first);
		} finally {
			h.unmount();
		}
	}));

test('reduced motion switched on while a block is entering settles the next frame and releases the clock', () =>
	withColorDepth('truecolor', async () => {
		const h = mountHarness(<LiveTools tools={[tool(1)]} fold={[]} scrub={scrub} maxRows={5} width={39} now={4000} />, {columns: 40, rows: 24});
		try {
			assert.ok(h.lastFrame().includes(toneSgr('muted', 'truecolor')));
			assert.equal(frameClock.size(), 2);
			setMotionPref(true);
			await h.settle(80);
			assert.ok(frameClock.size() <= 1, `subscribers ${frameClock.size()}`);
			const reduced = mountHarness(<LiveTools tools={[tool(1)]} fold={[]} scrub={scrub} maxRows={5} width={39} now={4000} />, {columns: 40, rows: 24});
			const settled = reduced.lastFrame();
			reduced.unmount();
			assert.equal(h.lastFrame(), settled);
		} finally {
			h.unmount();
		}
		assert.equal(frameClock.size(), 0);
	}));

test('tools that appear and finish within one tick leave no subscriber and a quiet clock', () =>
	withColorDepth('truecolor', async () => {
		let set: (tools: RunningTool[]) => void = () => {};
		function Host() {
			const [tools, setTools] = React.useState<RunningTool[]>([]);
			set = setTools;
			return <LiveTools tools={tools} fold={[]} scrub={scrub} maxRows={5} width={39} now={4000} />;
		}
		const h = mountHarness(<Host />, {columns: 40, rows: 24});
		try {
			for (let i = 0; i < 20; i++) {
				set([tool(i)]);
				set([]);
			}
			await h.settle(60);
			assert.equal(frameClock.size(), 0);
			for (let i = 0; i < 15; i++) {
				set([tool(100 + i), tool(200 + i)]);
				await h.settle(5);
				assert.ok(frameClock.size() <= 2, `subscribers ${frameClock.size()}`);
			}
			set([]);
			await h.settle(80);
			assert.equal(frameClock.size(), 0);
			const before = frameClock.tick();
			await wait(200);
			assert.equal(frameClock.tick(), before);
		} finally {
			h.unmount();
		}
	}));

test('the transcript print never carries entering or highlight colours while a block is entering', () =>
	withColorDepth('truecolor', async () => {
		const normal = new Set(THEME_TONES.map(t => toneSgr(t, 'truecolor')));
		const foreign: string[] = [];
		for (const tone of THEME_TONES) {
			for (let step = 0; step < ENTERING_STEPS; step++) {
				const f = fadeTone(tone, step, 'truecolor');
				if (f.includes('38;2;') && !normal.has(f)) foreign.push(f);
			}
			for (let step = 0; step < HIGHLIGHT_STEPS; step++) {
				const f = highlightTone(tone, step, 'truecolor');
				if (f.includes('38;2;') && !normal.has(f)) foreign.push(f);
			}
		}
		assert.ok(foreign.length > 0);
		const printed: string[] = [];
		const controller = fakeController();
		const h = mountHarness(createElement(ChatView, {controller, print: (t: string) => printed.push(t), close() {}, scrub}));
		try {
			controller.setState('running');
			controller.ui({kind: 'tool-use', toolUseId: 'r1', name: 'Read', input: {file_path: '/a.ts'}});
			controller.ui({kind: 'tool-result', toolUseId: 'r1', isError: false, text: 'x'});
			controller.ui({kind: 'tool-use', toolUseId: 'b1', name: 'Bash', input: {command: 'sleep 9'}});
			controller.ui({kind: 'tool-use', toolUseId: 'g1', name: 'Agent', input: {subagent_type: 'coder'}});
			controller.ui({kind: 'tool-result', toolUseId: 'g1', isError: false, text: 'agent finished'});
			controller.ui({kind: 'tool-use', toolUseId: 'g2', name: 'Agent', input: {subagent_type: 'second'}});
			await h.settle(40);
			assert.ok(frameClock.size() >= 1, 'a block is still entering');
			controller.ui({kind: 'tool-result', toolUseId: 'b1', isError: false, text: 'out'});
			await h.settle(40);
			assert.ok(printed.length > 0, 'something was printed');
			for (const text of printed) for (const seq of foreign) assert.ok(!text.includes(seq), JSON.stringify(seq));
		} finally {
			h.unmount();
		}
	}));
