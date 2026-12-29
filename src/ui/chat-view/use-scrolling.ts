import {useEffect, useRef} from 'react';
import type {Key} from 'ink';
import {navigate, type PanelLayout, type PanelMove} from '../agent-panel.js';
import {viewerHeight} from '../chat-layout.js';
import {agentViewLines} from '../agent-view.js';
import {focusAgent} from '../agents.js';
import {planViewerRows} from '../plan-widget.js';
import {turnFilesRows} from '../turn-summary.js';
import {createScrollEase, createWheelAccel, type ScrollEase} from '../../deps/core.js';
import {type Viewer, type ViewerLine, viewerRowsOf} from './viewer.js';
import type {ChatViewProps} from '../ChatView.js';
import type {Scrub} from '../tool-args.js';
import type {TranscriptState} from '../transcript.js';
import type {AgentStore} from '../agent-store.js';

export type UseScrollingScope = {
	props: ChatViewProps;
	scrub: Scrub;
	reveal: Scrub;
	rows: number;
	columns: number;
	tRef: React.RefObject<TranscriptState>;
	viewerRef: React.RefObject<Viewer | undefined>;
	agents: AgentStore;
	agentTopRef: React.RefObject<number>;
	panelOf: (cols: number, height: number) => PanelLayout;
	focusBox: (focus: Parameters<typeof focusAgent>[1]) => void;
	headerRows: number;
	render: () => void;
};

