import type {ChatMode, ContextInfo} from '../public.js';
import {SGR_ATTR, colorDepth, formatElapsed, glyph, paintTone, sanitizeText, segmentBar, stringCells, truncateCells, type BarSegment, type ColorDepth, type ThemeTone} from '../kit.js';
import {formatLiveElapsed} from './tool-kind.js';
import {formatTokens} from './turn-summary.js';
import {QUIET_NOTICE_S, modeBadge, routeBarText, statusLineText, tasksBarText} from './present.js';
import type {Phase, StatusLine} from './transcript.js';
import {STARTING_STATUS} from '../chat-start.js';

export const CONTEXT_WARN = 0.6;
export const CONTEXT_HIGH = 0.85;
export const METER_CELLS = 6;
const NAME_CELLS = 40;

type Scrub = (s: string) => string;
type Tasks = Parameters<typeof tasksBarText>[0];

export type StatusInput = {
	phase: Phase;
	status: StatusLine;
	mode?: ChatMode;
	awaiting: boolean;
	starting?: boolean;
	elapsedMs: number;
	quietMs: number;
	verb: string;
	model?: string;
	route?: string;
	context?: ContextInfo;
	contextShown?: {fraction: number; toneAt: number};
	account?: string;
	pin?: string;
	limit?: string;
	tasks?: Tasks;
	panelShown?: boolean;
	project?: string;
	branch?: string;
	scrub: Scrub;
};

// `activity`: only a running activity (the row above the input); `info`: the rest, led by `idle` when nothing runs (the bar under it); `all`: both.
export type StatusPart = 'all' | 'activity' | 'info';
export type StatusOptions = {frame: string; ascii?: boolean; depth?: ColorDepth; glint?: number; part?: StatusPart};

// The model is at work (a turn runs or waits for approval); the session starting is not.
export const isActive = (input: Pick<StatusInput, 'phase' | 'status' | 'awaiting'>): boolean => input.phase !== 'idle' || input.status !== null || input.awaiting;

export const SHIMMER_WIDTH = 3;
export const SHIMMER_PAUSE = 12;
export const SHIMMER_STEP_MS = 80;

// A bold band in the default foreground runs over the text and rests between passes; `at` is a step counter.
export function shimmer(text: string, tone: ThemeTone, at: number | undefined, depth: ColorDepth): string {
	const chars = Array.from(text);
	if (at === undefined || depth === 'none' || chars.length === 0) return paintTone(text, tone, depth);
	const cycle = chars.length + SHIMMER_WIDTH + SHIMMER_PAUSE;
	const end = ((Math.trunc(at) % cycle) + cycle) % cycle;
	const from = Math.max(0, Math.min(chars.length, end - SHIMMER_WIDTH));
	const to = Math.max(0, Math.min(chars.length, end));
	const band = chars.slice(from, to).join('');
	return paintTone(chars.slice(0, from).join(''), tone, depth) + (band === '' ? '' : `${SGR_ATTR.bold}${band}${SGR_ATTR.reset}`) + paintTone(chars.slice(to).join(''), tone, depth);
}

const clean = (text: string, scrub: Scrub): string => truncateCells(sanitizeText(scrub(text), 200).replace(/\s+/g, ' '), NAME_CELLS);

export function shortModel(id: string, scrub: Scrub = s => s): string {
	const name = clean(id, scrub)
		.replace(/^claude-/, '')
		.replace(/-\d{8}(?=(\[[^\]]*\])?$)/, '');
	return name;
}

export function contextTone(fraction: number): ThemeTone {
	if (fraction >= CONTEXT_HIGH) return 'error';
	if (fraction >= CONTEXT_WARN) return 'warn';
	return 'muted';
}

export function contextSegment(context: ContextInfo | undefined, o: StatusOptions, shown?: {fraction: number; toneAt: number}): BarSegment | undefined {
	if (!context || context.limit === undefined || context.limit <= 0) return undefined;
	const depth = o.depth ?? colorDepth();
	const fraction = shown?.fraction ?? context.used / context.limit;
	if (context.used / context.limit < CONTEXT_WARN && fraction < CONTEXT_WARN) return undefined;
	const tone = contextTone(shown?.toneAt ?? fraction);
	const pct = `${Math.min(100, Math.round(fraction * 100))}%`;
	return {forms: [`${paintTone('ctx', 'muted', depth)} ${paintTone(pct, tone, depth)}`]};
}

export function activitySegment(input: StatusInput, o: StatusOptions): BarSegment {
	const depth = o.depth ?? colorDepth();
	const paint = (text: string, tone: ThemeTone): string => paintTone(text, tone, depth);
	const keep = true;
	if (input.phase === 'interrupting') return {forms: [paint('Interrupting…', 'warn')], keep};
	if (input.awaiting) return {forms: [paint('awaiting approval', 'warn')], keep};
	if (input.starting) return {forms: [shimmer(`${o.frame} ${STARTING_STATUS}`, 'running', o.glint, depth)], keep};
	if (input.phase === 'idle' && input.status === null) return {forms: [paint('idle', 'muted')], keep};
	const status = input.status;
	const what = !status || status.kind === 'thinking' ? `${input.verb}…` : statusLineText(status) || 'Working…';
	const elapsed = formatLiveElapsed(input.elapsedMs);
	const head = shimmer(`${o.frame} ${what} ${elapsed}`, 'running', o.glint, depth);
	const quiet = input.quietMs >= QUIET_NOTICE_S * 1000 ? paint(`no response ${formatElapsed(input.quietMs)}`, 'warn') : undefined;
	const forms = [
		quiet === undefined ? head : `${head} ${paint('·', 'muted')} ${quiet}`,
		head,
		paint(`${o.frame} ${elapsed}`, 'running'),
	];
	return {forms: forms.filter((f, i) => forms.indexOf(f) === i), keep};
}

