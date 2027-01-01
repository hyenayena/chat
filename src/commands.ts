import type {Command, CommandContext, DevFailure, EventBus, Logger, SettingsTab} from '../../../src/api.js';
import {noopLog, readReload, RELOAD_TOPIC} from './deps/core.js';
import {type ChatProvider, type ChatSession, isInteractive, type OpenedChat, type Origin} from './contract/provider.js';
import {createFixCommand} from './fix.js';
import {isolatedFolders} from './deps/project.js';
import {hostChats} from './host/client.js';
import {chatHost, createChatHostCommand} from './host/command.js';
import {type ChatHub, createChatHub, type HeldChat, sendRefused} from './hub.js';
import {currentChat} from './current.js';
import {errClass} from './log.js';
import {setModulePoster} from './module-messages.js';
import {isAssistantCaller, originOf} from './origin.js';
import {createSubchatCommand} from './subchat-command.js';
import {type LastChatDeps, lastWritten, newestOwn} from './last-chat.js';
import {createRecentChats} from './recent-chats.js';
import {createSubStore} from './host/subchat-store.js';
import {createReloadResume, type ReloadResumeEntry} from './reload-resume.js';
import {type ChatProfile, checkProfile, nounOf, type ProfileSessionInfo} from './contract/profile.js';
import {createProfileStore, MAX_BINDINGS, SESSION_ID_RE} from './profile-bindings.js';
import {resolveProfile, setProfileOpener, setProfileSessions} from './profiles.js';
import {createPrefs, type Prefs} from './prefs.js';
import {chatProvider, chatProviders, setPreferredProvider} from './registry.js';
import {chatTab} from './settings.js';
import type {FlowDeps} from './open-flow.js';
import {DEFAULT_PHRASE_MOTION} from './ui/phrase-motion.js';
import {ASK_USAGE, NEW_USAGE, OWN_SUBCOMMANDS, PROFILE_OPEN_REFUSED, PROFILE_SEND_REFUSED, SEND_USAGE, START_MAX, START_USAGE} from './commands/spec.js';
import {plain} from './commands/passthrough.js';
import {resuming} from './commands/resume.js';
import {sessionCommands} from './commands/session.js';
import type {OpenChat} from './host/wire.js';
import {workCommands} from './commands/work.js';
import {providerCommands} from './commands/provider.js';

export type ChatCommandDeps = {
	dataDir: string;
	log?: Logger;
	events?: EventBus;
	devFailure?: () => Promise<DevFailure | undefined>;
	flow?: Omit<FlowDeps, 'onOpened' | 'onMount' | 'onInbox' | 'inputMode' | 'bannerAnimation' | 'phraseMotion'>;
	// Set in a window while yena's service runs: its chats live there (`host/`).
	host?: {socketPath: string};
	/** The chats open in the service; for tests. */
	openChats?: () => Promise<OpenChat[]>;
};

