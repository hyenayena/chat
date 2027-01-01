import {asciiGlyphs, checklistRows, glyph, rowTier, stringCells, truncateCells, type ChecklistItem} from '../deps/core.js';
import {PLAN_TOOLS, planTime, stepTime, type PlanItem} from '../public.js';
import {type Cell, cellsOf, paintCells, planMarks, shortTime} from './team-panel.js';
import {toolOneLiner, type Scrub} from './tool-args.js';
import type {TranscriptState} from './transcript.js';

/** The plan of the chat: a tab over the console, and one row over the conversation while the tab is not on the screen. */

export const PLAN = {
	minColumns: 30,
	flashMs: 3000,
} as const;

export type PlanFlash = {text: string; until: number};

export type PlanView = {
	items: readonly PlanItem[];
	running: boolean;
	stale: boolean;
	/** What is done now for the step at work. */
	doing?: string;
	/** The tabs over the console are on the screen and show it. */
	inTab?: boolean;
	flash?: PlanFlash;
};

export type PlanLook = {columns: number; rows: number; maxRows: number; scrub: Scrub; spinner?: string; now: number};

const TITLE = 'Plan';

export const planDone = (items: readonly PlanItem[]): boolean => items.length > 0 && items.every(i => i.status === 'completed');
export const planVisible = (view: PlanView): boolean => view.items.length > 0 && !view.stale && !planDone(view.items);
export const planTitle = (items: readonly PlanItem[]): string => `${TITLE} ${items.filter(i => i.status === 'completed').length}/${items.length}`;

const textOf = (i: PlanItem, scrub: Scrub): string => scrub(i.status === 'in_progress' ? (i.activeForm ?? i.content) : i.content).replace(/\s+/g, ' ');

/** What the tool at work does; the last one stays until the next begins or the step changes. */
export function planDoing(cur: PlanView, next: TranscriptState, scrub: Scrub): string | undefined {
	if (next.phase === 'idle') return undefined;
	const tool = [...next.tools.values()].filter(t => !PLAN_TOOLS.has(t.name) && t.input !== undefined).at(-1);
	if (tool) return toolOneLiner(tool.name, tool.input, scrub);
	const step = (items: readonly PlanItem[]): string | undefined => items.find(i => i.status === 'in_progress')?.content;
	return step(cur.items) === step(next.plan) ? cur.doing : undefined;
}

const STATES = {completed: 'done', in_progress: 'active', pending: 'open'} as const;

/** The row over the conversation. */
export function planWidgetRows(view: PlanView, look: PlanLook): string[] {
	if (view.inTab === true || !planVisible(view) || rowTier(look.rows) === 'tiny' || look.columns < PLAN.minColumns || !(look.maxRows >= 1)) return [];
	const live = view.flash !== undefined && look.now < view.flash.until ? view.flash : undefined;
	return checklistRows({
		title: TITLE,
		items: view.items.map((i): ChecklistItem => ({text: textOf(i, look.scrub), state: STATES[i.status]})),
		width: Math.max(1, look.columns - 1),
		mode: 'line',
		spinner: mark(view.running, look.spinner),
		spinnerTone: view.running ? 'running' : 'muted',
		...(live !== undefined && {flash: look.scrub(live.text)}),
	});
}

// The box of the step at work blinks while the turn runs.
const mark = (running: boolean, spinner: string | undefined): string => (running && spinner !== undefined && spinner.trim() === '' ? ' ' : planMarks(asciiGlyphs(process.env)).active);

type Row = {item: PlanItem} | {done: number; ms: number} | {more: number};

/** The steps that fit: what is done goes into one row first, then the far ones; the step at work stays. */
export function foldSteps(items: readonly PlanItem[], room: number): Row[] {
	if (items.length <= room) return items.map(item => ({item}));
	const done = items.filter(i => i.status === 'completed');
	const left = items.filter(i => i.status !== 'completed');
	const head: Row[] = done.length > 0 && room > 1 ? [{done: done.length, ms: planTime(done, 0)}] : [];
	const space = Math.max(1, room - head.length);
	if (left.length <= space) {
		const last = done.slice(Math.max(0, done.length - (space - left.length)));
		if (last.length === 0 || done.length === 0) return [...head, ...left.map(item => ({item}))];
		const rest = done.slice(0, done.length - last.length);
		return [{done: rest.length, ms: planTime(rest, 0)}, ...[...last, ...left].map(item => ({item}))];
	}
	const shown = Math.max(1, space - 1);
	const at = Math.max(0, left.findIndex(i => i.status === 'in_progress'));
	const from = Math.min(at, left.length - shown);
	return [...head, ...left.slice(from, from + shown).map(item => ({item})), ...(space > 1 ? [{more: left.length - shown}] : [])];
}

/** The steps as a list, for the tab and for the whole transcript. */
export function planListRows(view: Pick<PlanView, 'items' | 'running' | 'doing'>, look: {columns: number; maxRows: number; scrub: Scrub; now: number; spinner?: string}): string[] {
	const {columns: width, scrub, now} = look;
	const ascii = asciiGlyphs(process.env);
	const marks = planMarks(ascii);
	const active = view.items.some(i => i.status === 'in_progress');
	// What is done now has a row of its own under the step, when there is room.
	const withDoing = active && view.doing !== undefined && look.maxRows >= 4;
	const line = (lead: Cell, text: Cell, ms: number): string => {
		const time = ms >= 1000 ? shortTime(ms) : '';
		const room = Math.max(1, width - cellsOf([lead]) - (time === '' ? 0 : stringCells(time) + 1));
		const shown = truncateCells(text.text, room, glyph('ellipsis', {ascii}));
		return paintCells([lead, {...text, text: shown}, ...(time === '' ? [] : [{text: ' '.repeat(room - stringCells(shown) + 1)}, {text: time, tone: 'muted' as const}])], width);
	};
	return foldSteps(view.items, Math.max(1, look.maxRows - (withDoing ? 1 : 0))).flatMap(row => {
		if ('done' in row) return [line({text: `${marks.done} `, tone: 'ok'}, {text: `${row.done} done`, tone: 'muted'}, row.ms)];
		if ('more' in row) return [paintCells([{text: `${ascii ? '>' : '▸'} `, tone: 'accent'}, {text: `${row.more} more`, tone: 'muted'}], width)];
		const {item} = row;
		const text = textOf(item, scrub);
		if (item.status === 'completed') return [line({text: `${marks.done} `, tone: 'ok'}, {text, tone: 'muted', strike: true}, item.ms ?? 0)];
		if (item.status === 'pending') return [line({text: `${marks.open} `, tone: 'muted'}, {text, tone: 'muted'}, 0)];
		const first = item === view.items.find(i => i.status === 'in_progress');
		return [
			line({text: `${mark(view.running, look.spinner)} `, tone: view.running ? 'running' : 'muted'}, {text, bold: true}, stepTime(item, now)),
			...(withDoing && first ? [paintCells([{text: '  '}, {text: truncateCells(scrub(view.doing!).replace(/\s+/g, ' '), Math.max(1, width - 2), glyph('ellipsis', {ascii})), tone: 'muted'}], width)] : []),
		];
	});
}

export function planViewerRows(items: readonly PlanItem[], width: number, scrub: Scrub): string[] {
	if (items.length === 0) return [];
	return [paintCells([{text: TITLE, bold: true}, {text: planTitle(items).slice(TITLE.length), tone: 'muted'}], width), ...planListRows({items, running: false}, {columns: width, maxRows: items.length, scrub, now: 0})];
}