const MODE_TONE: Record<ChatMode, ThemeTone> = {default: 'muted', acceptEdits: 'code.keyword', plan: 'accent', auto: 'running'};

function modeSegment(input: StatusInput, depth: ColorDepth): BarSegment | undefined {
	const badge = input.mode === undefined ? '' : modeBadge(input.mode);
	return badge === '' ? undefined : {forms: [paintTone(badge, MODE_TONE[input.mode!], depth)], keep: true};
}

function modelSegment(input: StatusInput): BarSegment | undefined {
	const name = input.model ? shortModel(input.model, input.scrub) : '';
	const route = input.route ? clean(input.route, input.scrub).replace(/^tier: (.+) \(pinned\)$/, '$1, pinned').replace(/\b(task|chat): /g, '$1 ') : '';
	if (name === '' && route === '') return undefined;
	if (name === '') return {forms: [`(${route})`]};
	return {forms: route === '' ? [name] : [`${name} (${route})`, name]};
}

function accountSegment(input: StatusInput, depth: ColorDepth): BarSegment | undefined {
	const account = input.account === undefined ? undefined : clean(input.account, input.scrub);
	const pin = input.pin === undefined ? undefined : clean(input.pin, input.scrub);
	let name: string;
	if (pin !== undefined && pin !== account) name = account ? `${account} -> *${pin}` : `*${pin}`;
	else if (account && pin !== undefined) name = `*${account}`;
	else name = '';
	const limit = input.limit ? clean(input.limit, input.scrub) : '';
	if (name === '') return limit === '' ? undefined : {forms: [paintTone(limit, 'warn', depth)]};
	if (limit === '') return {forms: [name]};
	return {forms: [`${name} ${paintTone('·', 'muted', depth)} ${paintTone(limit, 'warn', depth)}`, name]};
}

function agentsSegment(input: StatusInput, o: StatusOptions): BarSegment | undefined {
	const tasks = input.tasks ?? [];
	const mark = glyph('toolAgent', {ascii: o.ascii === true});
	if (input.panelShown === true) {
		const background = tasks.filter(t => t.status === 'running' && t.background).length;
		return background > 0 ? {forms: [`${background} in background`, `${mark} ${background}`]} : undefined;
	}
	const full = tasksBarText(tasks);
	if (full === '') return undefined;
	const running = tasks.filter(t => t.status === 'running');
	const agents = running.filter(t => t.taskType === 'local_agent').length;
	const count = agents > 0 ? agents : running.filter(t => t.background).length;
	return {forms: [full, `${mark} ${count}`]};
}

function projectSegment(input: StatusInput): BarSegment | undefined {
	const project = input.project ? clean(input.project, input.scrub) : '';
	if (project === '') return undefined;
	return {forms: [project]};
}

// The row above the input: `⣾ <phrase> (<time> · ↓ <tokens> tokens)`, the parenthesis muted; it shortens from the right.
function activityRow(input: StatusInput, width: number, o: StatusOptions & {depth: ColorDepth}): string {
	const {depth} = o;
	if (input.phase === 'interrupting' || input.awaiting) return segmentBar([activitySegment(input, o)], width, {depth, ascii: o.ascii === true});
	const status = input.status;
	const what = !status || status.kind === 'thinking' ? `${input.verb}…` : statusLineText(status) || 'Working…';
	const tokens = status?.kind === 'thinking' ? status.tokens : status?.kind === 'tool-input' && status.chars > 0 ? status.chars / 4 : undefined;
	const quiet = input.quietMs >= QUIET_NOTICE_S * 1000 ? `no response ${formatElapsed(input.quietMs)}` : undefined;
	const head = `${o.frame} ${what}`;
	const details = [formatLiveElapsed(input.elapsedMs), tokens !== undefined && tokens > 0 ? `↓ ${formatTokens(tokens)} tokens` : undefined, quiet].filter((p): p is string => p !== undefined);
	for (let n = details.length; n > 0; n--) {
		const shown = details.slice(0, n);
		if (stringCells(head) + 3 + stringCells(shown.join(' · ')) > width) continue;
		const inner = shown.map(p => paintTone(p, p === quiet ? 'warn' : 'muted', depth)).join(paintTone(' · ', 'muted', depth));
		return `${shimmer(head, 'running', o.glint, depth)} ${paintTone('(', 'muted', depth)}${inner}${paintTone(')', 'muted', depth)}`;
	}
	return shimmer(truncateCells(head, Math.max(1, width)), 'running', o.glint, depth);
}

export function chatStatusRow(input: StatusInput, width: number, o: StatusOptions): string {
	const depth = o.depth ?? colorDepth();
	const opts = {...o, depth};
	const part = o.part ?? 'all';
	if (part === 'activity') return isActive(input) ? activityRow(input, width, opts) : '';
	const segments = [
		...(part === 'all' || !isActive(input) ? [activitySegment(input, opts)] : []),
		modeSegment(input, depth),
		modelSegment(input),
		contextSegment(input.context, opts, input.contextShown),
		accountSegment(input, depth),
		agentsSegment(input, opts),
		projectSegment(input),
	].filter((s): s is BarSegment => s !== undefined);
	return segmentBar(segments, width, {depth, ascii: o.ascii === true});
}
