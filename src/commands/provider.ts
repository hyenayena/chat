import type {CommandContext, Logger, Subcommand} from '../../../../src/api.js';
import {type ChatProvider, type ChatSession, isInteractive, type Origin, type ProviderCommand} from '../contract/provider.js';
import {type ChatHub, type HeldChat, sendRefused} from '../hub.js';
import {originOf} from '../origin.js';
import type {Prefs} from '../prefs.js';
import {COMMAND_NAME, NO_CHAT, OWN_NAMES} from './spec.js';
import {passthroughDescription, passthroughUsage, plain} from './passthrough.js';

export type ProviderCommandsScope = {
	log: Logger;
	prefs: Prefs;
	hub: ChatHub;
	live: () => {provider: ChatProvider; session: ChatSession} | undefined;
	gateSend: (held: HeldChat, origin: Origin) => void;
};

/** The provider's own commands under `chat`. */
export function providerCommands({log, prefs, hub, live, gateSend}: ProviderCommandsScope) {
	const passthroughHints = (): {label: string; hints: readonly ProviderCommand[]} => {
		const open = live();
		let provider: ChatProvider | undefined = open?.provider;
		if (!provider) {
			try {
				provider = prefs.defaultProvider();
			} catch {
				return {label: 'Chat', hints: []};
			}
		}
		const known = open?.session.commands;
		return {label: provider.label, hints: known && known.length > 0 ? known : provider.commandHints()};
	};

	const passthroughSubcommands = (): Subcommand[] => {
		const {label, hints} = passthroughHints();
		return hints
			.filter(c => COMMAND_NAME.test(c.name) && !OWN_NAMES.has(c.name))
			.map(c => ({name: c.name, description: passthroughDescription(c.description, label), ...passthroughUsage(c.name, c.argumentHint, label)}));
	};

	const runPassthrough = async (name: string, args: string[], ctx: CommandContext): Promise<void> => {
		if (!COMMAND_NAME.test(name)) throw new Error(`Unknown subcommand "${plain(name).slice(0, 64)}". See "chat help"`);
		const held = hub.current;
		const session = live()?.session;
		if (!session) throw new Error(NO_CHAT);
		const known = session.commands ?? [];
		if (known.length > 0 && !known.some(c => c.name === name)) {
			throw new Error(`Unknown command "${name}" of the open chat. Type "chat " in the console to see the list.`);
		}
		if (session.state === 'running') throw new Error('yena is still answering; wait or press Esc in the chat.');
		// The service's chat (a yena app's line): only the user sends it commands; a window's own chat has its gate.
		if (held?.opened?.session === session) gateSend(held, originOf(ctx));
		else if (!isInteractive(originOf(ctx))) throw new Error(sendRefused());
		session.send(`/${name}${args.length > 0 ? ` ${args.join(' ')}` : ''}`, {command: true});
		log.info('chat command sent', {command: name, args: args.length});
		ctx.print(`Sent /${name} to the chat`);
	};

	return {passthroughSubcommands, runPassthrough};
}
