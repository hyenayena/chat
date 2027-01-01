import type {ChatProvider} from './contract/provider.js';

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const LABEL_MAX = 40;

const entries: {id: string; provider: ChatProvider}[] = [];

const valid = (p: ChatProvider): boolean =>
	typeof p === 'object' &&
	p !== null &&
	typeof p.id === 'string' &&
	ID.test(p.id) &&
	typeof p.label === 'string' &&
	p.label.length > 0 &&
	p.label.length <= LABEL_MAX &&
	typeof p.open === 'function' &&
	typeof p.admit === 'function' &&
	typeof p.ask === 'function';

let preferred: (() => Promise<ChatProvider | undefined>) | undefined;

/** How to find the provider of a chat that names none; the chat module sets it from its settings. */
export const setPreferredProvider = (find: typeof preferred): void => {
	preferred = find;
};

/** The provider for a chat that names none. No provider is preferred by its name; undefined: none is installed. */
export const preferredProvider = async (): Promise<ChatProvider | undefined> => (await preferred?.()) ?? entries[0]?.provider;

let gone: ((id: string) => void) | undefined;

/** Told when a provider is unregistered (its module's reload), so its chats wait for the next one. */
export function onProviderGone(listener: ((id: string) => void) | undefined): void {
	gone = listener;
}

let came: ((id: string) => void) | undefined;

/** Told when a provider is registered, so the chats it had can come back. */
export function onProviderCame(listener: ((id: string) => void) | undefined): void {
	came = listener;
}

export function registerChatProvider(p: ChatProvider): (() => void) | undefined {
	if (!valid(p) || entries.some(e => e.id === p.id)) return undefined;
	const entry = {id: p.id, provider: p};
	entries.push(entry);
	try {
		came?.(entry.id);
	} catch {
		// quiet: a listener's failure must not keep the provider out
	}
	return () => {
		const at = entries.indexOf(entry);
		if (at < 0) return;
		entries.splice(at, 1);
		try {
			gone?.(entry.id);
		} catch {
			// quiet: a listener's failure must not keep the provider registered
		}
	};
}

export const chatProviders = (): readonly {id: string; label: string}[] => entries.map(e => ({id: e.id, label: e.provider.label}));

export const chatProvider = (id: string): ChatProvider | undefined => entries.find(e => e.id === id)?.provider;
