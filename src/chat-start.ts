import type {ChatController} from './contract/events.js';
import type {ChatMode} from './contract/permission.js';
import type {ChatViewProps, WaitingViewProps} from './public-ui.js';

export const STARTING_STATUS = 'starting session…';

export type StartHandoff = {text: string; cursor: number; queue: readonly string[]; branch?: string};

export type StartPhase =
	| {kind: 'starting'; handoff?: StartHandoff}
	| {kind: 'waiting'; wait: Omit<WaitingViewProps, 'host'>; handoff?: StartHandoff}
	| {kind: 'ready'; props: ChatViewProps; handoff?: StartHandoff};

export type StartStore = {
	get(): StartPhase;
	set(next: StartPhase): void;
	subscribe(cb: () => void): () => void;
	bind(snapshot: () => StartHandoff): () => void;
};

// The view that is replaced on a phase change owns the typed text, so the store takes it from the
// bound view just before the switch and hands it to the next one.
export function createStartStore(initial: StartPhase): StartStore {
	let phase = initial;
	let snapshot: (() => StartHandoff) | undefined;
	const listeners = new Set<() => void>();
	return {
		get: () => phase,
		set: next => {
			const handoff = snapshot?.() ?? phase.handoff;
			phase = handoff ? {...next, handoff} : next;
			for (const l of [...listeners]) l();
		},
		subscribe: cb => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		bind: read => {
			snapshot = read;
			return () => {
				if (snapshot === read) snapshot = undefined;
			};
		},
	};
}

export function createStartingController(o: {mode: ChatMode; model?: string; title?: string}): ChatController {
	const refuse = (): never => {
		throw new Error(STARTING_STATUS);
	};
	return {
		state: 'idle',
		sessionId: undefined,
		model: o.model,
		needsNewSession: false,
		mode: o.mode,
		title: o.title,
		pendingPermissions: [],
		queued: [],
		setQueued: () => {},
		setMode: () => {},
		answerPermission: () => false,
		send: refuse,
		interrupt: async () => refuse(),
		reset: () => {},
		close: () => {},
		subscribe: () => () => {},
	};
}
