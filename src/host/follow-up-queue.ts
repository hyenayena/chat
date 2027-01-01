import type {Logger} from '../../../../src/api.js';
import type {ChatEvent} from '../contract/events.js';
import {followUpContext, formatFollowUp, FOLLOW_UP_TURNS, readFollowUp, type FollowUp} from '../contract/follow-up.js';
import type {OpenedChat} from '../contract/provider.js';
import {SHELL_LIMITS} from '../contract/shell-context.js';
import {errClass} from '../log.js';

// After a turn the user's own queued messages go first: a window sends them as soon as it sees the turn end.
const SETTLE_MS = 500;
const RETRY_MS = 2000;
const WAITING_MAX = 20;

export type QueueOptions = {
	/** Asked each time: the session is another one after its module was loaded again. */
	opened: () => OpenedChat;
	/** A line for the windows that show the chat. */
	notice: (text: string) => void;
	log: Logger;
	settleMs?: number;
	/** The user's limit of tokens is reached: nothing starts a turn but the user. */
	limited?: () => boolean;
};

/**
 * One chat's follow-ups (reports of its subchats, events of its watches). They go into the running turn, or start one
 * when the chat is idle: at most FOLLOW_UP_TURNS after the user's last message, and none after the user stopped a turn.
 * A report that may not go in now waits for the user's next message and goes with it.
 */
export class FollowUpQueue {
	readonly #o: QueueOptions;
	#used = 0;
	#stopped = false;
	#turn: 'user' | 'auto' = 'user';
	// Texts yena itself is sending (a module's message): not the user's, though the session tells of them all alike.
	readonly #own: string[] = [];
	// `quiet`: starts no turn, it only goes with the user's next message.
	#waiting: {item: FollowUp; told: boolean; quiet?: true}[] = [];
	#settled = 0;
	#timer: NodeJS.Timeout | undefined;
	readonly #ready = new Set<() => void>();
	#closed = false;

	constructor(o: QueueOptions) {
		this.#o = o;
	}

	/** The turn running (or the last one) began with the user's words. */
	get userTurn(): boolean {
		return this.#turn === 'user';
	}

	get waiting(): readonly FollowUp[] {
		return this.#waiting.map(w => w.item);
	}

	/** Of those, the ones that start no turn. */
	get quiet(): readonly FollowUp[] {
		return this.#waiting.filter(w => w.quiet).map(w => w.item);
	}

	/** Why no follow-up starts a turn here at all; undefined when they may. */
	refusal(kind: FollowUp['kind']): string | undefined {
		const a = this.#admission(kind);
		return typeof a === 'object' ? a.refused : undefined;
	}

