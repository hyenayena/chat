import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ChatEvent, ChatProfile, UiEvent} from '../../src/public.js';
import {checkProfile} from '../../src/public.js';
import {styledCells, stripStyles, withColorDepth} from '../../src/deps/core.js';
import {formatOut, formatProfileLine} from '../../src/ui/present.js';
import {initialTranscript, markInterrupting, reduceTranscript, type Out, type TranscriptState} from '../../src/ui/transcript.js';

const profile: ChatProfile = checkProfile({
	id: 'clan',
	owner: 'clan',
	appendSystemPrompt: 'Moderate.',
	mainTools: ['Agent', 'SendMessage'],
	agents: {
		skeptic: {description: 'd', prompt: 'p', label: 'Skeptic', tone: 'orange'},
		dreamer: {description: 'd', prompt: 'p', label: 'Dreamer', tone: 'violet'},
	},
	passWord: 'PASS',
});

const ui = (event: UiEvent): ChatEvent => ({type: 'ui', event});

function run(events: ChatEvent[], withProfile = true): {state: TranscriptState; out: Out[]} {
	let state = initialTranscript(withProfile ? {profile} : {});
	const out: Out[] = [];
	for (const e of events) {
		const step = reduceTranscript(state, e);
		state = step.state;
		out.push(...step.out);
	}
	return {state, out};
}

const spawn = (id: string, type: string, extra: Record<string, unknown> = {}): ChatEvent =>
	ui({kind: 'tool-use', toolUseId: id, name: 'Agent', input: {subagent_type: type, prompt: 'cue', ...extra}});
const said = (agentId: string, text: string, taskId?: string): ChatEvent =>
	ui({kind: 'agent-message', agentId, ...(taskId !== undefined && {taskId}), items: [{type: 'text', text}]});
const result = (id: string, text: string, isError = false): ChatEvent => ui({kind: 'tool-result', toolUseId: id, isError, text});
const kinds = (out: Out[]) => out.map(o => o.kind);

test('a foreground Agent result becomes the persona line and no tool card', () => {
	const {out} = run([spawn('a1', 'skeptic'), said('a1', 'Prove it.'), result('a1', 'Prove it.')]);
	assert.deepEqual(out, [{kind: 'profile-line', agent: 'skeptic', text: 'Prove it.'}]);
});

test('the last agent text wins over earlier ones and over the result text', () => {
	const {out} = run([spawn('a1', 'skeptic'), said('a1', 'First'), said('a1', 'Second'), result('a1', 'wrapper text')]);
	assert.deepEqual(out, [{kind: 'profile-line', agent: 'skeptic', text: 'Second'}]);
});

test('without agent text the tool result text is the line', () => {
	const {out} = run([spawn('a1', 'dreamer'), result('a1', 'Imagine!')]);
	assert.deepEqual(out, [{kind: 'profile-line', agent: 'dreamer', text: 'Imagine!'}]);
});

test('a SendMessage with a running task finishes on the task event', () => {
	const {out, state} = run([
		spawn('a1', 'skeptic'),
		result('a1', 'ok'),
		ui({kind: 'tool-use', toolUseId: 's1', name: 'SendMessage', input: {to: 'skeptic', message: 'cue'}}),
		ui({kind: 'task', id: 't1', status: 'running', toolUseId: 's1', subagentType: 'skeptic', background: true}),
		result('s1', 'queued'),
		said('a1', 'Still unconvinced.', 't1'),
	]);
	assert.deepEqual(kinds(out), ['profile-line']);
	assert.equal(state.profile?.calls.size, 1);
	const done = reduceTranscript(state, ui({kind: 'task', id: 't1', status: 'completed', toolUseId: 's1', background: true}));
	assert.deepEqual(done.out, [{kind: 'profile-line', agent: 'skeptic', text: 'Still unconvinced.'}]);
	assert.equal(done.state.profile?.calls.size, 0);
});

