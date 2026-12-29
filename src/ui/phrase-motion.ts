import {SGR_ATTR, activeTheme, paintTone, type ColorDepth, type Hex, type ThemeTone} from '../deps/core.js';

type Rgb = readonly [number, number, number];

export const PHRASE_MOTIONS = ['glint', 'pingpong', 'sweep', 'breathe', 'wave', 'band', 'off'] as const;
export type PhraseMotion = (typeof PHRASE_MOTIONS)[number];
export const DEFAULT_PHRASE_MOTION: PhraseMotion = 'glint';

export const PHRASE_MOTION_INFO: Readonly<Record<PhraseMotion, {label: string; description: string}>> = Object.freeze({
	glint: {label: 'Soft glint', description: 'a soft light slides across, then a pause'},
	pingpong: {label: 'Ping-pong', description: 'the soft light slides back and forth'},
	sweep: {label: 'Colour sweep', description: 'a pale gold spot runs across'},
	breathe: {label: 'Breathing', description: 'the whole phrase slowly dims and comes back'},
	wave: {label: 'Wave', description: 'light runs through the letters as a wave'},
	band: {label: 'Bold band', description: 'three bold letters run across, then a pause'},
	off: {label: 'Off', description: 'the phrase stays still'},
});

export const isPhraseMotion = (v: unknown): v is PhraseMotion => (PHRASE_MOTIONS as readonly unknown[]).includes(v);

const SPOT = 3;
const PAUSE = 12;
const BREATH_TICKS = 30;

// Light per character, from -1 (dimmer) through 0 (the tone) to 1 (brightest), at a tick of the shimmer clock.
export function phraseLevels(n: number, motion: PhraseMotion, tick: number): number[] {
	const t = Math.max(0, Math.trunc(tick));
	const spot = (pos: number) => Array.from({length: n}, (_, i) => Math.max(0, (SPOT - Math.abs(i - pos)) / SPOT));
	switch (motion) {
		case 'glint':
		case 'sweep':
			return spot((t % (n + SPOT * 2 + PAUSE)) - SPOT);
		case 'pingpong': {
			const span = n + SPOT;
			const k = t % (span * 2);
			return spot((k < span ? k : span * 2 - k) - Math.floor(SPOT / 2) - 1);
		}
		case 'breathe': {
			const dim = -0.6 * (0.5 - 0.5 * Math.cos((t * 2 * Math.PI) / BREATH_TICKS));
			return Array.from({length: n}, () => dim);
		}
		case 'wave':
			return Array.from({length: n}, (_, i) => 0.35 * Math.sin(t / 3 - i * 0.6) - 0.15);
		case 'band': {
			const end = t % (n + SPOT + PAUSE);
			return Array.from({length: n}, (_, i) => (i >= end - SPOT && i < end ? 1 : 0));
		}
		case 'off':
			return Array.from({length: n}, () => 0);
	}
}

// Light the tone towards these; they are mix targets, not colours of the palette.
const WHITE: Rgb = [255, 255, 255];
const GOLD: Rgb = [255, 241, 194];
const BLACK: Rgb = [0, 0, 0];

const rgb = (hex: Hex): Rgb => {
	const v = Number.parseInt(hex.slice(1), 16);
	return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
};

function lit(base: Rgb, level: number, motion: PhraseMotion): string {
	const [to, share] = level >= 0 ? [motion === 'sweep' ? GOLD : WHITE, level * (motion === 'sweep' ? 0.8 : 0.5)] : [BLACK, -level * 0.6];
	const a = base;
	const b = to;
	const c = a.map((v, i) => Math.round(v + (b[i]! - v) * share));
	return `\u001b[38;2;${c[0]};${c[1]};${c[2]}m`;
}

// Truecolor draws the levels as light; fewer colours keep only bold for the brightest and dim for the darkest.
export function paintPhrase(text: string, tone: ThemeTone, motion: PhraseMotion, tick: number | undefined, depth: ColorDepth): string {
	const chars = Array.from(text);
	if (tick === undefined || motion === 'off' || depth === 'none' || chars.length === 0) return paintTone(text, tone, depth);
	const levels = phraseLevels(chars.length, motion, tick);
	const fg = activeTheme()[tone].truecolor.fg;
	const base = fg === undefined ? undefined : rgb(fg);
	const styleOf = (level: number): string => {
		if (motion === 'band') return level > 0 ? `${SGR_ATTR.bold}${depth === 'truecolor' ? lit(WHITE, 0, motion) : ''}` : '';
		if (depth === 'truecolor' && base !== undefined) return Math.abs(level) < 0.02 ? '' : lit(base, level, motion);
		return level >= 0.5 ? SGR_ATTR.bold : level <= -0.35 ? SGR_ATTR.dim : '';
	};
	let out = '';
	let run = '';
	let style = '';
	const flush = () => {
		if (run === '') return;
		out += style === '' ? paintTone(run, tone, depth) : style.includes('38;2;') ? `${style}${run}${SGR_ATTR.reset}` : `${style}${paintTone(run, tone, depth)}${SGR_ATTR.reset}`;
		run = '';
	};
	chars.forEach((ch, i) => {
		const s = styleOf(levels[i]!);
		if (s !== style || i === 0) {
			flush();
			style = s;
		}
		run += ch;
	});
	flush();
	return out;
}
