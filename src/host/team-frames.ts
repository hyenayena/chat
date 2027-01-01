import {TEAM_NODES, type TeamTree} from '../contract/team-tree.js';
import type {Client, Held} from './held.js';
import type {Subchats} from './subchats.js';
import {scrubDeep} from './wire.js';

const SEND_MS = 250;

/** Tells the windows of a chat, and those of the chats at work for it, what all of them do; at most every 250 ms. */
export class TeamFrames {
	readonly #subs: Subchats;
	readonly #chats: () => Iterable<Held>;
	readonly #timers = new Map<Held, NodeJS.Timeout>();

	constructor(subs: Subchats, chats: () => Iterable<Held>) {
		this.#subs = subs;
		this.#chats = chats;
	}

	changed(main: Held): void {
		if (this.#timers.has(main)) return;
		this.#timers.set(
			main,
			setTimeout(() => {
				this.#timers.delete(main);
				for (const h of this.#chats()) if (h.clients.size > 0 && this.#subs.mainOf(h) === main) for (const c of h.clients) this.#send(c, h, main);
			}, SEND_MS).unref(),
		);
	}

	joined(client: Client, held: Held): void {
		const main = this.#subs.mainOf(held) as Held;
		// An empty tree too: the window may have come from another chat, or missed the end of this one's work.
		this.#send(client, held, main);
	}

	close(): void {
		for (const t of this.#timers.values()) clearTimeout(t);
		this.#timers.clear();
	}

	#send(client: Client, held: Held, main: Held): void {
		const session = main.opened.session.sessionId;
		const {model} = main.opened.session;
		const self = held.subchat?.chat === held ? held.subchat.id : undefined;
		const tree: TeamTree = {...(self !== undefined && {self}), ...(session !== undefined && {main: session}), lead: {provider: main.provider.label, ...(model !== undefined && {model})}, nodes: this.#subs.tree(main).slice(-TEAM_NODES)};
		client.send({t: 'team', tree: scrubDeep(tree, main.opened.scrub)});
	}
}