	/** Takes a report: it goes in now, later, or with the user's next message; it is never lost while the chat is open. */
	add(item: FollowUp): void {
		if (this.#closed) return;
		this.#waiting.push({item, told: false});
		while (this.#waiting.length > WAITING_MAX) {
			this.#waiting.shift();
			this.#o.log.warn('follow-up dropped: too many wait');
		}
		this.#flush();
	}

	/** Goes in before all that waits. */
	first(item: FollowUp): void {
		if (this.#closed) return;
		this.#waiting.unshift({item, told: false});
		this.#flush();
	}

	/** Goes with the user's next message and starts nothing. One of the same title takes the place of the last. */
	hold(item: FollowUp): void {
		if (this.#closed) return;
		this.#waiting = this.#waiting.filter(w => !(w.quiet && w.item.from === item.from && w.item.title === item.title));
		this.#waiting.push({item, told: true, quiet: true});
		this.#o.notice(heldNotice(item));
	}

	/** What waited in this chat before yena was started again; it goes in once the chat is back. */
	restore(items: readonly FollowUp[], quiet: readonly FollowUp[]): void {
		this.#waiting.push(...items.map(item => ({item, told: true})), ...quiet.map(item => ({item, told: true, quiet: true as const})));
	}

	/** The chat's session was opened again: no turn runs in it. */
	back(): void {
		this.#idle = true;
		this.#later(this.#settleMs);
	}

	/** Sends one now, or says it does not go in (the sender keeps it and waits for `onReady`). */
	push(item: FollowUp): boolean {
		return !this.#closed && this.#loud.length === 0 && this.#send(item) === 'sent';
	}

	onReady(cb: () => void): () => void {
		this.#ready.add(cb);
		return () => void this.#ready.delete(cb);
	}

	/** Runs a send of yena's own that is neither the user's nor a follow-up. */
	asModule(text: string, send: () => void): void {
		this.#own.push(text);
		try {
			send();
		} finally {
			const at = this.#own.indexOf(text);
			if (at >= 0) this.#own.splice(at, 1);
		}
	}

	/** The user's message goes with what waited: the context to send, and what to call once the chat took it. */
	withMessage(context: string | undefined): {context: string | undefined; taken: () => void} {
		const sent = this.#waiting;
		const block = followUpContext(sent.map(w => w.item), SHELL_LIMITS.contextChars - (context === undefined ? 0 : context.length + 2));
		if (block === undefined) return {context, taken: () => undefined};
		return {
			context: context === undefined ? block : `${context}\n\n${block}`,
			taken: () => {
				this.#waiting = this.#waiting.filter(w => !sent.includes(w));
			},
		};
	}

	/** True when the windows should not see the event: a follow-up the turn did not take is not the user's draft. */
	onEvent(e: ChatEvent): boolean {
		switch (e.type) {
			case 'sent':
				if (readFollowUp(e.text) || this.#own.includes(e.text)) {
					// Into the user's running turn it changes nothing; it began a turn when the chat was idle (see #send).
					if (this.#own.includes(e.text) && this.#idle) this.#turn = 'auto';
				} else {
					this.#used = 0;
					this.#stopped = false;
					this.#turn = 'user';
					this.#later(0);
				}
				this.#idle = false;
				return false;
			case 'steer-failed': {
				const item = readFollowUp(e.text);
				if (!item) return false;
				this.#waiting.unshift({item, told: false});
				this.#later(SETTLE_MS);
				return true;
			}
			case 'turn-end':
				if (e.outcome === 'interrupted') this.#stopped = true;
				this.#idle = true;
				this.#settled = Date.now() + this.#settleMs;
				this.#later(this.#settleMs);
				return false;
			case 'permission-resolved':
				this.#later(0);
				return false;
			case 'state':
				if (e.state === 'closed') this.close();
				else if (e.state === 'idle') {
					this.#idle = true;
					this.#later(this.#settleMs);
				}
				return false;
			default:
				return false;
		}
	}

	close(): void {
		this.#closed = true;
		clearTimeout(this.#timer);
		this.#ready.clear();
	}

	#idle = true;

	get #settleMs(): number {
		return this.#o.settleMs ?? SETTLE_MS;
	}

	// 'free': the chat takes messages from anything (an API key), so nothing is counted.
	#admission(kind: FollowUp['kind']): 'free' | 'bounded' | {refused: string} {
		const opened = this.#o.opened();
		try {
			opened.admitSend('module');
			return 'free';
		} catch {
			// quiet: refused: tried as a common message below
		}
		try {
			opened.admitSend(kind);
			return 'bounded';
		} catch (err) {
			return {refused: err instanceof Error ? err.message : String(err)};
		}
	}

	// 'later': something in the way ends by itself; 'held': only the user's next message helps.
	#send(item: FollowUp): 'sent' | 'later' | 'held' {
		const {session} = this.#o.opened();
		if (session.state === 'closed') return 'later';
		const admission = this.#admission(item.kind);
		if (typeof admission === 'object') return 'held';
		const text = formatFollowUp(item);
		const over = this.#o.limited?.() === true || (admission === 'bounded' && (this.#stopped || this.#used >= FOLLOW_UP_TURNS));
		try {
			if (session.state === 'running') {
				if (this.#turn === 'auto' && over) return 'held';
				if (!session.steer || session.pendingPermissions.length > 0) return 'later';
				session.steer(text);
				if (this.#turn === 'auto') this.#used++;
				return 'sent';
			}
			if (over) return 'held';
			if ((session.queued?.length ?? 0) > 0 || Date.now() < this.#settled) {
				this.#later(this.#settleMs);
				return 'later';
			}
			session.send(text);
			this.#turn = 'auto';
			this.#used++;
			return 'sent';
		} catch (err) {
			// Stopping, or too many chats at work: it goes in a little later.
			this.#o.log.debug('follow-up waits', {err: errClass(err)});
			this.#later(RETRY_MS);
			return 'later';
		}
	}

	get #loud(): {item: FollowUp; told: boolean}[] {
		return this.#waiting.filter(w => !w.quiet);
	}

	#flush(): void {
		for (let first = this.#loud[0]; first; first = this.#loud[0]) {
			const r = this.#send(first.item);
			if (r === 'held') {
				for (const w of this.#waiting) {
					if (w.told) continue;
					w.told = true;
					this.#o.notice(heldNotice(w.item));
				}
			}
			if (r !== 'sent') return;
			this.#waiting = this.#waiting.filter(w => w !== first);
		}
	}

	#later(ms: number): void {
		if (this.#closed) return;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#flush();
			if (this.#loud.length === 0) for (const cb of [...this.#ready]) cb();
		}, ms);
		this.#timer.unref();
	}
}

export const heldNotice = (f: FollowUp): string => `${f.from} ${f.status}: ${f.title}. The assistant gets it with your next message.`;
