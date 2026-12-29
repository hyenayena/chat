import assert from 'node:assert/strict';
import {test} from 'node:test';
import {stripStyles, styledCells, toneSgr} from '../../src/deps/core.js';
import {PHRASE_MOTIONS, isPhraseMotion, paintPhrase, phraseLevels} from '../../src/ui/phrase-motion.js';
import {parsePrefs} from '../../src/prefs.js';

const TEXT = 'Sniffing…';

test('every motion keeps the text and its width at every tick and depth', () => {
	for (const motion of PHRASE_MOTIONS)
		for (const depth of ['truecolor', '256', '16', 'none'] as const)
			for (let tick = 0; tick < 60; tick++) {
				const out = paintPhrase(TEXT, 'running', motion, tick, depth);
				assert.equal(stripStyles(out), TEXT, `${motion} ${depth} ${tick}`);
				assert.equal(styledCells(out), 9);
			}
});

test('levels: the glint spot moves and rests, ping-pong never rests, breathe moves all letters together, off is still', () => {
	const n = TEXT.length;
	const lit = (levels: number[]) => levels.findIndex(l => l === Math.max(...levels) && l > 0);
	assert.ok(lit(phraseLevels(n, 'glint', 4)) < lit(phraseLevels(n, 'glint', 8)), 'the spot moves right');
	assert.ok(phraseLevels(n, 'glint', n + 7).every(l => l === 0), 'then rests');
	for (let t = 0; t < 40; t++) assert.ok(phraseLevels(n, 'pingpong', t).some(l => l > 0), `ping-pong lit at ${t}`);
	const breath = phraseLevels(n, 'breathe', 15);
	assert.ok(breath.every(l => l === breath[0] && l < 0));
	assert.ok(phraseLevels(n, 'off', 5).every(l => l === 0));
});

test('no tick (reduced motion) or off paints the plain tone', () => {
	const plain = `${toneSgr('running', 'truecolor')}${TEXT}`;
	assert.ok(paintPhrase(TEXT, 'running', 'glint', undefined, 'truecolor').startsWith(plain));
	assert.ok(paintPhrase(TEXT, 'running', 'off', 3, 'truecolor').startsWith(plain));
});

test('the pref takes a known motion only', () => {
	assert.ok(isPhraseMotion('wave'));
	assert.equal(parsePrefs({v: 1, phraseMotion: 'wave'})?.phraseMotion, 'wave');
	assert.equal(parsePrefs({v: 1, phraseMotion: 'disco'}), undefined);
});
