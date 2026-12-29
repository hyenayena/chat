import assert from 'node:assert/strict';
import {test} from 'node:test';
import {FRAME_MS, STREAM_PACE, paceArrive, paceFlush, paceStep} from '../../src/deps/core.js';
import {markdownHold, newStreamPace, streamPaceStep} from '../../src/ui/stream-pace.js';
import {ANSWER} from './testkit.js';

const hold = (text: string, cut: number, shown = 0): number => markdownHold(newStreamPace(), text, shown, cut);
const at = (text: string, needle: string, plus = 0): number => text.indexOf(needle) + plus;

test('inside a fence the cut moves to a line end; the opener line is shown whole', () => {
	const text = 'intro\n```ts\nconst a = 1;\nconst b = 2;\n```\nafter';
	assert.equal(hold(text, at(text, 'const a', 5)), at(text, 'const a'));
	assert.equal(hold(text, at(text, '```ts', 2)), at(text, '```ts'));
	assert.equal(hold(text, at(text, 'const a = 1;', 12)), at(text, 'const a = 1;', 12));
	assert.equal(hold(text, at(text, '\n```\nafter', 3)), at(text, '```\nafter'));
	assert.equal(hold(text, text.length), text.length);
});

test('a cut never lands before a block marker and its first word', () => {
	const heading = 'x\n\n# Title is long\n';
	assert.equal(hold(heading, at(heading, '# Title', 3)), at(heading, '# Title'));
	assert.equal(hold(heading, at(heading, '# Title', 7)), at(heading, '# Title', 7));
	const bullet = 'x\n\n- item one\n';
	assert.equal(hold(bullet, at(bullet, '- item', 1)), at(bullet, '- item'));
	assert.equal(hold(bullet, at(bullet, '- item', 4)), at(bullet, '- item'));
	const numbered = 'x\n\n12. item one\n';
	assert.equal(hold(numbered, at(numbered, '12.', 2)), at(numbered, '12.'));
	const quote = 'x\n\n> quoted text\n';
	assert.equal(hold(quote, at(quote, '> quoted', 4)), at(quote, '> quoted'));
	assert.equal(hold(quote, at(quote, '> quoted', 8)), at(quote, '> quoted', 8));
});

test('a line without word characters is shown only whole', () => {
	const text = 'before\n\n---\n\nafter';
	assert.equal(hold(text, at(text, '---', 2)), at(text, '---'));
	assert.equal(hold(text, at(text, '---', 3)), at(text, '---', 3));
});

test('table lines are shown whole and header and separator together', () => {
	const text = 'intro\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nend';
	const header = at(text, '| a');
	const separator = at(text, '|---');
	const row = at(text, '| 1');
	assert.equal(hold(text, separator - 1), header);
	assert.equal(hold(text, separator + 4), header);
	assert.equal(hold(text, row - 1), row - 1);
	assert.equal(hold(text, row + 3), row);
	assert.equal(hold(text.slice(0, separator), separator), header);
});

test('a cut inside an inline span moves past the closer or before the opener', () => {
	const closed = 'a **bold text** b';
	assert.equal(hold(closed, 8), at(closed, ' b'));
	assert.equal(hold(closed, 3), at(closed, ' b'));
	const open = 'a **bold te';
	assert.equal(hold(open, 8), 2);
	const code = 'use `foo bar` now';
	assert.equal(hold(code, 8), at(code, ' now'));
	assert.equal(hold('use `foo ba', 8), 4);
	const link = 'see [label](http://x.y) end';
	assert.equal(hold(link, 8), at(link, ' end'));
	assert.equal(hold('see [label](http://x', 14), 4);
	assert.equal(hold('see [label]', 8), 4);
	assert.equal(hold('a ~~gone~~ b', 6), at('a ~~gone~~ b', ' b'));
	assert.equal(hold('x *it* y', 4), at('x *it* y', ' y'));
});

test('a backslash escape is not cut apart and an escaped marker opens nothing', () => {
	assert.equal(hold('a \\*b c', 3), 2);
	assert.equal(hold('a \\*b c', 5), 5);
	assert.equal(hold('2 * 3 and 4', 6), 6);
});

