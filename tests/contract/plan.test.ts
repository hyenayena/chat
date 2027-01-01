import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {briefOf, MAX_PLAN_ITEMS, pausePlan, planTime, resumePlan, stepTime, timePlan, MAX_PLAN_TEXT, parseTodos, planChanges, type PlanItem} from '../../src/public.js';

describe('parseTodos', () => {
	it('keeps well-formed items, defaults unknown statuses and drops empty ones', () => {
		assert.deepEqual(
			parseTodos({
				todos: [
					{content: 'Plan', status: 'completed', activeForm: 'Planning'},
					{content: 'x', status: 'weird'},
					{content: '  ', status: 'pending'},
					{status: 'pending'},
				],
			}),
			[{content: 'Plan', status: 'completed', activeForm: 'Planning'}, {content: 'x', status: 'pending'}],
		);
		assert.deepEqual(parseTodos(null), []);
	});
	it('clips: whitespace collapsed, controls dropped, length and count capped', () => {
		const ESC = String.fromCharCode(27);
		const [one] = parseTodos({todos: [{content: `a\n\n b${ESC}[31m ${'z'.repeat(500)}`, status: 'pending'}]});
		assert.ok(one!.content.startsWith('a b'));
		assert.ok(!one!.content.includes(ESC));
		assert.ok(Array.from(one!.content).length <= MAX_PLAN_TEXT);
		assert.equal(parseTodos({todos: Array.from({length: 80}, (_, i) => ({content: `t${i}`, status: 'pending'}))}).length, MAX_PLAN_ITEMS);
	});
});


describe('planChanges', () => {
	const item = (content: string, status: PlanItem['status'], id?: string): PlanItem => ({content, status, ...(id !== undefined && {id})});

	it('a new plan prints once; an all-done new plan prints nothing', () => {
		assert.deepEqual(planChanges([], [item('A', 'pending'), item('B', 'pending')]), [{kind: 'new', steps: 2}]);
		assert.deepEqual(planChanges([], [item('A', 'completed')]), []);
		assert.deepEqual(planChanges([], []), []);
	});
	it('a list after an all-done plan, or with no shared keys, is new', () => {
		assert.deepEqual(planChanges([item('A', 'completed')], [item('B', 'pending')]), [{kind: 'new', steps: 1}]);
		assert.deepEqual(planChanges([item('A', 'pending')], [item('C', 'pending'), item('D', 'pending')]), [{kind: 'new', steps: 2}]);
	});
	it('added steps and completions of an open plan', () => {
		const prev = [item('A', 'in_progress'), item('B', 'pending')];
		assert.deepEqual(planChanges(prev, [item('A', 'completed'), item('B', 'pending'), item('C', 'pending'), item('D', 'pending')]), [
			{kind: 'added', steps: 2},
			{kind: 'done', text: 'A'},
		]);
	});
	it('nothing for in-progress moves, edits or deletions', () => {
		const prev = [item('A', 'pending', '1'), item('B', 'pending', '2')];
		assert.deepEqual(planChanges(prev, [item('A', 'in_progress', '1'), item('B', 'pending', '2')]), []);
		assert.deepEqual(planChanges(prev, [item('A renamed', 'pending', '1'), item('B', 'pending', '2')]), []);
		assert.deepEqual(planChanges(prev, [item('A', 'pending', '1')]), []);
	});
	it('at most three done rows, then a count, and the final note', () => {
		const prev = Array.from({length: 6}, (_, i) => item(`s${i}`, 'pending', String(i)));
		const next = prev.map(i => ({...i, status: 'completed' as const}));
		assert.deepEqual(planChanges(prev, next), [
			{kind: 'done', text: 's0'},
			{kind: 'done', text: 's1'},
			{kind: 'done', text: 's2'},
			{kind: 'more-done', count: 3},
			{kind: 'finished', done: 6, total: 6},
		]);
	});
	it('the last item done ends with the finished note', () => {
		assert.deepEqual(planChanges([item('A', 'completed'), item('B', 'in_progress')], [item('A', 'completed'), item('B', 'completed')]), [
			{kind: 'done', text: 'B'},
			{kind: 'finished', done: 2, total: 2},
		]);
	});
});

describe('the times of the steps', () => {
	const at = (content: string, status: PlanItem['status'], more: Partial<PlanItem> = {}): PlanItem => ({content, status, ...more});
	it('a clock runs while a step is at work and stands while the turn does', () => {
		let plan = timePlan([], [at('A', 'in_progress'), at('B', 'pending')], 1000);
		assert.equal(stepTime(plan[0]!, 4000), 3000);
		plan = timePlan(plan, [at('A', 'completed'), at('B', 'in_progress')], 6000);
		assert.deepEqual(plan, [at('A', 'completed', {ms: 5000}), at('B', 'in_progress', {at: 6000})]);
		plan = pausePlan(plan, 7000);
		assert.deepEqual(plan[1], at('B', 'in_progress', {ms: 1000}));
		assert.equal(planTime(plan, 99_000), 6000);
		plan = resumePlan(plan, 100_000);
		assert.equal(stepTime(plan[1]!, 101_000), 2000);
		assert.equal(resumePlan(plan, 200_000), plan, 'it runs already');
	});
	it('a step begun again goes on from its time; a new plan begins from nothing; a time that is told is kept', () => {
		const done = timePlan([], [at('A', 'completed', {ms: 5000})], 0);
		assert.deepEqual(timePlan(done, [at('A', 'in_progress')], 10), [at('A', 'in_progress', {at: 10})], 'after a finished plan');
		const open = [at('A', 'completed', {ms: 5000}), at('B', 'pending')];
		assert.deepEqual(timePlan(open, [at('A', 'in_progress'), at('B', 'pending')], 10)[0], at('A', 'in_progress', {ms: 5000, at: 10}));
		assert.equal(timePlan(open, [at('A', 'completed', {ms: 7000})], 10)[0]!.ms, 7000);
	});
	it('the last note says how long it took', () => {
		assert.deepEqual(planChanges([at('A', 'in_progress')], [at('A', 'completed', {ms: 61_000})]).at(-1), {kind: 'finished', done: 1, total: 1, ms: 61_000});
	});
	it('in short: how far it is, the step at work and the next one', () => {
		assert.equal(briefOf([], s => s), undefined);
		assert.deepEqual(briefOf([at('A', 'completed'), at('B key', 'in_progress', {activeForm: 'Doing key'}), at('C key', 'pending')], s => s.replace('key', '***')), {done: 1, total: 3, now: 'Doing ***', next: 'C ***'});
	});
});
