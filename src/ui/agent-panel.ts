import {asciiGlyphs, rowTier, spinnerFrame, stringCells, truncateCells, type SpanRow} from '../deps/core.js';
import type {AgentBox, AgentsState} from './agents.js';
import {toolOneLiner, type Scrub} from './present.js';

export type PanelLook = {columns: number; rows: number; maxRows: number; scrub: Scrub; spinner?: string; pressed?: string; entering?: ReadonlyMap<string, number>};

type Place = {id: string; x0: number; x1: number};
type Unit = {lines: SpanRow[]; places: Place[]};

export type PanelLayout = {
	height: number;
	rows: SpanRow[];
	ids: string[];
	visibleIds: string[];
	scroll: number;
	maxScroll: number;
	units: readonly {places: readonly Place[]}[];
	hit(x: number, y: number): string | undefined;
};

export const PANEL = {
	minWidth: 12,
	tinyHeight: 1,
	/** What `hit` gives for the mark that folds the list. */
	fold: ':fold',
} as const;

const EMPTY: PanelLayout = {height: 0, rows: [], ids: [], visibleIds: [], scroll: 0, maxScroll: 0, units: [], hit: () => undefined};

const GLYPH: Record<AgentBox['status'], string> = {running: '', completed: '✓', failed: '✗', stopped: '■'};
const WORD: Record<Exclude<AgentBox['status'], 'running'>, string> = {completed: 'done', failed: 'failed', stopped: 'stopped'};
const INDENT = 2;

const firstLine = (text: string): string => (text.split('\n').find(l => l.trim() !== '') ?? '').trim();

const latest = (box: AgentBox, scrub: Scrub): string => {
	for (let i = box.history.length - 1; i >= 0; i--) {
		const e = box.history[i]!;
		if (e.kind === 'tool') return firstLine(toolOneLiner(e.name, e.input, scrub));
		if (e.kind === 'text') return firstLine(scrub(e.text));
	}
	return firstLine(scrub(box.description));
};

const renderRow = (state: AgentsState, box: AgentBox, depth: number, width: number, look: PanelLook): SpanRow => {
	const running = box.status === 'running';
	const indent = ' '.repeat(Math.min(depth * INDENT, Math.max(0, width - 4)));
	const lead = running ? (look.spinner ?? spinnerFrame(0, {style: 'blink'})) : GLYPH[box.status];
	const name = truncateCells(look.scrub(box.name), Math.max(1, width - stringCells(indent) - 2));
	const detail = box.status === 'running' ? latest(box, look.scrub) : box.limit !== undefined ? 'usage limit' : WORD[box.status];
	const fade = look.entering?.get(box.id);
	const open = state.open === box.id;
	const selected = state.selected === box.id;
	const used = stringCells(indent) + stringCells(lead) + 1 + stringCells(name);
	const room = width - used - 3;
	const row: SpanRow = [
		{text: `${indent}${lead} `, tone: 'dim' as const},
		{text: name, bold: true, ...(selected || open ? {tone: 'info' as const} : !running && {tone: 'dim' as const}), ...(open && {inverse: true})},
		...(detail !== '' && room >= 4 ? [{text: ` · ${truncateCells(detail, room)}`, tone: 'dim' as const}] : []),
	];
	const pad = width - row.reduce((n, span) => n + stringCells(span.text), 0);
	if (pad > 0) row.push({text: ' '.repeat(pad)});
	const styled = look.pressed === box.id ? row.map(span => ({...span, inverse: true})) : row;
	return fade === undefined ? styled : styled.map(span => ({...span, fade}));
};

const treeOf = (state: AgentsState): {box: AgentBox; depth: number}[] => {
	const all = state.order.map(id => state.boxes.get(id)).filter((b): b is AgentBox => b !== undefined);
	const out: {box: AgentBox; depth: number}[] = [];
	const seen = new Set<string>();
	const visit = (box: AgentBox, depth: number): void => {
		if (seen.has(box.id)) return;
		seen.add(box.id);
		out.push({box, depth});
		for (const child of all) if (child.parent === box.id) visit(child, depth + 1);
	};
	for (const root of all.filter(b => b.parent === undefined || !state.boxes.has(b.parent))) visit(root, 0);
	return out;
};

const unitsFor = (state: AgentsState, width: number, look: PanelLook): Unit[] =>
	treeOf(state).map(({box, depth}) => ({lines: [renderRow(state, box, depth, width, look)], places: [{id: box.id, x0: 0, x1: width}]}));

