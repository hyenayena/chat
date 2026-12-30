import type {ChatEvent} from '../contract/events.js';
import type {HistoryMessage} from '../contract/provider.js';
import type {Held} from './held.js';
import type {HostFrame, Snapshot} from './wire.js';

/**
 * What a window that opens later has to be shown from the events and not from the saved history: the turn at work, or
 * the turns that ended after their window was gone. It goes on until a window says it has shown the end (`seen`).
 */
export type Turn = {
	// The number of the last event before it, and when it began.
	since: number;
	at: number;
	running: boolean;
	// The last event that ended a turn of it.
	end: number;
	seen: boolean;
	// A window was open when it began, or had left the chat at work: a chat only the pin talks to is not one the user left.
	watched: boolean;
	// The plan and the tasks before it: its events change them again in the window.
	plan: Snapshot['plan'];
	tasks: Snapshot['tasks'];
};

/** A message sent in the chat: kept apart from the log, whose oldest events go. */
export type SentItem = {seq: number; text: string; frame: HostFrame};

const SENT_MAX = 200;
const DELTA_MAX = 64 * 1024;

/** Follows the chat's turns; called before the event gets its number. */
export function noteTurn(held: Held, e: ChatEvent, now: number, before: () => Pick<Snapshot, 'plan' | 'tasks'>): void {
	const turn = held.turn;
	if ((e.type === 'state' && e.state === 'running') || e.type === 'sent') {
		if (turn?.running) return;
		const watched = held.clients.size > 0 || held.leftWorking === true;
		if (turn && !turn.seen && turn.watched) {
			turn.running = true;
			return;
		}
		const {plan, tasks} = before();
		held.turn = {since: held.log.seq, at: now, running: true, end: 0, seen: false, watched, plan, tasks};
		return;
	}
	if (!turn || !(e.type === 'turn-end' || (e.type === 'state' && e.state === 'idle'))) return;
	turn.running = false;
	turn.end = held.log.seq + 1;
	// A window that does not tell what it has shown is taken at its presence.
	turn.seen = [...held.clients].some(c => c.view !== true);
}

export function noteSent(held: Held, text: string, frame: HostFrame): void {
	held.sent.push({seq: held.log.seq, text, frame});
	if (held.sent.length > SENT_MAX) held.sent.shift();
}

export function noteSeen(held: Held, seq: number): void {
	const turn = held.turn;
	if (turn && !turn.running && seq >= turn.end) turn.seen = true;
}

/** The turns a window joining now has to be shown from the events. */
export const openTurn = (held: Held): Turn | undefined => (held.turn && (held.turn.running || !held.turn.seen) ? held.turn : undefined);

/** Work a window left and nobody has seen the end of. */
export const leftUnseen = (held: Held): boolean => held.turn !== undefined && !held.turn.running && !held.turn.seen && held.turn.watched;

/** The events after `since`, the pieces of one streamed text joined; `lost`: the log no longer has the first of them. */
export function replayFrames(held: Held, since: number, turn?: Turn): {frames: HostFrame[]; lost: boolean} {
	const {items, seq} = held.log;
	const first = items[0]?.seq ?? seq + 1;
	const lost = since + 1 < first;
	const frames: HostFrame[] = [];
	if (lost && turn) {
		frames.push({t: 'event', event: {type: 'state', state: 'running'}, at: turn.at});
		for (const s of held.sent) if (s.seq > since && s.seq < first) frames.push(s.frame);
	}
	for (const {seq: n, frame} of items) {
		if (n <= since || frame.t !== 'event') continue;
		const last = frames.at(-1);
		const [a, b] = [last?.t === 'event' ? last.event : undefined, frame.event];
		if (a?.type === 'ui' && a.event.kind === 'text-delta' && b.type === 'ui' && b.event.kind === 'text-delta' && a.event.text.length + b.event.text.length <= DELTA_MAX) {
			frames[frames.length - 1] = {...frame, event: {type: 'ui', event: {kind: 'text-delta', text: a.event.text + b.event.text}}};
			continue;
		}
		frames.push(frame);
	}
	return {frames, lost};
}

const flat = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * The saved history without what the window gets as events: it ends before the first message sent after `from`. The
 * saved one may not have the last messages yet, and the same words may have been sent before: the end of the history
 * is laid along the messages sent here, and the longest match tells how many of the new ones it has.
 */
export function historyBefore(messages: readonly HistoryMessage[], sent: readonly SentItem[], from: number, scrub: (s: string) => string): HistoryMessage[] {
	const texts = sent.map(s => flat(s.text));
	const old = sent.filter(s => s.seq <= from).length;
	const users = messages.flatMap((m, at) => (m.role === 'user' ? [{at, text: flat(scrub(m.text))}] : []));
	let best = {run: 0, fresh: 0};
	for (let fresh = texts.length - old; fresh >= 0; fresh--) {
		let run = 0;
		while (run < users.length && run < old + fresh && users[users.length - 1 - run]!.text === texts[old + fresh - 1 - run]) run++;
		if (run > best.run) best = {run, fresh: Math.min(fresh, run)};
	}
	return best.fresh === 0 ? [...messages] : messages.slice(0, users[users.length - best.fresh]!.at);
}
