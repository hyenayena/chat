import {sanitizeText} from '../deps/core.js';

export type PlanStatus = 'pending' | 'in_progress' | 'completed';
/** `ms`: how long it was worked on, told by the host. `at`: since when it is worked on now, by the clock of who holds it; never sent. */
export type PlanItem = {id?: string; content: string; activeForm?: string; status: PlanStatus; ms?: number; at?: number};

export const MAX_PLAN_ITEMS = 50;
export const MAX_PLAN_TEXT = 200;
export const MAX_PLAN_ID = 32;
export const PLAN_STATUSES: readonly PlanStatus[] = ['pending', 'in_progress', 'completed'];

export const PLAN_TOOLS: ReadonlySet<string> = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);

export function clipText(value: unknown): string {
	return typeof value === 'string' ? sanitizeText(value.replace(/\s+/g, ' '), MAX_PLAN_TEXT) : '';
}

export function clipId(value: unknown): string {
	const s = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
	return /^[\w.-]{1,32}$/.test(s) ? s : '';
}

export function statusOf(value: unknown): PlanStatus {
	return value === 'in_progress' || value === 'completed' ? value : 'pending';
}

export function parseTodos(input: unknown): PlanItem[] {
	const list = (input as {todos?: unknown} | null)?.todos;
	if (!Array.isArray(list)) return [];
	const out: PlanItem[] = [];
	for (const raw of list.slice(0, MAX_PLAN_ITEMS)) {
		const t = raw as {content?: unknown; status?: unknown; activeForm?: unknown} | null;
		const content = clipText(t?.content);
		if (content === '') continue;
		const activeForm = clipText(t?.activeForm);
		out.push({content, status: statusOf(t?.status), ...(activeForm !== '' && {activeForm})});
	}
	return out;
}

export type PlanNote =
	| {kind: 'new'; steps: number}
	| {kind: 'added'; steps: number}
	| {kind: 'done'; text: string}
	| {kind: 'more-done'; count: number}
	| {kind: 'finished'; done: number; total: number; ms?: number};

const MAX_DONE_NOTES = 3;

const keyOf = (i: PlanItem): string => i.id ?? i.content;
export const allDone = (items: readonly PlanItem[]): boolean => items.length > 0 && items.every(i => i.status === 'completed');

export const stepTime = (i: PlanItem, now: number): number => (i.ms ?? 0) + (i.at === undefined ? 0 : Math.max(0, now - i.at));
export const planTime = (items: readonly PlanItem[], now: number): number => items.reduce((sum, i) => sum + stepTime(i, now), 0);

/** The steps of `next` with the times of the same steps before; a time that `next` has itself is kept. */
export function timePlan(prev: readonly PlanItem[], next: readonly PlanItem[], now: number): PlanItem[] {
	const before = new Map(allDone(prev) && !allDone(next) ? [] : prev.map(i => [keyOf(i), i]));
	return next.map(({at: _, ms: told, ...i}) => {
		const old = before.get(keyOf(i));
		const ms = told ?? (old && (old.ms !== undefined || old.at !== undefined) ? stepTime(old, now) : undefined);
		return {...i, ...(ms !== undefined && {ms}), ...(i.status === 'in_progress' && {at: now})};
	});
}

/** The clocks stand: the turn ended, or the steps go to a window, which has a clock of its own. */
export const pausePlan = (items: readonly PlanItem[], now: number): PlanItem[] => items.map(({at, ...i}) => (at === undefined ? i : {...i, ms: stepTime({...i, at}, now)}));

/** The clocks of the steps at work go on; the same list when they run already. */
export const resumePlan = (items: PlanItem[], now: number): PlanItem[] =>
	items.some(i => i.status === 'in_progress' && i.at === undefined) ? items.map(i => (i.status === 'in_progress' ? {...i, at: i.at ?? now} : i)) : items;

/** A plan in short, for the widget of the team. */
export type PlanBrief = {done: number; total: number; now?: string; next?: string};

export function briefOf(items: readonly PlanItem[], scrub: (s: string) => string): PlanBrief | undefined {
	if (items.length === 0) return undefined;
	const active = items.find(i => i.status === 'in_progress');
	const next = items.find(i => i.status === 'pending');
	return {
		done: items.filter(i => i.status === 'completed').length,
		total: items.length,
		...(active && {now: scrub(active.activeForm ?? active.content).slice(0, MAX_PLAN_TEXT)}),
		...(next && {next: scrub(next.content).slice(0, MAX_PLAN_TEXT)}),
	};
}

export function planChanges(prev: readonly PlanItem[], next: readonly PlanItem[]): PlanNote[] {
	if (next.length === 0) return [];
	const before = new Map(prev.map(i => [keyOf(i), i]));
	const fresh = prev.length === 0 || allDone(prev) || !next.some(i => before.has(keyOf(i)));
	if (fresh) {
		if (allDone(next)) return [];
		return [{kind: 'new', steps: next.length}];
	}
	const notes: PlanNote[] = [];
	const added = next.filter(i => !before.has(keyOf(i))).length;
	if (added > 0) notes.push({kind: 'added', steps: added});
	const finished = next.filter(i => i.status === 'completed' && before.get(keyOf(i)) !== undefined && before.get(keyOf(i))!.status !== 'completed');
	for (const i of finished.slice(0, MAX_DONE_NOTES)) notes.push({kind: 'done', text: i.content});
	if (finished.length > MAX_DONE_NOTES) notes.push({kind: 'more-done', count: finished.length - MAX_DONE_NOTES});
	if (allDone(next)) {
		const ms = planTime(next, 0);
		notes.push({kind: 'finished', done: next.length, total: next.length, ...(ms >= 1000 && {ms})});
	}
	return notes;
}
