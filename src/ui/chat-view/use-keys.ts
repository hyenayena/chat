import {type Key, useInput} from 'ink';
import {sanitizeMultilineInput} from '../../deps/core.js';
import {type EditorAction, editorReduce, type EditorState} from '../editor.js';
import {formatError, type Scrub} from '../present.js';
import {type VimEffect, vimKey, type VimState} from '../vim.js';
import {setNotice, type TranscriptState} from '../transcript.js';
import {sentHistory} from './sent-history.js';
import type {ChatViewProps} from '../ChatView.js';
import type {ChatController, ChatMode} from '../../public.js';
import type {PromptEntry} from '../prompt-entry.js';
import type {PrintOptions, ViewHost} from '../../../../../src/api.js';
import type {HeaderEase} from '../header-ease.js';
import type {Viewer} from './viewer.js';
import type {AgentStore} from '../agent-store.js';
import type {PanelLayout} from '../agent-panel.js';
import type {TeamKeys} from './team-keys.js';
import {focusAgent} from '../agents.js';
import type {SlashHints} from '../slash.js';

export type UseKeysScope = {
	props: ChatViewProps;
	controller: ChatController;
	scrub: Scrub;
	print: (text: string, options?: PrintOptions) => void;
	rows: number;
	focused: boolean;
	columns: number;
	host: ViewHost | undefined;
	tRef: React.RefObject<TranscriptState>;
	pendingModeRef: React.RefObject<{mode: ChatMode; armedAt: number} | undefined>;
	edRef: React.RefObject<EditorState>;
	closedRef: React.RefObject<boolean>;
	ease: HeaderEase;
	historyRef: React.RefObject<{index: number; draft: EditorState}>;
	searchRef: React.RefObject<{query: string; index: number; draft: EditorState} | undefined>;
	mentionRef: React.RefObject<{selected: number; dismissed: boolean}>;
	commandRef: React.RefObject<{selected: number; dismissed: boolean}>;
	vimRef: React.RefObject<VimState>;
	viewerRef: React.RefObject<Viewer | undefined>;
	agents: AgentStore;
	panelOf: (cols: number, height: number) => PanelLayout;
	focusBox: (focus: Parameters<typeof focusAgent>[1]) => void;
	render: () => void;
	keyHintRef: React.RefObject<string | undefined>;
	flushPace: () => void;
	setT: (next: TranscriptState) => void;
	undoRef: React.RefObject<EditorState[]>;
	edit: (...actions: EditorAction[]) => void;
	undo: () => void;
	attachClipboard: () => void;
	insertPasted: (raw: string) => void;
	cycleMode: () => void;
	submit: (typed: boolean) => void;
	browseHistory: (step: -1 | 1) => void;
	escape: () => void;
	ctrlC: () => void;
	currentPrompt: () => PromptEntry | null;
	togglePrompt: () => boolean;
	/** Ctrl+F: what is over the conversation folds to single rows, or comes back. */
	foldTop: () => void;
	team: TeamKeys;
	promptKey: (p: PromptEntry, input: string, key: Key) => void;
	modeKey: (key: Key) => void;
	activeMention: () => {start: number; matches: string[]} | undefined;
	activeCommand: () => SlashHints | undefined;
	acceptMention: (m: {start: number; matches: string[]}) => void;
	acceptCommand: (c: SlashHints) => void;
	searchKey: (input: string, key: Key) => void;
	openAgentKey: (input: string, key: Key) => void;
	selectAgentKey: (input: string, key: Key) => boolean;
	viewerKey: (input: string, key: Key) => void;
	openViewer: () => void;
};

