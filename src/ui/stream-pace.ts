import {newPace, paceStep, type PaceState} from '../deps/core.js';
import {fenceCloses, fenceOpen, type Fence} from './markdown-parse.js';

export interface StreamPace {
	pace: PaceState;
	scan: number;
	open: Fence | undefined;
}

export function newStreamPace(): StreamPace {
	return {pace: newPace(), scan: 0, open: undefined};
}

const ESCAPABLE = '\\`*_{}[]()#+-.!|~>';
const MAX_LINE_SCAN = 4000;
const HAS_WORD = /[\p{L}\p{N}]/u;
const MARKER = /^[ \t]*(?:(?:>[ \t]?)+|(?:#{1,6}|[-*+]|\d{1,9}[.)])[ \t]+)/;
const MARKER_ONLY = /^[ \t]*(?:#{1,6}|[-*+>]+|\d{1,9}[.)]?)$/;
const MAX_HOLD_ROUNDS = 6;

const isSpace = (c: string | undefined): boolean => c === ' ' || c === '\t';
const isTableLine = (line: string): boolean => line.trimStart().startsWith('|');
const isAlnum = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}]/u.test(c);

// Returns the end of a closed span starting at i, -1 for a span that may still close, 0 for literal text.
function spanEnd(line: string, i: number, open: boolean): number {
	const ch = line[i]!;
	const unclosed = open ? -1 : 0;
	if (ch === '`') {
		let n = 0;
		while (line[i + n] === '`') n++;
		let j = i + n;
		while (j < line.length) {
			const at = line.indexOf('`', j);
			if (at < 0) break;
			let m = 0;
			while (line[at + m] === '`') m++;
			if (m === n) return at + m;
			j = at + m;
		}
		return unclosed;
	}
	if (ch === '*' || ch === '_' || ch === '~') {
		let n = 0;
		while (line[i + n] === ch) n++;
		if (ch === '~' && n < 2) return 0;
		const next = line[i + n];
		if (next === undefined) return unclosed;
		if (isSpace(next)) return 0;
		if (ch === '_' && isAlnum(line[i - 1])) return 0;
		let j = i + n;
		while (j < line.length) {
			const at = line.indexOf(ch, j);
			if (at < 0) break;
			let m = 0;
			while (line[at + m] === ch) m++;
			const fits = n === 1 ? m === 1 : m >= 2;
			const after = line[at + m];
			if (fits && at > i + n && !isSpace(line[at - 1]) && (ch !== '_' || !isAlnum(after))) return at + m;
			j = at + m;
		}
		return unclosed;
	}
	if (ch === '[') {
		const close = line.indexOf(']', i + 1);
		if (close < 0) return unclosed;
		if (close + 1 >= line.length) return unclosed;
		if (line[close + 1] !== '(') return 0;
		const paren = line.indexOf(')', close + 2);
		return paren < 0 ? unclosed : paren + 1;
	}
	return 0;
}

// The cut inside an inline span moves past its closer, or before its opener while the closer is missing.
function inlineCut(line: string, c: number, open: boolean): number {
	let i = 0;
	while (i < line.length && i < c) {
		const ch = line[i]!;
		if (ch === '\\') {
			if (i + 1 >= line.length) return open ? i : c;
			if (ESCAPABLE.includes(line[i + 1]!)) {
				if (c === i + 1) return i;
				i += 2;
				continue;
			}
			i++;
			continue;
		}
		const end = spanEnd(line, i, open);
		if (end > i) {
			if (c < end) return end;
			i = end;
			continue;
		}
		if (end < 0) return c > i ? i : c;
		if (ch === '`' || ch === '*' || ch === '_' || ch === '~') {
			while (line[i] === ch) i++;
		} else i++;
	}
	return c;
}

function lineStartOf(text: string, at: number): number {
	return at <= 0 ? 0 : text.lastIndexOf('\n', at - 1) + 1;
}

function lineAt(text: string, start: number): string {
	const end = text.indexOf('\n', start);
	return text.slice(start, end < 0 ? text.length : end);
}

function fenceStateAt(sp: StreamPace, text: string, shown: number, to: number): Fence | undefined {
	const base = lineStartOf(text, shown);
	if (sp.scan > base) {
		sp.scan = 0;
		sp.open = undefined;
	}
	while (sp.scan < base) {
		const nl = text.indexOf('\n', sp.scan);
		const line = text.slice(sp.scan, nl);
		sp.open = sp.open ? (fenceCloses(line, sp.open) ? undefined : sp.open) : fenceOpen(line);
		sp.scan = nl + 1;
	}
	let open = sp.open;
	let p = sp.scan;
	while (p < to) {
		const nl = text.indexOf('\n', p);
		const line = text.slice(p, nl);
		open = open ? (fenceCloses(line, open) ? undefined : open) : fenceOpen(line);
		p = nl + 1;
	}
	return open;
}

function holdOnce(sp: StreamPace, text: string, shown: number, cut: number): number {
	const start = lineStartOf(text, cut);
	const nl = text.indexOf('\n', start);
	const complete = nl >= 0;
	const whole = complete && cut >= nl;
	const c = cut - start;
	const open = fenceStateAt(sp, text, shown, start);
	const line = text.slice(start, complete ? nl : text.length);
	if (open) return c > 0 && !whole ? start : cut;
	if (start >= 1) {
		const prevStart = start >= 2 ? lineStartOf(text, start - 1) : 0;
		const prev = text.slice(prevStart, start - 1);
		const before = prevStart >= 1 ? text.slice(lineStartOf(text, prevStart - 1), prevStart - 1) : undefined;
		if (isTableLine(prev) && (before === undefined || !isTableLine(before)) && (isTableLine(line) || line === '') && !whole) return prevStart;
	}
	if (whole && isTableLine(line) && (start === 0 || !isTableLine(lineAt(text, lineStartOf(text, start - 1))))) {
		const nextStart = nl + 1;
		const nextEnd = text.indexOf('\n', nextStart);
		const next = text.slice(nextStart, nextEnd < 0 ? text.length : nextEnd);
		if ((isTableLine(next) || (next === '' && nextEnd < 0)) && !(nextEnd >= 0 && cut >= nextEnd)) return start;
	}
	if (c === 0 || whole || line.length > MAX_LINE_SCAN) return cut;
	if (fenceOpen(line) || isTableLine(line) || !HAS_WORD.test(line)) return start;
	if (MARKER_ONLY.test(line)) return start;
	const marker = MARKER.exec(line);
	if (marker) {
		let end = marker[0].length;
		while (end < line.length && !isSpace(line[end])) end++;
		const wordDone = end < line.length || complete;
		if (!wordDone || c < end) return start;
	}
	return start + inlineCut(line, c, !complete);
}

export function markdownHold(sp: StreamPace, text: string, shown: number, cut: number): number {
	let at = cut;
	for (let round = 0; round < MAX_HOLD_ROUNDS; round++) {
		if (at <= shown) return shown;
		const next = holdOnce(sp, text, shown, at);
		if (next === at) return at;
		at = next;
	}
	return shown;
}

export function streamPaceStep(sp: StreamPace, raw: string, now: number): number {
	return paceStep(sp.pace, raw, now, {hold: (text, shown, cut) => markdownHold(sp, text, shown, cut)});
}