test('PASS and PASS: reason print nothing', () => {
	assert.deepEqual(run([spawn('a1', 'skeptic'), said('a1', 'PASS'), result('a1', 'PASS')]).out, []);
	assert.deepEqual(run([spawn('a1', 'skeptic'), said('a1', 'PASS: nothing to add'), result('a1', 'x')]).out, []);
	assert.deepEqual(run([spawn('a1', 'skeptic'), result('a1', ' PASS ')]).out, []);
});

test('a non-profile Agent call, or any call without a profile, is unaffected', () => {
	const other = run([spawn('a1', 'Explore'), said('a1', 'found'), result('a1', 'found')]);
	assert.deepEqual(kinds(other.out), ['tool']);
	const none = run([spawn('a1', 'skeptic'), result('a1', 'Hi')], false);
	assert.deepEqual(kinds(none.out), ['tool']);
});

test('an error result keeps the tool card and prints no line', () => {
	const {out, state} = run([spawn('a1', 'skeptic'), said('a1', 'half'), result('a1', 'Agent failed', true)]);
	assert.deepEqual(kinds(out), ['tool']);
	assert.equal(state.profile?.calls.size, 0);
});

test('a pending call with text is flushed on sent and on turn-end; one without text is dropped', () => {
	const sent = run([spawn('a1', 'skeptic', {run_in_background: true}), ui({kind: 'task', id: 't1', status: 'running', toolUseId: 'a1'}), result('a1', 'launched'), said('a1', 'Late line'), {type: 'sent', text: 'next'}]);
	assert.deepEqual(sent.out, [{kind: 'profile-line', agent: 'skeptic', text: 'Late line'}]);
	const ended = run([spawn('a1', 'skeptic', {run_in_background: true}), ui({kind: 'task', id: 't1', status: 'running', toolUseId: 'a1'}), result('a1', 'launched'), {type: 'turn-end', outcome: 'ok'}]);
	assert.deepEqual(ended.out, []);
	assert.equal(ended.state.profile?.calls.size, 1);
	const late = run([...[spawn('a1', 'skeptic', {run_in_background: true}), ui({kind: 'task', id: 't1', status: 'running', toolUseId: 'a1'}), result('a1', 'launched'), {type: 'turn-end', outcome: 'ok'} as ChatEvent], said('a1', 'Late'), ui({kind: 'task', id: 't1', status: 'completed', toolUseId: 'a1'})]);
	assert.deepEqual(late.out, [{kind: 'profile-line', agent: 'skeptic', text: 'Late'}]);
});

test('a waiting SendMessage never takes the tool result text as its line', () => {
	const send = ui({kind: 'tool-use', toolUseId: 's1', name: 'SendMessage', input: {to: 'skeptic', message: 'cue'}});
	const none = run([send, result('s1', 'Message queued for delivery'), ui({kind: 'task', id: 't1', status: 'running', toolUseId: 's1'}), ui({kind: 'task', id: 't1', status: 'completed', toolUseId: 's1'})]);
	assert.deepEqual(none.out, []);
	const said1 = run([send, result('s1', 'Message queued for delivery'), said('s1', 'Real reply'), ui({kind: 'task', id: 't1', status: 'completed', toolUseId: 's1'})]);
	assert.deepEqual(said1.out.filter(o => o.kind === 'profile-line'), [{kind: 'profile-line', agent: 'skeptic', text: 'Real reply'}]);
});

test('trackEvent dispatches the UI events of the tracker', async () => {
	const {newTracker, trackEvent} = await import('../../src/contract/profile-calls.js');
	let t = newTracker(profile);
	t = trackEvent(t, {kind: 'tool-use', toolUseId: 'a1', name: 'Agent', input: {subagent_type: 'skeptic'}}).t;
	t = trackEvent(t, {kind: 'agent-message', agentId: 'a1', items: [{type: 'text', text: 'Hm.'}]}).t;
	assert.deepEqual(trackEvent(t, {kind: 'text-delta', text: 'x'}), {t, lines: []});
	const done = trackEvent(t, {kind: 'tool-result', toolUseId: 'a1', isError: false, text: 'x'});
	assert.deepEqual(done.lines, [{agent: 'skeptic', text: 'Hm.'}]);
});

