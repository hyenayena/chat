let most: number | undefined;

/** How many chats of one provider may work at once; undefined: as many as the user wants, which is the default. */
export const chatLimit = (): number | undefined => most;

/** Set by the chat host from the Chat settings. */
export function setChatLimit(n: number | undefined): void {
	most = n;
}
