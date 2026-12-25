import {BLOCK_DISPLAY_CAP, clampChars, limitNoticeText, readFollowUp, systemClock} from '../public.js';
import type {AuditEntry, ChatMode, FollowUp} from '../public.js';
import {SGR_ATTR, formatElapsed, glyph, paintTone, sliceCells, sliceStyledCells, stringCells, styledCells, truncateCells, wrapRows} from '../kit.js';
import {sgr} from './sgr.js';
import type {PrintAction, PrintOptions} from '../../../../src/api.js';
import type {RouteInfo} from '../public.js';
import type {PlanNote} from '../public.js';
import {CODE_BLOCK_ROWS, openFenceLine, renderMarkdownRows} from './markdown.js';
import {formatToolCard, formatToolGroup, resultLines} from './tool-card.js';
import type {Scrub} from './tool-args.js';
import {LIVE, ROUTE_TOOL_NAME, type Out, type Phase, type StatusLine} from './transcript.js';
import type {Tier} from '../public.js';
import {DIRECTION_LIMITS, NO_ANSWER_TEXT, PROFILE_TONES, nounOf, type ChatProfile, type ProfileTone} from '../public.js';
import {turnSummaryRow} from './turn-summary.js';

export {CODE_BLOCK_ROWS};
export type {Scrub} from './tool-args.js';
export {toolArgs, toolHeader, toolOneLiner, styledToolHeader} from './tool-args.js';

export {sgr, type Sgr} from './sgr.js';

const paint = (style: string, text: string): string =>
	style === ''
		? text
		: text
				.split('\n')
				.map(line => `${style}${line}${SGR_ATTR.reset}`)
				.join('\n');

export function formatUserLine(text: string, scrub: Scrub): string {
	const sg = sgr();
	const lines = scrub(text).split('\n').map((line, i) => ` ${i === 0 ? '>' : ' '} ${line} `);
	return paint(sg.surface, lines.join('\n'));
}

const FOLLOW_UP_LINES = 12;

/** A subchat's report or a watch's event: a card of its own, set apart from the user's words. */
export function formatFollowUpCard(f: FollowUp, scrub: Scrub): string {
	const sg = sgr();
	const lines = scrub(clampChars(f.text, BLOCK_DISPLAY_CAP)).trim().split('\n').filter(l => l.trim() !== '');
	const shown = lines.slice(0, FOLLOW_UP_LINES);
	const more = lines.length - shown.length;
	const from = f.from.charAt(0).toUpperCase() + f.from.slice(1);
	const head = `${glyph('bullet')} ${paint(sg.bold, scrub(from))}${paint(sg.muted, ` ${scrub(f.status)}: `)}${scrub(f.title)}`;
	return [head, ...[...shown.map(l => `  ${l}`), ...(more > 0 ? [`  … +${more} line${more === 1 ? '' : 's'}`] : [])].map(l => paint(sg.muted, l))].join('\n');
}

/** A message sent into the chat, by whoever sent it. */
export function formatSentLine(text: string, scrub: Scrub): string {
	const f = readFollowUp(text);
	return f ? formatFollowUpCard(f, scrub) : formatUserLine(text, scrub);
}

// The text stays a parameter for callers that show the whole thought (the transcript viewer lists it itself).
export function formatThinking(_text: string, _scrub: Scrub, durationMs?: number): string {
	const took = durationMs !== undefined ? ` · ${formatElapsed(durationMs)}` : '';
	return paint(sgr().muted, `✻ thinking${took} (ctrl+o)`);
}

const THINKING_LINES = 6;

// The thought itself, cut to a few lines: the subagent view has no transcript viewer to open.
export function formatThinkingText(text: string, scrub: Scrub): string {
	const sg = sgr();
	const lines = scrub(clampChars(text, BLOCK_DISPLAY_CAP)).trim().split('\n');
	const shown = lines.slice(0, THINKING_LINES);
	const more = lines.length - shown.length;
	const body = [`✻ Thinking…`, ...shown.map(l => `  ${l}`), ...(more > 0 ? [`  … +${more} line${more === 1 ? '' : 's'}`] : [])];
	return paint(sg.muted + sg.italic, body.join('\n'));
}

