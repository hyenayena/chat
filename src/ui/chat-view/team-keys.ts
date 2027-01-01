import type {Key} from 'ink';
import type {ViewHost} from '../../../../../src/api.js';
import type {HeaderLayout} from '../chat-layout.js';
import type {Store} from '../store.js';
import {foldTeam, isEndedKey, TEAM_ROOT, TEAM_TITLE, teamFolded, teamParent, type TeamView} from '../team-panel.js';
import {commandHost} from '../view-commands.js';

export type TeamKeysScope = {
	store: Store<TeamView>;
	host: ViewHost | undefined;
	/** The heights with this view of the team. */
	layoutOf: (view: TeamView) => HeaderLayout;
	/** The keys go on to the boxes of the agents below; false: there are none. */
	below: () => boolean;
	say: (text: string) => void;
	render: () => void;
};

export type TeamKeys = {
	selected(): boolean;
	/** Selects a row; false: the widget is not shown. */
	enter(from: 'first' | 'last'): boolean;
	/** False: the key is for the input. */
	key(input: string, key: Key): boolean;
	press(key: string): void;
	leave(): void;
};

/** The keys and clicks of the widget of the team. */
export function teamKeys({store, host, layoutOf, below, say, render}: TeamKeysScope): TeamKeys {
	const select = (view: TeamView, key: string | undefined): void => {
		const {selected: _, ...rest} = view;
		store.set({...rest, ...(key !== undefined && {selected: key})});
		render();
	};
	const run = (line: string): void => {
		if (commandHost(host)?.runLine(line) !== true) say('Another command runs in this window; try again when it ends.');
	};
	const open = (key: string): void => {
		const view = store.get();
		const {tree} = view;
		const node = tree.nodes.find(n => n.id === key);
		if (node === undefined && (key !== TEAM_ROOT || tree.self === undefined)) return toggle(key);
		if (node && node.id === tree.self) return select(view, undefined);
		const session = node ? node.session : tree.main;
		if (session === undefined) return say(node?.status === 'queued' ? 'It has not begun yet: there is no chat to open.' : 'Its chat is not ready yet; try again in a moment.');
		select(view, undefined);
		run(`chat resume ${session}`);
	};
	const toggle = (key: string): void => {
		store.set(foldTeam(store.get(), key, 'toggle'));
		render();
	};
	return {
		selected: () => store.get().selected !== undefined,
		enter(from) {
			const view = store.get();
			const {team} = layoutOf(view);
			if (team.height === 0) return false;
			select(view, from === 'last' ? team.keys.at(-1) : (team.keys[1] ?? team.keys[0]));
			return true;
		},
		key(input, key) {
			const view = store.get();
			const at = view.selected!;
			const {keys} = layoutOf(view).team;
			const plain = !key.shift && !key.ctrl && !key.meta;
			if (plain && (key.upArrow || key.downArrow)) {
				const i = keys.indexOf(at);
				if (key.downArrow && i === keys.length - 1 && below()) select(view, undefined);
				else select(view, keys[i < 0 ? 0 : Math.min(keys.length - 1, Math.max(0, i + (key.downArrow ? 1 : -1)))]);
				return true;
			}
			if (plain && (key.leftArrow || key.rightArrow)) {
				const next = foldTeam(view, at, key.leftArrow);
				if (next !== view) store.set(next);
				else if (key.leftArrow) return select(view, teamParent(view, at)), true;
				render();
				return true;
			}
			if (plain && key.return) {
				open(at);
				return true;
			}
			const ended = plain && input === 'x' ? isEndedKey(view, at) : undefined;
			if (ended) {
				run(`subchat accept ${ended.name}`);
				return true;
			}
			select(view, undefined);
			return key.escape;
		},
		press(key) {
			const view = store.get();
			// The title folds the tree; the one row it folds to unfolds it.
			if (key === TEAM_TITLE || (key === TEAM_ROOT && teamFolded(view))) return toggle(TEAM_ROOT);
			// The first click shows what the row is about, the second opens it.
			if (key === TEAM_ROOT || key === view.selected || !view.tree.nodes.some(n => n.id === key)) return open(key);
			select(view, key);
		},
		leave: () => {
			if (store.get().selected !== undefined) select(store.get(), undefined);
		},
	};
}
