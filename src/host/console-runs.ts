import {randomUUID} from 'node:crypto';
import type {CommandBridge, CommandRunRequest, CommandRunResult} from '../../../../src/api.js';
import {isBoundToChat} from '../follow-ups.js';
import type {Caller} from './caller.js';
import type {Client, Held} from './held.js';
import type {ClientFrame} from './wire.js';

type Run = {client: Client; req: CommandRunRequest; resolve: (r: CommandRunResult) => void; unabort: () => void};

const OFF: CommandRunResult = {status: 'off', output: 'Console commands are not available here.', truncated: false, ms: 0};

/** The console commands chats run: in a window that shows the chat, else in the service's own console. */
export class ConsoleRuns {
	/** The window that opened or joined last: a chat's console commands run there while it shows that chat. */
	window: Client | undefined;
	readonly #runs = new Map<string, Run>();
	readonly #own: CommandBridge | undefined;
	readonly #caller: Caller<Held>;

	constructor(own: CommandBridge | undefined, caller: Caller<Held>) {
		this.#own = own;
		this.#caller = caller;
	}

	/** A chat's console tools: the commands of a window that shows it (as when the chat ran in the window), else the service's own. */
	bridgeFor(held: () => Held | undefined): CommandBridge {
		return {
			list: () => this.#consoleClient(held())?.commands ?? this.#own?.list() ?? [],
			run: req => {
				const chat = held();
				if (chat && this.#own && isBoundToChat(req.line)) return this.#caller.run(chat, this.#own, req);
				const client = this.#consoleClient(chat);
				if (!client) return this.#own ? this.#own.run(req) : Promise.resolve(OFF);
				return new Promise(resolve => {
					const id = randomUUID();
					const onAbort = (): void => client.send({t: 'abort', id});
					req.signal?.addEventListener('abort', onAbort, {once: true});
					this.#runs.set(id, {client, req, resolve, unabort: () => req.signal?.removeEventListener('abort', onAbort)});
					client.send({t: 'run', id, line: req.line, caller: req.caller, ...(req.timeoutMs !== undefined && {timeoutMs: req.timeoutMs})});
				});
			},
		};
	}

	/** The window's answer: a command ended, or it asks the user something. */
	onFrame(client: Client, frame: Extract<ClientFrame, {t: 'ran' | 'ask'}>): void {
		const run = this.#runs.get(frame.id);
		if (!run || run.client !== client) return;
		if (frame.t === 'ran') {
			this.#runs.delete(frame.id);
			run.unabort();
			run.resolve(frame.result);
			return;
		}
		const confirm = run.req.confirm;
		const cid = frame.cid;
		void (confirm ? confirm(frame.req) : Promise.resolve(false)).then(
			ok => client.send({t: 'answer', id: frame.id, cid, ok: ok === true}),
			() => client.send({t: 'answer', id: frame.id, cid, ok: false}),
		);
	}

	/** The window is gone, and what it ran. */
	closed(client: Client): void {
		for (const [id, run] of this.#runs) {
			if (run.client !== client) continue;
			this.#runs.delete(id);
			run.unabort();
			run.resolve({status: 'aborted', output: 'The window that ran the command closed.', truncated: false, ms: 0});
		}
	}

	#consoleClient(held: Held | undefined): Client | undefined {
		const c = this.window;
		if (c && c.commands && !c.socket.destroyed && (c.held === undefined || c.held === held)) return c;
		for (const other of held?.clients ?? []) if (other.commands) return other;
		return undefined;
	}
}
