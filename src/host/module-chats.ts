import type {Logger} from '../../../../src/api.js';
import type {ChatProfile} from '../contract/profile.js';
import type {ChatProvider} from '../contract/provider.js';
import {TABLE_LIMITS, tableEntry, type TableEntry} from '../contract/table-log.js';
import type {ProfileStore} from '../profile-store.js';
import type {Held} from './held.js';

/** A module chat's session goes in the profile store as its view in a window would bind it (the session is here). */
export function bindProfile(held: Held, profile: ChatProfile, store: ProfileStore, log: Logger): void {
	held.profile = profile;
	const session = held.opened.session;
	const failed = (err: unknown): void => log.warn('chat host profile record failed', {err: err instanceof Error ? err.name : 'error'});
	let bound: string | undefined;
	held.unbind = session.subscribe(e => {
		if (e.type === 'ui' && e.event.kind === 'session' && bound !== e.event.sessionId) {
			bound = e.event.sessionId;
			store.bind(bound, {id: profile.id, owner: profile.owner, ...(profile.noun !== undefined && {noun: profile.noun}), args: profile.args ?? []}).catch(failed);
		} else if (e.type === 'sent') {
			const id = session.sessionId;
			if (id) store.touch(id).catch(failed);
		}
	});
}

/** What was said at the table of a module chat, for its provider when the chat is opened again. */
export async function tableOf(provider: ChatProvider, session: string, store: ProfileStore): Promise<TableEntry[]> {
	// All of it: a line is kept with the number of the message it came after.
	const [history, records] = await Promise.all([provider.history(session, {limit: Number.MAX_SAFE_INTEGER}), store.lines(session)]);
	const out: TableEntry[] = [];
	let n = 0;
	for (const m of history) {
		if (m.role !== 'user') continue;
		n++;
		out.push(tableEntry(m.text));
		for (const l of records) if (l.n === n && !('kind' in l)) out.push({who: 'agent', agent: l.agent, text: l.text});
	}
	return out.slice(-TABLE_LIMITS.kept);
}