const hang = (marker: string, lines: string[]): string =>
	lines.map((l, i) => (i === 0 ? `${marker} ${l}` : l === '' ? '' : `${' '.repeat(BLOCK_INDENT)}${l}`)).join('\n');

const BLOCK_INDENT = 2;

export function formatAssistantBlock(text: string, scrub: Scrub, interrupted = false, width?: number): string {
	return assistantBlock(text, scrub, interrupted, width, false).text;
}

export function assistantPrint(
	text: string,
	scrub: Scrub,
	opts: {interrupted?: boolean; width?: number | undefined; copyLabel?: boolean} = {},
): {text: string; options: PrintOptions} {
	const draw = (width: number | undefined) => assistantBlock(text, scrub, opts.interrupted === true, width, opts.copyLabel === true);
	const now = draw(opts.width);
	return {
		text: now.text,
		options: {
			...(now.actions.length > 0 && {actions: now.actions}),
			render: width => {
				const block = draw(width);
				return block.actions.length > 0 ? block : {text: block.text};
			},
		},
	};
}

function assistantBlock(text: string, scrub: Scrub, interrupted: boolean, width: number | undefined, copyLabel: boolean): {text: string; actions: PrintAction[]} {
	const inner = width === undefined ? undefined : Math.max(10, width - BLOCK_INDENT);
	const rendered = renderMarkdownRows(scrub(clampChars(text, BLOCK_DISPLAY_CAP)), {...(inner !== undefined && {width: inner}), copyLabel});
	const lines = [...rendered.rows];
	if (interrupted) lines.push(paint(sgr().muted, '(interrupted)'));
	const actions = rendered.codeBlocks.map((b): PrintAction => ({line: b.row, copy: b.code}));
	return {text: hang('●', lines), actions};
}

const PROFILE_LINE_ROWS = 40;

export type ProfileLineView = {label: string; tone: ProfileTone; text: string};

// width is the widest row allowed; the body hangs under the label by the bullet's width.
export function formatProfileLine(line: ProfileLineView, scrub: Scrub, width?: number): string {
	const tone = Object.hasOwn(PROFILE_TONES, line.tone) ? PROFILE_TONES[line.tone] : PROFILE_TONES.teal;
	const max = width === undefined ? undefined : Math.max(4, Math.floor(width));
	const label = scrub(line.label).replace(/\s+/gu, ' ').trim();
	const head = `${glyph('bullet')} ${max === undefined ? label : truncateCells(label, max - 2)}`;
	const body = renderMarkdownRows(scrub(clampChars(line.text, BLOCK_DISPLAY_CAP)), {width: Math.max(1, (max ?? 80) - BLOCK_INDENT)}).rows;
	let rows = body;
	if (body.length > PROFILE_LINE_ROWS) {
		const more = body.length - (PROFILE_LINE_ROWS - 1);
		rows = [...body.slice(0, PROFILE_LINE_ROWS - 1), paint(sgr().muted, `… +${more} line${more === 1 ? '' : 's'}`)];
	}
	const pad = ' '.repeat(BLOCK_INDENT);
	return [paintTone(`${SGR_ATTR.bold}${head}`, tone), ...rows.map(r => (r === '' ? '' : `${pad}${r}`))].join('\n');
}

const FENCE_RE = /^\s*(```|~~~)/u;
const BLOCK_MARK_RE = /^\s*(#{1,6}\s+|>+\s?|[-*+]\s+|\d+[.)]\s+)/u;

// A stage direction is one plain sentence: markdown markers carry no meaning in a muted aside.
export function directionPlain(text: string): string {
	const rows: string[] = [];
	for (const raw of text.split('\n')) {
		if (FENCE_RE.test(raw)) continue;
		let row = raw;
		for (let prev = ''; prev !== row; ) {
			prev = row;
			row = row.replace(BLOCK_MARK_RE, '');
		}
		rows.push(row);
	}
	return rows
		.join(' ')
		.replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
		.replace(/\*\*|__|`/gu, '')
		.replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=$|[\s).,;:!?])/gu, '$1$2')
		.replace(/(^|[\s(])_([^_\s][^_]*?)_(?=$|[\s).,;:!?])/gu, '$1$2')
		.replace(/\s+/gu, ' ')
		.trim();
}

