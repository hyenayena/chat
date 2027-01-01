import assert from 'node:assert/strict';
import {test} from 'node:test';
import {UsageMeter, usageLines} from '../../src/public.js';

const msg = (id: string, usage: object, parent: string | null = null) => ({type: 'assistant', parent_tool_use_id: parent, message: {id, usage, content: []}});

test('usage adds each API call once, the main chat and subagents apart', () => {
	const m = new UsageMeter();
	const u = {input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50};
	m.add(msg('a', u));
	m.add(msg('a', u));
	m.add(msg('b', {...u, output_tokens: -3, cache_read_input_tokens: 'x'}));
	m.add(msg('c', u, 'toolu_1'));
	m.add({type: 'user', message: {usage: u}});
	m.add({type: 'assistant', message: {id: 'd'}});
	assert.deepEqual(m.total.main, {calls: 2, input: 4, cacheWrite: 200, cacheRead: 1000, output: 50});
	assert.deepEqual(m.total.agents, {calls: 1, input: 2, cacheWrite: 100, cacheRead: 1000, output: 50});
	assert.deepEqual(usageLines(m.total), [
		'main: 2 calls, context 1.2k (cache write 200), output 50',
		'agents: 1 calls, context 1.1k (cache write 100), output 50',
	]);
});

const u = {input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50};
const agentMsg = (id: string, call: string, model: string) => ({type: 'assistant', parent_tool_use_id: call, message: {id, model, usage: u, content: []}});
const took = {input: 2, cacheWrite: 100, cacheRead: 1000, output: 50};

test('agents are counted by type and model, with how their runs went; each run once', () => {
	const m = new UsageMeter();
	const started = (call: string, type: string) => ({type: 'system', subtype: 'task_started', task_id: `t-${call}`, tool_use_id: call, task_type: 'local_agent', subagent_type: type});
	const ended = (call: string, status: string) => ({type: 'system', subtype: 'task_notification', task_id: `t-${call}`, tool_use_id: call, status, usage: {total_tokens: 1, tool_uses: 3, duration_ms: 4000}});
	m.add(started('c1', 'Explore'));
	m.add(agentMsg('a', 'c1', 'small'));
	m.add(started('c2', 'Explore'));
	m.add(agentMsg('b', 'c2', 'big'));
	// The last call of an agent in the foreground, which only wrote text, is in its result alone.
	m.add({type: 'user', parent_tool_use_id: null, message: {content: [{type: 'tool_result', tool_use_id: 'c1'}]}, tool_use_result: {status: 'completed', agentId: 'x', totalToolUseCount: 3, totalDurationMs: 4000, usage: u}});
	m.add(ended('c1', 'completed'));
	m.add(ended('c2', 'failed'));
	// A shell in the background is no agent.
	m.add({type: 'system', subtype: 'task_started', task_id: 'sh', tool_use_id: 'c3', task_type: 'local_bash'});
	m.add(ended('c3', 'completed'));
	const rows = m.takeAgents();
	assert.deepEqual(rows, [
		{calls: 2, input: 4, cacheWrite: 200, cacheRead: 2000, output: 100, type: 'Explore', model: 'small', runs: 1, failed: 0, stopped: 0, tools: 3, ms: 4000},
		{calls: 1, ...took, type: 'Explore', model: 'big', runs: 1, failed: 1, stopped: 0, tools: 3, ms: 4000},
	]);
	assert.equal(m.total.agents.calls, 3);
	assert.equal(m.total.main.calls, 0);
	assert.deepEqual(m.takeAgents(), [], 'told once');
	// Sent on, the same agent runs again.
	m.add(started('c1', 'Explore'));
	m.add(ended('c1', 'stopped'));
	assert.deepEqual(m.takeAgents().map(r => [r.runs, r.stopped, r.model]), [[1, 1, 'small']]);
});

test('lastMain records the context of the last main-thread call only', () => {
	const m = new UsageMeter();
	assert.equal(m.lastMain, undefined);
	m.add(msg('a', {input_tokens: 3, cache_creation_input_tokens: 40, cache_read_input_tokens: 500, output_tokens: 9}), 1000);
	assert.deepEqual(m.lastMain, {at: 1000, context: 543});
	m.add(msg('b', {input_tokens: 1, cache_read_input_tokens: 90_000}, 'toolu_1'), 2000);
	assert.deepEqual(m.lastMain, {at: 1000, context: 543});
	m.add(msg('c', {input_tokens: 7}), 3000);
	assert.deepEqual(m.lastMain, {at: 3000, context: 7});
});
