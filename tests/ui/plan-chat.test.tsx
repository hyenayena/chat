import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import React, {createElement, type ReactElement} from 'react';
import {makeScrub} from '../../src/contract/scrub.js';
import type {PlanItem} from '../../src/public.js';
import {stripStyles} from '../../src/deps/core.js';
import {panelTabs, setPanelTabsShown} from '../../../core/src/kit/panel-tabs.js';
import {ChatView, type ChatViewProps} from '../../src/ui/ChatView.js';
import {clearSentHistory} from '../../src/ui/chat-view/sent-history.js';
import {fakeController, mountHarness, toolReq, type FakeController} from './testkit.js';

void React;
const scrub = makeScrub(s => s);
const ESC = '\u001b';
const CTRL_O = '\u000f';

let cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup) fn();
	cleanup = [];
	clearSentHistory();
});

const frame = (t: {lastFrame(): string}): string => stripStyles(t.lastFrame());

function headerHostFake(columns = 60) {
	const headers: unknown[] = [];
	const listeners: Array<(e: unknown) => boolean | void> = [];
	let toggles = 0;
	const host = {
		togglePanel: () => (toggles++, true),
		isFocused: () => true,
		columns: () => columns,
		subscribe: () => () => {},
		move: () => false,
		isHostKey: () => false,
		setHeader: (element: unknown) => void headers.push(element),
		subscribeMouse: (l: (e: unknown) => boolean | void) => {
			listeners.push(l);
			return () => void listeners.splice(listeners.indexOf(l), 1);
		},
	};
	const press = (x: number, y: number, extra: Record<string, unknown> = {}) =>
		listeners.at(-1)!({kind: 'press', button: 'left', shift: false, meta: false, ctrl: false, width: columns, height: 7, x, y, region: 'header', ...extra});
	return {host, headers, press, toggles: () => toggles};
}

function setup(extra: Partial<ChatViewProps> = {}, size = {columns: 60, rows: 30}) {
	const controller: FakeController = fakeController();
	const h = mountHarness(createElement(ChatView, {controller, print: () => {}, close: () => {}, scrub, ...extra}), size);
	cleanup.push(() => h.unmount());
	return {controller, ...h};
}

const many: PlanItem[] = Array.from({length: 20}, (_, i) => ({id: String(i + 1), content: `Step ${i + 1}`, status: i < 3 ? 'completed' : i === 3 ? 'in_progress' : 'pending', ...(i === 3 && {activeForm: 'Doing step 4'})}));

async function mountHeader(headers: unknown[], size = {columns: 60, rows: 30}) {
	const header = mountHarness(headers.at(-1) as ReactElement, size);
	cleanup.push(() => header.unmount());
	await header.settle();
	return header;
}

test('the plan goes to the header slot and is not drawn in the chat', async () => {
	const f = headerHostFake();
	const t = setup({host: f.host as never});
	await t.settle();
	t.controller.setState('running');
	t.controller.ui({kind: 'plan', items: many});
	await t.settle();
	assert.doesNotMatch(frame(t), /Plan 3\/20/);
	const header = await mountHeader(f.headers);
	assert.match(frame(header), /Plan 3\/20/);
	assert.match(frame(header), /Doing step 4/);
	assert.match(frame(header), /next: Step 5/);
});

test('the tab over the console has the whole plan; the row over the conversation goes while it is shown', async () => {
	const f = headerHostFake();
	const t = setup({host: f.host as never});
	await t.settle();
	assert.deepEqual(panelTabs(), [], 'no plan, no tab');
	t.controller.setState('running');
	t.controller.ui({kind: 'plan', items: many});
	t.controller.ui({kind: 'tool-use', toolUseId: 'r1', name: 'Read', input: {file_path: 'foo.ts'}});
	await t.settle();
	const tab = panelTabs()[0]!;
	assert.equal(tab.title(), 'Plan 3/20');
	const rows = () => tab.rows({columns: 50, maxRows: 30, now: Date.now(), spinner: '◼'}).map(stripStyles);
	assert.equal(rows().length, 21);
	assert.match(rows()[3]!, /^◼ Doing step 4/);
	assert.match(rows()[4]!, /^ {2}Read foo\.ts/);
	assert.match(frame(await mountHeader(f.headers)), /Plan 3\/20/);
	setPanelTabsShown(true);
	cleanup.push(() => setPanelTabsShown(false));
	await t.settle(300);
	assert.doesNotMatch(frame(await mountHeader(f.headers)), /Plan 3\/20/);
	setPanelTabsShown(false);
	await t.settle(300);
	assert.match(frame(await mountHeader(f.headers)), /Plan 3\/20/);
	t.controller.ui({kind: 'plan', items: many.map(i => ({...i, status: 'completed'}))});
	await t.settle();
	assert.deepEqual(panelTabs(), [], 'a finished plan leaves the panel');
});

test('the tab goes with the chat', async () => {
	const t = setup();
	await t.settle();
	t.controller.ui({kind: 'plan', items: many});
	await t.settle();
	assert.equal(panelTabs().length, 1);
	t.unmount();
	assert.deepEqual(panelTabs(), []);
});

test('a click on the widget is ignored while a prompt waits', async () => {
	const f = headerHostFake();
	const t = setup({host: f.host as never});
	await t.settle();
	t.controller.ui({kind: 'plan', items: many});
	await t.settle();
	t.controller.request(toolReq());
	await t.settle(200);
	assert.equal(f.press(2, 0), true);
	assert.equal(f.toggles(), 0);
});

test('Ctrl+O shows the whole plan before the changed files', async () => {
	const t = setup({loadTranscript: async () => ['hello']});
	await t.settle();
	t.controller.ui({kind: 'plan', items: many});
	await t.settle();
	t.press(CTRL_O);
	await t.settle(60);
	const text = frame(t);
	assert.match(text, /Plan 3\/20/);
	assert.match(text, /Step 20/);
	t.press(ESC);
});

test('plan steps print nothing until the end, which is one line; a failed tool keeps its row', async () => {
	const printed: string[] = [];
	const t = setup({print: s => void printed.push(stripStyles(s))});
	await t.settle();
	t.controller.setState('running');
	t.controller.ui({kind: 'tool-use', toolUseId: 'c1', name: 'TaskCreate', input: {subject: 'Write tests'}});
	t.controller.ui({kind: 'tool-result', toolUseId: 'c1', isError: false, text: 'Task #1 created successfully: Write tests'});
	t.controller.ui({kind: 'plan', items: [{id: '1', content: 'Write tests', status: 'pending'}, {id: '2', content: 'Docs', status: 'pending'}]});
	t.controller.ui({kind: 'tool-use', toolUseId: 'u1', name: 'TaskUpdate', input: {taskId: '9', status: 'completed'}});
	t.controller.ui({kind: 'tool-result', toolUseId: 'u1', isError: true, text: 'Task not found'});
	await t.settle();
	assert.ok(!printed.some(p => /Plan/.test(p)), printed.join('|'));
	assert.ok(!printed.some(p => /TaskCreate/.test(p)));
	assert.ok(printed.some(p => /TaskUpdate/.test(p) && /Task not found/.test(p)) || printed.some(p => /Task not found/.test(p)));
	t.controller.ui({kind: 'plan', items: [{id: '1', content: 'Write tests', status: 'completed', ms: 60_000}, {id: '2', content: 'Docs', status: 'completed', ms: 125_000}]});
	await t.settle();
	assert.equal(printed.filter(p => /Plan done · 2\/2 · 3m/.test(p)).length, 1, printed.join('|'));
});
