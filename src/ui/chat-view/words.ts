import type {ChatMode} from '../../public.js';

/** What the chat tells in its rows. */
export const STARTING_SHELL_NOTICE = 'The session is starting; run shell lines once it is ready';

export const BUSY_HINT = 'Wait for the answer or press Esc to interrupt';

export const COMMAND_WAIT_NOTICE = 'Commands run between answers; wait for this one or press Esc, then press Enter again';

export const CONSOLE_BUSY_NOTICE = 'The console cannot take a command now; press Enter again in a moment';

export const ESC_AGAIN_HINT = 'Press Esc again to interrupt';

export const ESC_CONFIRM_AFTER_MS = 10_000;

export const ESC_AGAIN_MS = 2_000;

// A stray Esc (for example a mouse report split by the terminal) must not end a long turn: after the
// first seconds of a turn an interrupt needs a second Esc (TASK-30).
export function escapeInterrupts(now: number, turnSince: number, armedAt: number | undefined): boolean {
	if (now - turnSince < ESC_CONFIRM_AFTER_MS) return true;
	return armedAt !== undefined && now - armedAt <= ESC_AGAIN_MS;
}

export const NEW_CHAT_TITLE = 'New chat';

export const newTitleOf = (noun: string): string => `New ${noun}`;

export const MODE_NAME: Record<ChatMode, string> = {default: 'default', acceptEdits: 'accept-edits', sandbox: 'sandbox', plan: 'plan', auto: 'auto'};