test('flushCalls keeps a running background call only with keepWaiting', async () => {
	const {flushCalls} = await import('../../src/contract/profile-calls.js');
	const {state} = run([spawn('a1', 'skeptic', {run_in_background: true}), ui({kind: 'task', id: 't1', status: 'running', toolUseId: 'a1'}), result('a1', 'launched')]);
	assert.equal(flushCalls(state.profile!, {keepWaiting: true}).t.calls.size, 1);
	assert.equal(flushCalls(state.profile!).t.calls.size, 0);
});

test('a persona task notice does not print a background task row', () => {
	const {out} = run([spawn('a1', 'skeptic', {run_in_background: true}), ui({kind: 'task', id: 't1', status: 'running', toolUseId: 'a1', background: true}), result('a1', 'launched'), said('a1', 'Done.'), ui({kind: 'task', id: 't1', status: 'completed', toolUseId: 'a1', background: true})]);
	assert.deepEqual(kinds(out), ['profile-line']);
});

test('formatProfileLine keeps every row within the width at 50, 100 and 160 columns', () => {
	const text = `${'word '.repeat(80)}\n\n- item one\n- item two\n\n\`\`\`ts\nconst x = 1;\n\`\`\``;
	for (const columns of [50, 100, 160]) {
		for (const depth of ['truecolor', 'none'] as const) {
			const rows = withColorDepth(depth, () => formatProfileLine({label: 'Skeptic', tone: 'orange', text}, s => s, columns - 1).split('\n'));
			for (const row of rows) assert.ok(styledCells(row) <= columns - 1, `${columns}: ${stripStyles(row)}`);
			assert.ok(stripStyles(rows[0]!).startsWith('● Skeptic'));
			assert.ok(rows.slice(1).every(r => r === '' || r.startsWith('  ')));
		}
	}
});

test('the label is scrubbed and truncated, the text capped to 40 rows', () => {
	const rows = formatProfileLine({label: 'X'.repeat(100), tone: 'teal', text: Array.from({length: 100}, (_, i) => `line ${i}`).join('\n\n')}, s => s.replace('secret', '***'), 30).split('\n');
	assert.ok(styledCells(rows[0]!) <= 30);
	assert.ok(rows.length <= 41);
	assert.match(stripStyles(rows.at(-1)!), /… \+\d+ lines/);
	assert.ok(!formatProfileLine({label: 'secret', tone: 'teal', text: 'secret'}, s => s.replace(/secret/g, '***'), 40).includes('secret'));
});

test('formatOut paints the persona with the label and tone of the profile', () => {
	withColorDepth('truecolor', () => {
		const line = formatOut({kind: 'profile-line', agent: 'dreamer', text: 'Hi'}, s => s, s => s, 60, profile);
		assert.ok(stripStyles(line).startsWith('● Dreamer'));
		const orange = formatOut({kind: 'profile-line', agent: 'skeptic', text: 'Hi'}, s => s, s => s, 60, profile);
		assert.notEqual(line.split('\n')[0], orange.split('\n')[0]);
		const unknown = formatOut({kind: 'profile-line', agent: 'ghost', text: 'Hi'}, s => s, s => s, 60);
		assert.ok(stripStyles(unknown).startsWith('● ghost'));
	});
});

