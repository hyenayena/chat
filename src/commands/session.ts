import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {CommandContext, Logger} from '../../../../src/api.js';
import {carryTail, formatCarry} from '../contract/carry.js';
import type {ChatHub} from '../hub.js';
import {errClass} from '../log.js';
import {originOf} from '../origin.js';
import {plain} from './passthrough.js';
import type {ChatCommandDeps} from '../commands.js';
import type {ChatProvider, ChatSession} from '../public.js';
import type {PickerItem} from '../deps/core.js';

export type SessionCommandsScope = {
	deps: ChatCommandDeps;
	log: Logger;
	hub: ChatHub;
	live: () => {provider: ChatProvider; session: ChatSession} | undefined;
	activeProvider: () => Promise<ChatProvider>;
	prefsFor: (provider: ChatProvider) => Promise<{mode?: (typeof provider.modes)[number]; keep: boolean}>;
	remember: (ctx: CommandContext) => void;
	currentSessionId: (provider: ChatProvider) => Promise<string | undefined>;
	pick: (ctx: CommandContext, what: {title: string; empty: string; action: string; items: PickerItem[]}) => Promise<string | undefined>;
	refuseBound: (sessionId: string, what?: string) => Promise<void>;
};

/** What is done with the open session: fork, rewind, rename, export, copy. */
export function sessionCommands({deps, log, hub, live, activeProvider, prefsFor, remember, currentSessionId, pick, refuseBound}: SessionCommandsScope) {
	const forkChat = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 0) throw new Error('Usage: chat fork');
		remember(ctx);
		const provider = await activeProvider();
		const id = await currentSessionId(provider);
		if (!id) throw new Error('There is no chat to fork yet; send a message first.');
		await refuseBound(id);
		log.info('chat fork requested', {session8: id.slice(0, 8)});
		await hub.replaceChat(provider, {origin: originOf(ctx), fresh: false, resume: id, fork: true, ...(await prefsFor(provider))}, ctx);
	};

	/** The chat before in short, for the new one (`chat new --carry`). */
	const carryChat = async (ctx: CommandContext): Promise<{carry: string; notice: string}> => {
		const provider = await activeProvider();
		const id = await currentSessionId(provider);
		if (!id) throw new Error('There is no chat to carry over yet.');
		await refuseBound(id, 'Carrying over is');
		if (live()?.session.state === 'running') throw new Error('yena is still answering; wait or press Esc in the chat.');
		ctx.print('Summarizing the chat for the new one…');
		const started = Date.now();
		const title = plain((await provider.title(id)) ?? 'Chat').slice(0, 120);
		let summary: string | undefined;
		try {
			summary = (await provider.summarize?.(id, {origin: originOf(ctx), ...(ctx.signal && {signal: ctx.signal})}))?.trim();
		} catch (err) {
			if (ctx.signal?.aborted) throw err;
			log.warn('chat not summarized', {session8: id.slice(0, 8), errClass: errClass(err)});
		}
		const written = summary !== undefined && summary !== '';
		const text = written ? summary! : carryTail(await provider.history(id, {limit: 40}));
		if (text === '') throw new Error('The chat has no messages to carry over yet.');
		log.info('chat carried over', {session8: id.slice(0, 8), chars: text.length, summarized: written, ms: Date.now() - started});
		const what = written ? 'Of that one it knows only this' : 'No summary could be written, so of that one it knows only the last messages';
		return {carry: formatCarry(title, text), notice: `This chat goes on from "${title}". ${what}:\n\n${plain(text)}`.slice(0, 2000)};
	};

	const rewindChat = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 0) throw new Error('Usage: chat rewind');
		remember(ctx);
		const opened = live();
		const id = opened?.session.sessionId;
		if (!opened || !id) throw new Error('There is no open chat to rewind yet.');
		await refuseBound(id);
		const provider = opened.provider;
		if (opened.session.state === 'running') throw new Error('yena is still answering; wait or press Esc in the chat.');
		const prompts = (await provider.prompts(id)).reverse();
		const picked = await pick(ctx, {
			title: 'Rewind to before…',
			empty: 'Nothing to rewind to yet',
			action: 'rewind',
			items: prompts.map((p, i) => ({id: p.uuid, label: p.text, meta: i === 0 ? 'latest' : `${i + 1} back`})),
		});
		const target = prompts.find(p => p.uuid === picked);
		if (!target) return;
		const rewindFiles = opened.session.rewindFiles?.bind(opened.session);
		const files = rewindFiles
			? await rewindFiles(target.uuid).catch((err: unknown) => ({canRewind: false, error: err instanceof Error ? err.message : String(err)}))
			: {canRewind: false, error: 'this chat cannot restore files'};
		ctx.print(
			files.canRewind
				? `Rewound: files restored${'filesChanged' in files && files.filesChanged ? ` (${files.filesChanged.length} changed)` : ''}`
				: `Rewound the conversation; files were not restored: ${plain(files.error ?? 'unknown reason').slice(0, 200)}`,
		);
		log.info('chat rewind', {session8: id.slice(0, 8), files: files.canRewind});
		const origin = originOf(ctx);
		const prefsNow = await prefsFor(provider);
		if (target.parentUuid === null) await hub.replaceChat(provider, {origin, fresh: true, draft: target.text, ...prefsNow}, ctx);
		else {
			await hub.replaceChat(
				provider,
				{origin, fresh: false, resume: id, fork: true, resumeAt: target.parentUuid, historyUntil: target.uuid, draft: target.text, ...prefsNow},
				ctx,
			);
		}
	};

	const renameChat = async (args: string[], ctx: CommandContext): Promise<void> => {
		const name = args.join(' ').trim();
		if (!name || name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('Usage: chat rename <name…> (up to 120 characters)');
		const provider = await activeProvider();
		const id = await currentSessionId(provider);
		if (!id) throw new Error('There is no chat to rename yet; send a message first.');
		await provider.rename(id, name);
		ctx.print(`Renamed the chat to "${name}"`);
	};

	const exportChat = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 1) throw new Error('Usage: chat export [file]');
		const provider = await activeProvider();
		const id = await currentSessionId(provider);
		if (!id) throw new Error('There is no chat to export yet.');
		const projectDir = provider.projectDir();
		const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
		const target = args[0] ? path.resolve(projectDir, args[0]) : path.join(deps.dataDir, 'exports', `${stamp}-${id.slice(0, 8)}.md`);
		const inside = [projectDir, deps.dataDir].some(root => target.startsWith(path.resolve(root) + path.sep));
		if (!inside) throw new Error('Export files go inside the project or the chat data directory');
		const messages = await provider.history(id, {limit: Number.MAX_SAFE_INTEGER});
		if (messages.length === 0) throw new Error('The chat has no messages to export yet.');
		const title = (await provider.title(id)) ?? 'Chat';
		const body = [`# ${title}`, '', `Session \`${id}\`, exported ${new Date().toISOString()}.`, ''];
		for (const m of messages) body.push(m.role === 'user' ? '## You' : '## yena', '', m.text, '');
		await mkdir(path.dirname(target), {recursive: true});
		await writeFile(target, body.join('\n'), {flag: 'wx'}).catch((err: unknown) => {
			if ((err as {code?: unknown}).code === 'EEXIST') throw new Error(`"${target}" already exists`);
			throw err;
		});
		ctx.print(`Exported ${messages.length} messages to ${target}`);
	};

	const copyAnswer = async (args: string[], ctx: CommandContext): Promise<void> => {
		const n = args[0] === undefined ? 1 : Number(args[0]);
		if (args.length > 1 || !Number.isInteger(n) || n < 1) throw new Error('Usage: chat copy [n]');
		if (!ctx.copyToClipboard) throw new Error('This interface cannot reach the clipboard');
		const provider = await activeProvider();
		const id = await currentSessionId(provider);
		if (!id) throw new Error('There is no answer to copy yet.');
		const answers = (await provider.history(id, {limit: Number.MAX_SAFE_INTEGER})).filter(m => m.role === 'assistant');
		const answer = answers.at(-n);
		if (!answer) throw new Error(n === 1 ? 'There is no answer to copy yet.' : `There are only ${answers.length} answers.`);
		if (!ctx.copyToClipboard(answer.text)) throw new Error('The answer is too long for the terminal clipboard');
		ctx.print(`Copied ${n === 1 ? 'the last answer' : `answer ${n} back`} (${answer.text.length} characters) · not in the clipboard? Ctrl+X shows it to select`);
	};

	return {carryChat, rewindChat, forkChat, renameChat, exportChat, copyAnswer};
}
