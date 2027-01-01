import type net from 'node:net';
import type {CommandBridge, CommandInfo, Logger} from '../../../../src/api.js';
import type {ChatProvider, HostFeeds, OpenedChat, Origin} from '../contract/provider.js';
import type {ChatProfile} from '../contract/profile.js';
import type {ProfileStore} from '../profile-store.js';
import type {Workplace} from '../deps/workplace.js';
import type {Away, OpenChats, Reopen} from './comeback.js';
import type {EventLog} from './event-log.js';
import type {FollowUpQueue} from './follow-up-queue.js';
import type {SubStore} from './subchat-store.js';
import type {RecentChats, WriteMark} from '../recent-chats.js';
import type {Sub} from './subchats.js';
import type {PlanItem} from '../contract/plan.js';
import type {SentItem, Turn} from './turns.js';
import type {HostFrame} from './wire.js';

export type Client = {
	id: string;
	socket: net.Socket;
	held: Held | undefined;
	// Its `!` lines running in the service, by id.
	shells: Map<string, AbortController>;
	// The window's console commands, when it offered them.
	commands: CommandInfo[] | undefined;
	// It shows the chat and tells what it has shown (`seen`); the number of the last event before those it gets.
	view?: boolean;
	from?: number;
	send(frame: HostFrame): void;
};

export type Held = {
	// The host's own id of this chat: a window that lost its connection joins it again by it (OpenedInfo.chat).
	id: string;
	provider: ChatProvider;
	opened: OpenedChat;
	origin: Origin;
	startedAt: number;
	clients: Set<Client>;
	unsubscribe: () => void;
	// The provider's live parts (`hostFeeds`) and what to undo when the chat closes.
	feeds?: HostFeeds;
	// A module chat: its profile, its session bound in the profile store here.
	profile?: ChatProfile;
	unbind?: () => void;
	unfeed?: () => void;
	// The chat's events, numbered: a window that comes back gets what it missed (`since`), as far as they are kept.
	log: EventLog;
	sent: SentItem[];
	turn?: Turn;
	// The steps of its plan with their times, which its provider does not keep.
	plan?: PlanItem[];
	// The last window left while the chat was at work, and none has shown it since.
	leftWorking?: boolean;
	// What yena itself puts into the chat: its subchats' reports, its watches' events.
	followUps: FollowUpQueue;
	// It holds a conversation: one opened again or forked, or something was sent in it. Its session id does not tell: Grok
	// and Gemini have one before the first message.
	used: boolean;
	// Pictures yena itself put into the chat (`WorkPlace.show`), by id.
	shown: Map<string, string>;
	// The chat is a subchat of another one held here.
	subchat?: Sub;
	// Notes the chat as one the user wrote in (not a module chat: its module opens it).
	mark?: WriteMark;
	// How it is opened again after its module was loaded again, and what is known of it while its session is away.
	reopen: Reopen;
	away?: Away;
	// When it last came back, and how many times in a row its turn was cut off again right after.
	backAt?: number;
	quick?: number;
	// It came back with no window here: the first that joins is told.
	untold?: boolean;
	// When a window last showed it or it last worked: the oldest idle one gives way when too many are open.
	lastActive: number;
};

/** One chat the service holds, as the chat menu shows it. */
export type HeldChatInfo = {
	id: string;
	providerId: string;
	origin: Origin;
	sessionId?: string;
	title?: string;
	state: string;
	// Questions and permissions waiting for the user.
	pending: number;
	windows: number;
	startedAt: number;
	lastActive: number;
	current: boolean;
	profile?: string;
	// A subchat: its name in its main chat.
	subchat?: string;
	// Its subchats work.
	busy?: boolean;
};

export type ChatHostDeps = {
	providers: (id: string) => ChatProvider | undefined;
	commandBridge?: CommandBridge;
	log?: Logger;
	/** The provider in the Chat settings: what an empty provider in `open` means (the yena app does not choose one). */
	defaultProvider?: () => Promise<string | undefined>;
	/** Module chats' sessions and what their views showed (chat's own store); without it a module chat does not open here. */
	profiles?: ProfileStore;
	/** The folders of the isolated projects, whose files `@` offers too. */
	projectFolders?: () => Promise<string[]>;
	/** Where subchats' rights are kept between openings, and the isolated projects; without them there are no subchats. */
	subchats?: {store: SubStore; workplace: () => Promise<Workplace | undefined>; limit?: () => Promise<number | undefined>};
	/** Where the chats the user wrote in are noted, for "chat continue". */
	recent?: RecentChats;
	settleMs?: number;
	/** Where the open chats are kept for the host after this one; without it they end with this one. */
	open?: OpenChats;
	/** Told when what waits for the user, or which windows show it, may have changed. */
	changed?: () => void;
};

export type HostStatus = {open: boolean; state?: string; providerId?: string; session8?: string; clients: number; windows: number; chats: number; waiting: number};
