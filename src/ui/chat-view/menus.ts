import {slashCommands, type SlashHints, slashHints} from '../slash.js';
import {commandHost, type ViewCommandInfo} from '../view-commands.js';
import {isShellLine} from '../shell-mode.js';
import {matchFiles, mentionAt} from '../../files.js';
import {COMMAND_LIST_MS, MENTION_ROWS, providerCommands} from './limits.js';
import type {ChatViewProps} from '../ChatView.js';
import type {ChatController} from '../../public.js';
import type {ViewHost} from '../../../../../src/api.js';
import type {EditorState} from '../editor.js';

export type MenusScope = {
	props: ChatViewProps;
	controller: ChatController;
	host: ViewHost | undefined;
	edRef: React.RefObject<EditorState>;
	mentionRef: React.RefObject<{selected: number; dismissed: boolean}>;
	commandRef: React.RefObject<{selected: number; dismissed: boolean}>;
	commandListRef: React.RefObject<{at: number; list: ViewCommandInfo[]} | undefined>;
	render: () => void;
	undoRef: React.RefObject<EditorState[]>;
};

/** The lists of files after @ and of commands after /. */
export function menus({props, controller, host, edRef, mentionRef, commandRef, commandListRef, render, undoRef}: MenusScope) {
	const activeMention = (): {start: number; matches: string[]} | undefined => {
		if (mentionRef.current.dismissed || !props.files) return undefined;
		const ed = edRef.current;
		if (isShellLine(ed.text)) return undefined;
		const at = mentionAt(ed.text, ed.cursor);
		if (!at) return undefined;
		const matches = matchFiles(props.files(), at.query, MENTION_ROWS);
		return matches.length > 0 ? {start: at.start, matches} : undefined;
	};

	const activeCommand = (): SlashHints | undefined => {
		if (commandRef.current.dismissed) return undefined;
		const commands = commandHost(host);
		if (!commands) return undefined;
		const ed = edRef.current;
		if (!ed.text.startsWith('/')) return undefined;
		const now = Date.now();
		if (!commandListRef.current || now - commandListRef.current.at > COMMAND_LIST_MS) commandListRef.current = {at: now, list: slashCommands(commands.listCommands(), providerCommands(controller))};
		return slashHints(commandListRef.current.list, ed.text, ed.cursor, MENTION_ROWS);
	};

	const menuTokenActive = (): boolean => {
		const ed = edRef.current;
		if (!mentionRef.current.dismissed && props.files && !isShellLine(ed.text) && mentionAt(ed.text, ed.cursor)) return true;
		return !commandRef.current.dismissed && commandHost(host) !== undefined && ed.text.startsWith('/');
	};

	const acceptCommand = (c: SlashHints) => {
		const choice = c.matches[Math.min(commandRef.current.selected, c.matches.length - 1)];
		if (choice === undefined) return;
		const ed = edRef.current;
		undoRef.current.push(ed);
		const text = `/${[...c.path, choice.name].join(' ')} `;
		edRef.current = {...ed, text, cursor: text.length, truncated: false};
		commandRef.current = {selected: 0, dismissed: false};
		render();
	};

	const acceptMention = (m: {start: number; matches: string[]}) => {
		const choice = m.matches[Math.min(mentionRef.current.selected, m.matches.length - 1)];
		if (choice === undefined) return;
		const ed = edRef.current;
		const insert = `@${choice} `;
		undoRef.current.push(ed);
		edRef.current = {...ed, text: ed.text.slice(0, m.start) + insert + ed.text.slice(ed.cursor), cursor: m.start + insert.length, truncated: false};
		mentionRef.current = {selected: 0, dismissed: false};
		render();
	};

	return {activeMention, activeCommand, acceptMention, acceptCommand, menuTokenActive};
}
