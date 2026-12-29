import {readFile} from 'node:fs/promises';
import path from 'node:path';
import type {ChatEvent} from './contract/events.js';
import type {ChatSession} from './contract/provider.js';
import {writeFileAtomic} from './deps/host.js';

/** A chat the user wrote in; `at`: when they last did. */
export type RecentChat = {provider: string; session: string; at: number};

export const RECENT_FILE = 'recent-chats.json';
const MAX = 30;
const PROVIDER = /^[a-z][a-z0-9-]{0,31}$/;
const SESSION = /^[A-Za-z0-9._-]{1,200}$/;

function parse(v: unknown): RecentChat | undefined {
	const r = v as Partial<RecentChat> | null;
	if (typeof r !== 'object' || r === null) return undefined;
	if (typeof r.provider !== 'string' || !PROVIDER.test(r.provider) || typeof r.session !== 'string' || !SESSION.test(r.session)) return undefined;
	if (typeof r.at !== 'number' || !Number.isFinite(r.at)) return undefined;
	return {provider: r.provider, session: r.session, at: r.at};
}

/** The chats the user wrote in last, of every provider, the newest first: "chat continue" opens the first of them. */
export type RecentChats = {
	list(): Promise<RecentChat[]>;
	put(chat: RecentChat): Promise<void>;
	/** The newest one, as last read or noted. */
	latest(): RecentChat | undefined;
};

export function createRecentChats(dataDir: string): RecentChats {
	const file = path.join(dataDir, RECENT_FILE);
	let latest: RecentChat | undefined;
	let busy: Promise<unknown> = Promise.resolve();
	const serial = <T>(fn: () => Promise<T>): Promise<T> => {
		const run = busy.then(fn, fn);
		// quiet: only the order matters here; the caller gets the failure
		busy = run.catch(() => undefined);
		return run;
	};
	// Only a convenience: a file that is missing or damaged is an empty list.
	const read = async (): Promise<RecentChat[]> => {
		try {
			const raw = JSON.parse(await readFile(file, 'utf8')) as {v?: unknown; chats?: unknown} | null;
			if (raw?.v !== 1 || !Array.isArray(raw.chats)) return [];
			return raw.chats.flatMap(r => parse(r) ?? []).sort((a, b) => b.at - a.at);
		} catch {
			return [];
		}
	};
	return {
		latest: () => latest,
		list: () =>
			serial(async () => {
				const all = await read();
				latest = all[0];
				return all;
			}),
		put: chat =>
			serial(async () => {
				if (!parse(chat)) return;
				const next = [chat, ...(await read()).filter(r => r.session !== chat.session || r.provider !== chat.provider)].sort((a, b) => b.at - a.at).slice(0, MAX);
				latest = next[0];
				await writeFileAtomic(file, `${JSON.stringify({v: 1, chats: next})}\n`);
			}),
	};
}

/** Notes a chat's session when the user writes in it; the session of a new chat or a fork is known only after the message. */
export class WriteMark {
	#at: number | undefined;

	constructor(
		readonly session: ChatSession,
		readonly note: (session: string, at: number) => void,
	) {}

	wrote(): void {
		this.#at = Date.now();
		if (this.session.sessionId !== undefined) this.note(this.session.sessionId, this.#at);
	}

	onEvent(e: ChatEvent): void {
		if (this.#at === undefined) return;
		if (e.type === 'ui' && e.event.kind === 'session') this.note(e.event.sessionId, this.#at);
		else if (e.type === 'turn-end') this.#at = undefined;
	}
}