export function createChatCommands(deps: ChatCommandDeps): Command[] {
	const log = deps.log ?? noopLog;
	const recent = createRecentChats(deps.dataDir);
	const prefs: Prefs = createPrefs({dataDir: deps.dataDir, log, lastUsed: () => recent.latest()?.provider});
	const profiles = createProfileStore({dataDir: deps.dataDir, log});
	const subs = createSubStore(deps.dataDir);
	const hub: ChatHub = createChatHub({
		log,
		wrote: chat => void recent.put(chat).catch(err => log.warn('recent chat not noted', {errClass: errClass(err)})),
		...(deps.host && {host: deps.host}),
		carryNext: carry => chatHost()?.carryNext(carry) ?? (() => undefined),
		flow: () => ({...deps.flow, log, profiles, inputMode: () => (prefs.cached().inputMode === 'vim' ? 'vim' : 'normal'), bannerAnimation: () => prefs.cached().bannerAnimation !== false, phraseMotion: () => prefs.cached().phraseMotion ?? DEFAULT_PHRASE_MOTION}),
	});

	const resumeStore = createReloadResume({dataDir: deps.dataDir, log});

	const openSession = (): OpenedChat | undefined => {
		const opened = hub.current?.opened;
		return opened && opened.session.state !== 'closed' ? opened : undefined;
	};

	deps.events?.on(RELOAD_TOPIC, payload => {
		const n = readReload(payload);
		const held = hub.current;
		const opened = openSession();
		if (!n || !held || !opened) return;
		const fromChat = (n.via === 'view' && n.view === 'main') || (n.via === 'bridge' && isAssistantCaller(n.caller));
		const sessionId = opened.session.sessionId;
		if (!fromChat || sessionId === undefined || !SESSION_ID_RE.test(sessionId)) return;
		resumeStore.record({provider: held.provider.id, sessionId, mode: opened.session.mode});
	});

	const providerById = (id: string): ChatProvider => {
		const found = chatProvider(id);
		if (found) return found;
		const installed = chatProviders().map(p => p.id).join(', ') || 'none';
		throw new Error(`Unknown chat provider "${plain(id).slice(0, 32)}". Installed: ${installed}`);
	};

	const defaultProvider = async (): Promise<ChatProvider> => {
		await Promise.all([prefs.load(), recent.list()]);
		return prefs.defaultProvider();
	};
	setPreferredProvider(async () => (chatProviders().length === 0 ? undefined : defaultProvider()));

	/**
	 * The chat open now: this window's, else the one yena's service holds for its windows (the chat host sets it; a
	 * yena app's line runs in the service, where no window holds a chat).
	 */
	const live = (): {provider: ChatProvider; session: ChatSession} | undefined => {
		const opened = openSession();
		if (opened) return {provider: hub.current!.provider, session: opened.session};
		const c = currentChat();
		const provider = c && c.session.state !== 'closed' ? chatProvider(c.providerId) : undefined;
		return provider && c ? {provider, session: c.session} : undefined;
	};

	const activeProvider = async (): Promise<ChatProvider> => live()?.provider ?? defaultProvider();

	const requested = async (id: string | undefined): Promise<ChatProvider> => (id !== undefined ? providerById(id) : defaultProvider());

	const takeProvider = (args: string[]): {id: string | undefined; rest: string[]} => {
		if (args[0] !== '--provider') return {id: undefined, rest: args};
		const id = args[1];
		if (id === undefined || id.startsWith('--')) throw new Error('"--provider" needs a provider id');
		return {id, rest: args.slice(2)};
	};

	const prefsFor = async (provider: ChatProvider): Promise<{mode?: (typeof provider.modes)[number]; keep: boolean}> => {
		const saved = await prefs.load();
		const mode = saved.permissionMode;
		return {...(mode && provider.modes.includes(mode) && {mode}), keep: saved.keepRunning === true};
	};

	const remember = (ctx: CommandContext): void => {
		if (!ctx.signal) hub.mainCtx = ctx;
	};

	const gateSend = (held: HeldChat, origin: Origin): void => {
		if (held.profile && origin !== 'user') throw new Error(PROFILE_SEND_REFUSED);
		if (isInteractive(origin)) return;
		const admit = held.opened?.admitSend;
		if (typeof admit !== 'function') throw new Error(sendRefused(nounOf(held.profile)));
		admit.call(held.opened, origin);
	};

	const newChat = async (args: string[], ctx: CommandContext, attach: boolean, notice?: string): Promise<void> => {
		remember(ctx);
		const wanted = args.filter(a => a !== '--carry');
		const {id, rest} = takeProvider(wanted);
		if (rest.length > 1) throw new Error(NEW_USAGE);
		const provider = await requested(id);
		const model = rest[0];
		if (model !== undefined && !provider.validModel(model)) throw new Error(`Invalid model "${plain(model).slice(0, 100)}". ${NEW_USAGE}`);
		const carried = wanted.length < args.length ? await carryChat(ctx) : undefined;
		await hub.replaceChat(provider, {origin: originOf(ctx), fresh: true, attach, ...(notice !== undefined && {notice}), ...carried, ...(model !== undefined && {model}), ...(await prefsFor(provider))}, ctx);
	};

	const openProfile = async (profile: ChatProfile, ctx: CommandContext): Promise<void> => {
		const origin = originOf(ctx);
		if (origin !== 'user') throw new Error(PROFILE_OPEN_REFUSED);
		remember(ctx);
		const provider = await defaultProvider();
		if (provider.profiles !== true) throw new Error(`The chat provider "${plain(provider.id).slice(0, 32)}" does not support module profiles`);
		log.info('profile chat opened', {profile: profile.id, owner: profile.owner, agents: Object.keys(profile.agents).length});
		await hub.replaceChat(provider, {origin, fresh: true, attach: false, keep: false, mode: 'default', profile}, ctx);
	};
	setProfileOpener(openProfile);
	setModulePoster(async ({owner, text}) => {
		const held = hub.current;
		const deliver = held?.deliver;
		const service = held ? undefined : currentChat();
		if (service && service.session.state !== 'closed') {
			// The chat yena's service holds for its windows (the yena app's): the same gate as a window's own chat.
			if (service.profile) throw new Error(PROFILE_SEND_REFUSED);
			const admit = service.opened?.admitSend;
			if (typeof admit !== 'function') throw new Error(sendRefused());
			admit.call(service.opened, 'module');
			const host = chatHost();
			if (host) host.sendAsModule(service.session, text);
			else service.session.send(text);
			log.info('module message sent to the service chat', {owner, chars: text.length});
			return 'sent';
		}
		if (!held || !deliver) return 'no-chat';
		try {
			gateSend(held, 'module');
		} catch (err) {
			log.warn('module message refused', {owner, err});
			throw err;
		}
		deliver(text);
		log.info('module message sent to the open chat', {owner, chars: text.length});
		return 'sent';
	});

	const resumeProfile = async (sessionId: string, ctx: CommandContext): Promise<void> => {
		const origin = originOf(ctx);
		if (origin !== 'user') throw new Error(PROFILE_OPEN_REFUSED);
		remember(ctx);
		const bound = await profiles.lookup(sessionId);
		if (!bound) throw new Error('Not a module session');
		const source = resolveProfile(bound.id);
		if (!source) throw new Error(`This session belongs to module "${plain(bound.owner).slice(0, 32)}", which is not installed`);
		const profile = checkProfile(await source.build([...bound.args]));
		if (profile.id !== bound.id) throw new Error('Invalid chat profile: id');
		const provider = await defaultProvider();
		if (provider.profiles !== true) throw new Error(`The chat provider "${plain(provider.id).slice(0, 32)}" does not support module profiles`);
		log.info('profile chat resume requested', {profile: profile.id, session8: sessionId.slice(0, 8)});
		await hub.replaceChat(provider, {origin, fresh: false, resume: sessionId, attach: false, keep: false, mode: 'default', profile}, ctx);
	};

	const reopenAfterReload = async (entry: ReloadResumeEntry, ctx: CommandContext): Promise<void> => {
		const isProfile = await profiles.has(entry.sessionId);
		if (isProfile) await resumeProfile(entry.sessionId, ctx);
		else {
			const provider = chatProvider(entry.provider) ?? (await defaultProvider());
			// quiet: an unknown session is told below
			if ((await provider.title(entry.sessionId).catch(() => undefined)) === undefined) throw new Error('Session not found');
			const mode = entry.mode !== undefined ? provider.modes.find(m => m === entry.mode) : undefined;
			await hub.replaceChat(
				provider,
				{origin: originOf(ctx), fresh: false, resume: entry.sessionId, attach: true, ...(await prefsFor(provider)), ...(mode !== undefined && {mode})},
				ctx,
			);
		}
		log.info('chat reopened after reload', {session8: entry.sessionId.slice(0, 8), profile: isProfile});
	};

	let startChecked = false;
	const openAtStart = async (ctx: CommandContext): Promise<void> => {
		if (startChecked || ctx.signal || ctx.headless || !ctx.mount) return newChat([], ctx, true);
		startChecked = true;
		remember(ctx);
		const entry = await resumeStore.take();
		if (!entry) return newChat([], ctx, true);
		try {
			await reopenAfterReload(entry, ctx);
		} catch (err) {
			log.warn('chat not reopened after reload', {errClass: errClass(err)});
			await newChat([], ctx, true, 'Could not reopen the chat after reload; this is a new chat.');
		}
	};

	const sessionsOf = async (id: string, limit: number): Promise<ProfileSessionInfo[]> => {
		const provider = await defaultProvider();
		const out: ProfileSessionInfo[] = [];
		for (const b of await profiles.listFor(id, MAX_BINDINGS)) {
			if (out.length >= limit) break;
			// quiet: a session that is gone is left out
			const title = await provider.title(b.sessionId).catch(() => undefined);
			if (title === undefined) continue;
			out.push({sessionId: b.sessionId, title, startedAt: b.at, lastAt: b.last, args: [...b.args]});
		}
		return out;
	};
	setProfileSessions({sessions: sessionsOf, resume: resumeProfile});

	const continueChat = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 0) throw new Error('Usage: chat continue');
		remember(ctx);
		// A module chat the service holds is joined as one (its view shows its agents).
		const profile = openSession() ? undefined : currentChat()?.profile;
		if (!profile) {
			const known: LastChatDeps = {
				recent,
				subs,
				profiles,
				providers: () => chatProviders().flatMap(p => chatProvider(p.id) ?? []),
				isOpen: (id, session) => chatHost()?.list().some(c => c.providerId === id && c.sessionId === session) === true,
			};
			const last = (await lastWritten(known)) ?? (live() ? undefined : await newestOwn(known));
			if (last) {
				log.info('chat continue', {provider: last.provider.id, session8: last.session.slice(0, 8)});
				await hub.replaceChat(last.provider, {origin: originOf(ctx), fresh: false, attach: true, resume: last.session, ...(await prefsFor(last.provider))}, ctx, {named: true});
				return;
			}
		}
		const provider = await activeProvider();
		await hub.replaceChat(provider, {origin: originOf(ctx), fresh: false, attach: true, ...(profile && {profile}), ...(await prefsFor(provider))}, ctx);
	};

	const startWith = async (text: string, ctx: CommandContext, providerId: string | undefined): Promise<void> => {
		if (text.length > START_MAX) throw new Error(`The message is longer than ${START_MAX} characters`);
		const origin = originOf(ctx);
		const provider = await requested(providerId);
		const view = ctx.signal ? hub.mainCtx : ctx;
		if (!view?.mount) throw new Error('No chat view is available; open the chat once with "chat".');
		let opened!: () => void;
		const up = new Promise<void>(resolve => {
			opened = resolve;
		});
		const running = hub.replaceChat(provider, {origin, fresh: true, send: text, ...(await prefsFor(provider))}, view, {onMounted: opened, refuseWhileRunning: true});
		running.catch(err => log.warn('started chat failed', {errClass: errClass(err)}));
		await Promise.race([up, running]);
		log.info('chat started with a message', {chars: text.length, byCaller: ctx.signal !== undefined, apiKeyOnly: !isInteractive(origin)});
		ctx.print('Started a new chat with the message.');
	};

	const startChat = async (args: string[], ctx: CommandContext): Promise<void> => {
		const {id, rest} = takeProvider(args);
		const text = rest.join(' ').trim();
		if (text === '') throw new Error(START_USAGE);
		return startWith(text, ctx, id);
	};

	const sendToChat = async (args: string[], ctx: CommandContext): Promise<void> => {
		const text = args.join(' ').trim();
		if (text === '') throw new Error(SEND_USAGE);
		if (text.length > START_MAX) throw new Error(`The message is longer than ${START_MAX} characters`);
		const held = hub.current;
		const deliver = held?.deliver;
		if (!held || !deliver) return startWith(text, ctx, undefined);
		gateSend(held, originOf(ctx));
		deliver(text);
		log.info('message sent to the open chat', {chars: text.length, byCaller: ctx.signal !== undefined});
		ctx.print('Sent the message to the open chat.');
	};

	const {currentSessionId, pick, resumeChat} = resuming({subs, openChats: deps.openChats ?? (async () => chatHost()?.openChats() ?? (deps.host ? await hostChats(deps.host.socketPath) : [])), deps, log, profiles, hub, providerById, live, activeProvider, prefsFor, remember, resumeProfile});

	const refuseBound = async (sessionId: string, what = 'Fork and rewind are'): Promise<void> => {
		const bound = await profiles.lookup(sessionId);
		if (bound) throw new Error(`${what} not available for a ${bound.noun ?? 'module'} session`);
	};

	const {carryChat, rewindChat, forkChat, renameChat, exportChat, copyAnswer} = sessionCommands({deps, log, hub, live, activeProvider, prefsFor, remember, currentSessionId, pick, refuseBound});

	const {tasksCmd, mcpCmd, sessionCmd, sessionsCmd, stopCmd} = workCommands({log, live, activeProvider, pick});

	const {passthroughSubcommands, runPassthrough} = providerCommands({log, prefs, hub, live, gateSend});

	const askCmd = async (args: string[], ctx: CommandContext): Promise<void> => {
		let fresh = false;
		let i = 0;
		for (; i < args.length; i++) {
			const a = args[i]!;
			if (a === '--') {
				i++;
				break;
			}
			if (a === '--new') fresh = true;
			else if (a.startsWith('--')) throw new Error(`Unknown option "${a}". Use "--" before text that starts with "--". ${ASK_USAGE}`);
			else break;
		}
		const text = args.slice(i).join(' ').trim();
		if (!text) throw new Error(ASK_USAGE);
		if (text.startsWith('/')) throw new Error('Slash commands are not supported in "chat ask"');
		const provider = await defaultProvider();
		if (hub.askRunning) throw new Error('An ask is already running');
		hub.askRunning = true;
		try {
			await provider.ask({origin: originOf(ctx), text, fresh}, {print: t => ctx.print(t), ...(ctx.signal && {signal: ctx.signal})});
		} finally {
			hub.askRunning = false;
		}
	};

	const chat: Command = {
		name: 'chat',
		description: 'Chat with the assistant',
		usage: 'chat [subcommand] [args…]',
		agent: 'deny',
		autostart: true,
		args: [
			{name: 'subcommand', description: 'One of the subcommands below, or a command of the open chat; without it, a new chat opens'},
			{name: 'args', description: 'Its arguments'},
		],
		get subcommands() {
			return [...OWN_SUBCOMMANDS, ...passthroughSubcommands()];
		},
		get settings(): SettingsTab {
			return chatTab({prefs, applyMode: mode => live()?.session.setMode(mode), applyKeep: keep => live()?.session.setKeep?.(keep), log});
		},
		run: async ([sub, ...args], ctx) => {
			switch (sub) {
				case undefined:
					return openAtStart(ctx);
				case 'new':
					return newChat(args, ctx, false);
				case 'continue':
					return continueChat(args, ctx);
				case 'start':
					return startChat(args, ctx);
				case 'send':
					return sendToChat(args, ctx);
				case 'ask':
					return askCmd(args, ctx);
				case 'resume':
					return resumeChat(args, ctx);
				case 'rewind':
					return rewindChat(args, ctx);
				case 'fork':
					return forkChat(args, ctx);
				case 'rename':
					return renameChat(args, ctx);
				case 'export':
					return exportChat(args, ctx);
				case 'copy':
					return copyAnswer(args, ctx);
				case 'tasks':
					return tasksCmd(args, ctx);
				case 'mcp':
					return mcpCmd(args, ctx);
				case 'session':
					return sessionCmd(args, ctx);
				case 'sessions':
					return sessionsCmd(args, ctx);
				case 'stop':
					return stopCmd(args, ctx);
				default:
					return runPassthrough(sub, args, ctx);
			}
		},
	};

	const fix = createFixCommand({...(deps.devFailure && {devFailure: deps.devFailure}), start: (message, ctx) => startWith(message, ctx, undefined)});
	return [chat, fix, createSubchatCommand({log, provider: providerById}), createChatHostCommand({log, limit: async () => (await createPrefs({dataDir: deps.dataDir, log}).load()).chatsAtOnce, dataDir: deps.dataDir, defaultProvider: async () => (await defaultProvider()).id, profiles, projectFolders: () => isolatedFolders(deps.dataDir), ...(deps.events && {events: deps.events})})];
}

