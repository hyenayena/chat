import {useEffect, useRef} from 'react';
import {foldAgents, PANEL} from '../agent-panel.js';
import {focusAgent, hiddenBoxOf} from '../agents.js';
import {cursorFromClick} from '../InputLine.js';
import {mouseHost, validEvent, type ViewMouseEvent} from '../view-mouse.js';
import type {ChatMode} from '../../public.js';
import type {ViewHost} from '../../../../../src/api.js';
import type {EditorAction, EditorState} from '../editor.js';
import type {PressFlash, ScrollEase, WheelAccel} from '../../deps/core.js';
import type {HeaderEase} from '../header-ease.js';
import type {Viewer} from './viewer.js';
import type {TypingCell} from '../present.js';
import type {AgentStore} from '../agent-store.js';
import type {TeamKeys} from './team-keys.js';
import type {HeaderLayout} from '../chat-layout.js';

export type UseMouseScope = {
	host: ViewHost | undefined;
	pendingModeRef: React.RefObject<{mode: ChatMode; armedAt: number} | undefined>;
	edRef: React.RefObject<EditorState>;
	closedRef: React.RefObject<boolean>;
	pressRef: {current: PressFlash};
	ease: HeaderEase;
	searchRef: React.RefObject<{query: string; index: number; draft: EditorState} | undefined>;
	viewerRef: React.RefObject<Viewer | undefined>;
	shownRef: React.RefObject<{columns: number; rows: number; inputRows: number; vimNormal: boolean; statusBar: boolean; waiting: boolean; belowInput: number; hintRows: number; panelHeight: number; topRules: number; activityRows: number; typing: TypingCell[]}>;
	agents: AgentStore;
	agentTopRef: React.RefObject<number>;
	/** A click on the row of the plan: the console opens, which has all of it. */
	openPlan: () => void;
	team: TeamKeys;
	/** A question takes the keys. */
	asked: () => boolean;
	headerOf: (cols: number, height: number) => HeaderLayout;
	focusBox: (focus: Parameters<typeof focusAgent>[1]) => void;
	render: () => void;
	edit: (...actions: EditorAction[]) => void;
	scroll: ScrollEase;
	wheelAccel: WheelAccel;
};

/** Clicks and the wheel. */
export function useMouse({host, pendingModeRef, edRef, closedRef, pressRef, ease, searchRef, viewerRef, shownRef, agents, agentTopRef, openPlan, team, asked, headerOf, focusBox, render, edit, scroll, wheelAccel}: UseMouseScope) {
	const onHeaderMouse = (raw: ViewMouseEvent): boolean => {
		const shown = shownRef.current;
		const current = headerOf(shown.columns, shown.rows);
		const layout = current.panel;
		const planShown = ease.plan.shown();
		const teamShown = ease.team.shown();
		const above = planShown + teamShown;
		const panelShown = ease.panel.shown();
		if (raw.kind === 'wheel') {
			const scroll = Math.min(layout.maxScroll, Math.max(0, layout.scroll + (raw.wheel === 'up' ? -1 : 1)));
			agents.set({...agents.get(), scroll});
			render();
			return true;
		}
		if (raw.kind !== 'press' || raw.button !== 'left') return true;
		if (asked() || searchRef.current || pendingModeRef.current) return true;
		if (raw.y < planShown) {
			if (ease.moving()) {
				ease.finish();
				render();
				return true;
			}
			pressRef.current.flash('plan');
			openPlan();
			return true;
		}
		if (raw.y < above) {
			const key = current.team.hit(raw.x, raw.y - planShown);
			ease.finish();
			if (key === undefined) return true;
			pressRef.current.flash(`team:${key}`);
			team.press(key);
			return true;
		}
		team.leave();
		if (raw.y - above >= panelShown) return true;
		const id = layout.hit(raw.x, raw.y - above);
		ease.finish();
		if (id === undefined) return true;
		pressRef.current.flash(`agent:${id}`);
		if (id === PANEL.fold) {
			agents.set(foldAgents(agents.get(), agents.get().folded !== true));
			return render(), true;
		}
		if (agents.get().open === id) focusBox({selected: id});
		else {
			scroll.cancel();
			viewerRef.current = undefined;
			agentTopRef.current = -1;
			focusBox({selected: id, open: id});
		}
		render();
		return true;
	};

	const openTypingAt = (shown: typeof shownRef.current, raw: ViewMouseEvent): boolean => {
		const below = shown.belowInput + shown.hintRows + (shown.statusBar ? 1 : 0);
		const inputTop = raw.height - below - shown.inputRows;
		if (raw.y !== inputTop - shown.topRules - shown.activityRows - 1) return false;
		const cell = shown.typing.find(c => raw.x >= c.x0 && raw.x < c.x1);
		const id = cell ? hiddenBoxOf(agents.get(), cell.agent) : undefined;
		if (id === undefined) return false;
		scroll.cancel();
		viewerRef.current = undefined;
		agentTopRef.current = -1;
		focusBox({open: id});
		render();
		return true;
	};

	const onMouse = (raw: unknown): boolean => {
		if (!validEvent(raw) || closedRef.current) return false;
		if (raw.region === 'header') return onHeaderMouse(raw);
		if (raw.kind === 'press' && raw.button === 'left') {
			ease.finish();
			scroll.finish();
		}
		const shown = shownRef.current;
		if (raw.kind === 'wheel') {
			const sign = raw.wheel === 'up' ? 1 : -1;
			if (agents.get().open !== undefined && !asked()) {
				scroll.by(sign * wheelAccel.rows(sign, 'agent'));
				return true;
			}
			if (!viewerRef.current) return false;
			scroll.by(sign * wheelAccel.rows(sign, 'viewer'));
			return true;
		}
		if (raw.kind !== 'press' || raw.button !== 'left') return false;
		if (asked() || viewerRef.current || searchRef.current || pendingModeRef.current || agents.get().open !== undefined) return false;
		if (shown.typing.length > 0 && shown.inputRows >= 1 && openTypingAt(shown, raw)) return true;
		if (shown.waiting || shown.inputRows < 1) return false;
		const below = shown.belowInput + shown.hintRows + (shown.statusBar ? 1 : 0);
		const row = shown.inputRows - 1 - (raw.height - 1 - below - raw.y);
		if (row < 0 || row >= shown.inputRows) return false;
		const ed = edRef.current;
		let cursor = cursorFromClick(ed.text, ed.cursor, shown.columns, shown.inputRows, row, raw.x);
		if (cursor === undefined) return false;
		if (shown.vimNormal && cursor > 0 && (cursor === ed.text.length || ed.text[cursor] === '\n') && ed.text[cursor - 1] !== '\n') cursor--;
		edit({type: 'moveTo', cursor});
		return true;
	};
	const mouseRef = useRef(onMouse);
	mouseRef.current = onMouse;
	useEffect(() => mouseHost(host)?.(event => mouseRef.current(event)), [host]);
}
