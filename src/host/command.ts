import type {Command, CommandContext, EventBus, Logger} from '../../../../src/api.js';
import type {Origin} from '../contract/provider.js';
import {ioChanged, offerWaiting} from '../contract/waiting.js';
import {chatProvider, preferredProvider, onProviderGone} from '../registry.js';
import {ChatHost} from './server.js';
import {setHostOpener} from './opener.js';
import type {ProfileStore} from '../profile-store.js';
import {loadWorkplace} from '../deps/workplace.js';
import {setFollowUpSource} from '../follow-ups.js';
import {setWorkSource} from '../work.js';
import {setProfileTables} from '../profiles.js';
import {createRecentChats} from '../recent-chats.js';
import {createSubStore} from './subchat-store.js';
import {hostSocketPath} from './wire.js';

let running: ChatHost | undefined;
let stopOffer: (() => void) | undefined;

/** The chat host of this process, set only in yena's service. */
export const chatHost = (): ChatHost | undefined => running;

/** Stops the chat host (the module's reload): its chat ends and its windows are let go; they join the next one. */
export async function stopChatHost(): Promise<void> {
	const host = running;
	running = undefined;
	stopOffer?.();
	stopOffer = undefined;
	setHostOpener(undefined);
	setFollowUpSource(undefined);
	setWorkSource(undefined);
	setProfileTables(undefined);
	onProviderGone(undefined);
	await host?.close();
}

async function openHostChat(origin: Origin): Promise<void> {
	const host = running;
	if (!host) throw new Error("No chat host runs in this process");
	const id = host.current?.provider.id ?? (await preferredProvider())?.id;
	if (id === undefined) throw new Error('No chat provider is registered');
	await host.openNew(id, origin);
}

export function createChatHostCommand(deps: {log: Logger; dataDir?: string; socketPath?: string; defaultProvider?: () => Promise<string | undefined>; profiles?: ProfileStore; projectFolders?: () => Promise<string[]>; events?: EventBus}): Command {
	const start = async (ctx: CommandContext): Promise<void> => {
		// Only the service starts the host: a window (it can mount views) keeps its chats as before.
		if (running || ctx.mount || ctx.headless) return;
		const {dataDir, events} = deps;
		const host = new ChatHost({providers: chatProvider, ...(ctx.commandBridge && {commandBridge: ctx.commandBridge}), ...(deps.defaultProvider && {defaultProvider: deps.defaultProvider}), ...(deps.profiles && {profiles: deps.profiles}), ...(deps.projectFolders && {projectFolders: deps.projectFolders}), ...(dataDir !== undefined && {recent: createRecentChats(dataDir), subchats: {store: createSubStore(dataDir), workplace: () => loadWorkplace(dataDir)}}), ...(events && {changed: () => ioChanged(events)}), log: deps.log.child('host')});
		await host.listen(deps.socketPath ?? hostSocketPath(process.getuid?.() ?? 0));
		running = host;
		if (events) stopOffer = offerWaiting(events, () => host.waiting());
		setHostOpener(openHostChat);
		setFollowUpSource(caller => host.followUpTarget(caller));
		setWorkSource(caller => host.workPlace(caller));
		setProfileTables((id, caller) => host.profileTable(id, caller));
		onProviderGone(id => void host.dropProvider(id).catch(err => deps.log.warn('chat host drop failed', {err})));
	};
	return {
		name: 'chat-host',
		description: "The chat in yena's service that windows and the pin drive; it stays open when a window closes",
		usage: 'chat-host <subcommand>',
		args: [{name: 'subcommand', description: 'What to do; see the subcommands'}],
		service: true,
		autostart: true,
		agent: 'safe',
		subcommands: [{name: 'status', usage: 'chat-host status', description: 'How many chats are open in the service, which wait for an answer, the current one and its windows', agent: 'safe'}],
		run: async (args, ctx) => {
			const [sub] = args;
			if (sub === undefined && !running && !ctx.signal) return start(ctx);
			if (sub !== undefined && sub !== 'status') throw new Error('Usage: chat-host [status]');
			if (!running) {
				ctx.print('No chat host runs here (it runs in yena\'s service).');
				return;
			}
			const s = running.status();
			if (!s.open) {
				ctx.print('No chat is open in the service.');
				return;
			}
			ctx.print(`${s.chats} chat${s.chats === 1 ? ' is' : 's are'} open in the service${s.waiting > 0 ? ` (${s.waiting} waiting for your answer)` : ''}. The current one: ${s.providerId ?? ''}, ${s.state ?? 'unknown'}${s.session8 ? `, session ${s.session8}` : ''}; ${s.windows} window${s.windows === 1 ? '' : 's'} show it.`);
		},
	};
}
