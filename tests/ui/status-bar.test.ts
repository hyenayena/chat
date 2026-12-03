import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SGR_ATTR, stringCells, stripStyles, styledCells, withColorDepth, type ColorDepth} from '../../src/kit.js';
import {SHIMMER_PAUSE, SHIMMER_WIDTH, chatStatusRow, contextSegment, contextTone, shimmer, shortModel, type StatusInput} from '../../src/ui/status-bar.js';

const ESC = String.fromCharCode(27);

const BASE: StatusInput = {
	phase: 'idle',
	status: null,
	awaiting: false,
	elapsedMs: 0,
	quietMs: 0,
	verb: 'Sniffing',
	model: 'claude-opus-4-5-20251101',
	route: 'task: light · chat: strong',
	context: {used: 96_000, limit: 200_000},
	account: 'work',
	limit: '5h 82%',
	tasks: [
		{status: 'running', background: false, taskType: 'local_agent'},
		{status: 'running', background: true, taskType: 'local_agent'},
	],
	project: 'yena',
	branch: 'develop',
	scrub: s => s,
};

const bar = (input: Partial<StatusInput>, width: number, depth: ColorDepth = 'none', ascii = false): string =>
	stripStyles(withColorDepth(depth, () => chatStatusRow({...BASE, ...input}, width, {frame: '⣾', depth, ascii})));

test('idle, wide: every segment in the fixed order; a calm context, the account and the branch stay out', () => {
	const row = bar({}, 200);
	const order = ['idle', 'opus-4-5 (task light', '5h 82%', '2 agents', 'yena'].map(p => row.indexOf(p));
	assert.ok(order.every(i => i >= 0), row);
	assert.deepEqual(order, [...order].sort((a, b) => a - b));
	assert.doesNotMatch(row, /ctx|work|develop|⎇/);
	assert.match(bar({context: {used: 150_000, limit: 200_000}}, 200), /opus-4-5 \(task light · chat strong\) · ctx 75% · 5h 82%/);
});

test('running: spinner, verb, elapsed in whole seconds, no token counter (no interrupt hint); shorter forms keep the activity', () => {
	const input = {phase: 'running' as const, elapsedMs: 72_000, status: {kind: 'thinking' as const, tokens: 1200}};
	assert.match(bar(input, 200), /^⣾ Sniffing… 1m 12s · opus/);
	assert.match(bar({...input, elapsedMs: 3_400}, 200), /^⣾ Sniffing… 3s · /, 'no tenths on a live counter');
	assert.match(bar(input, 30), /^⣾ 1m 12s/);
	assert.equal(bar({...input, model: undefined, route: undefined, context: undefined, account: undefined, tasks: [], project: undefined}, 14), '⣾ 1m 12s');
	assert.match(bar({...input, model: undefined, route: undefined, context: undefined, account: undefined, tasks: [], project: undefined}, 30), /^⣾ Sniffing… 1m 12s/);
});

test('awaiting approval, interrupting and quiet', () => {
	assert.match(bar({awaiting: true, phase: 'running'}, 100), /^awaiting approval · /);
	assert.match(bar({phase: 'interrupting'}, 100), /^Interrupting… · /);
	assert.match(bar({phase: 'running', status: {kind: 'thinking', tokens: 0}, quietMs: 65_000}, 200), /no response 1m 05s/);
});

test('context: tones by fraction, percent clamps, tokens only without a limit', () => {
	assert.equal(contextTone(0.59), 'muted');
	assert.equal(contextTone(0.6), 'warn');
	assert.equal(contextTone(0.85), 'error');
	const plain = (c: Parameters<typeof contextSegment>[0]) => stripStyles(contextSegment(c, {frame: '', depth: 'none'})!.forms[0]!);
	assert.equal(plain({used: 300_000, limit: 200_000}), 'ctx 100%');
	assert.equal(plain({used: 120_000, limit: 200_000}), 'ctx 60%');
	assert.equal(contextSegment({used: 84_000}, {frame: ''}), undefined, 'no limit, no segment');
	assert.equal(contextSegment(undefined, {frame: ''}), undefined);
	assert.equal(contextSegment({used: 1, limit: 2}, {frame: '', depth: 'none'}), undefined, 'below the warn level it is hidden');
	const hot = withColorDepth('truecolor', () => contextSegment({used: 190_000, limit: 200_000}, {frame: '', depth: 'truecolor'})!.forms[0]!);
	assert.ok(hot.includes(`${ESC}[`) && hot.includes('95%'));
});

