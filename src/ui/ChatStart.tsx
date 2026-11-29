import React, {useSyncExternalStore} from 'react';
import type {StartStore} from '../chat-start.js';
import {ChatView, type ChatViewProps} from './ChatView.js';
import {WaitingView} from './WaitingView.js';

export interface ChatStartProps {
	store: StartStore;
	skeleton: ChatViewProps;
}

export function ChatStart({store, skeleton}: ChatStartProps) {
	const phase = useSyncExternalStore(store.subscribe, store.get);
	if (phase.kind === 'waiting') return <WaitingView {...phase.wait} {...(skeleton.host && {host: skeleton.host})} />;
	if (phase.kind === 'ready') {
		const props = {...(skeleton.intro && {intro: skeleton.intro}), ...(skeleton.host && {host: skeleton.host}), ...phase.props};
		return <ChatView key="ready" {...props} {...(phase.handoff && {handoff: phase.handoff})} />;
	}
	return <ChatView key="starting" {...skeleton} start={store} {...(phase.handoff && {handoff: phase.handoff})} />;
}
