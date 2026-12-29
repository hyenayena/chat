import type {Key} from 'ink';
import {isRelayed} from '../../public.js';
import type {ChatController, ChatMode, PermissionDecision} from '../../public.js';
import {promptBudget} from '../chat-layout.js';
import {newPromptEntry, type PromptEntry, promptEntryKey, promptEntryPaste} from '../prompt-entry.js';
import {setNotice, type TranscriptState} from '../transcript.js';

export type PromptKeysScope = {
	controller: ChatController;
	reveal: (s: string) => string;
	armMs: number;
	rows: number;
	columns: number;
	tRef: React.RefObject<TranscriptState>;
	promptRef: React.RefObject<PromptEntry | null>;
	askedModeRef: React.RefObject<ChatMode | undefined>;
	pendingModeRef: React.RefObject<{mode: ChatMode; armedAt: number} | undefined>;
	headerRows: number;
	render: () => void;
	setT: (next: TranscriptState) => void;
	interrupt: () => void;
};

/** Keys of a question the model asks, and of the mode to confirm. */
export function promptKeys({controller, reveal, armMs, rows, columns, tRef, promptRef, askedModeRef, pendingModeRef, headerRows, render, setT, interrupt}: PromptKeysScope) {
	const currentPrompt = (): PromptEntry | null => {
		const head = controller.pendingPermissions[0];
		if (!head) {
			promptRef.current = null;
			return null;
		}
		if (promptRef.current?.id !== head.id) {
			pendingModeRef.current = undefined;
			promptRef.current = newPromptEntry(head, armMs);
		}
		return promptRef.current;
	};

	const answer = (p: PromptEntry, decision: PermissionDecision, stopTurn: boolean | undefined) => {
		const others = controller.pendingPermissions.filter(r => r.id !== p.id && !isRelayed(r.id));
		controller.answerPermission(p.id, decision);
		// A subchat's question: "stop" stops the subchat, not this chat.
		if (!stopTurn || isRelayed(p.id)) return;
		for (const r of others) controller.answerPermission(r.id, {kind: 'deny', stop: true});
		interrupt();
	};

	const promptKey = (p: PromptEntry, input: string, key: Key) => {
		const res = promptEntryKey(p, input, key, {budget: promptBudget(rows, headerRows), columns, reveal, armMs, now: Date.now()});
		if (res.decision) answer(p, res.decision, res.stopTurn);
		setT(setNotice(tRef.current, res.notice));
	};

	const promptPaste = (p: PromptEntry, text: string) => {
		if (promptEntryPaste(p, text, Date.now())) render();
	};

	const modeKey = (key: Key) => {
		const pending = pendingModeRef.current;
		if (!pending || Date.now() < pending.armedAt) return;
		pendingModeRef.current = undefined;
		if (key.return && !key.meta && !key.shift) {
			askedModeRef.current = pending.mode;
			controller.setMode(pending.mode);
			setT({...tRef.current, mode: controller.mode, notice: undefined});
		} else {
			setT(setNotice(tRef.current, undefined));
		}
	};

	return {currentPrompt, promptKey, modeKey, promptPaste};
}