function cutDirection(plain: string, mark: string): string {
	const points = [...plain];
	return points.length > DIRECTION_LIMITS.chars ? `${points.slice(0, DIRECTION_LIMITS.chars).join('')}${mark}` : plain;
}

// The form a direction is saved in: plain, at most DIRECTION_LIMITS.chars + 1 characters.
export const directionRecordText = (text: string): string => cutDirection(directionPlain(text), '\u2026');

// width is the widest row allowed; at most DIRECTION_LIMITS.rows rows behind a two-cell indent.
export function formatDirection(text: string, scrub: Scrub, width?: number): string {
	const ellipsis = glyph('ellipsis');
	const inner = Math.max(1, Math.floor(width ?? 80) - BLOCK_INDENT);
	const plain = cutDirection(directionPlain(scrub(clampChars(text, BLOCK_DISPLAY_CAP))), ellipsis);
	let rows = wrapRows(plain, inner);
	if (rows.length > DIRECTION_LIMITS.rows) {
		const keep = DIRECTION_LIMITS.rows - 1;
		rows = [...rows.slice(0, keep), truncateCells(rows.slice(keep).join(' '), inner, ellipsis)];
	}
	const pad = ' '.repeat(BLOCK_INDENT);
	return paint(sgr().muted, rows.map(r => `${pad}${r}`).join('\n'));
}

const TYPING_NAMES = 3;
const TYPING_LABEL_CELLS = 20;

export type TypingCell = {agent: string; x0: number; x1: number};
export type TypingRow = {text: string; cells: TypingCell[]};

// cells are the columns of each shown name, for the click that opens that agent's run.
export function typingRow(pending: readonly string[], profile: Pick<ChatProfile, 'agents'>, columns: number, scrub: Scrub = s => s): TypingRow | undefined {
	const limit = Math.floor(columns) - 1;
	if (pending.length === 0 || !(limit >= 1)) return undefined;
	const shown = pending.slice(0, TYPING_NAMES);
	const more = pending.length - shown.length;
	const cells: TypingCell[] = [];
	let text = '  ';
	let x = 2;
	shown.forEach((agent, i) => {
		const def = Object.hasOwn(profile.agents, agent) ? profile.agents[agent] : undefined;
		const tone = def && Object.hasOwn(PROFILE_TONES, def.tone) ? PROFILE_TONES[def.tone] : PROFILE_TONES.teal;
		const label = truncateCells(scrub(def?.label ?? agent).replace(/\s+/gu, ' ').trim(), TYPING_LABEL_CELLS);
		const width = stringCells(label);
		cells.push({agent, x0: x, x1: x + width});
		text += paintTone(label, tone);
		x += width;
		if (i < shown.length - 1) {
			text += ', ';
			x += 2;
		}
	});
	text += paint(sgr().muted, `${more > 0 ? ` +${more}` : ''} typing${glyph('ellipsis')}`);
	return {text: sliceStyledCells(text, 0, limit), cells: cells.filter(c => c.x0 < limit).map(c => ({...c, x1: Math.min(c.x1, limit)}))};
}

// The rows of an assistant message without the leading marker, for the transcript viewer (code blocks in full).
export function assistantRows(text: string, scrub: Scrub, width: number, opts: {full?: boolean} = {}): string[] {
	return renderMarkdownRows(scrub(clampChars(text, BLOCK_DISPLAY_CAP)), {width: Math.max(10, width - 1), full: opts.full === true}).rows;
}

const MODEL_NAME = /^claude-(opus|sonnet|haiku)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/;
const OLD_MODEL_NAME = /^claude-(\d{1,2})(?:-(\d{1,2}))?-(opus|sonnet|haiku)(?:-\d{8})?$/;
const MODEL_CAP = 20;

