import {basename} from 'node:path';
import React, {createElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {Box, type DOMElement, measureElement, Text, usePaste} from 'ink';
import type {PrintOptions, ViewHost} from '../../../../src/api.js';
import type {ChatController, ChatMode, ChatProfile, TeamFeed} from '../public.js';
import {type ChatImage, type Clock, LIMIT_RESET_TEXT, limitIndicator, MODE_CYCLE, NO_IMAGES_MESSAGE, nounOf, type RateLimitInfo, systemClock} from '../public.js';
import {createPressFlash, frameClock, heldRows, inkTone, liveRowCap, paceArrive, paceFlush, pacePending, type PressFlash, truncateCells} from '../deps/core.js';
import {foldAgents, revealAgent} from './agent-panel.js';
import {activityZone, headerLayout, liveLayout, promptBudget} from './chat-layout.js';
import {hintRowText} from './hint-row.js';
import {createAgentStore} from './agent-store.js';
import {agentViewLines} from './agent-view.js';
import {focusAgent, initialAgents, reconcileAgents, seedFromTasks} from './agents.js';
import {isProfileId, pendingPersonas} from '../contract/profile-calls.js';
import {ChatHeader} from './ChatHeader.js';
import {createHeaderEase, type HeaderEase} from './header-ease.js';
import {tidyBlock} from './print-block.js';
import {createStore} from './store.js';
import {usePlanTab} from './plan-tab.js';
import {planDoing, type PlanView} from './plan-widget.js';
import {headerHost} from './view-header.js';
import {tailHost} from './view-tail.js';
import {type EditorAction, editorReduce, type EditorState, emptyEditor} from './editor.js';
import {InputLine, inputRowsNeeded} from './InputLine.js';
import {LiveTools, toolLayout} from './LiveTools.js';
import {PermissionPrompt} from './PermissionPrompt.js';
import {formatError, formatOut, formatWarning, liveTail, queuedLines, routeBarText, type Scrub, sendingLines, type TypingCell, typingRow} from './present.js';
import {ARM_MS, layoutPrompt, type QuestionPromptState, type ToolPromptState} from './prompt-state.js';
import {type PromptEntry, rearmEntry} from './prompt-entry.js';
import {QuestionPrompt} from './QuestionPrompt.js';
import type {ViewCommandInfo} from './view-commands.js';
import {ChatStatusBar} from './ChatStatusBar.js';
import {isActive} from './status-bar.js';
import {formatToolGroupOpen} from './tool-card.js';
import {foldClass} from './tool-kind.js';
import type {PhraseMotion} from './phrase-motion.js';
import type {StartHandoff, StartStore} from '../chat-start.js';
import {type FrameTurn, useTerminalSize, useViewHost} from '../deps/core-ui.js';
import {newStreamPace, streamPaceStep} from './stream-pace.js';
import type {ShellRunner} from '../contract/shell-context.js';
import {sendWithTime} from '../send-time.js';
import type {ImageSource} from '../image-source.js';
import {imagesIn} from './held-images.js';
import {isShellLine} from './shell-mode.js';
import {useShellRun} from './use-shell-run.js';
import {ShellLive, shellLiveRows} from './ShellLive.js';
import {BannerIntro} from './BannerIntro.js';
import type {BannerIntro as BannerIntroController} from './banner-intro.js';
import {preloadHighlighter} from './highlight.js';
import {vimStart, type VimState} from './vim.js';
import {initialTranscript, LIVE, markInterrupting, type Out, setNotice, type TranscriptState} from './transcript.js';
import {sentHistory} from './chat-view/sent-history.js';
import {type Viewer, type ViewerLine, viewerRowsOf} from './chat-view/viewer.js';
import {BUSY_HINT, ESC_AGAIN_HINT, escapeInterrupts, MODE_NAME, newTitleOf} from './chat-view/words.js';
import {armExpiry, MAX_TIMER_MS, MAX_UNDO} from './chat-view/limits.js';
import {useFeed} from './chat-view/use-feed.js';
import {usePasted} from './chat-view/use-pasted.js';
import {useSubmit} from './chat-view/use-submit.js';
import {promptKeys} from './chat-view/prompt-keys.js';
import {menus} from './chat-view/menus.js';
import {historySearch} from './chat-view/history-search.js';
import {useScrolling} from './chat-view/use-scrolling.js';
import {useMouse} from './chat-view/use-mouse.js';
import {teamKeys} from './chat-view/team-keys.js';
import {foldTeam, initialTeam, TEAM_ROOT, teamArrived, teamFolded, type TeamView} from './team-panel.js';
import {useKeys} from './chat-view/use-keys.js';

export type ProfileRecord = {kind: 'line'; agent: string; text: string} | {kind: 'direction'; text: string} | {kind: 'silence'};

export interface ChatViewProps {
	controller: ChatController;
	print: (text: string, options?: PrintOptions) => void;
	close: () => void;
	scrub: Scrub;
	profile?: ChatProfile;
	onProfileRecord?: (record: ProfileRecord) => void;
	initialModel?: string;
	initialSessionId?: string;
	initialAccount?: string;
	initialDraft?: string;
	initialSend?: string;
	onInbox?: (deliver: ((text: string) => void) | undefined) => void;
	runShell?: ShellRunner;
	/** Reads pictures from the clipboard and from dropped files; without it the input takes text only. */
	images?: ImageSource;
	/** Saves a file the model made on the user's computer and gives its path. */
	saveFile?: (name: string, bytes: Uint8Array) => Promise<string>;
	files?: () => readonly string[];
	openEditor?: (text: string) => Promise<string | undefined>;
	loadTranscript?: () => Promise<ViewerLine[]>;
	inputMode?: () => 'normal' | 'vim';
	phraseMotion?: () => PhraseMotion;
	// Draws the printed blocks again: a folded group a click opened closes on the next message.
	refreshPrints?: () => void;
	reveal?: (s: string) => string;
	projectDir?: string;
	/** The chats at work for this one. */
	team?: TeamFeed;
	readBranch?: () => Promise<string | undefined>;
	pin?: {current(): string | undefined; subscribe(cb: () => void): () => void};
	armMs?: number;
	host?: ViewHost;
	clock?: Clock;
	intro?: BannerIntroController;
	start?: StartStore;
	handoff?: StartHandoff;
}

export function ChatView(props: ChatViewProps) {
	const {controller, print: printRaw, close, scrub} = props;
	const gapRef = useRef(true);
	const print = useCallback(
		(text: string, options?: PrintOptions) => {
			props.intro?.finish();
			const block = tidyBlock(text, options);
			if (!block) return;
			if (gapRef.current) printRaw(' ');
			printRaw(block.text, block.options);
			gapRef.current = true;
		},
		[printRaw, props.intro],
	);
	const printNotice = useCallback(
		(text: string, options?: PrintOptions) => {
			props.intro?.finish();
			const block = tidyBlock(text, options);
			if (!block) return;
			if (gapRef.current) printRaw(' ');
			printRaw(block.text, block.options);
			gapRef.current = false;
		},
		[printRaw, props.intro],
	);
	const sinceRef = useRef(Date.now());
	const branchRef = useRef<string | undefined>(props.handoff?.branch);
	const readBranchRef = useRef(props.readBranch);
	readBranchRef.current = props.readBranch;
	const frameTurnRef = useRef<FrameTurn | undefined>(undefined);
	const escArmedRef = useRef<number | undefined>(undefined);
	const reveal = props.reveal ?? scrub;
	const armMs = props.armMs ?? ARM_MS;
	const terminal = useTerminalSize();
	const rows = terminal.rows;
	const {focused, columns} = useViewHost(props.host);
	const host = props.host;
	const clock = props.clock ?? systemClock;
	const noun = nounOf(props.profile);

	const tRef = useRef<TranscriptState>(
		initialTranscript({
			model: props.initialModel ?? controller.model,
			sessionId: props.initialSessionId ?? controller.sessionId,
			...(props.initialAccount !== undefined && {account: props.initialAccount}),
			mode: controller.mode,
			pending: controller.pendingPermissions.length,
			...(props.profile && {profile: props.profile}),
			...(controller.plan !== undefined && {plan: controller.plan}),
		}),
	);
	const promptRef = useRef<PromptEntry | null>(null);
	const asideRef = useRef(new Set<string>());
	const batchRef = useRef(0);
	const askedModeRef = useRef<ChatMode | undefined>(undefined);
	const refusedModesRef = useRef(new Set<ChatMode>());
	const pendingModeRef = useRef<{mode: ChatMode; armedAt: number} | undefined>(undefined);
	const strandedRef = useRef(controller.state === 'running' ? '' : (controller.queued ?? []).join('\n\n'));
	const handoff = props.handoff;
	const initialText = [handoff ? handoff.text : (props.initialDraft ?? ''), strandedRef.current].filter(Boolean).join('\n');
	const edRef = useRef<EditorState>(
		initialText
			? (() => {
					const seeded = editorReduce(emptyEditor, {type: 'insert', text: initialText});
					return handoff && strandedRef.current === '' ? {...seeded, cursor: Math.max(0, Math.min(handoff.cursor, seeded.text.length))} : seeded;
				})()
			: emptyEditor,
	);
	const closedRef = useRef(false);
	const queueRef = useRef<string[]>(props.start ? [...(handoff?.queue ?? [])] : controller.state === 'running' ? [...(controller.queued ?? [])] : []);
	const fromModuleRef = useRef<boolean[]>([]);
	const pressStore = useRef<PressFlash | undefined>(undefined);
	pressStore.current ??= createPressFlash();
	const pressRef = pressStore as {current: PressFlash};
	const easeStore = useRef<HeaderEase | undefined>(undefined);
	easeStore.current ??= createHeaderEase();
	const ease = easeStore.current;
	const sendingRef = useRef<{text: string; steer: boolean}[]>([]);
	const dropSending = useCallback((text: string): void => {
		const at = sendingRef.current.findIndex(e => e.text === text);
		if (at >= 0) sendingRef.current = sendingRef.current.filter((_, i) => i !== at);
	}, []);
	const setQueue = useCallback(
		(next: string[], fromModule: readonly boolean[] = []) => {
			queueRef.current = next;
			fromModuleRef.current = next.map((_, i) => fromModule[i] === true);
			controller.setQueued?.(next);
		},
		[controller],
	);
	const historyRef = useRef<{index: number; draft: EditorState}>({index: -1, draft: emptyEditor});
	const searchRef = useRef<{query: string; index: number; draft: EditorState} | undefined>(undefined);
	const mentionRef = useRef<{selected: number; dismissed: boolean}>({selected: 0, dismissed: false});
	const commandRef = useRef<{selected: number; dismissed: boolean}>({selected: 0, dismissed: false});
	const commandListRef = useRef<{at: number; list: ViewCommandInfo[]} | undefined>(undefined);
	const vimRef = useRef<VimState>(vimStart);
	const viewerRef = useRef<Viewer | undefined>(undefined);
	const shownRef = useRef({columns: 0, rows: 0, inputRows: 0, vimNormal: false, statusBar: false, waiting: false, belowInput: 0, hintRows: 0, panelHeight: 0, topRules: 0, activityRows: 0, typing: [] as TypingCell[]});
	const agentsRef = useRef<ReturnType<typeof createAgentStore> | undefined>(undefined);
	if (!agentsRef.current) agentsRef.current = createAgentStore(seedFromTasks(initialAgents(), (controller.tasks ?? []).filter(task => !(props.profile && task.subagentType !== undefined && Object.hasOwn(props.profile.agents, task.subagentType)))));
	const agents = agentsRef.current;
	const agentsState = useSyncExternalStore(agents.subscribe, agents.get);
	const agentTopRef = useRef(-1);
	const planRef = useRef<ReturnType<typeof createStore<PlanView>> | undefined>(undefined);
	if (!planRef.current) planRef.current = createStore<PlanView>({items: tRef.current.plan, running: false, stale: false});
	const planStore = planRef.current;
	usePlanTab(planStore, scrub);
	const planState = useSyncExternalStore(planStore.subscribe, planStore.get);
	const teamRef = useRef<ReturnType<typeof createStore<TeamView>> | undefined>(undefined);
	teamRef.current ??= createStore<TeamView>(initialTeam());
	const teamStore = teamRef.current;
	const teamState = useSyncExternalStore(teamStore.subscribe, teamStore.get);
	const teamFeed = props.team;
	useLayoutEffect(() => {
		if (!teamFeed) return;
		const arrived = () => teamStore.set(teamArrived(teamStore.get(), teamFeed.current(), Date.now()));
		if (teamFeed.current().nodes.length > 0) arrived();
		return teamFeed.subscribe(arrived);
	}, [teamFeed, teamStore]);
	const lookFor = (cols: number, height: number) => ({columns: cols, rows: height, scrub});
	const headerOf = (cols: number, height: number) => headerLayout(planStore.get(), agents.get(), lookFor(cols, height), teamStore.get());
	const panelOf = (cols: number, height: number) => headerOf(cols, height).panel;
	const focusBox = (focus: Parameters<typeof focusAgent>[1]) => {
		const next = focusAgent(agents.get(), focus);
		const {panelMax} = headerLayout(planStore.get(), next, lookFor(columns, rows), teamStore.get());
		agents.set(revealAgent(next, {...lookFor(columns, rows), maxRows: panelMax}));
	};
	const header = headerLayout(planState, agentsState, lookFor(columns, rows), teamState);
	const headerCeiling = useSyncExternalStore(ease.subscribe, ease.ceiling);
	const headerRows = Math.max(header.height, headerCeiling);
	const [, setTick] = useState(0);
	const setTail = useMemo(() => tailHost(host), [host]);
	// The streaming answer goes to the transcript, so it scrolls with the messages above it. It goes in the same step as
	// the state it comes from: the answer's print and the end of its tail are one frame.
	const syncTail = useCallback(() => {
		if (!setTail || closedRef.current) return;
		const cols = lastWidthRef.current;
		const rows = cols > 0 ? liveTail(tRef.current.liveRaw.slice(0, paceRef.current.pace.shown), scrub, Number.MAX_SAFE_INTEGER, cols) : [];
		setTail(rows.length > 0 && gapRef.current ? ['', ...rows] : rows);
	}, [setTail, scrub]);
	const render = useCallback(() => {
		syncTail();
		setTick(n => n + 1);
	}, [syncTail]);
	useLayoutEffect(syncTail);
	const trackSend = useCallback(
		(text: string, steer: boolean, run: () => void): void => {
			const entry = {text, steer};
			sendingRef.current = [...sendingRef.current, entry];
			try {
				run();
			} catch (error) {
				sendingRef.current = sendingRef.current.filter(e => e !== entry);
				throw error;
			}
			if (!steer && (controller.state as string) !== 'running') sendingRef.current = sendingRef.current.filter(e => e !== entry);
			render();
		},
		[controller, render],
	);
	// The pictures of a message the user typed; throws when the chat cannot take them, so they are never dropped unsaid.
	const picturesOf = useCallback(
		(text: string): {images?: ChatImage[]} => {
			const images = imagesIn(text);
			if (images.length === 0) return {};
			if (!controller.takesImages) throw new Error(NO_IMAGES_MESSAGE);
			return {images};
		},
		[controller],
	);
	const lastWidthRef = useRef(0);
	const frameReqRef = useRef<(() => void) | undefined>(undefined);
	const paceRef = useRef(newStreamPace());
	const paceSubRef = useRef<(() => void) | undefined>(undefined);
	const zoneRef = useRef(0);
	const menuHeldRef = useRef(0);
	const keyHintRef = useRef<string | undefined>(undefined);
	const promptBoxRef = useRef<DOMElement>(null);
	const promptHeldRef = useRef(0);
	if (columns > 0) lastWidthRef.current = columns;
	const shell = useShellRun({runShell: props.runShell, print, scrub, columns: () => lastWidthRef.current || 80});
	const {peekContext, consumeContext, start: startShell, stop: stopShell, active: shellActive} = shell;

	const stopPace = useCallback(() => {
		paceSubRef.current?.();
		paceSubRef.current = undefined;
	}, []);
	const onPaceTick = useCallback(() => {
		const sp = paceRef.current;
		const raw = tRef.current.liveRaw;
		const before = sp.pace.shown;
		if (streamPaceStep(sp, raw, clock.now()) !== before) render();
		if (!pacePending(sp.pace, raw.length)) stopPace();
	}, [clock, render, stopPace]);
	const flushPace = useCallback(() => {
		const sp = paceRef.current;
		stopPace();
		if (!pacePending(sp.pace, tRef.current.liveRaw.length)) return;
		paceFlush(sp.pace, tRef.current.liveRaw.length);
		render();
	}, [render, stopPace]);

	const setT = useCallback(
		(next: TranscriptState) => {
			const prevRaw = tRef.current.liveRaw;
			tRef.current = next;
			const raw = next.liveRaw;
			let paced = false;
			if (raw === '') {
				stopPace();
				paceRef.current = newStreamPace();
			} else if (next.phase !== 'running' || (raw.length <= prevRaw.length && raw !== prevRaw) || controller.catchingUp === true) {
				// What a window missed while away (a replay) shows at once, not as a fast replay of the turn.
				stopPace();
				if (prevRaw === '') paceRef.current = newStreamPace();
				paceFlush(paceRef.current.pace, raw.length);
			} else if (raw !== prevRaw) {
				if (prevRaw === '') paceRef.current = newStreamPace();
				const now = clock.now();
				paceArrive(paceRef.current.pace, raw.length, now);
				if (prevRaw === '') streamPaceStep(paceRef.current, raw, now);
				else paced = true;
				paceSubRef.current ??= frameClock.subscribe(onPaceTick);
			}
			const cur = planStore.get();
			const running = next.phase !== 'idle';
			const doing = planDoing(cur, next, scrub);
			if (cur.items !== next.plan || cur.running !== running || cur.stale !== next.planStale || cur.doing !== doing) {
				const {doing: _, ...rest} = cur;
				planStore.set({...rest, items: next.plan, running, stale: next.planStale, ...(doing !== undefined && {doing})});
			}
			if (teamStore.get().talking !== running) teamStore.set({...teamStore.get(), talking: running});
			if (paced) return;
			const streaming = next.liveRaw !== prevRaw && next.liveRaw !== '' && prevRaw !== '';
			if (!streaming) {
				frameReqRef.current?.();
				frameReqRef.current = undefined;
				render();
				return;
			}
			frameReqRef.current ??= frameClock.schedule(() => {
				frameReqRef.current = undefined;
				render();
			});
		},
		[render, planStore, teamStore, clock, onPaceTick, stopPace, controller],
	);
	useEffect(
		() => () => {
			frameReqRef.current?.();
			paceSubRef.current?.();
		},
		[],
	);
	const undoRef = useRef<EditorState[]>([]);
	const edit = useCallback(
		(...actions: EditorAction[]) => {
			historyRef.current = {index: -1, draft: emptyEditor};
			const before = edRef.current;
			let next = before;
			for (const action of actions) next = editorReduce(next, action);
			if (next.text !== before.text) {
				undoRef.current.push(before);
				if (undoRef.current.length > MAX_UNDO) undoRef.current.shift();
			}
			edRef.current = next;
			mentionRef.current = {...mentionRef.current, dismissed: false};
			if (next.text !== before.text) commandRef.current = {selected: 0, dismissed: false};
			render();
		},
		[render],
	);
	const undo = useCallback(() => {
		const prev = undoRef.current.pop();
		if (!prev) return;
		edRef.current = {...prev, ...(edRef.current.killed !== undefined && {killed: edRef.current.killed})};
		render();
	}, [render]);

	const refreshBranch = useCallback(() => {
		const read = readBranchRef.current;
		if (!read) return;
		read().then(
			branch => {
				if (closedRef.current || branch === branchRef.current) return;
				branchRef.current = branch;
				render();
			},
			() => undefined,
		);
	}, [render]);
	useEffect(() => refreshBranch(), [refreshBranch]);

	const reconcileTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const reconcileNow = useCallback((): void => {
		if (reconcileTimer.current !== undefined) clearTimeout(reconcileTimer.current);
		reconcileTimer.current = undefined;
		const now = controller.eventAt ?? Date.now();
		const {state, recheckAt} = reconcileAgents(agents.get(), controller.tasks ?? [], now);
		if (state !== agents.get()) agents.set(state);
		if (recheckAt !== undefined && !closedRef.current) {
			reconcileTimer.current = setTimeout(reconcileNow, Math.max(0, recheckAt - now) + 50);
			reconcileTimer.current.unref?.();
		}
	}, [agents, controller]);
	useEffect(
		() => () => {
			if (reconcileTimer.current !== undefined) clearTimeout(reconcileTimer.current);
		},
		[],
	);

	const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const armLimitReset = useCallback(
		(info: RateLimitInfo): void => {
			if (resetTimer.current !== undefined) clearTimeout(resetTimer.current);
			resetTimer.current = undefined;
			if (info.status !== 'rejected' || info.resetsAt === undefined) return;
			const wait = info.resetsAt * 1000 - clock.now();
			if (wait <= 0) return;
			resetTimer.current = setTimeout(() => {
				resetTimer.current = undefined;
				if (closedRef.current) return;
				print(formatWarning(LIMIT_RESET_TEXT, scrub));
				render();
			}, Math.min(wait, MAX_TIMER_MS));
			resetTimer.current.unref?.();
		},
		[clock, print, scrub, render],
	);
	useEffect(
		() => () => {
			if (resetTimer.current !== undefined) clearTimeout(resetTimer.current);
		},
		[],
	);

	const openFoldsRef = useRef(new Set<object>());
	const foldOptions = (out: Extract<Out, {kind: 'tool-group'}>): PrintOptions => ({
		render: w => (openFoldsRef.current.has(out) ? formatToolGroupOpen(out.items, scrub, w) : formatOut(out, scrub, reveal, w, props.profile)),
		actions: [
			{
				line: 0,
				press: () => {
					const open = openFoldsRef.current;
					if (open.has(out)) open.delete(out);
					else open.add(out);
				},
			},
		],
	});
	const closeFolds = () => {
		if (openFoldsRef.current.size === 0) return;
		openFoldsRef.current.clear();
		props.refreshPrints?.();
	};
	const {flushQueue, feed} = useFeed({props, controller, scrub, gapRef, print, printNotice, sinceRef, frameTurnRef, reveal, clock, tRef, batchRef, askedModeRef, refusedModesRef, edRef, closedRef, queueRef, fromModuleRef, sendingRef, dropSending, setQueue, agents, planStore, render, trackSend, picturesOf, lastWidthRef, keyHintRef, peekContext, consumeContext, setT, refreshBranch, reconcileNow, armLimitReset, foldOptions});

	const handoffQueue = props.start ? undefined : handoff?.queue;
	useLayoutEffect(() => {
		if (!handoffQueue || handoffQueue.length === 0) return;
		setQueue([...queueRef.current, ...handoffQueue]);
		flushQueue();
	}, []);

	const startBind = props.start?.bind;
	useLayoutEffect(
		() => startBind?.(() => ({text: edRef.current.text, cursor: edRef.current.cursor, queue: queueRef.current, ...(branchRef.current !== undefined && {branch: branchRef.current})})),
		[startBind],
	);

	const cancelPending = useCallback(() => {
		if (controller.detachesOnClose) return;
		for (const req of [...controller.pendingPermissions]) {
			controller.answerPermission(req.id, {kind: 'cancel', cause: 'closed'});
		}
	}, [controller]);

	useLayoutEffect(() => {
		if (strandedRef.current) controller.setQueued?.([]);
	}, [controller]);

	useLayoutEffect(() => {
		const unsubscribe = controller.subscribe(feed);
		controller.listening?.();
		return () => {
			unsubscribe();
			frameTurnRef.current?.drop();
			pressRef.current.clear();
			closedRef.current = true;
			cancelPending();
			controller.close();
		};
	}, [controller, feed, cancelPending, pressRef]);

	const leave = useCallback(() => {
		if (closedRef.current) return;
		closedRef.current = true;
		cancelPending();
		controller.close();
		close();
	}, [controller, close, cancelPending]);

	const interrupt = useCallback(() => {
		setT(markInterrupting(tRef.current));
		controller.interrupt().catch((error: unknown) => {
			print(formatError(error instanceof Error ? error.message : String(error), scrub));
		});
	}, [controller, print, scrub, setT]);

	const {attachClipboard, insertPasted, paste} = usePasted({props, controller, scrub, tRef, edRef, closedRef, setT, edit});

	const requestMode = useCallback(
		(mode: ChatMode) => {
			if (props.start) return;
			if (mode === controller.mode) {
				setT(setNotice(tRef.current, `Already in ${MODE_NAME[mode]} mode.`));
				return;
			}
			if (mode === 'default' || mode === 'plan') {
				pendingModeRef.current = undefined;
				controller.setMode(mode);
				setT({...tRef.current, mode: controller.mode, notice: undefined});
				return;
			}
			pendingModeRef.current = {mode, armedAt: Date.now() + armMs};
			setT(setNotice(tRef.current, undefined));
		},
		[armMs, controller, props.start, setT],
	);

	const cycleMode = useCallback(() => {
		// A mode this provider refused is passed over, or the ones after it could not be reached.
		const modes = MODE_CYCLE.filter(m => m === controller.mode || !refusedModesRef.current.has(m));
		requestMode(modes[(modes.indexOf(controller.mode) + 1) % modes.length] as ChatMode);
	}, [controller, requestMode]);

	const {submit, steerOrQueue} = useSubmit({props, controller, scrub, print, printNotice, host, clock, tRef, edRef, queueRef, fromModuleRef, setQueue, historyRef, render, trackSend, picturesOf, keyHintRef, peekContext, consumeContext, startShell, shellActive, setT, closeFolds, feed, leave, requestMode});

	const sentInitial = useRef(false);
	useEffect(() => {
		void preloadHighlighter();
	}, []);

	useEffect(() => {
		const text = props.initialSend;
		if (sentInitial.current || !text) return;
		sentInitial.current = true;
		const typed = edRef.current;
		edRef.current = editorReduce(emptyEditor, {type: 'insert', text});
		submit(false);
		if (typed.text !== '') edRef.current = typed;
	}, [props.initialSend, submit]);

	const pinWatch = props.pin;
	useEffect(() => pinWatch?.subscribe(render), [pinWatch, render]);

	const onInbox = props.onInbox;
	useEffect(() => {
		if (!onInbox) return;
		onInbox(text => {
			if (closedRef.current) throw new Error(`The ${noun} is closed`);
			if (tRef.current.phase !== 'idle') {
				if (!steerOrQueue(text, false)) throw new Error(BUSY_HINT);
				render();
				return;
			}
			trackSend(text, false, () => sendWithTime(controller, text, {}, clock.now()));
			if (controller.state === 'running') feed({type: 'state', state: 'running'});
		});
		return () => onInbox(undefined);
	}, [onInbox, controller, feed, render, steerOrQueue, clock, trackSend]);

	const browseHistory = useCallback(
		(step: -1 | 1) => {
			const h = historyRef.current;
			if (sentHistory.length === 0 || (step === 1 && h.index === -1)) return;
			let index = h.index === -1 ? sentHistory.length - 1 : h.index + step;
			const draft = h.index === -1 ? edRef.current : h.draft;
			if (index < 0) index = 0;
			if (index >= sentHistory.length) {
				historyRef.current = {index: -1, draft: emptyEditor};
				edRef.current = draft;
			} else {
				historyRef.current = {index, draft};
				edRef.current = editorReduce(emptyEditor, {type: 'insert', text: sentHistory[index]!});
			}
			render();
		},
		[render],
	);

	const escape = useCallback(() => {
		if (stopShell()) return;
		const phase = tRef.current.phase;
		if (phase === 'running') {
			const now = Date.now();
			if (!escapeInterrupts(now, sinceRef.current, escArmedRef.current)) {
				escArmedRef.current = now;
				keyHintRef.current = ESC_AGAIN_HINT;
				render();
				return;
			}
			escArmedRef.current = undefined;
			interrupt();
		} else if (phase === 'interrupting') {
			if (!host) leave();
		} else if (edRef.current.text !== '') edit({type: 'clear'});
		else if (!host) leave();
	}, [edit, host, interrupt, leave, setT, stopShell]);

	const ctrlC = useCallback(() => {
		if (stopShell()) return;
		const phase = tRef.current.phase;
		if (phase === 'running') interrupt();
		else leave();
	}, [interrupt, leave, stopShell]);

	const {currentPrompt, togglePrompt, asideCount, promptKey, modeKey, promptPaste} = promptKeys({controller, reveal, armMs, rows, columns, tRef, promptRef, edRef, asideRef, askedModeRef, pendingModeRef, headerRows, render, setT, interrupt});

	const {activeMention, activeCommand, acceptMention, acceptCommand, menuTokenActive} = menus({props, controller, host, edRef, mentionRef, commandRef, commandListRef, render, undoRef});

	const {searchKey} = historySearch({edRef, searchRef, render, edit});

	const {scroll, wheelAccel, openAgentKey, selectAgentKey, viewerKey, openViewer, viewerRows} = useScrolling({props, scrub, reveal, rows, columns, tRef, viewerRef, agents, agentTopRef, panelOf, focusBox, headerRows, render});

	const team = teamKeys({
		store: teamStore,
		host,
		layoutOf: view => headerLayout(planStore.get(), agents.get(), lookFor(columns, rows), view),
		below: () => {
			const first = panelOf(columns, rows).visibleIds[0];
			if (first !== undefined) focusBox({selected: first});
			return first !== undefined;
		},
		say: text => setT(setNotice(tRef.current, text)),
		render,
	});

	useMouse({host, pendingModeRef, edRef, closedRef, pressRef, ease, searchRef, viewerRef, shownRef, agents, agentTopRef, openPlan: () => void host?.togglePanel?.(), team, asked: () => currentPrompt() !== null, headerOf, focusBox, render, edit, scroll, wheelAccel});
	useEffect(() => {
		const setHeader = headerHost(host);
		if (!setHeader) return;
		setHeader(createElement(ChatHeader, {plan: planStore, team: teamStore, agents, press: pressRef.current, ease, ...(host !== undefined && {host}), scrub}));
		return () => setHeader(null);
	}, [host, agents, planStore, teamStore, scrub, pressRef, ease]);

	const foldTop = (): void => {
		const shown = headerOf(columns, rows);
		const fold = (shown.team.height > 0 && !teamFolded(teamStore.get())) || (shown.panel.height > 1 && agents.get().folded !== true);
		const {selected: _, ...view} = foldTeam(teamStore.get(), TEAM_ROOT, fold);
		teamStore.set(view);
		agents.set(foldAgents(agents.get(), fold));
		render();
	};

	useKeys({props, controller, scrub, print, rows, focused, columns, host, tRef, pendingModeRef, edRef, closedRef, ease, historyRef, searchRef, mentionRef, commandRef, vimRef, viewerRef, agents, panelOf, focusBox, render, keyHintRef, flushPace, setT, undoRef, edit, undo, attachClipboard, insertPasted, cycleMode, submit, browseHistory, escape, ctrlC, currentPrompt, togglePrompt, foldTop, team, promptKey, modeKey, activeMention, activeCommand, acceptMention, acceptCommand, searchKey, openAgentKey, selectAgentKey, viewerKey, openViewer});

	usePaste((text: string) => {
		if (closedRef.current) return;
		props.intro?.finish();
		ease.finish();
		flushPace();
		if (host?.isHostKey(text)) return;
		const prompt = currentPrompt();
		if (prompt) return promptPaste(prompt, text);
		if (pendingModeRef.current || agents.get().open !== undefined) return;
		team.leave();
		paste(text);
	}, {isActive: focused});

	useEffect(() => {
		host?.setTitle?.(barTitle);
	});

	useEffect(() => {
		const p = promptRef.current;
		if (!p) return;
		rearmEntry(p, layoutPrompt(promptBudget(rows, headerRows), columns).tier, Date.now(), armMs);
	});

	useEffect(() => {
		if (!promptBoxRef.current) return;
		const measured = measureElement(promptBoxRef.current).height;
		const held = Math.min(Math.max(0, promptBudget(rows, headerRows) - 1), Math.max(promptHeldRef.current, measured));
		if (held !== promptHeldRef.current) {
			promptHeldRef.current = held;
			render();
		}
	});

	const prompt = currentPrompt();
	if (controller.pendingPermissions.length === 0) promptHeldRef.current = 0;
	const t = tRef.current;
	const ed = edRef.current;
	const limit = limitIndicator(t.limit, clock);
	const resetsAt = t.limit?.resetsAt;
	useEffect(() => {
		if (resetsAt === undefined) return;
		return armExpiry(resetsAt * 1000, clock, render);
	}, [resetsAt, clock, render]);
	const pin = props.pin?.current();
	const barTitle = scrub(controller.title ?? newTitleOf(noun));
	const barTasks = (controller.tasks ?? []).filter(
		task => !(t.profile && ((task.subagentType !== undefined && t.profile.names.has(task.subagentType)) || (task.toolUseId !== undefined && isProfileId(t.profile, task.toolUseId)) || (task.id !== undefined && isProfileId(t.profile, task.id)))),
	);
	const statusProps = {
		...(props.phraseMotion && {motion: props.phraseMotion()}),
		phase: t.phase,
		status: t.status,
		...(props.start && {starting: true}),
		mode: t.mode,
		pending: controller.pendingPermissions.length,
		since: sinceRef.current,
		columns,
		...(t.model !== undefined && {model: t.model}),
		route: routeBarText(controller.route),
		...(controller.context !== undefined && {context: controller.context}),
		...(t.account !== undefined && {account: t.account}),
		...(pin !== undefined && {pin}),
		...(limit !== undefined && {limit}),
		tasks: barTasks,
		panelShown: header.panel.height > 0,
		...(props.projectDir !== undefined && {project: basename(props.projectDir)}),
		...(branchRef.current !== undefined && {branch: branchRef.current}),
		scrub,
	};
	const activityShown = isActive({phase: t.phase, status: t.status, awaiting: controller.pendingPermissions.length > 0});
	const statusBar = <ChatStatusBar {...statusProps} />;
	shownRef.current = {columns, rows, inputRows: 0, vimNormal: false, statusBar: true, waiting: false, belowInput: 0, hintRows: 0, panelHeight: headerRows, topRules: 0, activityRows: 0, typing: [] as TypingCell[]};
	const headerSlot = headerHost(host) !== undefined;
	const fallbackPanel = headerSlot ? null : <ChatHeader plan={planStore} team={teamStore} agents={agents} press={pressRef.current} ease={ease} {...(host !== undefined && {host})} scrub={scrub} rows={rows} />;

	if (prompt) {
		const layout = layoutPrompt(promptBudget(rows, headerRows), columns);
		const total = batchRef.current + controller.pendingPermissions.length;
		const position = batchRef.current + 1;
		return (
			<Box flexDirection="column">
				{fallbackPanel}
				<Box ref={promptBoxRef} flexDirection="column" minHeight={promptHeldRef.current}>
					{prompt.request.kind === 'tool' ? (
						<PermissionPrompt
							request={prompt.request}
							state={prompt.state as ToolPromptState}
							layout={layout}
							reveal={reveal}
							position={position}
							total={total}
							approvals={t.approvals}
							notice={t.notice}
							noun={noun}
						/>
					) : (
						<QuestionPrompt
							request={prompt.request}
							state={prompt.state as QuestionPromptState}
							layout={layout}
							reveal={reveal}
							position={position}
							total={total}
							notice={t.notice}
						/>
					)}
				</Box>
				{statusBar}
			</Box>
		);
	}

	const openBox = agentsState.open !== undefined ? agentsState.boxes.get(agentsState.open) : undefined;
	if (openBox) {
		const width = Math.max(1, columns - 1);
		const lines = agentViewLines(openBox, scrub, reveal, width);
		const height = viewerRows();
		const max = Math.max(0, lines.length - height);
		const top = agentTopRef.current < 0 ? max : Math.min(agentTopRef.current, max);
		const shown = lines.slice(top, top + height);
		const footer = `Subagent ${scrub(openBox.name).replace(/\s+/g, ' ')} · read-only · ↑↓ j k scroll · ←→ other agent · Esc back`;
		return (
			<Box flexDirection="column">
				{fallbackPanel}
				{shown.map((line, i) => (
					<Text key={i} wrap="truncate">
						{line === '' ? ' ' : line}
					</Text>
				))}
				<Text dimColor>{'─'.repeat(width)}</Text>
				<Text dimColor wrap="truncate">
					{truncateCells(footer, width)}
				</Text>
				{statusBar}
			</Box>
		);
	}

	if (viewerRef.current) {
		const v = viewerRef.current;
		const wrapped = viewerRowsOf(v, columns);
		const height = viewerRows();
		const max = Math.max(0, wrapped.length - height);
		const top = v.top < 0 ? max : Math.min(v.top, max);
		const shown = wrapped.slice(top, top + height);
		return (
			<Box flexDirection="column">
				{fallbackPanel}
				{shown.map((line, i) => (
					<Text key={i} wrap="truncate">
						{line === '' ? ' ' : line}
					</Text>
				))}
				<Text dimColor wrap="truncate">{`Transcript ${Math.min(wrapped.length, top + shown.length)}/${wrapped.length} · ↑↓ j k · space b page · g G ends · Esc or Ctrl+O close`}</Text>
				{statusBar}
			</Box>
		);
	}

	const tools = [...t.tools.values()].filter(tool => !t.profile || !isProfileId(t.profile, tool.id));
	const typing = props.profile && t.profile ? typingRow(pendingPersonas(t.profile), props.profile, columns, scrub) : undefined;
	const running = t.phase !== 'idle';
	const pendingMode = pendingModeRef.current?.mode;
	const confirmText =
		pendingMode === 'auto'
			? `Enter to confirm, any other key cancels: let a model classifier approve or deny tool calls (Bash and edits included) for this ${noun}? It asks you only when unsure.`
			: pendingMode === 'sandbox'
				? `Enter to confirm, any other key cancels: run edits and commands unasked for this ${noun}? They stay in the sandbox; git push and new network addresses still ask.`
			: pendingMode
				? `Enter to confirm, any other key cancels: auto-accept Edit/Write inside ${scrub(props.projectDir ?? 'the project')} for this ${noun}?`
				: undefined;
	const aside = asideCount();
	const asideText = aside === 0 ? undefined : `${aside === 1 ? 'A subchat asks' : `${aside} questions of subchats wait`} · Ctrl+P shows ${aside === 1 ? 'it' : 'them'}`;
	const rule = '─'.repeat(Math.max(1, columns - 1));
	const shellMode = isShellLine(ed.text);
	const vimNormal = props.inputMode?.() === 'vim' && vimRef.current.mode === 'normal';
	const toolCount = tools.length + (t.fold.length > 0 && foldClass(t.fold[0]!.name) === 'command' ? t.fold.length : t.fold.length > 0 ? 1 : 0);
	const rawTail = setTail ? [] : liveTail(t.liveRaw.slice(0, paceRef.current.pace.shown), scrub, LIVE.maxTailRows, columns);
	if (t.phase === 'idle' && t.liveRaw === '' && toolCount === 0) zoneRef.current = 0;
	// The live text and tools sit one blank row below the last print, as they will once printed.
	const gapWanted = gapRef.current && (rawTail.length > 0 || (toolCount > 0 && !(setTail && t.liveRaw !== ''))) ? 1 : 0;
	const toolNeed = toolLayout(toolCount, LIVE.maxTools + 1).rows;
	const zone = activityZone(zoneRef.current, rawTail.length, toolNeed + gapWanted);
	zoneRef.current = zone.held;
	const mention = activeMention();
	const command = mention ? undefined : activeCommand();
	const menuActive = mention !== undefined || command !== undefined || menuTokenActive();
	const menuMatches = mention ? mention.matches.length : command ? command.matches.length : 0;
	menuHeldRef.current = menuActive ? heldRows(menuHeldRef.current, menuMatches) : 0;
	const live = liveLayout({
		rows,
		headerHeight: headerRows,
		inputNeeded: Math.min(LIVE.maxInputRows, inputRowsNeeded(ed.text, columns)),
		hint: 1,
		menu: menuHeldRef.current,
		queued: Math.min(3, sendingRef.current.length + queueRef.current.length),
		tools: toolNeed + gapWanted,
		shell: shellLiveRows(shell.running, shell.pending),
		tail: setTail ? 0 : zone.tail,
		typing: typing ? 1 : 0,
		activity: activityShown ? 2 : 1,
		activityRow: activityShown,
	});
	const introMax = Math.max(0, liveRowCap(rows) - headerRows - live.activity - live.input - live.rules - live.hint - 1);
	const inputRows = live.input;
	const menuRows = live.menu;
	const ruleRows = live.rules;
	const menuShown = mention ? Math.min(menuRows, mention.matches.length) : command ? Math.min(menuRows, command.matches.length) : 0;
	const commandLabel = (name: string) => `/${[...(command?.path ?? []), name].join(' ')}`;
	const nameWidth = command ? Math.max(...command.matches.map(c => commandLabel(c.name).length)) + 1 : 0;
	const sending = sendingLines(sendingRef.current.map(e => e.text), scrub, Math.max(1, columns - 1)).slice(0, live.queued);
	const queued = queuedLines(queueRef.current, scrub, live.queued - sending.length);
	const gapRow = gapWanted > 0 && live.tools > 0 ? 1 : 0;
	const toolRows = toolLayout(toolCount, live.tools - gapRow).rows;
	const tail = live.tail > 0 ? rawTail.slice(-live.tail) : [];
	while (tail.length < live.tail) tail.push('');
	shownRef.current = {...shownRef.current, inputRows, vimNormal: vimNormal && live.hint > 0, hintRows: live.hint, waiting: running && ed.text === '', belowInput: 0, topRules: ruleRows, activityRows: live.activity, typing: live.typing > 0 && typing ? typing.cells : []};

	return (
		<Box flexDirection="column">
			{fallbackPanel}
			{props.intro?.active() && <BannerIntro intro={props.intro} columns={columns} maxRows={introMax} />}
			{gapRow > 0 && <Text> </Text>}
			{tail.map((line, i) => (
				<Text key={i} wrap="truncate">
					{line === '' ? ' ' : line}
				</Text>
			))}
			{toolRows > 0 && <LiveTools tools={tools} fold={t.fold} scrub={scrub} maxRows={toolRows} width={Math.max(1, columns - 1)} />}
			{live.shell > 0 && <ShellLive running={shell.running} pending={shell.pending} width={Math.max(1, columns - 1)} maxRows={live.shell} scrub={scrub} />}
			{sending.map((line, i) => (
				<Text key={`sending-${i}`} wrap="truncate">
					{line}
				</Text>
			))}
			{queued.map((line, i) => (
				<Text key={`queued-${i}`} dimColor wrap="truncate">
					{line}
				</Text>
			))}
			{mention &&
				mention.matches.slice(0, menuRows).map((file, i) => (
					<Text key={`mention-${file}`} wrap="truncate" inverse={i === Math.min(mentionRef.current.selected, mention.matches.length - 1)}>
						{`  @${scrub(file)}`}
					</Text>
				))}
			{command &&
				command.matches.slice(0, menuRows).map((c, i) => {
					const selected = i === Math.min(commandRef.current.selected, command.matches.length - 1);
					return (
						<Text key={`command-${c.name}`} wrap="truncate">
							<Text inverse={selected}>{`  ${scrub(commandLabel(c.name)).padEnd(nameWidth)}`}</Text>
							<Text dimColor>{` ${scrub(c.description)}`}</Text>
						</Text>
					);
				})}
			{Array.from({length: Math.max(0, menuRows - menuShown)}, (_, i) => (
				<Text key={`menu-pad-${i}`}> </Text>
			))}
			{live.typing > 0 && typing && <Text wrap="truncate">{typing.text}</Text>}
			{live.activity > (activityShown ? 1 : 0) && <Text> </Text>}
			{activityShown && live.activity > 0 && <ChatStatusBar {...statusProps} part="activity" />}
			{ruleRows > 0 && <Text {...(shellMode ? inkTone('shell') : {dimColor: true})}>{rule}</Text>}
			{searchRef.current ? (
				<Text wrap="truncate">
					<Text dimColor>{`(reverse-i-search) '${scrub(searchRef.current.query)}': `}</Text>
					{searchRef.current.index >= 0 ? scrub(sentHistory[searchRef.current.index]!.replace(/\s+/g, ' ')) : ''}
				</Text>
			) : (
				<InputLine text={ed.text} cursor={ed.cursor} columns={columns} maxRows={inputRows} shell={shellMode} />
			)}
			{live.hint > 0 && (
				<Text dimColor wrap="truncate">
					{hintRowText({keyHint: keyHintRef.current, confirm: confirmText, notice: t.notice ?? asideText, vimNormal}, Math.max(1, columns - 1)) || ' '}
				</Text>
			)}
			<ChatStatusBar {...statusProps} part="info" />
		</Box>
	);
}
