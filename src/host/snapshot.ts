import {pausePlan, timePlan} from '../contract/plan.js';
import type {ChatSession, OpenedChat, Origin} from '../contract/provider.js';
import type {Held} from './held.js';
import type {Turn} from './turns.js';
import {type HostFrame, type OpenedInfo, ORIGINS, scrubDeep, type Snapshot} from './wire.js';

export function snapshotOf(s: ChatSession, scrub: (t: string) => string): Snapshot {
	const snap: Snapshot = {
		state: s.state,
		...(s.sessionId !== undefined && {sessionId: s.sessionId}),
		...(s.model !== undefined && {model: s.model}),
		needsNewSession: s.needsNewSession,
		mode: s.mode,
		...(s.title !== undefined && {title: s.title}),
		...(s.route && {route: s.route}),
		...(s.context && {context: s.context}),
		plan: [...(s.plan ?? [])],
		tasks: [...((s.tasks ?? []) as Snapshot['tasks'])].slice(0, 100),
		pendingPermissions: [...s.pendingPermissions].slice(0, 64),
		queued: [...(s.queued ?? [])].slice(0, 16),
		commands: [...(s.commands ?? [])].slice(0, 500),
		...(s.takesImages && {images: true as const}),
	};
	return scrubDeep(snap, scrub);
}

/** The snapshot with the times of the plan's steps. */
export const withTimes = (snap: Snapshot, held: Pick<Held, 'plan'>, now: number): Snapshot =>
	held.plan === undefined || snap.plan.length === 0 ? snap : {...snap, plan: pausePlan(timePlan(held.plan, snap.plan, now), now)};

const admitted = (opened: OpenedChat): Origin[] =>
	ORIGINS.filter(o => {
		try {
			opened.admitSend(o);
			return true;
		} catch {
			return false;
		}
	});

export const pinFrame = (name: string | undefined, scrub: (t: string) => string): HostFrame => ({t: 'pin', ...(name !== undefined && {name: scrub(name).slice(0, 200)})});

/** What a window learns of the chat it opened or joined; `since` is the last event it has, `turn` what a new one is shown from the events. */
export function openedInfo(held: Held, reattached: boolean, since: number | undefined, turn?: Turn): OpenedInfo {
	const o = held.opened;
	const log = held.log;
	const first = log.items[0]?.seq ?? log.seq + 1;
	// A window that comes back gets the events it missed, then the snapshot; one that missed more than is kept is told.
	const replay = turn ? 'replay' : since !== undefined && since <= log.seq ? (since + 1 >= first ? 'replay' : 'gap') : undefined;
	// A window that joins a chat with messages shows them: the session it is in now (a fresh chat has one after its first answer).
	const resume = reattached ? (o.session.sessionId ?? o.resume) : o.resume;
	return {
		providerId: held.provider.id,
		projectDir: o.projectDir,
		...(o.model !== undefined && {model: o.model}),
		...(o.account !== undefined && {account: o.account}),
		...(resume !== undefined && {resume}),
		...(reattached && {reattached: {startedAt: held.startedAt}}),
		admits: admitted(o),
		...(held.feeds && (held.feeds.shell || held.feeds.pin) && {feeds: {...(held.feeds.shell && {shell: {hasTmp: held.feeds.shell.hasTmp}}), ...(held.feeds.pin && {pin: true as const})}}),
		chat: held.id,
		seq: replay === 'replay' ? (turn?.since ?? since!) : log.seq,
		now: Date.now(),
		...(replay && {back: replay}),
	};
}
