import {IMAGE_LIMITS} from '../contract/images.js';
import {readGitBranch} from '../git-head.js';
import {mentionFiles} from '../files.js';
import type {ChatHostDeps, Held} from './held.js';
import {readShown} from './pictures.js';
import {historyBefore} from './turns.js';
import {HISTORY_MAX, HISTORY_TEXT, type RpcOp} from './wire.js';

// A frame is at most 4 MiB: the transcript and the file list stay well under it.
const DETAIL_BYTES = 2 * 1024 * 1024;

const FILES_BYTES = 512 * 1024;

/** The transcript's last lines that fit; an earlier part cut off says so. */
function capDetail(lines: readonly unknown[]): unknown[] {
	const out: unknown[] = [];
	let size = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		const n = JSON.stringify(lines[i]).length;
		if (size + n > DETAIL_BYTES) {
			out.unshift('… (the earlier part of this chat is too long to show here)');
			break;
		}
		size += n;
		out.unshift(lines[i]);
	}
	return out;
}

/** What a window asks of its chat and waits for. */
export async function answerRpc(held: Held, op: RpcOp, arg: string | undefined, {profiles, projectFolders}: Pick<ChatHostDeps, 'profiles' | 'projectFolders'>, from?: number): Promise<unknown> {
	const s = held.opened.session;
	const need = (): string => {
		if (arg === undefined) throw new Error('missing argument');
		return arg;
	};
	switch (op) {
		case 'backgroundTasks':
			return (await s.backgroundTasks?.()) === true;
		case 'stopTask':
			if (!s.stopTask) throw new Error('not supported');
			await s.stopTask(need());
			return undefined;
		case 'mcpStatus':
			return s.mcpStatus ? await s.mcpStatus() : undefined;
		case 'reconnectMcp':
			if (!s.reconnectMcp) throw new Error('not supported');
			await s.reconnectMcp(need());
			return undefined;
		case 'rewindFiles':
			if (!s.rewindFiles) return {canRewind: false, error: 'not supported'};
			return s.rewindFiles(need());
		case 'history': {
			const id = s.sessionId ?? held.opened.resume;
			if (id === undefined) return [];
			const n = arg === undefined ? 40 : Number(arg);
			if (!Number.isSafeInteger(n) || n < 1 || n > HISTORY_MAX) throw new Error(`history takes 1 to ${HISTORY_MAX} messages`);
			// What came after the window joined, or in the turn it is shown, it has from the events.
			const after = from === undefined ? 0 : held.sent.filter(m => m.seq > from).length;
			const saved = await held.provider.history(id, {limit: n + after * 4});
			const messages = from === undefined ? saved : historyBefore(saved, held.sent, from, held.opened.scrub);
			return messages.slice(-n).map(m => ({role: m.role, text: m.text.length > HISTORY_TEXT ? `${m.text.slice(0, HISTORY_TEXT)}…` : m.text}));
		}
		// What a window elsewhere (the yena app) cannot read itself: the transcript, the project's branch and files.
		case 'detail': {
			const id = s.sessionId ?? held.opened.resume;
			if (id === undefined) return [];
			return capDetail(await held.provider.detail(id));
		}
		case 'branch':
			// quiet: not a repository: no branch
			return (await readGitBranch(held.opened.projectDir).catch(() => undefined)) ?? null;
		case 'lines': {
			const id = s.sessionId;
			return held.profile && id && profiles ? profiles.lines(id) : [];
		}
		case 'file': {
			const id = need();
			const own = held.shown.get(id);
			const f = own === undefined ? await s.file?.(id) : await readShown(own);
			if (!f) throw new Error('The file is not there any more');
			if (f.data.length > (IMAGE_LIMITS.fileBytes * 4) / 3) throw new Error('The file is too large to send here');
			return f;
		}
		case 'files': {
			// quiet: what cannot be listed is not offered
			const files = await mentionFiles(held.opened.projectDir, (await projectFolders?.().catch(() => [])) ?? []).catch(() => []);
			const out: string[] = [];
			let size = 0;
			for (const f of files) {
				size += f.length + 4;
				if (size > FILES_BYTES) break;
				out.push(f);
			}
			return out;
		}
	}
}