const linesOf = (units: Unit[]): number => units.reduce((n, u) => n + u.lines.length, 0);

const windowFrom = (units: Unit[], budget: number, start: number): number => {
	let used = start > 0 ? 1 : 0;
	let end = start;
	while (end < units.length) {
		const more = end + 1 < units.length ? 1 : 0;
		if (used + units[end]!.lines.length + more > budget) break;
		used += units[end]!.lines.length;
		end++;
	}
	return end;
};

const countBoxes = (units: Unit[]): number => units.reduce((n, u) => n + u.places.length, 0);

const drawnOnly = (state: AgentsState): AgentsState => {
	if (![...state.boxes.values()].some(b => b.hidden === true)) return state;
	const boxes = new Map([...state.boxes].filter(([, b]) => b.hidden !== true));
	return {...state, boxes, order: state.order.filter(id => boxes.has(id))};
};

const fitUnits = (full: AgentsState, look: PanelLook): {units: Unit[]; budget: number; fits: boolean} | undefined => {
	const state = drawnOnly(full);
	const width = Math.floor(look.columns) - 1;
	if (state.boxes.size === 0 || rowTier(look.rows) === 'tiny' || !(look.maxRows >= 1) || !(width >= PANEL.minWidth)) return undefined;
	const budget = Math.floor(look.maxRows);
	const units = unitsFor(state, width, look);
	return {units, budget, fits: linesOf(units) <= budget};
};

const maxScrollOf = (units: Unit[], budget: number): number => {
	let max = 0;
	while (max < units.length - 1 && windowFrom(units, budget, max) < units.length) max++;
	return max;
};

const clampScroll = (scroll: number, max: number): number => Math.min(Math.max(0, Math.floor(scroll) || 0), max);

// One agent is one row already.
const canFold = (units: Unit[], width: number): boolean => units.length > 1 && width >= FOLD_COLUMNS;
const FOLD_COLUMNS = 30;
const foldMark = (open: boolean): string => (asciiGlyphs(process.env) ? (open ? 'v' : '>') : open ? '▾' : '▸');

/** The whole list in one row: how many there are, and how many of them work. */
function foldedRow(state: AgentsState, width: number, look: PanelLook): SpanRow {
	const boxes = [...drawnOnly(state).boxes.values()];
	const working = boxes.filter(b => b.status === 'running').length;
	const failed = boxes.filter(b => b.status === 'failed').length;
	const lead = working > 0 ? (look.spinner ?? spinnerFrame(0, {style: 'blink'})) : failed > 0 ? GLYPH.failed : GLYPH.completed;
	const sums = [...(working > 0 ? [`${working} working`] : []), ...(failed > 0 ? [`${failed} failed`] : []), ...(working === 0 && failed === 0 ? ['none works'] : [])].join(' · ');
	const row: SpanRow = [{text: `${lead} `, tone: 'dim'}, {text: `${boxes.length} agents`, bold: true}, {text: truncateCells(` · ${sums} · `, width - 16), tone: 'dim'}, {text: foldMark(false), tone: 'info'}];
	const pad = width - row.reduce((n, s) => n + stringCells(s.text), 0);
	if (pad > 0) row.push({text: ' '.repeat(pad)});
	return look.pressed === PANEL.fold ? row.map(s => ({...s, inverse: true})) : row;
}

// The mark takes the last two cells of the first row.
function withMark(row: SpanRow, width: number, pressed: boolean): SpanRow {
	const out: SpanRow = [];
	let left = width - 2;
	for (const span of row) {
		if (left <= 0) break;
		const text = stringCells(span.text) <= left ? span.text : span.text.trim() === '' ? ' '.repeat(left) : truncateCells(span.text, left);
		left -= stringCells(text);
		out.push({...span, text});
	}
	const last = row.at(-1);
	const like = {...(last?.fade !== undefined && {fade: last.fade}), ...((pressed || (last?.inverse === true && last.text.trim() === '')) && {inverse: true})};
	return [...out, {text: ' '.repeat(Math.max(0, left) + 1), ...like}, {text: foldMark(true), tone: 'info', ...like}];
}

/** Folds or unfolds the list; what was selected in it is not any more. */
export function foldAgents(state: AgentsState, folded: boolean): AgentsState {
	const {folded: _, selected, ...rest} = state;
	return folded ? {...rest, folded: true} : {...rest, ...(selected !== undefined && {selected})};
}

