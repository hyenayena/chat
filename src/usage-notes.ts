import type {AgentRuns, TurnUsage} from './contract/usage.js';

/**
 * What the models take, as it is told by whoever starts them, the same for every provider. The `usage` module keeps it;
 * without that module it is only passed on to nobody.
 */
export type UsageNote = Omit<TurnUsage, 'agents'> & {
	provider: string;
	/** What it was for: `chat`, `subchat`, or an extra call yena makes itself (`EXTRA_CALLS`). */
	purpose: string;
	/** The role in a team. */
	role?: string;
	/** The session of the user's chat it belongs to. */
	session?: string;
	/** The work it was for, as the console names it (s1.2). */
	work?: string;
	/** It is what the provider's own agents of one type took, and how their runs went. */
	agent?: AgentRuns & {type: string};
};

/** Calls of a model that no message asked for; each can be switched off. */
export const EXTRA_CALLS = {
	auto: 'auto mode asks a second model about an action (off: you are asked)',
	router: 'a small model picks the model for a message (off: the chosen one answers)',
	character: 'the characters of a module chat speak through models of their own',
} as const;
export type ExtraCall = keyof typeof EXTRA_CALLS;

type Gate = (what: 'work' | 'follow-up' | ExtraCall, provider: string) => string | undefined;

const listeners = new Set<(n: UsageNote) => void>();
let gate: Gate | undefined;

export function onUsage(cb: (n: UsageNote) => void): () => void {
	listeners.add(cb);
	return () => void listeners.delete(cb);
}

export function noteUsage(n: UsageNote): void {
	for (const cb of listeners) cb(n);
}

export function setUsageGate(next: Gate): () => void {
	gate = next;
	return () => {
		if (gate === next) gate = undefined;
	};
}

/** Why this may not start a model now (the user's limits and switches); undefined: it may. The user's own messages never ask. */
export const usageRefusal: Gate = (what, provider) => gate?.(what, provider);
