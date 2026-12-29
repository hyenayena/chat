/** Who wants to know that a chat ended. */
export class CloseListeners {
	readonly #by = new Map<string, Set<() => void>>();

	add(chat: string, cb: () => void): void {
		const set = this.#by.get(chat) ?? new Set();
		this.#by.set(chat, set.add(cb));
	}

	delete(chat: string, cb: () => void): void {
		this.#by.get(chat)?.delete(cb);
	}

	fire(chat: string, failed: (err: unknown) => void): void {
		const set = this.#by.get(chat);
		this.#by.delete(chat);
		for (const cb of set ?? []) {
			try {
				cb();
			} catch (err) {
				failed(err);
			}
		}
	}
}
