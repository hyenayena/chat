import {asciiGlyphs, colorDepth, glyph, paintTone, rowTier, sliceCells, stringCells, truncateCells, wrapRows, type ThemeTone} from '../deps/core.js';
import {isWorking, NO_TEAM, type PlanBrief, type TeamNode, type TeamTree} from '../public.js';
import {sgr} from './sgr.js';
import type {Scrub} from './tool-args.js';

/** The widget over the conversation: the chats at work for this one as a tree, who does what with which model. */

export type TeamView = {
	tree: TeamTree;
	/** When the tree came: the clocks of those at work go on from there. */
	at: number;
	/** The model answers in the chat of the user now. */
	talking: boolean;
	/** What the user folded (true) or unfolded (false), by row; the rest folds by itself. */
	folds: ReadonlyMap<string, boolean>;
	selected?: string;
};

export type TeamLook = {columns: number; rows: number; maxRows: number; scrub: Scrub; now: number; spinner?: string; pressed?: string};

export type TeamRow = {key?: string; text: string};
export type TeamLayout = {height: number; rows: string[]; keys: readonly string[]; hit(x: number, y: number): string | undefined};

export const TEAM_ROOT = 'root';
/** The title over the tree: a click folds it. */
export const TEAM_TITLE = 'title:';
export const TEAM = {minColumns: 40, modelColumns: 60, wideColumns: 78, agentColumns: 96, waitMs: 5 * 60_000, nameCells: 18, modelCells: 15, contextRows: 2, keysRows: 24} as const;
const REST = 'rest:';

export const initialTeam = (): TeamView => ({tree: NO_TEAM, at: 0, talking: false, folds: new Map()});

const EMPTY: TeamLayout = {height: 0, rows: [], keys: [], hit: () => undefined};

const SMALL_WORDS = new Set(['preview', 'latest', 'exp', 'experimental', 'default', 'auto', 'models', 'code', 'cli']);
const capital = (w: string): string => w.charAt(0).toUpperCase() + w.slice(1);

/** "Claude Sonnet", "Gemini Pro"; only the provider when the model is not known. */
export function whoName(provider: string, model: string | undefined): string {
	const by = provider.replace(/\s+(code|cli)$/i, '').trim();
	const words = (model ?? '')
		.toLowerCase()
		.split(/[^a-z0-9.]+/)
		.filter(w => /^[a-z]{3,}$/.test(w) && w !== by.toLowerCase() && !SMALL_WORDS.has(w));
	return [by, ...words.slice(0, 2).map(capital)].join(' ');
}

