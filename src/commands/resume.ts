import type {CommandContext, Logger} from '../../../../src/api.js';
import {asciiGlyphs, glyph} from '../deps/core.js';
import type {ChatProvider, ChatSession} from '../contract/provider.js';
import {chatHost} from '../host/command.js';
import type {SubStore} from '../host/subchat-store.js';
import type {OpenChat} from '../host/wire.js';
import type {ChatHub} from '../hub.js';
import {errClass} from '../log.js';
import {originOf} from '../origin.js';
import {type ProfileStore, SESSION_ID_RE} from '../profile-bindings.js';
import {chatProvider, chatProviders} from '../registry.js';
import {type ChatUi, loadChatUi} from '../open-flow.js';
import {ago} from '../ui/picker-model.js';
import type {PickerItem} from '../ui/picker-model.js';
import {RESUME_USAGE} from './spec.js';
import {plain} from './passthrough.js';
import {type MenuSession, pickInApp} from './pick.js';
import type {ChatCommandDeps} from '../commands.js';

const SHOWN = 30;
const LISTED = 60;

export type ResumingScope = {
	subs: SubStore;
	/** The chats of the user that are open in yena's service. */
	openChats: () => Promise<OpenChat[]>;
	deps: ChatCommandDeps;
	log: Logger;
	profiles: ProfileStore;
	hub: ChatHub;
	providerById: (id: string) => ChatProvider;
	live: () => {provider: ChatProvider; session: ChatSession} | undefined;
	activeProvider: () => Promise<ChatProvider>;
	prefsFor: (provider: ChatProvider) => Promise<{mode?: (typeof provider.modes)[number]; keep: boolean}>;
	remember: (ctx: CommandContext) => void;
	resumeProfile: (sessionId: string, ctx: CommandContext) => Promise<void>;
};

