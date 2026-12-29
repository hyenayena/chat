import type {CommandContext, Logger} from '../../../../src/api.js';
import {type PickerItem, printStyled} from '../deps/core.js';
import {usageLines} from '../contract/usage.js';
import {errClass} from '../log.js';
import {chatProvider, chatProviders} from '../registry.js';
import {ago} from '../ui/picker-model.js';
import {MCP_USAGE, NO_CHAT, STOP_USAGE} from './spec.js';
import {plain} from './passthrough.js';
import {runningLine} from './text.js';
import type {ChatProvider, ChatSession} from '../public.js';

export type WorkCommandsScope = {
	log: Logger;
	live: () => {provider: ChatProvider; session: ChatSession} | undefined;
	activeProvider: () => Promise<ChatProvider>;
	pick: (ctx: CommandContext, what: {title: string; empty: string; action: string; items: PickerItem[]}) => Promise<string | undefined>;
};

/** What runs beside the answer: tasks, MCP servers, sessions. */
export function workCommands({log, live, activeProvider, pick}: WorkCommandsScope) {
	const tasksCmd = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 0) throw new Error('Usage: chat tasks');
		const session = live()?.session;
		if (!session) throw new Error(NO_CHAT);
		if (session.tasks === undefined || typeof session.stopTask !== 'function') {
			ctx.print('The open chat has no tasks');
			return;
		}
		const now = Date.now();
		const tasks = [...session.tasks].sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'));
		const picked = await pick(ctx, {
			title: 'Tasks (Enter stops a running one)',
			empty: 'No tasks in this chat yet',
			action: 'stop',
			items: tasks.map(t => ({
				id: t.id,
				label: t.description,
				meta: `${t.status}${t.background ? ' · background' : ''} · ${ago(t.startedAt, now)}`,
			})),
		});
		const task = tasks.find(t => t.id === picked);
		if (!task) return;
		if (task.status !== 'running') {
			ctx.print(`That task already ${task.status}${task.summary ? `: ${plain(task.summary).slice(0, 200)}` : ''}`);
			return;
		}
		await session.stopTask(task.id);
		ctx.print(`Stopping "${plain(task.description).slice(0, 80)}"`);
	};

	const mcpCmd = async (args: string[], ctx: CommandContext): Promise<void> => {
		const session = live()?.session;
		if (args[0] === 'reconnect') {
			if (args.length !== 2) throw new Error(MCP_USAGE);
			if (!session) throw new Error(NO_CHAT);
			if (typeof session.reconnectMcp !== 'function') {
				ctx.print('The open chat has no MCP servers');
				return;
			}
			await session.reconnectMcp(args[1]!);
			ctx.print(`Reconnected ${plain(args[1]!)}`);
			return;
		}
		if (args.length > 0) throw new Error(MCP_USAGE);
		if (session && typeof session.mcpStatus !== 'function') {
			ctx.print('The open chat has no MCP servers');
			return;
		}
		const status = session ? await session.mcpStatus!().catch(err => void log.warn('MCP status not read', {err: errClass(err)})) : undefined;
		if (!status) {
			ctx.print('MCP servers connect when a chat sends its first message; send one and run "chat mcp" again.');
			return;
		}
		if (status.length === 0) {
			ctx.print('No MCP servers are configured for this chat.');
			return;
		}
		for (const s of status) ctx.print(`${plain(s.name)}: ${plain(s.status)}${s.error ? ` (${plain(s.error).slice(0, 120)})` : ''}`);
	};

	const sessionCmd = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 0) throw new Error('Usage: chat session');
		const opened = live();
		const provider = opened?.provider ?? (await activeProvider());
		const session = opened?.session;
		ctx.print(`Provider: ${plain(provider.label)}`);
		for (const row of await provider.describe(session)) ctx.print(`${row.label}: ${row.value}`);
		if (session?.usage) {
			ctx.print('Tokens in this chat (since it opened):');
			for (const l of usageLines(session.usage)) ctx.print(`  ${l}`);
		}
	};

	const sessionsCmd = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 0) throw new Error('Usage: chat sessions');
		let starting = false;
		let shown = 0;
		for (const entry of chatProviders()) {
			const state = await chatProvider(entry.id)!.running();
			starting ||= state.starting;
			for (const info of state.sessions) {
				printStyled(ctx, [runningLine(info)]);
				shown++;
			}
		}
		if (shown === 0) ctx.print(starting ? 'A session is starting.' : 'No session is running.');
	};

	const stopCmd = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 1) throw new Error(STOP_USAGE);
		let failure: unknown;
		for (const entry of chatProviders()) {
			try {
				const result = await chatProvider(entry.id)!.stop(args[0]);
				if (result) {
					ctx.print(`Stopped the ${result.kind} (${result.via === 'socket' ? 'asked to stop' : 'process ended'}).`);
					return;
				}
			} catch (err) {
				failure ??= err;
			}
		}
		if (failure) throw failure;
		ctx.print('No session is running.');
	};

	return {tasksCmd, mcpCmd, sessionCmd, sessionsCmd, stopCmd};
}