test('contextShown drives the meter and percentage, the tone follows toneAt', () => {
	const ctx = {used: 190_000, limit: 200_000};
	const o = {frame: '', depth: 'none' as ColorDepth};
	assert.deepEqual(contextSegment(ctx, o, {fraction: 0.5, toneAt: 0.5})!.forms.map(stripStyles), ['ctx 50%']);
	const at = (toneAt: number) => withColorDepth('truecolor', () => contextSegment(ctx, {frame: '', depth: 'truecolor'}, {fraction: 0.5, toneAt})!.forms[0]!);
	assert.notEqual(at(0.3), at(0.95));
	assert.equal(at(0.3), at(0.1));
});

test('shortModel drops the prefix and the date, keeps [1m]', () => {
	assert.equal(shortModel('claude-opus-4-5-20251101'), 'opus-4-5');
	assert.equal(shortModel('claude-sonnet-4-5[1m]'), 'sonnet-4-5[1m]');
	assert.equal(shortModel('claude-sonnet-4-5-20250929[1m]'), 'sonnet-4-5[1m]');
});

test('account forms: pin star and the switch arrow', () => {
	assert.match(bar({pin: 'spare', limit: undefined}, 200), /work -> \*spare/);
	assert.match(bar({account: 'spare', pin: 'spare', limit: undefined}, 200), /\*spare/);
	assert.match(bar({account: undefined, pin: 'spare', limit: undefined}, 200), / \*spare/);
});

test('no branch, no agents: those parts are absent', () => {
	const row = bar({branch: undefined, tasks: []}, 200);
	assert.ok(row.endsWith('yena'));
	assert.ok(!row.includes('✦') && !row.includes('⎇'));
});

test('segments drop from the right as the width shrinks, never above the width, at every width and depth', () => {
	const input = {phase: 'running' as const, elapsedMs: 5000, status: {kind: 'thinking' as const, tokens: 10}};

	for (const depth of ['truecolor', '256', '16', 'none'] as ColorDepth[]) {
		for (let w = 1; w <= 200; w++) {
			const styled = withColorDepth(depth, () => chatStatusRow({...BASE, ...input}, w, {frame: '⣾', depth}));
			assert.ok(styledCells(styled) <= w, `${depth} ${w}`);
		}
	}
	assert.ok(!bar(input, 60).includes('yena ⎇'));
	assert.ok(bar(input, 25).startsWith('⣾'));
});