test('isProfileEvent and pendingPersonas follow the tracked calls', async () => {
	const {isProfileEvent, pendingPersonas} = await import('../../src/contract/profile-calls.js');
	const {state} = run([spawn('a1', 'skeptic'), spawn('a2', 'dreamer'), spawn('a3', 'skeptic'), spawn('x1', 'Explore')]);
	const t = state.profile!;
	assert.deepEqual(pendingPersonas(t), ['skeptic', 'dreamer']);
	const ev = (e: UiEvent) => isProfileEvent(t, e);
	assert.equal(ev({kind: 'tool-use', toolUseId: 'n', name: 'Agent', input: {subagent_type: 'dreamer'}}), true);
	assert.equal(ev({kind: 'tool-use', toolUseId: 'n', name: 'Agent', input: {subagent_type: 'Explore'}}), false);
	assert.equal(ev({kind: 'tool-use', toolUseId: 'n', name: 'SendMessage', input: {to: 'skeptic'}}), true);
	assert.equal(ev({kind: 'tool-result', toolUseId: 'a1', isError: false, text: ''}), true);
	assert.equal(ev({kind: 'tool-result', toolUseId: 'x1', isError: false, text: ''}), false);
	assert.equal(ev({kind: 'agent-message', agentId: 'a2', items: []}), true);
	assert.equal(ev({kind: 'task', id: 't9', status: 'running', subagentType: 'dreamer'}), true);
	assert.equal(ev({kind: 'task', id: 't9', status: 'running', subagentType: 'Explore'}), false);
	assert.equal(ev({kind: 'text-delta', text: 'x'}), false);
});

test('an interrupt drops the pending calls without a line; a late result prints nothing', () => {
	const dropped = run([spawn('a1', 'skeptic'), said('a1', 'Half'), {type: 'turn-end', outcome: 'interrupted'}, result('a1', 'Half')]);
	assert.deepEqual(dropped.out.filter(o => o.kind === 'profile-line' || o.kind === 'tool'), []);
	assert.equal(dropped.state.profile?.calls.size, 0);
	const marked = run([spawn('a1', 'skeptic'), said('a1', 'Half')]);
	assert.equal(markInterrupting({...marked.state, phase: 'running'}).profile?.calls.size, 0);
	const normal = run([spawn('a1', 'skeptic'), said('a1', 'Done'), {type: 'turn-end', outcome: 'ok'}]);
	assert.deepEqual(normal.out.filter(o => o.kind === 'profile-line'), [{kind: 'profile-line', agent: 'skeptic', text: 'Done'}]);
});

test('the end of a turn waits for the line of an agent that has still to speak', () => {
	const summary = {durationMs: 30_000, tools: 0, files: [], filesTotal: 0, added: 0, removed: 0, outputTokens: 10};
	const send = ui({kind: 'tool-use', toolUseId: 's1', name: 'SendMessage', input: {to: 'skeptic', message: 'cue'}});
	const task = (status: 'running' | 'completed') => ui({kind: 'task', id: 't1', status, toolUseId: 's1', subagentType: 'skeptic'} as UiEvent);
	const waits = [send, task('running'), result('s1', 'queued'), {type: 'turn-end', outcome: 'ok', summary} as ChatEvent];
	assert.ok(!kinds(run(waits).out).includes('turn-summary'));
	const {out, state} = run([...waits, {type: 'state', state: 'idle'} as ChatEvent, said('t1', 'No.', 't1'), task('completed')]);
	assert.deepEqual(kinds(out).filter(k => k !== 'blank'), ['profile-line', 'turn-summary']);
	assert.equal(state.heldEnd, undefined);
	assert.ok(kinds(run([...waits, {type: 'sent', text: 'next'}]).out).includes('turn-summary'), 'the next message does not lose it');
});

test('a line does not begin with the name of its speaker', () => {
	const line = (text: string) => run([spawn('a1', 'skeptic'), result('a1', text)]).out.map(o => ('text' in o ? o.text : ''));
	assert.deepEqual(line('Skeptic: Skeptic: no'), ['no']);
	assert.deepEqual(line('**Skeptic:** no'), ['no']);
	assert.deepEqual(line('Dreamer: yes'), ['Dreamer: yes']);
	assert.deepEqual(line('Skeptics: a list'), ['Skeptics: a list']);
	assert.deepEqual(line('Skeptic: PASS'), []);
});