export function shortModel(model: string, scrub: Scrub): string {
	const m = MODEL_NAME.exec(model);
	if (m) return `${m[1]}-${m[2]}${m[3] !== undefined ? `.${m[3]}` : ''}`;
	const old = OLD_MODEL_NAME.exec(model);
	if (old) return `${old[3]}-${old[1]}${old[2] !== undefined ? `.${old[2]}` : ''}`;
	const shown = scrub(model).replace(/\s+/g, ' ');
	return shown.length > MODEL_CAP ? `${shown.slice(0, MODEL_CAP - 1)}…` : shown;
}

export function queuedLines(queue: string[], scrub: Scrub, max: number): string[] {
	if (max <= 0 || queue.length === 0) return [];
	const one = (q: string) => `↳ queued: ${scrub(q.replace(/\s+/g, ' '))}`;
	if (queue.length <= max) return queue.map(one);
	return [...queue.slice(0, max - 1).map(one), `↳ +${queue.length - max + 1} more queued`];
}

const SENDING_SUFFIX = ' · sending…';

export function sendingLines(texts: readonly string[], scrub: Scrub, width: number): string[] {
	const muted = sgr().muted;
	return texts.map(text => {
		const lines = scrub(text).trim().split('\n');
		const first = (lines[0] ?? '').replace(/\s+/g, ' ').trim();
		const body = lines.length > 1 ? `${first} …` : first;
		const room = width - 2 - stringCells(SENDING_SUFFIX);
		const row = room > 0 ? `> ${truncateCells(body, room)}${SENDING_SUFFIX}` : truncateCells(`> ${body}${SENDING_SUFFIX}`, width);
		return paint(muted, row);
	});
}

export {RESULT_PREFIX, resultLines, TOOL_RESULT_ROWS} from './tool-card.js';

export const formatToolBlock = formatToolCard;

export type RouteBlock = {tier?: Tier; detail?: string; tone: 'ok' | 'dim'};

export function routeBlockOf(route: RouteInfo, previous?: Tier): RouteBlock {
	const change = route.main !== undefined && previous !== undefined && previous !== route.main ? `chat ${previous} -> ${route.main}` : undefined;
	if (route.outcome === 'pinned') {
		return {tone: 'ok', ...(route.pinned !== undefined && {tier: route.pinned}), detail: change ? `pinned, ${change}` : 'pinned'};
	}
	if (route.failed || route.outcome === 'kept') {
		const tier = route.rated ?? route.main;
		return tier === undefined ? {tone: 'dim', detail: 'failed, model unchanged'} : {tone: 'dim', tier, detail: 'kept'};
	}
	const parts: string[] = [];
	if (route.held && route.main !== undefined) parts.push(`held, chat ${route.main}`);
	else if (change) parts.push(change);
	if (route.newTask && previous !== undefined) parts.push('new task');
	return {tone: 'ok', ...(route.rated !== undefined && {tier: route.rated}), ...(parts.length > 0 && {detail: parts.join(', ')})};
}

export function formatRouteBlock(block: RouteBlock, scrub: Scrub, width?: number): string {
	const sg = sgr();
	const dot = `${block.tone === 'ok' ? sg.ok : sg.muted}●${sg.reset}`;
	const tier = block.tier !== undefined ? `(${scrub(block.tier)})` : '';
	const detail = block.detail !== undefined ? ` · ${scrub(block.detail)}` : '';
	let rest = `${tier}${detail}`;
	if (width !== undefined) rest = truncateCells(rest, Math.max(1, width - 2 - ROUTE_TOOL_NAME.length));
	return `${dot} ${sg.bold}${ROUTE_TOOL_NAME}${sg.boldOff}${rest}${sg.reset}`;
}

export function routeNoticeText(pinned: Tier | undefined): string {
	return pinned !== undefined ? `Tier pinned: ${pinned}` : 'Tier: back to the router';
}

