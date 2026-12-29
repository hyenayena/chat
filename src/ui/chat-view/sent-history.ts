/** What the user sent, for the arrows and the search. */
export const MAX_HISTORY = 200;

/** Where the sent messages outlive the window (the yena app's own folder). */
export type SentHistory = {load: () => string[]; add: (text: string) => void};

export const sentHistory: string[] = [];

export let keepSent: ((text: string) => void) | undefined;

export const rememberSent = (text: string): void => {
	if (sentHistory.at(-1) === text) return;
	sentHistory.push(text);
	if (sentHistory.length > MAX_HISTORY) sentHistory.shift();
	keepSent?.(text);
};

export const clearSentHistory = (): void => {
	sentHistory.length = 0;
	keepSent = undefined;
};

/** The messages of earlier runs, kept where the window runs; read once, at its first chat. */
export function restoreSentHistory(store: SentHistory): void {
	if (keepSent) return;
	sentHistory.unshift(...store.load());
	sentHistory.splice(0, Math.max(0, sentHistory.length - MAX_HISTORY));
	keepSent = text => store.add(text);
}