/** The transcript and the agents' boxes: open, scroll, move between them. */
export function useScrolling({props, scrub, reveal, rows, columns, tRef, viewerRef, agents, agentTopRef, panelOf, focusBox, headerRows, render}: UseScrollingScope) {
	const viewerRows = () => viewerHeight(rows, headerRows);

	const openViewer = () => {
		scroll.cancel();
		viewerRef.current = {lines: ['Loading the transcript…'], top: -1};
		render();
		props.loadTranscript!().then(
			lines => {
				if (!viewerRef.current) return;
				const shown: ViewerLine[] = lines.length > 0 ? lines.map(l => (typeof l === 'string' ? scrub(l) : l)) : ['The transcript is empty so far.'];
				const summary = tRef.current.lastSummary;
				const plan = tRef.current.plan;
				if (plan.length > 0) shown.push('', {render: w => planViewerRows(plan, w, scrub)});
				if (summary !== undefined && summary.files.length > 0) shown.push('', {render: w => turnFilesRows(summary, w, scrub, props.projectDir)});
				viewerRef.current = {lines: shown, top: -1};
				render();
			},
			(error: unknown) => {
				if (!viewerRef.current) return;
				viewerRef.current = {lines: [`Cannot read the transcript: ${scrub(error instanceof Error ? error.message : String(error))}`], top: -1};
				render();
			},
		);
	};

	const scrollViewer = (width: number, height: number, step: (top: number, max: number) => number): boolean => {
		const v = viewerRef.current!;
		const total = viewerRowsOf(v, width).length;
		const max = Math.max(0, total - height);
		const top = v.top < 0 ? max : v.top;
		const next = Math.min(max, Math.max(0, step(top, max)));
		viewerRef.current = {...v, top: next};
		render();
		return next !== top;
	};

	const scrollSpan = (): {top: number; max: number} | undefined => {
		const height = viewerRows();
		const open = agents.get().open;
		if (open !== undefined) {
			const box = agents.get().boxes.get(open);
			if (!box) return undefined;
			const max = Math.max(0, agentViewLines(box, scrub, reveal, Math.max(1, columns - 1)).length - height);
			return {top: agentTopRef.current < 0 ? max : Math.min(agentTopRef.current, max), max};
		}
		const v = viewerRef.current;
		if (!v) return undefined;
		const max = Math.max(0, viewerRowsOf(v, columns).length - height);
		return {top: v.top < 0 ? max : v.top, max};
	};

	const scrollNow = (step: (top: number, max: number) => number): boolean => {
		const height = viewerRows();
		if (agents.get().open !== undefined) return scrollAgent(columns, height, step);
		return viewerRef.current ? scrollViewer(columns, height, step) : false;
	};
	const scrollNowRef = useRef(scrollNow);
	scrollNowRef.current = scrollNow;
	const scrollStore = useRef<ScrollEase | undefined>(undefined);
	scrollStore.current ??= createScrollEase(rowsUp => scrollNowRef.current(top => top - rowsUp));
	const scroll = scrollStore.current;
	const wheelAccel = useRef(createWheelAccel()).current;
	useEffect(() => () => scroll.cancel(), [scroll]);

	const scrollKey = (input: string, key: Key, height: number): void => {
		const up = key.upArrow || input === 'k';
		const down = key.downArrow || input === 'j';
		const pageUp = key.pageUp || input === 'b';
		const pageDown = key.pageDown || input === ' ' || input === 'f';
		const first = input === 'g' || key.home;
		const last = input === 'G' || key.end;
		if (up) scroll.by(1);
		else if (down) scroll.by(-1);
		else if (pageUp) scroll.by(height);
		else if (pageDown) scroll.by(-height);
		else if (first || last) {
			const span = scrollSpan();
			if (span) scroll.by(first ? span.top - scroll.remaining() : span.top - span.max - scroll.remaining());
		} else scroll.finish();
	};

	const viewerKey = (input: string, key: Key) => {
		if (key.escape || input === 'q' || (key.ctrl && input === 'o')) {
			scroll.cancel();
			viewerRef.current = undefined;
			return render();
		}
		scrollKey(input, key, viewerRows());
	};

	const openAgent = (id: string | undefined) => {
		scroll.cancel();
		agentTopRef.current = -1;
		focusBox({selected: id, open: id});
		render();
	};

	const scrollAgent = (cols: number, height: number, step: (top: number, max: number) => number): boolean => {
		const box = agents.get().boxes.get(agents.get().open ?? '');
		if (!box) return false;
		const total = agentViewLines(box, scrub, reveal, Math.max(1, cols - 1)).length;
		const max = Math.max(0, total - height);
		const top = agentTopRef.current < 0 ? max : Math.min(agentTopRef.current, max);
		const next = Math.min(max, Math.max(0, step(top, max)));
		agentTopRef.current = next >= max ? -1 : next;
		render();
		return next !== top;
	};

	const openAgentKey = (input: string, key: Key) => {
		const s = agents.get();
		const hidden = s.boxes.get(s.open!)?.hidden === true;
		if (key.escape) {
			scroll.cancel();
			focusBox(hidden ? {} : {selected: s.open});
			return render();
		}
		if ((key.leftArrow || key.rightArrow) && !hidden) {
			const ids = panelOf(columns, rows).ids;
			const at = ids.indexOf(s.open!);
			const next = ids[at < 0 ? 0 : Math.min(ids.length - 1, Math.max(0, at + (key.leftArrow ? -1 : 1)))];
			if (next !== undefined && next !== s.open) openAgent(next);
			return;
		}
		scrollKey(input, key, viewerRows());
	};

	const selectAgentKey = (input: string, key: Key): boolean => {
		const s = agents.get();
		const move: PanelMove | undefined = key.leftArrow ? 'left' : key.rightArrow ? 'right' : key.upArrow ? 'up' : key.downArrow ? 'down' : undefined;
		if (move && !key.shift && !key.ctrl && !key.meta) {
			focusBox({selected: navigate(panelOf(columns, rows), s.selected!, move)});
			render();
			return true;
		}
		if (key.return && !key.meta && !key.shift) {
			openAgent(s.selected);
			return true;
		}
		agents.set(focusAgent(s, {}));
		render();
		return key.escape;
	};

	return {scroll, wheelAccel, openAgentKey, selectAgentKey, viewerKey, openViewer, viewerRows};
}