/** Every key, in the order of who takes it first. */
export function useKeys({props, controller, scrub, print, rows, focused, columns, host, tRef, pendingModeRef, edRef, closedRef, ease, historyRef, searchRef, mentionRef, commandRef, vimRef, viewerRef, agents, panelOf, focusBox, render, keyHintRef, flushPace, setT, undoRef, edit, undo, attachClipboard, insertPasted, cycleMode, submit, browseHistory, escape, ctrlC, currentPrompt, togglePrompt, foldTop, team, promptKey, modeKey, activeMention, activeCommand, acceptMention, acceptCommand, searchKey, openAgentKey, selectAgentKey, viewerKey, openViewer}: UseKeysScope) {
	const runVimEffect = (effect: VimEffect) => {
		switch (effect.kind) {
			case 'edit':
				return effect.actions.length > 0 ? edit(...effect.actions) : render();
			case 'submit':
				return submit(true);
			case 'undo':
				return undo();
			case 'history':
				return browseHistory(effect.step);
			case 'escape':
				return escape();
			case 'none':
				return render();
		}
	};

	const externalEdit = () => {
		if (!props.openEditor) return;
		const before = edRef.current;
		props.openEditor(before.text).then(
			text => {
				if (text === undefined || closedRef.current) return;
				undoRef.current.push(before);
				edRef.current = editorReduce(edRef.current, {type: 'set', text: sanitizeMultilineInput(text)});
				render();
			},
			(error: unknown) => print(formatError(error instanceof Error ? error.message : String(error), scrub)),
		);
	};

	useInput((input: string, key: Key) => {
		if (closedRef.current) return;
		props.intro?.finish();
		ease.finish();
		flushPace();
		if (host?.isHostKey(input, key)) return;
		const prompt = currentPrompt();
		if (key.ctrl && input === 'p' && togglePrompt()) return;
		if (key.ctrl && input === 'f') return foldTop();
		if (prompt) return promptKey(prompt, input, key);
		if (pendingModeRef.current) return modeKey(key);
		if (key.ctrl && input === 'c') return ctrlC();
		if (agents.get().open !== undefined) return openAgentKey(input, key);
		if (team.selected() && team.key(input, key)) return;
		if (agents.get().selected === panelOf(columns, rows).ids[0] && key.upArrow && team.enter('last')) return;
		if (agents.get().selected !== undefined && selectAgentKey(input, key)) return;
		if (viewerRef.current) return viewerKey(input, key);
		if (key.ctrl && input === 'o' && props.loadTranscript) return openViewer();
		if (searchRef.current) return searchKey(input, key);
		const vimNormalNow = props.inputMode?.() === 'vim' && vimRef.current.mode === 'normal';
		const downward = (key.downArrow && !key.shift && !key.ctrl && !key.meta) || (vimNormalNow && input === 'j' && !key.ctrl && !key.meta);
		if (downward && edRef.current.text === '' && historyRef.current.index === -1) {
			if (team.enter('first')) return;
			const first = panelOf(columns, rows).visibleIds[0];
			if (first !== undefined) {
				focusBox({selected: first});
				return render();
			}
		}
		const mention = activeMention();
		if (props.inputMode?.() === 'vim' && !key.ctrl && !key.meta && !key.tab && !mention) {
			const busyEscape = key.escape && tRef.current.phase !== 'idle';
			if (!busyEscape) {
				const r = vimKey(vimRef.current, {
					input,
					escape: key.escape,
					return: key.return && !key.meta && !key.shift,
					leftArrow: key.leftArrow,
					rightArrow: key.rightArrow,
					upArrow: key.upArrow && !key.shift,
					downArrow: key.downArrow && !key.shift,
					backspace: (key.backspace || key.delete) && vimRef.current.mode === 'normal',
				});
				if (r.handled) {
					vimRef.current = r.state;
					return runVimEffect(r.effect);
				}
			}
		}
		const command = mention ? undefined : activeCommand();
		if (key.escape) {
			if (mention) {
				mentionRef.current = {selected: 0, dismissed: true};
				return render();
			}
			if (command) {
				commandRef.current = {selected: 0, dismissed: true};
				return render();
			}
			return escape();
		}
		if (key.tab && key.shift) return cycleMode();
		if (keyHintRef.current !== undefined) keyHintRef.current = undefined;
		if (tRef.current.notice !== undefined) setT(setNotice(tRef.current, undefined));
		if (mention) {
			if (key.upArrow || key.downArrow) {
				const n = mention.matches.length;
				mentionRef.current = {...mentionRef.current, selected: (mentionRef.current.selected + (key.upArrow ? n - 1 : 1)) % n};
				return render();
			}
			if (key.tab || (key.return && !key.meta && !key.shift)) return acceptMention(mention);
		}
		if (command) {
			if (key.upArrow || key.downArrow) {
				const n = command.matches.length;
				commandRef.current = {...commandRef.current, selected: (commandRef.current.selected + (key.upArrow ? n - 1 : 1)) % n};
				return render();
			}
			const exact = command.query === '' && command.path.length > 0 ? true : command.matches.some(c => c.name === command.query);
			if (key.tab || (key.return && !key.meta && !key.shift && !exact)) return acceptCommand(command);
		}
		if (key.tab) {
			host?.togglePanel?.();
			return;
		}
		if (key.return) {
			if (key.meta || key.shift) return edit({type: 'insert', text: '\n'});
			return submit(true);
		}
		if ((key.backspace || key.delete) && key.meta) return edit({type: 'killWordBack'});
		if (key.backspace || key.delete) return edit({type: 'backspace'});
		if (key.leftArrow) return edit({type: key.ctrl || key.meta ? 'wordLeft' : 'left'});
		if (key.rightArrow) {
			if (key.ctrl || key.meta) return edit({type: 'wordRight'});
			return edit({type: 'right'});
		}
		if (key.home) return edit({type: 'home'});
		if (key.end) return edit({type: 'end'});
		if (input === '\u001f' || (key.ctrl && (input === '_' || input === '/'))) return undo();
		if (key.ctrl) {
			if (input === 'a') return edit({type: 'home'});
			if (input === 'e') return edit({type: 'end'});
			if (input === 'u') return edit({type: 'killLine'});
			if (input === 'k') return edit({type: 'killEnd'});
			if (input === 'w') return edit({type: 'killWordBack'});
			if (input === 'y') return edit({type: 'yank'});
			if (input === 'g') return externalEdit();
			if (input === 'v') return attachClipboard();
			if (input === 'b') {
				void controller.backgroundTasks?.().then(moved => {
					if (!closedRef.current) setT(setNotice(tRef.current, moved ? 'Moved the running work to the background.' : 'Nothing is running that could go to the background.'));
				});
				return;
			}
			if (input === 'r' && sentHistory.length > 0) {
				searchRef.current = {query: '', index: -1, draft: edRef.current};
				return render();
			}
			return;
		}
		if (key.meta) {
			if (input === 'b') return edit({type: 'wordLeft'});
			if (input === 'f') return edit({type: 'wordRight'});
			if (input === 'd') return edit({type: 'killWordForward'});
			return;
		}
		if ((key.upArrow || key.downArrow) && !key.shift) return browseHistory(key.upArrow ? -1 : 1);
		if (key.tab || key.upArrow || key.downArrow || key.pageUp || key.pageDown) return;
		if (input) insertPasted(input);
	}, {isActive: focused});
}
