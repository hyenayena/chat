import type {ChatProfile} from './contract/profile.js';
import type {ChatSession, OpenedChat, Origin} from './contract/provider.js';

// `opened` and `profile`: set by yena's chat host for the chat it holds (its admitSend, a module chat's profile).
export type CurrentChat = {providerId: string; origin: Origin; session: ChatSession; opened?: OpenedChat; profile?: ChatProfile};

let current: CurrentChat | undefined;

export const currentChat = (): CurrentChat | undefined => current;

export function setCurrentChat(chat: CurrentChat | undefined): void {
	current = chat;
}

let userChats = 0;

export const userChatsBusy = (): number => userChats;

export function markUserChat(): () => void {
	userChats++;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		userChats--;
	};
}