export function revealAgent(state: AgentsState, look: PanelLook): AgentsState {
	const fit = fitUnits(state, look);
	const target = state.open ?? state.selected;
	if (!fit || fit.fits || target === undefined) return state;
	const {units, budget} = fit;
	const u = units.findIndex(unit => unit.places.some(p => p.id === target));
	if (u < 0) return state;
	let scroll = clampScroll(state.scroll, maxScrollOf(units, budget));
	if (u < scroll) scroll = u > 0 && units[u - 1]!.places.length === 0 ? u - 1 : u;
	while (scroll < u && windowFrom(units, budget, scroll) <= u) scroll++;
	return scroll === state.scroll ? state : {...state, scroll};
}

export function layoutPanel(state: AgentsState, look: PanelLook): PanelLayout {
	const fit = fitUnits(state, look);
	if (!fit) return EMPTY;
	const {units, budget, fits} = fit;
	const width = Math.floor(look.columns) - 1;
	const foldable = canFold(units, width);
	if (state.folded === true && foldable) {
		const ids = units.flatMap(u => u.places.map(p => p.id));
		return {...EMPTY, height: 1, rows: [foldedRow(state, width, look)], units: units.map(u => ({places: u.places})), hit: (x, y) => (y === 0 && x >= 0 && x < width ? PANEL.fold : undefined), ...(state.open !== undefined && {ids})};
	}
	const ids = units.flatMap(u => u.places.map(p => p.id));

	let scroll = 0;
	let end = units.length;
	let maxScroll = 0;
	if (!fits) {
		maxScroll = maxScrollOf(units, budget);
		scroll = clampScroll(state.scroll, maxScroll);
		end = windowFrom(units, budget, scroll);
		if (end === scroll) end = scroll + 1;
	}

	const shown = units.slice(scroll, end);
	const rows: SpanRow[] = [];
	const cells: Place[][] = [];
	const above = countBoxes(units.slice(0, scroll));
	const below = countBoxes(units.slice(end));
	const room = budget - (scroll > 0 ? 1 : 0) - (end < units.length ? 1 : 0);
	const indicators = !fits && linesOf(shown) <= room;
	if (indicators && scroll > 0) {
		rows.push([{text: above > 0 ? `↑ ${above} more` : '↑', tone: 'dim'}]);
		cells.push([]);
	}
	for (const u of shown) {
		for (const line of u.lines) {
			rows.push(line);
			cells.push(u.places);
		}
	}
	if (indicators && end < units.length) {
		rows.push([{text: below > 0 ? `↓ ${below} more` : '↓', tone: 'dim'}]);
		cells.push([]);
	}
	const capped = rows.slice(0, budget);
	if (foldable && capped.length > 1) capped[0] = withMark(capped[0]!, width, look.pressed === PANEL.fold);
	return {
		height: capped.length,
		rows: capped,
		ids,
		visibleIds: shown.flatMap(u => u.places.map(p => p.id)),
		scroll,
		maxScroll,
		units: units.map(u => ({places: u.places})),
		hit: (x, y) => {
			if (!Number.isInteger(x) || !Number.isInteger(y) || y < 0 || y >= capped.length) return undefined;
			if (foldable && capped.length > 1 && y === 0 && x >= width - 2 && x < width) return PANEL.fold;
			return cells[y]!.find(p => x >= p.x0 && x < p.x1)?.id;
		},
	};
}

export type PanelMove = 'left' | 'right' | 'up' | 'down';

export function navigate(layout: PanelLayout, from: string, move: PanelMove): string | undefined {
	const at = layout.ids.indexOf(from);
	if (at < 0) return layout.ids[0];
	if (move === 'left') return layout.ids[Math.max(0, at - 1)];
	if (move === 'right') return layout.ids[Math.min(layout.ids.length - 1, at + 1)];
	const unit = layout.units.findIndex(u => u.places.some(p => p.id === from));
	const place = layout.units[unit]!.places.find(p => p.id === from)!;
	const step = move === 'up' ? -1 : 1;
	let next = unit + step;
	while (next >= 0 && next < layout.units.length && layout.units[next]!.places.length === 0) next += step;
	if (next < 0) return undefined;
	if (next >= layout.units.length) return from;
	const center = (place.x0 + place.x1) / 2;
	let best = layout.units[next]!.places[0]!;
	for (const p of layout.units[next]!.places) if (Math.abs((p.x0 + p.x1) / 2 - center) < Math.abs((best.x0 + best.x1) / 2 - center)) best = p;
	return best.id;
}