/** 40s, 12m, 1h 05m: one short word, for a column. */
export function shortTime(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

export const shortCount = (n: number): string => (n < 1000 ? String(Math.round(n)) : n < 1_000_000 ? `${Math.round(n / 1000)}k` : `${(n / 1_000_000).toFixed(1)}M`);

type Tree = {roots: TeamNode[]; of(id: string): TeamNode[]; active(n: TeamNode): boolean; asks(n: TeamNode): boolean};

function treeOf(tree: TeamTree): Tree {
	const ids = new Set(tree.nodes.map(n => n.id));
	const children = new Map<string, TeamNode[]>();
	const roots: TeamNode[] = [];
	for (const n of tree.nodes) {
		if (n.parent === undefined || n.parent === n.id || !ids.has(n.parent)) roots.push(n);
		else children.set(n.parent, [...(children.get(n.parent) ?? []), n]);
	}
	const of = (id: string): TeamNode[] => children.get(id) ?? [];
	const some = (n: TeamNode, is: (x: TeamNode) => boolean, deep = 0): boolean => is(n) || (deep < 12 && of(n.id).some(c => some(c, is, deep + 1)));
	return {roots, of, active: n => some(n, isWorking), asks: n => some(n, x => x.status === 'asks')};
}

const WORDS: Record<TeamNode['status'], string> = {queued: 'queued', working: 'working', waiting: 'working', asks: 'asking', done: 'done', failed: 'failed', stopped: 'stopped'};

const tally = (nodes: readonly TeamNode[]): string =>
	(['done', 'queued', 'failed', 'stopped'] as const).flatMap(s => {
		const n = nodes.filter(x => x.status === s).length;
		return n === 0 ? [] : [`${n} ${WORDS[s]}`];
	}).join(', ');

type Item =
	| {kind: 'root'; key: string; folded: boolean}
	| {kind: 'node'; key: string; node: TeamNode; lines: string; under: string; hidden: number}
	| {kind: 'rest'; key: string; nodes: TeamNode[]; lines: string; open: boolean; top: boolean}
	| {kind: 'text'; lines: string; text: string; label?: string}
	| {kind: 'plan'; lines: string; plan: PlanBrief};

const isEnded = (n: TeamNode): boolean => n.status === 'done' || n.status === 'failed' || n.status === 'stopped';

/** The whole tree is one row: nobody works, or the window shows one of the chats at work. */
export const teamFolded = (view: TeamView): boolean => view.folds.get(TEAM_ROOT) ?? (view.tree.self !== undefined || !view.tree.nodes.some(isWorking));

function itemsOf(view: TeamView, look: TeamLook, width: number, branch: {tee: string; end: string; line: string}): Item[] {
	const {tree} = view;
	const folded = teamFolded(view);
	const out: Item[] = [{kind: 'root', key: TEAM_ROOT, folded}];
	if (folded) return out;
	const t = treeOf(tree);
	const walk = (nodes: readonly TeamNode[], prefix: string, parent: string, only: boolean, deep: number): void => {
		const busy = nodes.filter(n => (only ? t.asks(n) : t.active(n)));
		const rest = only ? [] : nodes.filter(n => !t.active(n));
		const restKey = `${REST}${parent}`;
		const place = (n: TeamNode, last: boolean, before: string): void => {
			const kids = t.of(n.id);
			const closed = kids.length > 0 && view.folds.get(n.id) === true;
			const under = `${before}${last ? '  ' : `${branch.line} `}`;
			const shut = closed && !only;
			out.push({kind: 'node', key: n.id, node: n, lines: `${before}${last ? branch.end : branch.tee} `, under, hidden: shut ? kids.length : 0});
			if (view.selected === n.id && n.context) {
				const indent = `${under}${kids.length > 0 ? branch.line : ' '} `;
				const room = Math.max(10, width - stringCells(indent) - 10);
				const rows = wrapRows(look.scrub(n.context), room);
				rows.slice(0, TEAM.contextRows).forEach((r, i) => {
					const cut = i === TEAM.contextRows - 1 && rows.length > TEAM.contextRows;
					out.push({kind: 'text', lines: indent, text: cut ? truncateCells(`${r}…`, room) : r, ...(i === 0 && {label: 'context: '})});
				});
			}
			if (view.selected === n.id && n.plan) out.push({kind: 'plan', lines: `${under}${kids.length > 0 ? branch.line : ' '} `, plan: n.plan});
			// Who asks stays in sight in a folded branch too.
			if (kids.length > 0 && deep < 12) walk(kids, under, n.id, shut || only, deep + 1);
		};
		busy.forEach((n, i) => place(n, i === busy.length - 1 && rest.length === 0, prefix));
		if (rest.length === 0) return;
		const open = view.folds.get(restKey) === false;
		out.push({kind: 'rest', key: restKey, nodes: rest, lines: `${prefix}${branch.end} `, open, top: parent === TEAM_ROOT});
		if (open) rest.forEach((n, i) => place(n, i === rest.length - 1, `${prefix}  `));
	};
	walk(t.roots, '', TEAM_ROOT, false, 0);
	return out;
}

const keyOf = (i: Item): string | undefined => (i.kind === 'text' || i.kind === 'plan' ? undefined : i.key);

// What stays when rows are short: who asks, then who works, then what is folded.
const weight = (i: Item): number => (i.kind === 'root' ? 9 : i.kind === 'text' || i.kind === 'plan' ? 0 : i.kind === 'rest' ? 1 : i.node.status === 'asks' ? 8 : isWorking(i.node) ? 6 - Math.min(3, i.lines.length / 2) : 0.5);

/** The items that fit: the most important ones, or those around the selected one. */
function fitItems(items: Item[], room: number, selected: string | undefined): {items: Item[]; left: number} {
	if (items.length <= room) return {items, left: 0};
	const most = Math.max(1, room - 1);
	const at = selected === undefined ? -1 : items.findIndex(i => keyOf(i) === selected);
	if (at >= 0) {
		const from = Math.min(Math.max(0, at - Math.floor(most / 2)), items.length - most);
		return {items: items.slice(from, from + most), left: items.length - most};
	}
	const keep = new Set(
		items.map((i, n) => ({n, w: weight(i)})).sort((a, b) => b.w - a.w || a.n - b.n).slice(0, most).map(x => x.n),
	);
	return {items: items.filter((_, n) => keep.has(n)), left: items.length - most};
}

export type Cell = {text: string; tone?: ThemeTone; bold?: boolean; strike?: boolean};

export const padEnd = (text: string, cells: number): string => {
	const cut = truncateCells(text, cells);
	return `${cut}${' '.repeat(Math.max(0, cells - stringCells(cut)))}`;
};
export const padStart = (text: string, cells: number): string => `${' '.repeat(Math.max(0, cells - stringCells(text)))}${text}`;
export const cellsOf = (cells: readonly Cell[]): number => cells.reduce((n, c) => n + stringCells(c.text), 0);

export function paintCells(cells: readonly Cell[], width: number, selected = false, pressed = false): string {
	const sg = sgr();
	let left = width;
	const shown = cells.flatMap((c): Cell[] => {
		const text = stringCells(c.text) <= left ? c.text : sliceCells(c.text, 0, left);
		left -= stringCells(text);
		return text === '' ? [] : [{...c, text}];
	});
	if (selected && left > 0) shown.push({text: ' '.repeat(left)});
	const under = `${selected ? sg.surface : ''}${pressed ? '\u001b[7m' : ''}`;
	// Every piece ends with a reset, so each begins with what lies under the row.
	return shown.map(c => {
		const strike = c.strike === true && colorDepth() !== 'none' ? '\u001b[9m' : '';
		const text = `${c.bold ? sg.bold : ''}${strike}${c.text}`;
		const inner = c.tone === undefined ? text : paintTone(text, c.tone);
		return under === '' && !c.bold && strike === '' ? inner : `${under}${inner}\u001b[0m`;
	}).join('');
}

/** The boxes of a plan's steps. */
export const planMarks = (ascii: boolean): {done: string; active: string; open: string} => (ascii ? {done: 'x', active: '>', open: '-'} : {done: '✔', active: '◼', open: '◻'});

const GLYPHS: Record<TeamNode['status'], {name: 'bullet' | 'check' | 'cross' | 'todo' | undefined; char?: string; tone: ThemeTone}> = {
	working: {name: 'bullet', tone: 'running'},
	waiting: {name: 'bullet', tone: 'running'},
	asks: {name: undefined, char: '?', tone: 'warn'},
	done: {name: 'check', tone: 'ok'},
	failed: {name: 'cross', tone: 'error'},
	stopped: {name: undefined, char: '-', tone: 'muted'},
	queued: {name: 'todo', tone: 'muted'},
};

/** The rows for a width and a height; both trees of the chat call it, and `now` changes no height. */
export function layoutTeam(view: TeamView, look: TeamLook): TeamLayout {
	const width = Math.floor(look.columns) - 1;
	const {tree} = view;
	if (tree.nodes.length === 0 || rowTier(look.rows) === 'tiny' || !(look.maxRows >= 1) || width < TEAM.minColumns) return EMPTY;
	const ascii = asciiGlyphs(process.env);
	const branch = ascii ? {tee: '+', end: '`', line: '|'} : {tee: '├', end: '└', line: '│'};
	const arrow = (open: boolean): string => (ascii ? (open ? 'v' : '>') : open ? '▾' : '▸');
	const rule = glyph('hRule', {ascii});
	const {nodes} = tree;
	const since = Math.max(0, look.now - view.at);
	const time = (n: TeamNode): number => n.ms + (isWorking(n) ? since : 0);
	// Said only once it is long: whoever asks must not be forgotten.
	const waited = (n: TeamNode): string => (n.waits !== undefined && n.waits + since >= TEAM.waitMs ? ` ${shortTime(n.waits + since)}` : '');
	const working = nodes.filter(n => n.status === 'working' || n.status === 'waiting').length;
	const asking = nodes.filter(n => n.status === 'asks').length;
	const longest = Math.max(...nodes.map(time));
	const tokens = nodes.reduce((sum, n) => sum + n.tokens, 0);

	const max = Math.floor(look.maxRows);
	const all = itemsOf(view, look, width, branch);
	const keys = all.flatMap(i => keyOf(i) ?? []);
	const folded = teamFolded(view);
	const out: {text: string; key?: string}[] = [];
	const push = (cells: Cell[], key?: string): void => void out.push({text: paintCells(cells, width, key !== undefined && key === view.selected, key !== undefined && key === look.pressed), ...(key !== undefined && {key})});

	const showModel = width >= TEAM.modelColumns;
	const wide = width >= TEAM.wideColumns;
	// Room for what the agents took as well, when any took something.
	const agentCells = width >= TEAM.agentColumns && nodes.some(n => n.agentTokens) ? 11 : 5;
	const right = (agents: number, ms: number | undefined, spent: number, byAgents = 0): Cell[] => [
		...(wide ? [{text: ` ${padEnd(agents > 0 ? `${glyph('toolAgent', {ascii})} ${agents}${agentCells > 5 && byAgents > 0 ? ` ${shortCount(byAgents)}` : ''}` : '', agentCells)}`, tone: 'accent' as const}] : []),
		{text: padStart(ms === undefined ? '' : shortTime(ms), 7), tone: 'muted'},
		...(wide ? [{text: padStart(spent > 0 ? shortCount(spent) : '', 7), tone: 'frame' as const}] : []),
	];
	const planned = wide && nodes.some(n => n.plan);
	const line = (lead: Cell[], name: Cell, who: string, what: Cell, tail: Cell[], plan?: PlanBrief): Cell[] => {
		const used = cellsOf(lead);
		const head: Cell[] = [...lead, {...name, text: padEnd(name.text, Math.max(6, TEAM.nameCells + 3 - used))}, {text: ' '}, ...(showModel ? [{text: `${padEnd(who, TEAM.modelCells)} `, tone: 'muted' as const}] : []), ...(planned ? [{text: padEnd(plan ? `${plan.done}/${plan.total}` : '', 6), tone: 'accent' as const}] : [])];
		const room = Math.max(0, width - cellsOf(head) - cellsOf(tail));
		return [...head, {...what, text: padEnd(what.text, room)}, ...tail];
	};

	const itemCells = (i: Item): Cell[] => {
		if (i.kind === 'text') return [{text: ` ${i.lines}`, tone: 'frame'}, {text: i.label ?? '         ', tone: 'accent'}, {text: i.text, tone: 'muted'}];
		if (i.kind === 'plan') {
			const {done, now, next} = i.plan;
			const marks = planMarks(ascii);
			return [
				{text: ` ${i.lines}`, tone: 'frame'},
				...(done > 0 ? [{text: `${marks.done} `, tone: 'ok' as const}, {text: `${done} done   `, tone: 'muted' as const}] : []),
				...(now ? [{text: `${marks.active} `, tone: 'running' as const}, {text: `${look.scrub(now)}   `}] : []),
				...(next ? [{text: `${marks.open} ${look.scrub(next)}`, tone: 'muted' as const}] : []),
			];
		}
		if (i.kind === 'root') {
			const parts = nodes.filter(n => n.parent === undefined).length;
			return line(
				[{text: ascii ? ' * ' : ' ◆ ', tone: 'accent'}],
				{text: 'Advisor', bold: true, ...(view.selected === i.key && {tone: 'focus'})},
				tree.lead ? whoName(tree.lead.provider, tree.lead.model) : '',
				{text: view.talking ? 'answers you' : `gave ${parts} ${parts === 1 ? 'part' : 'parts'} · free, just ask`, tone: 'muted'},
				right(0, undefined, 0),
			);
		}
		if (i.kind === 'rest') {
			const n = i.nodes.length;
			const text = i.top ? `${n} ${n === 1 ? 'branch does' : 'branches do'} not work: ${tally(i.nodes)}` : tally(i.nodes);
			return [{text: ` ${i.lines}`, tone: 'frame'}, {text: `${arrow(i.open)} `, tone: 'accent'}, {text, tone: i.nodes.some(x => x.status === 'failed') ? 'error' : 'muted'}];
		}
		const {node} = i;
		const g = GLYPHS[node.status];
		const mark = isWorking(node) && node.status !== 'asks' && look.spinner !== undefined ? look.spinner : g.name === undefined ? g.char! : glyph(g.name, {ascii});
		const quiet = !isWorking(node);
		const doing = look.scrub(node.doing ?? '').replace(/\s+/g, ' ');
		const title = look.scrub(node.title).replace(/\s+/g, ' ');
		const named = node.role !== undefined;
		const about =
			node.status === 'asks' ? `asks${waited(node) && ` for${waited(node)}`}: ${doing || title}`
			: node.status === 'queued' ? `${named ? `${title} · ` : ''}waits for its turn${waited(node)}`
			: node.status === 'waiting' ? `${named ? `${title} · ` : ''}waits for its people`
			: node.plan?.now && !quiet ? [look.scrub(node.plan.now), doing].filter(Boolean).join(' · ')
			: named ? [title, doing].filter(Boolean).join(' · ') : doing || (quiet ? WORDS[node.status] : 'starting');
		return line(
			[{text: ` ${i.lines}`, tone: 'frame'}, {text: `${mark} `, tone: g.tone}],
			{text: `${capital(look.scrub(node.role ?? node.title))}${node.id === tree.self ? ' (here)' : ''}${i.hidden > 0 ? ` ${arrow(false)}${i.hidden}` : ''}`, bold: true, ...(view.selected === i.key ? {tone: 'focus' as const} : quiet && {tone: 'muted' as const})},
			whoName(node.provider, node.model),
			{text: about, ...(node.status === 'asks' ? {tone: 'warn' as const} : quiet && {tone: 'muted' as const})},
			right(node.agents, node.status === 'queued' ? undefined : time(node), node.tokens, node.agentTokens),
			node.plan,
		);
	};

	if (folded) {
		const done = working + asking === 0;
		const state = done ? tally(nodes) : [`${working} working`, ...(asking > 0 ? [`${asking} asking`] : [])].join(' · ');
		const failed = nodes.some(n => n.status === 'failed');
		push([
			done ? {text: ` ${glyph(failed ? 'cross' : 'check', {ascii})} `, tone: failed ? 'error' : 'ok'} : {text: ` ${asking > 0 ? '?' : (look.spinner ?? glyph('bullet', {ascii}))} `, tone: asking > 0 ? 'warn' : 'running'},
			{text: 'Team', bold: true, ...(view.selected === TEAM_ROOT && {tone: 'focus'})},
			{text: ` · ${state}${longest >= 1000 ? ` · ${shortTime(longest)}` : ''}${tokens > 0 ? ` · ${shortCount(tokens)}` : ''} · `, tone: 'muted'},
			{text: `${arrow(false)} show the tree`, tone: 'accent'},
		], TEAM_ROOT);
		if (max >= 2) push([{text: rule.repeat(width), tone: 'frame'}]);
	} else {
		const shut = all.reduce((n, i) => n + (i.kind === 'rest' && !i.open ? i.nodes.length : i.kind === 'node' ? i.hidden : 0), 0);
		const sums = [`${working} working`, ...(asking > 0 ? [`${asking} asking`] : []), ...(shut > 0 ? [`${shut} folded`] : []), shortTime(longest), ...(tokens > 0 ? [shortCount(tokens)] : [])];
		while (sums.length > 1 && stringCells(sums.join(' · ')) > width - 12) sums.pop();
		const sum = sums.join(' · ');
		const withFrame = max >= 4;
		const hints = view.selected !== undefined && look.rows >= TEAM.keysRows && max >= 5;
		const room = max - (withFrame ? 2 : 0) - (hints ? 1 : 0);
		const fit = fitItems(all, Math.max(1, room), view.selected);
		if (withFrame) push([{text: `${arrow(true)} `, tone: 'accent'}, {text: 'Team', bold: true}, {text: ` ${rule.repeat(Math.max(1, width - 8 - stringCells(sum)))} `, tone: 'frame'}, {text: sum, tone: 'muted'}], TEAM_TITLE);
		for (const i of fit.items) push(itemCells(i), keyOf(i));
		if (fit.left > 0 && fit.items.length < room) push([{text: `   ${arrow(false)} ${fit.left} more`, tone: 'muted'}]);
		if (hints) {
			const chosen = nodes.find(n => n.id === view.selected);
			push([{text: ` ${ascii ? 'up/down' : '↑↓'} select   Enter open its chat   ${ascii ? 'left/right' : '← →'} fold   ${chosen && isEnded(chosen) ? 'x accept and close   ' : ''}Esc back`, tone: 'muted'}]);
		}
		if (withFrame) push([{text: rule.repeat(width), tone: 'frame'}]);
	}
	const rows = out.slice(0, max);
	return {
		height: rows.length,
		rows: rows.map(r => r.text),
		keys,
		hit: (x, y) => (Number.isInteger(y) && x >= 0 && x < width ? rows[y]?.key : undefined),
	};
}

export const isEndedKey = (view: TeamView, key: string): TeamNode | undefined => view.tree.nodes.find(n => n.id === key && isEnded(n));

/** Folds or unfolds a row; the same view when it cannot. */
export function foldTeam(view: TeamView, key: string, fold: boolean | 'toggle'): TeamView {
	const isRest = key.startsWith(REST);
	const can = key === TEAM_ROOT || isRest || view.tree.nodes.some(n => n.parent === key);
	if (!can) return view;
	const now = key === TEAM_ROOT ? teamFolded(view) : isRest ? view.folds.get(key) !== false : view.folds.get(key) === true;
	const next = fold === 'toggle' ? !now : fold;
	return next === now ? view : {...view, folds: new Map(view.folds).set(key, next)};
}

/** The row a fold key goes to when there is nothing to fold: the one that gave the work. */
export const teamParent = (view: TeamView, key: string): string => {
	if (key.startsWith(REST)) return key.slice(REST.length);
	const parent = view.tree.nodes.find(n => n.id === key)?.parent;
	return parent !== undefined && view.tree.nodes.some(n => n.id === parent) ? parent : TEAM_ROOT;
};

/** A new tree: what is gone is no longer selected or folded. */
export function teamArrived(view: TeamView, tree: TeamTree, at: number): TeamView {
	const known = (key: string): boolean => {
		const id = key.startsWith(REST) ? key.slice(REST.length) : key;
		return id === TEAM_ROOT || tree.nodes.some(n => n.id === id);
	};
	const {selected, ...rest} = view;
	// A new team begins unfolded, whatever the last one was.
	const folds = tree.nodes.length === 0 ? new Map<string, boolean>() : new Map([...view.folds].filter(([k]) => known(k)));
	return {...rest, tree, at, folds, ...(selected !== undefined && tree.nodes.length > 0 && known(selected) && {selected})};
}
