import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createElement} from 'react';
import {makeScrub} from '../../src/contract/scrub.js';
import {stripStyles} from '../../src/deps/core.js';
import {ChatView} from '../../src/ui/ChatView.js';
import {fakeController, mountHarness} from './testkit.js';

test('the streaming answer goes to the transcript, whole, and leaves it in the step that prints it', async () => {
	const c = fakeController();
	const steps: string[] = [];
	let tail: readonly string[] = [];
	const host = {
		isFocused: () => true,
		columns: () => 80,
		rows: () => 24,
		subscribe: () => () => {},
		move: () => false,
		isHostKey: () => false,
		togglePanel: () => false,
		quit() {},
		setTail(rows: readonly string[]) {
			if (rows.join('\n') === tail.join('\n')) return;
			tail = rows;
			steps.push(rows.length === 0 ? 'clear' : 'tail');
		},
	};
	const h = mountHarness(createElement(ChatView, {controller: c, print: s => void (s !== ' ' && steps.push(`print ${stripStyles(s).slice(0, 8)}`)), close() {}, scrub: makeScrub(s => s), host: host as never}));
	await h.settle(40);
	c.send('go');
	c.setState('running');
	const text = Array.from({length: 40}, (_, i) => `line ${i}`).join('\n\n');
	c.ui({kind: 'text-delta', text: text.slice(0, 20)});
	c.ui({kind: 'text-delta', text: text.slice(20)});
	await h.until(() => tail.some(r => stripStyles(r).includes('line 39')), 8000);
	const plain = tail.map(stripStyles);
	assert.equal(plain[0], '', 'the gap a printed block has');
	assert.ok(plain.includes('● line 0'), 'its first row can be scrolled to');
	assert.doesNotMatch(stripStyles(h.lastFrame()), /line \d/, 'not in the live area too');
	steps.length = 0;
	c.ui({kind: 'text', messageId: 'm', text});
	assert.deepEqual(steps, ['clear', 'print ● line 0'], 'no wait between the two');
	h.unmount();
});
