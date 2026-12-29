import type {Key} from 'ink';
import {sentHistory} from './sent-history.js';
import type {EditorAction, EditorState} from '../editor.js';

export type HistorySearchScope = {
	edRef: React.RefObject<EditorState>;
	searchRef: React.RefObject<{query: string; index: number; draft: EditorState} | undefined>;
	render: () => void;
	edit: (...actions: EditorAction[]) => void;
};

/** Ctrl+R: search in what was sent. */
export function historySearch({edRef, searchRef, render, edit}: HistorySearchScope) {
	const findInHistory = (query: string, from: number): number => {
		const q = query.toLowerCase();
		for (let i = Math.min(from, sentHistory.length - 1); i >= 0; i--) {
			if (sentHistory[i]!.toLowerCase().includes(q)) return i;
		}
		return -1;
	};

	const searchKey = (input: string, key: Key) => {
		const s = searchRef.current!;
		if (key.escape || (key.ctrl && input === 'g')) {
			edRef.current = s.draft;
			searchRef.current = undefined;
			return render();
		}
		if (key.ctrl && input === 'r') {
			const older = findInHistory(s.query, s.index - 1);
			if (older >= 0) searchRef.current = {...s, index: older};
			return render();
		}
		if (key.backspace || key.delete) {
			const query = s.query.slice(0, -1);
			searchRef.current = {...s, query, index: query ? findInHistory(query, sentHistory.length - 1) : -1};
			return render();
		}
		if (input && !key.ctrl && !key.meta && !key.return && !key.tab && !key.upArrow && !key.downArrow && !key.leftArrow && !key.rightArrow) {
			const query = s.query + input;
			searchRef.current = {...s, query, index: findInHistory(query, sentHistory.length - 1)};
			return render();
		}
		searchRef.current = undefined;
		if (s.index >= 0) edit({type: 'set', text: sentHistory[s.index]!});
		else render();
	};

	return {searchKey};
}
