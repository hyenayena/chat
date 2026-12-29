import type {ChatProvider} from './contract/provider.js';
import type {SubStore} from './host/subchat-store.js';
import type {ProfileStore} from './profile-store.js';
import type {RecentChats} from './recent-chats.js';

const LISTED = 60;

type Listed = Awaited<ReturnType<ChatProvider['sessions']>>[number];

/** The provider's last session that is the user's own chat: no subchat, no module chat. */
async function lastOwn(provider: ChatProvider, subs: SubStore, profiles: ProfileStore | undefined): Promise<Listed | undefined> {
	const bound = await profiles?.ids();
	for (const s of await provider.sessions(LISTED)) {
		if (!bound?.has(s.sessionId) && (await subs.get(s.sessionId))?.parent === undefined) return s;
	}
	return undefined;
}

export const lastOwnSession = async (provider: ChatProvider, subs: SubStore, profiles: ProfileStore | undefined): Promise<string | undefined> =>
	// quiet: without it a new chat opens
	(await lastOwn(provider, subs, profiles).catch(() => undefined))?.sessionId;

export type LastChat = {provider: ChatProvider; session: string};

export type LastChatDeps = {
	recent: RecentChats;
	subs: SubStore;
	profiles: ProfileStore;
	providers: () => readonly ChatProvider[];
	/** A chat open now, whose transcript may not be there yet. */
	isOpen: (provider: string, session: string) => boolean;
};

/**
 * The chat the user wrote in last, of any provider: a subchat stands for its main chat, a module chat is its module's to
 * open. Sessions that are gone are passed over.
 */
export async function lastWritten(deps: LastChatDeps): Promise<LastChat | undefined> {
	const providers = deps.providers();
	for (const chat of await deps.recent.list()) {
		const provider = providers.find(p => p.id === chat.provider);
		if (!provider) continue;
		// quiet: a chat whose records cannot be read stands for itself
		const session = (await deps.subs.get(chat.session).catch(() => undefined))?.parent ?? chat.session;
		// quiet: a chat whose records cannot be read is an ordinary one
		if (await deps.profiles.has(session).catch(() => false)) continue;
		// quiet: a session that is gone is passed over
		if (deps.isOpen(provider.id, session) || (await provider.title(session).catch(() => undefined)) !== undefined) return {provider, session};
	}
	return undefined;
}

/** Without a noted chat (none was written in since chat keeps the list): the newest own chat of all the providers. */
export async function newestOwn(deps: LastChatDeps): Promise<LastChat | undefined> {
	// quiet: a provider that cannot list its sessions has no last one
	const found = await Promise.all(deps.providers().map(async provider => ({provider, last: await lastOwn(provider, deps.subs, deps.profiles).catch(() => undefined)})));
	const newest = found.flatMap(f => (f.last ? [{provider: f.provider, last: f.last}] : [])).sort((a, b) => b.last.modified - a.last.modified)[0];
	return newest && {provider: newest.provider, session: newest.last.sessionId};
}
