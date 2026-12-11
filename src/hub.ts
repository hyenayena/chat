import type {CommandContext, Logger} from '../../../src/api.js';
import {nounOf, type ChatProfile} from './contract/profile.js';
import type {ChatProvider, OpenedChat, Origin} from './contract/provider.js';
import {markUserChat, setCurrentChat} from './current.js';
import {endModuleSessions} from './module-sessions.js';
import {NEEDS_MOUNT_MESSAGE, runChatView, type FlowDeps, type FlowRequest} from './open-flow.js';
import {noopLog} from './log.js';
import {HostUnavailable, openViaHost} from './host/client.js';

export const sendRefused = (noun = 'chat'): string => `The open ${noun} does not take messages from unattended runs`;
export const answering = (noun = 'chat'): string => `A ${noun} is answering; start the new one when it is done (or press Esc in it).`;
export const SEND_REFUSED = sendRefused();
export const ANSWERING = answering();

export type HeldChat = {
	provider: ChatProvider;
	origin: Origin;
	opened: OpenedChat | undefined;
	profile?: ChatProfile;
	deliver: ((text: string) => void) | undefined;
	close: () => void;
	done: Promise<void>;
};

export type ChatHubDeps = {
	log?: Logger;
	flow?: () => FlowDeps;
	// Set in a window while yena's service runs: chats open there and this window only drives them.
	host?: {socketPath: string};
};

export const PROFILE_IN_APP = 'Module chats do not open in the yena app yet; open them in yena\'s own console';

/**
 * A ui's run (the yena app): the app shows chat's view on the chat in the service, opened there with this request
 * (the chat host's `open`); resolves when the user leaves the view.
 */
async function showInApp(provider: ChatProvider, req: FlowRequest, view: NonNullable<CommandContext['view']>, log: Logger): Promise<void> {
	if (req.profile) throw new Error(PROFILE_IN_APP);
	await provider.admit(req.origin);
	const {send, notice, ...open} = req;
	log.info('chat view asked of the app', {provider: provider.id, fresh: req.fresh, resume: req.resume !== undefined, fork: req.fork === true});
	await view({kind: 'chat', data: {provider: provider.id, req: open, ...(send !== undefined && {send}), ...(notice !== undefined && {notice})}});
}

/** The provider with its open sent to the chat in yena's service; the window opens the chat itself when the service does not answer. */
export function viaHost(provider: ChatProvider, socketPath: string, log: Logger): ChatProvider {
	const open: ChatProvider['open'] = async (req, env) => {
		const {profile: _profile, ...rest} = req;
		try {
			const opened = await openViaHost(provider.id, rest, env, {socketPath, log, ...(env.commandBridge && {bridge: env.commandBridge})});
			const extras = provider.hostedExtras?.(opened.session);
			if (!extras) return opened;
			return {
				...opened,
				...(extras.shell && {shell: extras.shell}),
				...(extras.pin && {pin: extras.pin}),
				close: () => {
					extras.dispose();
					opened.close();
				},
			};
		} catch (err) {
			if (!(err instanceof HostUnavailable)) throw err;
			log.info('chat host unavailable', {cause: err.message});
			return provider.open(req, env);
		}
	};
	return new Proxy(provider, {
		get(target, key) {
			if (key === 'open') return open;
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
		},
	});
}

export type ReplaceOptions = {onMounted?: () => void; refuseWhileRunning?: boolean};

export type ChatHub = {
	current: HeldChat | undefined;
	mainCtx: CommandContext | undefined;
	askRunning: boolean;
	replaceChat(provider: ChatProvider, req: FlowRequest, ctx: CommandContext, options?: ReplaceOptions): Promise<void>;
};

export function createChatHub(deps: ChatHubDeps = {}): ChatHub {
	const log = deps.log ?? noopLog;

	const hub: ChatHub = {
		current: undefined,
		mainCtx: undefined,
		askRunning: false,

		replaceChat: async (chosen, req, ctx, options = {}) => {
			if (!ctx.mount && ctx.view) return showInApp(chosen, req, ctx.view, log);
			const provider = deps.host && !req.profile ? viaHost(chosen, deps.host.socketPath, log) : chosen;
			if (!ctx.mount) throw new Error(NEEDS_MOUNT_MESSAGE);
			if (hub.askRunning) throw new Error('An ask is already running');
			const unmark = markUserChat();
			try {
				await provider.admit(req.origin);
				await endModuleSessions('replaced', t => ctx.print(t));
				const previous = hub.current;
				if (previous?.profile && req.origin !== 'user') throw new Error(`A ${nounOf(previous.profile)} is open; only the user can replace it`);
				if (options.refuseWhileRunning && previous?.opened?.session.state === 'running') throw new Error(answering(nounOf(previous.profile)));
				if (req.attach !== true && previous?.opened?.session.state === 'idle') previous.opened.session.end?.();
				if (previous) {
					previous.close();
					await previous.done.catch(() => {});
				}

				let close: (() => void) | undefined;
				let closeRequested = false;
				const held: HeldChat = {
					provider,
					origin: req.origin,
					opened: undefined,
					...(req.profile && {profile: req.profile}),
					deliver: undefined,
					close: () => {
						closeRequested = true;
						close?.();
					},
					done: Promise.resolve(),
				};
				const base = deps.flow?.() ?? {};
				held.done = runChatView(provider, req, ctx, {
					...base,
					onOpened: opened => {
						held.opened = opened;
						setCurrentChat({providerId: provider.id, origin: req.origin, session: opened.session});
						options.onMounted?.();
						base.onOpened?.(opened);
					},
					onMount: c => {
						close = c;
						if (closeRequested) queueMicrotask(c);
					},
					onInbox: deliver => {
						held.deliver = deliver;
					},
				});
				hub.current = held;
				try {
					await held.done;
				} finally {
					if (hub.current === held) {
						hub.current = undefined;
						setCurrentChat(undefined);
					}
					log.debug('chat view ended', {provider: provider.id});
				}
			} finally {
				unmark();
			}
		},
	};
	return hub;
}