export function routeBarText(route: RouteInfo | undefined): string {
	if (!route) return '';
	if (route.pinned !== undefined) return `tier: ${route.pinned} (pinned)`;
	if (route.outcome === 'off') return '';
	const parts: string[] = [];
	if (route.rated !== undefined) parts.push(`task: ${route.rated}`);
	if (route.main !== undefined && (route.rated === undefined || route.main !== route.rated)) parts.push(`chat: ${route.main}`);
	return parts.join(' · ');
}

export function formatError(message: string, scrub: Scrub): string {
	return paint(sgr().error, `Error: ${scrub(message)}`);
}

export function formatWarning(message: string, scrub: Scrub): string {
	return paint(sgr().warn, scrub(message));
}

export function formatNotice(message: string, scrub: Scrub): string {
	return paint(sgr().muted, scrub(message));
}

/** Where a picture the model made is; `why` tells why it is not on this computer. */
export const formatFileLine = (where: string, scrub: Scrub, why?: string): string => paint(sgr().muted, scrub(why === undefined ? `Image saved: ${where}` : `Image kept on the server: ${where} (${why})`));

const auditText = (raw: string, show: Scrub): string => show(raw).split('\n')[0] ?? '';

const pluralQuestions = (summary: string): string => {
	const m = /^(\d+) question\(s\)$/.exec(summary);
	if (!m) return summary;
	return m[1] === '1' ? '1 question' : `${m[1]} questions`;
};

export function formatAudit(entry: AuditEntry, scrub: Scrub, reveal: Scrub = scrub, width?: number, noun = 'chat'): string {
	const tool = scrub(entry.toolName);
	const summary = auditText(entry.summary, reveal);
	const line = ((): string => {
		switch (entry.outcome) {
			case 'allowed':
				return `Allowed ${tool}: ${summary}`;
			case 'auto-accepted':
				return `Auto-accepted ${tool}: ${summary}`;
			case 'always-allowed':
				return `Always-allowed ${tool}(${summary}) for this ${noun}`;
			case 'denied':
				return `Denied ${tool}: ${summary}`;
			case 'denied-by-policy':
				return `Blocked ${tool}: ${summary}`;
			case 'deferred':
				return `Deferred ${tool}: ${summary}`;
			case 'cancelled':
				return `Cancelled ${tool}: the turn was interrupted`;
			case 'answered':
				return `Answered ${pluralQuestions(summary)}`;
			case 'dismissed':
				return `Dismissed ${pluralQuestions(summary)}`;
		}
	})();
	return paint(sgr().muted, width === undefined ? line : cutMiddle(line, Math.max(1, width)));
}

function cutMiddle(text: string, max: number): string {
	const cells = stringCells(text);
	if (cells <= max) return text;
	if (max < 3) return truncateCells(text, max);
	const head = Math.ceil((max - 1) / 2);
	const tail = max - 1 - head;
	return `${sliceCells(text, 0, head)}…${sliceCells(text, cells - tail, tail)}`;
}

const modeLines = (noun: string): Record<ChatMode, string> => ({
	default: 'Mode: default (edits ask for approval)',
	acceptEdits: `Mode: auto-accept edits (this ${noun} only)`,
	sandbox: `Mode: sandbox (edits and sandboxed commands run without asking; git push and new network addresses ask; this ${noun} only)`,
	plan: 'Mode: plan (yena researches and proposes a plan; nothing is changed until you approve it)',
	auto: `Mode: auto (a classifier approves or denies tool calls; what needs you is deferred and asked in a batch; this ${noun} only)`,
});

export function formatModeLine(mode: ChatMode, error?: string, scrub: Scrub = s => s, noun = 'chat'): string {
	const text = modeLines(noun)[mode];
	const line = error === undefined ? text : `This mode is unavailable: ${scrub(error)}. ${text}`;
	return paint(sgr().muted, line);
}

const steps = (n: number): string => `${n} ${n === 1 ? 'step' : 'steps'}`;

