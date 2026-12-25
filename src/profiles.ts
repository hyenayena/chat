import type {CommandContext} from '../../../src/api.js';
import {checkProfile, PROFILE_ID_RE, type ChatProfile, type ChatProfileSource, type ProfileSessionInfo} from './contract/profile.js';

type Opener = (profile: ChatProfile, ctx: CommandContext) => Promise<void>;
/** A task from the table: `task` is all its subchat is told. */
export type ProfileTask = {title: string; task: string; project?: string};
/** The module's own chat open in yena's service, as the user's command sees it. */
export type ProfileTable = {
	args: readonly string[];
	/** What the agents said, oldest first. */
	lines(): Promise<{agent: string; text: string}[]>;
	/** Gives the task to a subchat of this chat; its name. The report comes back to the table. */
	start(task: ProfileTask): Promise<string>;
};
type TableSource = (id: string, ctx: Pick<CommandContext, 'signal' | 'caller' | 'origin'>) => ProfileTable;

type SessionHandlers = {
	sessions(id: string, limit: number): Promise<ProfileSessionInfo[]>;
	resume(sessionId: string, ctx: CommandContext): Promise<void>;
};

const NOT_LOADED = 'The chat module is not loaded';
const SOURCES_MAX = 32;

let opener: Opener | undefined;
let tables: TableSource | undefined;
let handlers: SessionHandlers | undefined;
const sources = new Map<string, ChatProfileSource>();

export function setProfileOpener(open: Opener | undefined): void {
	opener = open;
}

export function setProfileSessions(next: SessionHandlers | undefined): void {
	handlers = next;
}

/** Set by the chat host, so only where one runs (yena's service). */
export function setProfileTables(next: TableSource | undefined): void {
	tables = next;
}

/** The chat of the profile `id` that the user has open now; only for the user's own commands. */
export function profileTable(id: string, ctx: Pick<CommandContext, 'signal' | 'caller' | 'origin'>): ProfileTable {
	if (!tables) throw new Error("Module chats take tasks only in yena's service; none runs here");
	return tables(id, ctx);
}

export async function openProfileChat(profile: ChatProfile, ctx: CommandContext): Promise<void> {
	const checked = checkProfile(profile);
	if (!opener) throw new Error(NOT_LOADED);
	await opener(checked, ctx);
}

// Returns an unregister function, or undefined when the source is refused.
export function registerChatProfile(src: ChatProfileSource): (() => void) | undefined {
	const ok =
		typeof src === 'object' &&
		src !== null &&
		typeof src.id === 'string' &&
		PROFILE_ID_RE.test(src.id) &&
		src.id !== 'yena' &&
		typeof src.owner === 'string' &&
		PROFILE_ID_RE.test(src.owner) &&
		typeof src.build === 'function';
	if (!ok || sources.has(src.id) || sources.size >= SOURCES_MAX) return undefined;
	const entry: ChatProfileSource = {id: src.id, owner: src.owner, build: src.build};
	sources.set(entry.id, entry);
	return () => {
		if (sources.get(entry.id) === entry) sources.delete(entry.id);
	};
}

export const resolveProfile = (id: string): ChatProfileSource | undefined => sources.get(id);

export async function profileSessions(id: string, limit = 50): Promise<ProfileSessionInfo[]> {
	if (!handlers) throw new Error(NOT_LOADED);
	return handlers.sessions(id, Math.max(0, Math.min(Math.floor(limit), 1000)));
}

export async function resumeProfileChat(sessionId: string, ctx: CommandContext): Promise<void> {
	if (!handlers) throw new Error(NOT_LOADED);
	await handlers.resume(sessionId, ctx);
}