test('no meter or branch glyphs, in ascii or not', () => {
	for (const ascii of [false, true]) {
		const row = bar({context: {used: 190_000, limit: 200_000}}, 200, 'none', ascii);
		assert.match(row, /ctx 95%/);
		assert.ok(!/[⎇▰▱#]/.test(row), row);
	}
});

test('hostile model, account, branch and project names are scrubbed and cut', () => {
	const evil = `x${ESC}]0;title${String.fromCharCode(7)}${ESC}[31my`;
	const long = 'L'.repeat(300);
	const styled = withColorDepth('none', () =>
		chatStatusRow({...BASE, model: evil, account: evil, branch: long, project: evil, route: evil, limit: evil}, 300, {frame: '⣾', depth: 'none'}),
	);
	const plain = stripStyles(styled);
	assert.ok(!plain.includes(ESC) && !plain.includes(String.fromCharCode(7)));
	assert.ok(!plain.includes('L'.repeat(50)));
});

test('panelShown drops the running subagents from the agents segment and keeps background tasks', () => {
	assert.match(bar({}, 200), /2 agents/);
	const shown = bar({panelShown: true}, 200);
	assert.doesNotMatch(shown, /agent/);
	assert.match(shown, /1 in background/);
	assert.equal(bar({panelShown: true, tasks: [{status: 'running', background: false, taskType: 'local_agent'}]}, 200).includes('agent'), false, 'no segment without background tasks');
	assert.doesNotMatch(bar({panelShown: true, tasks: []}, 200), /background|agent/);
	assert.match(bar({panelShown: true, tasks: [{status: 'running', background: true, taskType: 'local_bash'}]}, 200), /1 in background/);
	assert.match(bar({panelShown: true}, 60), /\b1\b/, 'the short form keeps the count');
});

test('awaiting approval stays in the status bar while the agent panel is shown', () => {
	assert.match(bar({panelShown: true, awaiting: true}, 200), /^awaiting approval/);
});

test('the permission mode is a short badge after the activity, never dropped; default shows none', () => {
	assert.match(bar({mode: 'auto'}, 200), /^idle · ⏵⏵ auto/);
	assert.match(bar({mode: 'plan'}, 200), /⏸ plan/);
	assert.match(bar({mode: 'acceptEdits'}, 200), /⏵⏵ edits/);
	assert.doesNotMatch(bar({mode: 'default'}, 200), /⏵|⏸/);
	assert.match(bar({mode: 'auto'}, 20), /⏵⏵ auto/);
	assert.doesNotMatch(bar({phase: 'running', status: {kind: 'thinking', tokens: 0}}, 200), /esc to interrupt|shift\+tab/);
});

test('shimmer moves a bold band over the text, rests between passes and keeps the visible text', () => {
	const text = 'Sniffing… 3s';
	const n = Array.from(text).length;
	const bandAt = (at: number): number => {
		const row = shimmer(text, 'running', at, '16');
		assert.equal(stripStyles(row), text);
		const i = row.indexOf(SGR_ATTR.bold);
		return i < 0 ? -1 : stringCells(stripStyles(row.slice(0, i)));
	};
	assert.equal(bandAt(0), -1);
	assert.equal(bandAt(1), 0);
	assert.equal(bandAt(SHIMMER_WIDTH + 1), 1);
	assert.equal(bandAt(n + SHIMMER_WIDTH), -1, 'rests after the pass');
	assert.equal(bandAt(n + SHIMMER_WIDTH + SHIMMER_PAUSE + 1), 0, 'and starts again');
	assert.equal(shimmer(text, 'running', 2, 'none'), text);
});

test('the running activity shimmers only when asked, idle never does', () => {
	const running = {...BASE, phase: 'running' as const, elapsedMs: 3000};
	const plain = chatStatusRow(running, 120, {frame: '*', depth: '16'});
	const lit = chatStatusRow(running, 120, {frame: '*', depth: '16', glint: 2});
	assert.notEqual(lit, plain);
	assert.equal(stripStyles(lit), stripStyles(plain));
	assert.equal(chatStatusRow(BASE, 120, {frame: '*', depth: '16', glint: 2}), chatStatusRow(BASE, 120, {frame: '*', depth: '16'}));
});

test('starting: a plain status in the activity slot, a glint only with motion', () => {
	assert.match(bar({starting: true}, 200), /^⣾ starting session… · opus/);
	assert.match(bar({starting: true}, 30), /^⣾ starting session…/);
	const plain = chatStatusRow({...BASE, starting: true}, 120, {frame: '*', depth: '16'});
	const lit = chatStatusRow({...BASE, starting: true}, 120, {frame: '*', depth: '16', glint: 2});
	assert.notEqual(lit, plain);
	assert.equal(stripStyles(lit), stripStyles(plain));
	assert.doesNotMatch(stripStyles(plain), /idle/);
});

test('parts: the activity alone while a turn runs; the info never has a phrase', () => {
	const running = {phase: 'running' as const, elapsedMs: 72_000, status: {kind: 'thinking' as const, tokens: 0}};
	const part = (input: Partial<StatusInput>, p: 'activity' | 'info') => stripStyles(withColorDepth('none', () => chatStatusRow({...BASE, ...input}, 200, {frame: '⣾', depth: 'none', part: p})));
	assert.equal(part(running, 'activity'), '⣾ Sniffing… (1m 12s)');
	assert.equal(part({...running, status: {kind: 'thinking', tokens: 1200}}, 'activity'), '⣾ Sniffing… (1m 12s · ↓ 1.2k tokens)');
	assert.equal(part({...running, quietMs: 65_000}, 'activity'), '⣾ Sniffing… (1m 12s · no response 1m 05s)');
	assert.match(part(running, 'info'), /^opus-4-5/);
	assert.doesNotMatch(part(running, 'info'), /Sniffing|idle/);
	assert.equal(part({}, 'activity'), '', 'nothing above the input while idle');
	assert.match(part({}, 'info'), /^opus-4-5/);
	assert.equal(part({awaiting: true}, 'activity'), 'awaiting approval');
	assert.equal(part({starting: true}, 'activity'), '', 'the session starting is not the model at work');
	assert.match(part({starting: true}, 'info'), /^opus-4-5/, 'the session starting shows no phrase under the input');
});

test('the activity row: the parenthesis is muted, drops its parts from the right and never exceeds the width', () => {
	const input = {...BASE, phase: 'running' as const, elapsedMs: 72_000, status: {kind: 'thinking' as const, tokens: 1200}};
	const row = (w: number, depth: ColorDepth = 'none') => withColorDepth(depth, () => chatStatusRow(input, w, {frame: '⣾', depth, part: 'activity'}));
	assert.equal(stripStyles(row(30)), '⣾ Sniffing… (1m 12s)');
	assert.equal(stripStyles(row(12)), '⣾ Sniffing…');
	for (let w = 1; w <= 60; w++) assert.ok(styledCells(row(w, 'truecolor')) <= w, String(w));
	const styled = row(80, 'truecolor');
	assert.ok(styled.indexOf('(') > styled.indexOf('Sniffing'), styled);
	assert.notEqual(stripStyles(styled), styled, 'painted');
});
