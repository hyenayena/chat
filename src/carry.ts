import type {ChatSession, OpenedChat, OpenRequest} from './contract/provider.js';
import {SHELL_LIMITS} from './contract/shell-context.js';

/** The summary of the chat before (`OpenRequest.carry`) goes with the first message that is no command. */
export function carryInto(session: ChatSession, carry: string): void {
	const send = session.send.bind(session);
	session.send = (text, opts) => {
		if (opts?.command || text.startsWith('/')) return send(text, opts);
		const context = [carry, ...(opts?.context === undefined ? [] : [opts.context])].join('\n\n').slice(0, SHELL_LIMITS.contextChars);
		// A message the chat refuses is sent again, with it.
		send(text, {...opts, context});
		session.send = send;
	};
}

/** Opens a chat without its carry, which no provider has to know, and puts it into what opened. */
export async function openCarrying<R extends OpenedChat | undefined>(req: OpenRequest, open: (req: OpenRequest) => Promise<R>): Promise<R> {
	const {carry, ...rest} = req;
	const opened = await open(rest);
	if (opened && carry !== undefined) carryInto(opened.session, carry);
	return opened;
}