export function formatPlanNotes(notes: readonly PlanNote[], scrub: Scrub): string {
	const sg = sgr();
	const mark = (g: string, tone: string, text: string): string => paint(tone, `${g} ${text}`);
	const tick = glyph('check');
	return notes
		.map(n => {
			switch (n.kind) {
				case 'new':
					return mark(glyph('toolTask'), sg.muted, `Plan · ${steps(n.steps)}`);
				case 'added':
					return mark(glyph('toolTask'), sg.muted, `Plan +${steps(n.steps)}`);
				case 'done':
					return `${paint(sg.ok, tick)} ${scrub(n.text)}`;
				case 'more-done':
					return mark(tick, sg.muted, `+${n.count} more done`);
				case 'finished':
					return mark(tick, sg.ok, `Plan done · ${n.done}/${n.total}`);
			}
		})
		.flatMap(row => row.split('\n'))
		.filter(row => row.trim() !== '')
		.join('\n');
}

export function formatOut(out: Out, scrub: Scrub, reveal: Scrub = scrub, width?: number, profile?: Pick<ChatProfile, 'agents' | 'noun'>): string {
	switch (out.kind) {
		case 'profile-line': {
			const agent = profile && Object.hasOwn(profile.agents, out.agent) ? profile.agents[out.agent] : undefined;
			return formatProfileLine({label: agent?.label ?? out.agent, tone: agent?.tone ?? 'teal', text: out.text}, scrub, width);
		}
		case 'direction':
			return formatDirection(out.text, scrub, width);
		case 'no-answer':
			return formatNotice(NO_ANSWER_TEXT, scrub);
		case 'audit':
			return formatAudit(out.entry, scrub, reveal, width, nounOf(profile));
		case 'mode':
			if (out.note !== undefined && out.error === undefined) return formatNotice(out.note, scrub);
			return formatModeLine(out.mode, out.error, scrub, nounOf(profile));
		case 'account':
			return formatNotice(
				out.reason === 'pinned'
					? `Now on account "${out.account}" (chosen with "claude auth use").`
					: `Now on account "${out.account}" instead of "${out.previous}".`,
				scrub,
			);
		case 'plan-note':
			return formatPlanNotes(out.notes, scrub);
		case 'route-block':
			return formatRouteBlock(routeBlockOf(out.route, out.previous), scrub, width);
		case 'route':
			return formatNotice(routeNoticeText(out.pinned), scrub);
		case 'thinking':
			return formatThinking(out.text, scrub, out.durationMs);
		case 'file':
			return formatFileLine(out.file.path, scrub);
		case 'task':
			return paint(sgr().muted, `⚙ Background task ${out.status}: ${scrub(out.description)}${out.summary ? ` — ${scrub(out.summary)}` : ''}`);
		case 'limit-notice':
			return formatWarning(limitNoticeText(out.info, systemClock), scrub);
		case 'assistant':
			return formatAssistantBlock(out.text, scrub, out.interrupted, width);
		case 'tool':
			return formatToolCard(out, scrub, width);
		case 'tool-group':
			return formatToolGroup(out.items, scrub, width);
		case 'error':
			return formatError(out.message, scrub);
		case 'api-error':
			return formatError(`API error (${out.code})`, scrub);
		case 'blank':
			return ' ';
		case 'turn-summary':
			return turnSummaryRow(out.summary, out.outcome, Math.max(1, (width ?? 80) - 1));
		case 'outcome':
			switch (out.outcome) {
				case 'interrupted':
					return formatNotice('Interrupted.', scrub);
				case 'timeout':
					return formatError(out.error ?? 'The request timed out', scrub);
				case 'max-turns':
					return formatError(out.error ?? 'Reached the maximum number of turns', scrub);
				case 'error':
					return formatError(out.error ?? 'The request failed', scrub);
				case 'limit':
					return formatWarning(out.error ?? 'Usage limit reached', scrub);
				case 'context':
					return formatWarning(out.error ?? 'The conversation is too long for the context window', scrub);
			}
	}
}

let tailCache: {raw: string; scrub: Scrub; columns: number; rows: string[]} | undefined;

export function liveTail(liveRaw: string, scrub: Scrub, maxRows: number, columns: number): string[] {
	if (liveRaw === '' || maxRows <= 0) return [];
	const cached = tailCache;
	const rows =
		cached && cached.raw === liveRaw && cached.scrub === scrub && cached.columns === columns
			? cached.rows
			: renderTail(liveRaw, scrub, columns);
	tailCache = {raw: liveRaw, scrub, columns, rows};
	return rows.slice(-maxRows);
}

