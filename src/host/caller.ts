import {AsyncLocalStorage} from 'node:async_hooks';
import type {CommandBridge, CommandRunRequest, CommandRunResult} from '../../../../src/api.js';

const RETRY_MS = 300;
const BUSY_MAX_MS = 20_000;

export type Caller<T> = ReturnType<typeof createCaller<T>>;

/** Which chat's assistant runs the command that is running: commands bound to a chat read it (`bindToChat`). */
export function createCaller<T>() {
	const storage = new AsyncLocalStorage<T>();
	return {
		get: (): T | undefined => storage.getStore(),
		/** Runs the line in the service on behalf of `chat`. The console there runs one at a time: a busy one is tried again, the user asked once. */
		run: (chat: T, bridge: CommandBridge, req: CommandRunRequest): Promise<CommandRunResult> =>
			storage.run(chat, async () => {
				let agreed = false;
				const confirm = req.confirm && (async (q: Parameters<NonNullable<CommandRunRequest['confirm']>>[0]): Promise<boolean> => {
					if (q.question === undefined && agreed) return true;
					const ok = (await req.confirm!(q)) === true;
					if (q.question === undefined) agreed = ok;
					return ok;
				});
				const until = Date.now() + BUSY_MAX_MS;
				for (;;) {
					const r = await bridge.run({...req, ...(confirm && {confirm})});
					if (r.status !== 'busy' || Date.now() > until || req.signal?.aborted) return r;
					await new Promise(resolve => setTimeout(resolve, RETRY_MS));
				}
			}),
	};
}