/** Picks an earlier session and opens it. */
export function resuming({subs, openChats, deps, log, profiles, hub, providerById, live, activeProvider, prefsFor, remember, resumeProfile}: ResumingScope) {
	const pick = async (ctx: CommandContext, what: {title: string; empty: string; action: string; items: PickerItem[]}): Promise<string | undefined> => {
		if (!ctx.mount && ctx.dialog) return pickInApp(ctx.dialog, what, text => ctx.print(text));
		if (!ctx.mount) throw new Error('This command needs an interface that can show views');
		const ui: ChatUi = await (deps.flow?.loadUi ?? loadChatUi)();
		let picked: string | undefined;
		await ctx.mount(
			control =>
				ui.createPickerElement({
					...what,
					scrub: plain,
					onPick: id => {
						picked = id;
					},
					close: control.close,
					...(control.host && {host: control.host}),
				}),
			{target: 'panel'},
		);
		return picked;
	};

	const currentSessionId = async (provider: ChatProvider): Promise<string | undefined> => live()?.session.sessionId ?? (await provider.lastSession());

	/**
	 * The chat menu: the chats the service holds come first, a question waiting for the user marked ⚠ (in the yena app,
	 * which shows ! where its terminal has no such glyph), one at work ●; then the earlier chats. Subchats are not in it: they are in the team panel of their chat, and a question
	 * of one marks that chat.
	 */
	const menuItems = (sessions: readonly MenuSession[], open: readonly OpenChat[], now: number, ctx: CommandContext): PickerItem[] => {
		const ascii = ctx.mount !== undefined && asciiGlyphs(process.env);
		const held = new Map(open.map(c => [c.session, c]));
		const rank = (id: string): number => {
			const c = held.get(id);
			return !c ? 3 : c.pending > 0 ? 0 : c.working ? 1 : 2;
		};
		const known = new Set(sessions.map(x => x.sessionId));
		const rows = [
			// A held chat whose transcript is not listed yet (it just started) is in the menu too.
			...[...held.values()].filter(c => !known.has(c.session)).map(c => ({providerId: c.provider, sessionId: c.session, title: c.title || 'New chat', modified: c.at, prompts: undefined as number | undefined})),
			...sessions.map(x => ({providerId: x.providerId, sessionId: x.sessionId, title: x.title, modified: x.modified, prompts: x.prompts as number | undefined})),
		];
		const order = rows.map((r, i) => ({r, i})).sort((a, b) => rank(a.r.sessionId) - rank(b.r.sessionId) || a.i - b.i).map(x => x.r);
		// Which model's chat it is, when there are chats of several.
		const labels = new Map(chatProviders().map(p => [p.id, p.label]));
		const several = new Set(rows.map(r => r.providerId)).size > 1;
		return order.slice(0, SHOWN).map(x => {
			const c = held.get(x.sessionId);
			const asking = c !== undefined && c.pending > 0;
			const busy = c !== undefined && !asking && c.working;
			const mark = asking ? `${glyph('warning', {ascii})} ` : busy ? `${glyph('bullet', {ascii})} ` : '';
			const status = asking ? (c.pending === 1 ? 'waiting for your answer' : `${c.pending} questions wait for you`) : busy ? 'working' : c ? 'open' : undefined;
			const meta = [several ? (labels.get(x.providerId) ?? x.providerId) : undefined, status, ago(x.modified, now), x.prompts !== undefined ? `${x.prompts} msg` : undefined].filter(Boolean).join(' · ');
			return {id: x.sessionId, label: `${mark}${x.title}`, meta};
		});
	};

	/** The earlier chats of every provider, the newest first; one that cannot list its own does not hide the others'. */
	const allSessions = async (limit: number | undefined): Promise<MenuSession[]> => {
		const providers = chatProviders().flatMap(p => chatProvider(p.id) ?? []);
		if (providers.length === 0) await activeProvider();
		const lists = await Promise.allSettled(providers.map(async p => (await p.sessions(limit)).map(s => ({...s, providerId: p.id}))));
		const failed = lists.flatMap(l => (l.status === 'rejected' ? [l.reason as unknown] : []));
		for (const err of failed) log.warn('chats of a provider not listed', {errClass: errClass(err)});
		if (failed.length > 0 && failed.length === lists.length) throw failed[0];
		return lists.flatMap(l => (l.status === 'fulfilled' ? l.value : [])).sort((a, b) => b.modified - a.modified);
	};

	const resumeChat = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 1) throw new Error(RESUME_USAGE);
		remember(ctx);
		const wantedId = args[0];
		if (wantedId !== undefined && SESSION_ID_RE.test(wantedId) && (await profiles.has(wantedId))) return resumeProfile(wantedId, ctx);
		const bound = await profiles.ids();
		// quiet: without the records the list has too much and not too little
		const subchats = wantedId === undefined ? await subs.sessions().catch(() => new Set<string>()) : new Set<string>();
		const own = async (limit: number | undefined): Promise<MenuSession[]> => (await allSessions(limit)).filter(s => !bound.has(s.sessionId) && !subchats.has(s.sessionId));
		let sessions = await own(wantedId === undefined ? LISTED : undefined);
		// Subchats of the last days must not push the user's own chats out of the menu.
		if (wantedId === undefined && sessions.length < SHOWN && subchats.size > 0) sessions = await own(LISTED + subchats.size);
		const start = async (sessionId: string): Promise<void> => {
			const providerId = sessions.find(s => s.sessionId === sessionId)?.providerId ?? chatHost()?.list().find(c => c.sessionId === sessionId)?.providerId;
			const provider = providerId !== undefined ? providerById(providerId) : await activeProvider();
			log.info('chat resume requested', {session8: sessionId.slice(0, 8)});
			await hub.replaceChat(provider, {origin: originOf(ctx), fresh: false, resume: sessionId, ...(await prefsFor(provider))}, ctx);
		};
		const wanted = args[0];
		if (wanted !== undefined) {
			const matches = sessions.filter(s => s.sessionId.startsWith(wanted.toLowerCase()));
			if (matches.length === 0) throw new Error(`No earlier chat matches "${plain(wanted).slice(0, 40)}". ${RESUME_USAGE}`);
			if (matches.length > 1) throw new Error(`"${wanted}" matches ${matches.length} chats; type more of the id.`);
			return start(matches[0]!.sessionId);
		}
		const now = Date.now();
		const picked = await pick(ctx, {
			title: 'Resume a chat',
			empty: 'No earlier chats in this project',
			action: 'resume',
			items: menuItems(sessions, await openChats(), now, ctx),
		});
		if (picked) await start(picked);
	};

	return {currentSessionId, pick, resumeChat};
}
