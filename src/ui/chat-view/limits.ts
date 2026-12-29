import type {ChatController} from '../../public.js';
import type {Clock} from '../../public.js';
import type {ChatSession, ProviderCommand} from '../../contract/provider.js';

export const providerCommands = (controller: ChatController): readonly ProviderCommand[] => (controller as Partial<Pick<ChatSession, 'commands'>>).commands ?? [];

export const MAX_QUEUED = 20;

export const MAX_UNDO = 100;

export const MAX_TIMER_MS = 2_000_000_000;

export function armExpiry(atMs: number, clock: Clock, fire: () => void, maxMs = MAX_TIMER_MS): () => void {
	let timer: NodeJS.Timeout | undefined;
	const arm = (): void => {
		const wait = atMs - clock.now();
		if (wait <= 0) return;
		timer = setTimeout(() => {
			fire();
			arm();
		}, Math.min(wait, maxMs));
		timer.unref();
	};
	arm();
	return () => clearTimeout(timer);
}

export const MENTION_ROWS = 6;

export const COMMAND_LIST_MS = 1000;
