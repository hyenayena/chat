import type {Logger} from '../../../../src/api.js';
import type {ShellRun} from '../contract/shell-context.js';
import {createShellRunner} from '../shell-run.js';
import type {Client, Held} from './held.js';
import {scrubDeep} from './wire.js';

const SHELLS_PER_CLIENT = 2;

/** A `!` line of a window's chat, run in its project folder here; output streams back, redacted like the chat. */
export function runShell(client: Client, held: Held, id: string, command: string, log: Logger): void {
	const scrub = held.opened.scrub;
	const done = (run: ShellRun): void => client.send({t: 'shell.done', id, run: scrubDeep(run, scrub)});
	const failed = (error: string): void => done({command, stdout: '', stderr: '', outcome: 'failed', error, truncated: false, ms: 0});
	if (client.shells.has(id)) return;
	if (client.shells.size >= SHELLS_PER_CLIENT) return failed('Too many shell lines are running');
	const ac = new AbortController();
	client.shells.set(id, ac);
	const run = createShellRunner({cwd: held.opened.projectDir, log: log});
	log.info('chat shell line', {client: client.id});
	void run({command, signal: ac.signal, onOutput: (stream, text) => client.send({t: 'shell.out', id, stream, text: scrub(text)})}).then(
		r => {
			client.shells.delete(id);
			done(r);
		},
		err => {
			client.shells.delete(id);
			failed(err instanceof Error ? err.message : 'failed');
		},
	);
}
