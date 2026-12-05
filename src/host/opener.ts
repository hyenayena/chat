import type {Origin} from '../contract/provider.js';

let opener: ((origin: Origin) => Promise<void>) | undefined;

/** Set by the chat host when it runs in this process (yena's service). */
export function setHostOpener(fn: ((origin: Origin) => Promise<void>) | undefined): void {
	opener = fn;
}

/** Opens a new chat in yena's service, replacing the one there; throws where no chat host runs (a window). */
export async function newHostChat(origin: Origin): Promise<void> {
	if (!opener) throw new Error("Chats open in yena's service only where it runs");
	await opener(origin);
}