function renderTail(liveRaw: string, scrub: Scrub, columns: number): string[] {
	let window = liveRaw;
	let cut = false;
	if (window.length > LIVE.tailChars) {
		// Quantized so the window start (and the rows that reflow with it) moves once per step, not per delta.
		const start = Math.ceil((liveRaw.length - LIVE.tailChars) / LIVE.tailStepChars) * LIVE.tailStepChars;
		const nl = liveRaw.indexOf('\n', start);
		const from = nl >= 0 ? nl + 1 : start;
		window = liveRaw.slice(from);
		const fence = openFenceLine(liveRaw.slice(0, from));
		if (fence !== undefined) window = `${fence}\n${window}`;
		cut = true;
	}
	const rows = assistantBlock(window, scrub, false, Math.max(1, columns - 1), false).text.split('\n');
	if (cut && rows[0]?.startsWith('● ')) rows[0] = `${' '.repeat(BLOCK_INDENT)}${rows[0].slice(2)}`;
	const limit = Math.max(1, columns - 1);
	return rows.map(row => (styledCells(row) > limit ? sliceStyledCells(row, 0, limit) : row));
}

export function statusLineText(status: StatusLine): string {
	if (!status) return '';
	switch (status.kind) {
		case 'thinking':
			return 'Thinking…';
		case 'tool-input': {
			const name = status.name.replace(/[^\w:.-]/g, '').slice(0, 40);
			return name ? `Writing ${name}…` : 'Writing…';
		}
		case 'compacting':
			return 'Compacting…';
		case 'retry':
			return `Retrying (${status.attempt}/${status.maxRetries}) in ${Math.ceil(status.delayMs / 1000)}s…`;
	}
}

export const WORKING_VERBS = [
	'Sniffing',
	'Prowling',
	'Scavenging',
	'Cackling',
	'Gnawing',
	'Tracking',
	'Stalking',
	'Pouncing',
	'Burrowing',
	'Howling',
	'Lurking',
	'Snuffling',
	'Chomping',
	'Circling',
	'Crunching bones',
	'Following the scent',
	'Perking ears',
	'Wagging',
	'Den-digging',
	'Rallying the clan',
	'Giggling at bugs',
	'Licking paws',
	'Fluffing the tail',
	'Digging up old code',
	'Chewing on a stack trace',
	'Whooping',
	'Marking territory',
	'Napping in the shade',
	'Stealing from lions',
	'Sharpening teeth',
	'Twitching ears',
	'Nosing around',
	'Spotting the spots',
	'Hunting by moonlight',
	'Grooming the pack',
	'Dragging it to the den',
	'Laughing maniacally',
	'Smelling a regression',
	'Tail-chasing',
	'Bone-burying',
	'Paw-typing',
	'Snarling at the linter',
	'Scouting the savanna',
	'Yipping',
] as const;

export function pickWorkingVerb(random = Math.random, previous?: string): string {
	const pool = WORKING_VERBS.filter(v => v !== previous);
	return pool[Math.floor(random() * pool.length)] ?? 'Working';
}

const MODE_BADGE: Record<ChatMode, string> = {default: '', acceptEdits: '⏵⏵ edits', sandbox: '⏵⏵ sandbox', plan: '⏸ plan', auto: '⏵⏵ auto'};

export const modeBadge = (mode: ChatMode): string => MODE_BADGE[mode];

export function tasksBarText(tasks: readonly {status: string; background: boolean; taskType?: string}[]): string {
	const running = tasks.filter(t => t.status === 'running');
	const agents = running.filter(t => t.taskType === 'local_agent').length;
	const background = running.filter(t => t.background).length;
	const parts: string[] = [];
	if (agents > 0) parts.push(`${agents} ${agents === 1 ? 'agent' : 'agents'}`);
	if (background > 0) parts.push(`${background} in background`);
	return parts.join(' · ');
}