test('hold never goes below what is shown', () => {
	const text = 'x\n\n# Title is long\n';
	const shown = at(text, '# Title', 3);
	assert.equal(hold(text, shown + 2, shown), shown);
});

test('a forced cut overrides the hold rules', () => {
	const text = 'start **never closed and long';
	const sp = newStreamPace();
	paceArrive(sp.pace, text.length, 0);
	let t = 0;
	while (t < STREAM_PACE.lagMs - FRAME_MS) assert.ok(streamPaceStep(sp, text, (t += FRAME_MS)) <= 6);
	t += 2 * FRAME_MS;
	assert.equal(streamPaceStep(sp, text, t), text.length);
});

test('a streamed answer never pauses inside an unclosed span, a partial table line or half a fenced line', () => {
	const sp = newStreamPace();
	let len = 0;
	let shown = 0;
	const fenceLines = new Set<number>();
	let pos = 0;
	let inFence = false;
	for (const line of ANSWER.split('\n')) {
		if (line.startsWith('```')) inFence = !inFence;
		else if (inFence) for (let i = pos; i <= pos + line.length; i++) fenceLines.add(i);
		pos += line.length + 1;
	}
	for (let t = 0; t < 20_000 && shown < ANSWER.length; t += FRAME_MS) {
		if (len < ANSWER.length) {
			len = Math.min(ANSWER.length, len + 25);
			paceArrive(sp.pace, len, t);
		}
		shown = streamPaceStep(sp, ANSWER.slice(0, len), t);
		const forced = sp.pace.arrivals.some(a => t - a.at >= STREAM_PACE.lagMs);
		if (forced || shown === ANSWER.length) continue;
		const prefix = ANSWER.slice(0, shown);
		const row = prefix.slice(prefix.lastIndexOf('\n') + 1);
		const lineEnd = ANSWER[shown] === '\n' || prefix.endsWith('\n');
		if (!fenceLines.has(shown - 1) || row === '') assert.ok(true);
		else assert.ok(lineEnd, `cut inside a fenced line: ${JSON.stringify(row)}`);
		if (row.trimStart().startsWith('|')) assert.ok(lineEnd, `partial table line: ${JSON.stringify(row)}`);
		assert.equal((row.match(/`/g) ?? []).length % 2 === 0 || fenceLines.has(shown - 1), true, `open code span: ${JSON.stringify(row)}`);
		assert.equal((row.match(/\*\*/g) ?? []).length % 2, 0, `open bold: ${JSON.stringify(row)}`);
	}
	assert.equal(shown, ANSWER.length);
});

test('the pure step without a hold agrees with the kit on plain text', () => {
	const text = 'one two three four five six ';
	const a = newStreamPace();
	const b = newStreamPace();
	paceArrive(a.pace, text.length, 0);
	paceArrive(b.pace, text.length, 0);
	for (let t = FRAME_MS; t < 1500; t += FRAME_MS) assert.equal(streamPaceStep(a, text, t), paceStep(b.pace, text, t));
});

test('a tick on a 2 MB tail does bounded work', () => {
	for (const unit of ['lorem ipsum ', 'line `code` and **bold**\n']) {
		const sp = newStreamPace();
		let raw = unit.repeat(Math.ceil(2_000_000 / unit.length));
		paceArrive(sp.pace, raw.length, 0);
		paceFlush(sp.pace, raw.length - 50);
		let now = 1000;
		const ticks = 100;
		const started = performance.now();
		for (let i = 0; i < ticks; i++) {
			raw += 'ab cd ';
			paceArrive(sp.pace, raw.length, now);
			now += FRAME_MS;
			const shown = streamPaceStep(sp, raw, now);
			assert.ok(shown <= raw.length && shown > raw.length - 2000, `${shown} of ${raw.length}`);
		}
		const perTick = (performance.now() - started) / ticks;
		assert.ok(perTick < 25, `${perTick.toFixed(2)} ms per tick`);
	}
});
