import type {CommandContext} from '../../../src/api.js';
import type {FollowUp} from './contract/follow-up.js';

export type FollowUpRequest = Omit<FollowUp, 'kind'>;

/** The way of a module's events into one chat of yena's service: the chat they were started from, for as long as it is open. */
export type FollowUpChannel = {
	/** False: it does not go in now (a question waits, the turns are used up); `onReady` tells when to try again. */
	push(item: FollowUpRequest): boolean;
	onReady(cb: () => void): () => void;
	onClosed(cb: () => void): () => void;
	scrub(text: string): string;
};
export type FollowUpTarget = {channel: FollowUpChannel} | {refused: string};

export type CallerContext = Pick<CommandContext, 'signal' | 'caller' | 'origin'>;
type Source = (ctx: CallerContext) => FollowUpTarget | undefined;

let source: Source | undefined;

/** Set by the chat host, so only where one runs (yena's service). */
export function setFollowUpSource(next: Source | undefined): void {
	source = next;
}

/**
 * Where the events of what this command starts go: the chat whose assistant runs it, or the user's current one.
 * Undefined where chats do not run in yena's service: the module then uses `postToChat`, as any module message.
 */
export const followUps = (ctx: CallerContext): FollowUpTarget | undefined => source?.(ctx);

const bound = new Set<string>(['subchat']);

/**
 * Command lines that must know the chat they come from ("monitor start"): a chat in yena's service runs them there and
 * not in the window that shows it, which would lose it on the way.
 */
export function bindToChat(line: string): void {
	bound.add(line);
}

export const isBoundToChat = (line: string): boolean => {
	const words = line.trim().split(/\s+/).join(' ');
	return [...bound].some(b => words === b || words.startsWith(`${b} `));
};
