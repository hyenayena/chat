import {TEAM_LINE, type TeamNode, type TeamStatus} from '../contract/team-tree.js';
import type {WorkMark} from '../work.js';
import type {SubRecord} from './subchat-store.js';
import type {Sub} from './subchats.js';

/** The start of a text as one line. */
export const oneLine = (text: string): string => {
	const line = text.slice(0, TEAM_LINE * 4).replace(/\s+/g, ' ').trim();
	return line.length > TEAM_LINE ? `${line.slice(0, TEAM_LINE - 1)}…` : line;
};

// Accepted work is not shown at all.
const seen = (mark: WorkMark | undefined): Exclude<WorkMark, 'accepted'> | undefined => (mark === 'accepted' ? 'done' : mark);

function statusOf(sub: Sub): TeamStatus {
	if ((sub.chat?.opened.session.pendingPermissions.length ?? 0) > 0) return 'asks';
	switch (sub.status) {
		case 'queued':
			// With a session it has begun, and only its next message waits.
			return sub.session === undefined ? 'queued' : 'working';
		case 'starting':
		case 'working':
			return 'working';
		case 'waiting':
			return sub.mark === 'asks' ? 'asks' : 'waiting';
		case 'idle':
			return seen(sub.mark) ?? 'done';
		case 'failed':
			return 'failed';
		case 'stopped':
			// Work that was accepted is stopped to free its place.
			return sub.mark === 'asks' ? 'stopped' : (seen(sub.mark) ?? 'stopped');
	}
}

export function nodeOf(sub: Sub, now: number): TeamNode {
	const model = sub.model ?? sub.chat?.opened.session.model;
	return {
		id: sub.id,
		name: sub.name,
		...(sub.up !== undefined && {parent: sub.up}),
		title: sub.title,
		...(sub.role !== undefined && {role: sub.role}),
		provider: sub.provider.label,
		...(model !== undefined && {model}),
		status: statusOf(sub),
		...(sub.doing && {doing: sub.doing}),
		...(sub.given && {context: sub.given}),
		...(sub.plan && {plan: sub.plan}),
		ms: Math.max(0, sub.worked + (sub.since === undefined ? 0 : now - sub.since)),
		tokens: sub.tokens,
		agents: sub.called,
		...(sub.agentTokens > 0 && {agentTokens: sub.agentTokens}),
		...((sub.phase === 'answer' || sub.phase === 'queue') && {waits: Math.max(0, now - sub.phaseAt)}),
		...(sub.session !== undefined && {session: sub.session}),
	};
}

/** The work of a chat from before it was opened again; `back` are the subchats it has again. */
export function pastNodes(records: readonly SubRecord[], main: string, back: readonly Sub[], label: (provider: string) => string): TeamNode[] {
	const idOf = (session: string): string => back.find(s => s.session === session)?.id ?? `p${session}`.slice(0, 64);
	return records.flatMap((r): TeamNode[] =>
		r.name === undefined || r.mark === 'accepted'
			? []
			: [{
					id: idOf(r.session),
					name: r.name,
					...(r.parent !== undefined && r.parent !== main && {parent: idOf(r.parent)}),
					title: r.title,
					...(r.role !== undefined && {role: r.role}),
					provider: label(r.provider),
					...(r.model !== undefined && {model: r.model}),
					status: r.mark !== undefined && r.mark !== 'asks' ? r.mark : r.ended === 'failed' ? 'failed' : r.ended === undefined || r.mark === 'asks' ? 'stopped' : 'done',
					...(r.given !== undefined && {context: r.given}),
					ms: r.ms ?? 0,
					tokens: r.tokens ?? 0,
					agents: r.called ?? 0,
					...(r.agentTokens !== undefined && r.agentTokens > 0 && {agentTokens: r.agentTokens}),
					session: r.session,
				}],
	);
}
