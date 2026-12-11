import type {CommandContext} from '../../../src/api.js';
import type {Origin} from './contract/provider.js';

// A call with a signal is not the user at the keyboard; anything but the assistant (a missing caller included) is unattended.
export const isAssistantCaller = (caller: unknown): boolean => caller === 'yena';

// A line from a paired yena app (`origin: 'ui'`) is the user at the app's keyboard, though it runs with a signal.
export const originOf = (ctx: Pick<CommandContext, 'signal' | 'caller' | 'origin'>): Origin => {
	if (ctx.signal === undefined || ctx.origin === 'ui') return 'user';
	return isAssistantCaller(ctx.caller) ? 'assistant' : 'unattended';
};
