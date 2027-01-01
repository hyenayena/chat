import type {CommandContext, Logger} from '../../../src/api.js';
import {nounOf, type ChatProfile} from './contract/profile.js';
import type {ChatProvider, OpenedChat, Origin} from './contract/provider.js';
import {markUserChat, setCurrentChat} from './current.js';
import {endModuleSessions} from './module-sessions.js';
import {NEEDS_MOUNT_MESSAGE, runChatView, type FlowDeps, type FlowRequest} from './open-flow.js';
import {noopLog} from './deps/core.js';
import {errClass} from './log.js';
import {openCarrying} from './carry.js';
import {HostUnavailable, openViaHost} from './host/client.js';
import {WriteMark} from './recent-chats.js';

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
	/** The user wrote in a chat of this window's own; the chats in the service are noted there. */
	wrote?: (chat: {provider: string; session: string; at: number}) => void;
	// Set in a window while yena's service runs: chats open there and this window only drives them.
	host?: {socketPath: string};
	/** In yena's service: the next new chat the app opens gets it (`ChatHost.carryNext`). */
	carryNext?: (carry: string) => () => void;
};

/**
 * A ui's run (the yena app): the app shows chat's view on the chat in the service, opened there with this request
 * (the chat host's `open`); resolves when the user leaves the view.
 */
async function showInApp(provider: ChatProvider, req: FlowRequest, view: NonNullable<CommandContext['view']>, log: Logger, carryNext: ChatHubDeps['carryNext']): Promise<void> {
	await provider.admit(req.origin);
	const {send, notice, carry, ...open} = req;
	log.info('chat view asked of the app', {provider: provider.id, fresh: req.fresh, resume: req.resume !== undefined, fork: req.fork === true, ...(req.profile && {profile: req.profile.id})});
	const taken = carry === undefined ? undefined : carryNext?.(carry);
	try {
		await view({kind: 'chat', data: {provider: provider.id, req: open, ...(send !== undefined && {send}), ...(notice !== undefined && {notice})}});
	} finally {
		taken?.();
	}
}

const withOpen = (provider: ChatProvider, open: ChatProvider['open']): ChatProvider =>
	new Proxy(provider, {
		get(target, key) {
			if (key === 'open') return open;
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
		},
	});

/** The provider as a window's own chat opens through it: the messages of the user are noted. */
function ownChat(provider: ChatProvider, wrote: ChatHubDeps['wrote'], named: boolean, log: Logger): ChatProvider {
	const open: ChatProvider['open'] = async (req, env) => {
		let own = req;
		if (named && req.attach === true && req.resume !== undefined) {
			// The provider joins its last session at work in the background by itself
			// (attach), and would join that one for any other session too.
			const last = await provider.lastSession().catch(err => void log.debug('last session not read', {provider: provider.id, err: errClass(err)}));
			const {resume, attach, ...rest} = req;
			own = last === resume ? {...rest, attach} : {...rest, resume};
		}
		const opened = await openCarrying(own, r => provider.open(r, env));
		if (opened && wrote && !req.profile) {
			const mark = new WriteMark(opened.session, (session, at) => wrote({provider: provider.id, session, at}));
			opened.session.subscribe(e => {
				if (e.type === 'sent') mark.wrote();
				mark.onEvent(e);
			});
		}
		return opened;
	};
	return withOpen(provider, open);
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
	return withOpen(provider, open);
}

/** `named`: the session asked for is the user's last one of any provider ("chat continue"), so only that one is joined. */
export type ReplaceOptions = {onMounted?: () => void; refuseWhileRunning?: boolean; named?: boolean};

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
			if (!ctx.mount && ctx.view) return showInApp(chosen, req, ctx.view, log, deps.carryNext);
			const own = ownChat(chosen, deps.wrote, options.named === true, log);
			const provider = deps.host && !req.profile ? viaHost(own, deps.host.socketPath, log) : own;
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
					// quiet: only its end is waited for; its own window told the failure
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
