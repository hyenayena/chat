import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {createFrameClock, setMotionPref} from '../../src/deps/core.js';
import {createHeaderEase} from '../../src/ui/header-ease.js';

afterEach(() => setMotionPref(false));

function fake() {
	let fire: (() => void) | undefined;
	const clock = createFrameClock({
		timers: {
			setInterval: (fn: () => void) => ((fire = fn), 1 as never),
			clearInterval: () => {
				fire = undefined;
			},
		},
	});
	return {clock, tick: () => fire?.()};
}

test('the ceiling is the larger of start and target for both boxes while they move', () => {
	const {clock, tick} = fake();
	const ease = createHeaderEase({clock});
	ease.plan.set(1, 'k');
	ease.panel.set(3, 'k');
	assert.equal(ease.ceiling(), 4);
	assert.equal(ease.moving(), false);
	ease.plan.set(6, 'k');
	ease.panel.set(0, 'k');
	assert.equal(ease.moving(), true);
	assert.equal(ease.ceiling(), 6 + 3);
	for (let i = 0; i < 4; i++) tick();
	assert.equal(ease.moving(), false);
	assert.equal(ease.ceiling(), 6);
	assert.equal(clock.size(), 0);
});

test('subscribe hears both boxes and finish snaps both', () => {
	const {clock} = fake();
	const ease = createHeaderEase({clock});
	ease.plan.set(1, 'k');
	ease.panel.set(1, 'k');
	let calls = 0;
	const off = ease.subscribe(() => calls++);
	ease.plan.set(5, 'k');
	ease.panel.set(5, 'k');
	ease.finish();
	assert.equal(calls, 2);
	assert.equal(ease.plan.shown(), 5);
	assert.equal(ease.panel.shown(), 5);
	off();
	ease.plan.set(1, 'k');
	ease.finish();
	assert.equal(calls, 2);
});
