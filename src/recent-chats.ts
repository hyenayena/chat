import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {ChatEvent} from './contract/events.js';
import type {ChatSession} from './contract/provider.js';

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
export type RecentChats = {list(): Promise<RecentChat[]>; put(chat: RecentChat): Promise<void>};

export function createRecentChats(dataDir: string): RecentChats {
	const file = path.join(dataDir, RECENT_FILE);
	let busy: Promise<unknown> = Promise.resolve();
	const serial = <T>(fn: () => Promise<T>): Promise<T> => {
		const run = busy.then(fn, fn);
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
		list: () => serial(read),
		put: chat =>
			serial(async () => {
				if (!parse(chat)) return;
				const next = [chat, ...(await read()).filter(r => r.session !== chat.session || r.provider !== chat.provider)].sort((a, b) => b.at - a.at).slice(0, MAX);
				await mkdir(dataDir, {recursive: true, mode: 0o700});
				const tmp = `${file}.${process.pid}.tmp`;
				await writeFile(tmp, `${JSON.stringify({v: 1, chats: next})}\n`, {mode: 0o600});
				await rename(tmp, file);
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
