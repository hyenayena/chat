import {basename} from 'node:path';
import React, {createElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {Box, Text, measureElement, useInput, usePaste, type DOMElement, type Key} from 'ink';
import type {PrintOptions, ViewHost} from '../../../../src/api.js';
import type {ChatController, ChatEvent, ChatProfile} from '../public.js';
import {nounOf} from '../public.js';
import {LIMIT_RESET_TEXT, limitIndicator, limitNoticeText, systemClock, type Clock, type RateLimitInfo} from '../public.js';
import {isRelayed, MODE_CYCLE} from '../public.js';
import type {ChatMode, PermissionDecision, PermissionRequest} from '../public.js';
import {sanitizeMultilineInput, truncateCells, wrapRows} from '../kit.js';
import {navigate, revealAgent, type PanelMove} from './agent-panel.js';
import {activityZone, headerLayout, liveLayout, promptBudget, viewerHeight} from './chat-layout.js';
import {hintRowText} from './hint-row.js';
import {createAgentStore} from './agent-store.js';
import {agentViewLines} from './agent-view.js';
import {focusAgent, hiddenBoxOf, hideBoxes, initialAgents, reconcileAgents, reduceAgents, seedFromTasks} from './agents.js';
import {isProfileBox, isProfileId, pendingPersonas} from '../contract/profile-calls.js';
import {ChatHeader} from './ChatHeader.js';
import {createHeaderEase, type HeaderEase} from './header-ease.js';
import {tidyBlock} from './print-block.js';
import {createStore} from './store.js';
import {PLAN, planViewerRows, type PlanView} from './plan-widget.js';
import {headerHost} from './view-header.js';
import {tailHost} from './view-tail.js';
import {editorReduce, emptyEditor, MAX_INPUT, type EditorAction, type EditorState} from './editor.js';
import {cursorFromClick, InputLine, inputRowsNeeded} from './InputLine.js';
import {LiveTools, toolLayout} from './LiveTools.js';
import {PermissionPrompt} from './PermissionPrompt.js';
import {
	formatError,
	formatFileLine,
	formatNotice,
	formatWarning,
	assistantPrint,
	directionRecordText,
	formatOut,
	formatSentLine,
	liveTail,
	routeBarText,
	queuedLines,
	sendingLines,
	typingRow,
	type Scrub,
	type TypingCell,
} from './present.js';
import {ARM_MS, layoutPrompt, type QuestionPromptState, type ToolPromptState} from './prompt-state.js';
import {newPromptEntry, promptEntryKey, promptEntryPaste, rearmEntry, type PromptEntry} from './prompt-entry.js';
import {QuestionPrompt} from './QuestionPrompt.js';
import {clearLine, parseSlash, routeSlash, slashCommands, slashHints, type SlashHints} from './slash.js';
import {commandHost, type ViewCommandInfo} from './view-commands.js';
import {ChatStatusBar} from './ChatStatusBar.js';
import {isActive} from './status-bar.js';
import {formatToolGroupOpen} from './tool-card.js';
import {foldClass} from './tool-kind.js';
import type {PhraseMotion} from './phrase-motion.js';
import type {StartHandoff, StartStore} from '../chat-start.js';
import {turnFilesRows} from './turn-summary.js';
import {useViewHost, useTerminalSize, startFrameTurn, type FrameTurn} from './kit.js';
import {createPressFlash, type PressFlash} from '../kit.js';
import {createScrollEase, createWheelAccel, frameClock, heldRows, inkTone, liveRowCap, paceArrive, paceFlush, pacePending, type ScrollEase} from '../kit.js';
import {newStreamPace, streamPaceStep} from './stream-pace.js';
import {SHELL_LIMITS, type ShellRunner} from '../contract/shell-context.js';
import {sendWithTime} from '../send-time.js';
import {droppedImagePath, type ImageSource} from '../image-source.js';
import {NO_IMAGES_MESSAGE, type ChatFile, type ChatImage} from '../public.js';
import {holdImage, imagesIn} from './held-images.js';
import type {ChatSession, ProviderCommand} from '../contract/provider.js';
import {isShellLine, SHELL_NOTICES, shellCommandOf} from './shell-mode.js';
import {useShellRun} from './use-shell-run.js';
import {ShellLive, shellLiveRows} from './ShellLive.js';
import {BannerIntro} from './BannerIntro.js';
import type {BannerIntro as BannerIntroController} from './banner-intro.js';
import {preloadHighlighter} from './highlight.js';
import {mouseHost, validEvent, type ViewMouseEvent} from './view-mouse.js';
import {vimKey, vimStart, type VimEffect, type VimState} from './vim.js';
import {matchFiles, mentionAt} from '../files.js';
import {
	initialTranscript,
	LIVE,
	markInterrupting,
	reduceTranscript,
	setNotice,
	type Out,
	type TranscriptState,
} from './transcript.js';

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
	readBranch?: () => Promise<string | undefined>;
	pin?: {current(): string | undefined; subscribe(cb: () => void): () => void};
	armMs?: number;
	host?: ViewHost;
	clock?: Clock;
	intro?: BannerIntroController;
	start?: StartStore;
	handoff?: StartHandoff;
}

export const STARTING_SHELL_NOTICE = 'The session is starting; run shell lines once it is ready';
export const BUSY_HINT = 'Wait for the answer or press Esc to interrupt';
export const COMMAND_WAIT_NOTICE = 'Commands run between answers; wait for this one or press Esc, then press Enter again';
export const CONSOLE_BUSY_NOTICE = 'The console cannot take a command now; press Enter again in a moment';
const providerCommands = (controller: ChatController): readonly ProviderCommand[] => (controller as Partial<Pick<ChatSession, 'commands'>>).commands ?? [];
export const ESC_AGAIN_HINT = 'Press Esc again to interrupt';
export const ESC_CONFIRM_AFTER_MS = 10_000;
export const ESC_AGAIN_MS = 2_000;

// A stray Esc (for example a mouse report split by the terminal) must not end a long turn: after the
// first seconds of a turn an interrupt needs a second Esc (TASK-30).
export function escapeInterrupts(now: number, turnSince: number, armedAt: number | undefined): boolean {
	if (now - turnSince < ESC_CONFIRM_AFTER_MS) return true;
	return armedAt !== undefined && now - armedAt <= ESC_AGAIN_MS;
}
export const NEW_CHAT_TITLE = 'New chat';
export const newTitleOf = (noun: string): string => `New ${noun}`;
export const MAX_QUEUED = 20;
const MAX_UNDO = 100;
const MAX_TIMER_MS = 2_000_000_000;

export function armExpiry(atMs: number, clock: Clock, fire: () => void, maxMs = MAX_TIMER_MS): () => void {
	let timer: NodeJS.Timeout | undefined;
	const arm = (): void => {
		const wait = atMs - clock.now();
		if (wait <= 0) return;
		timer = setTimeout(() => {
			fire();
			arm();
		}, Math.min(wait, maxMs));
		timer.unref();
	};
	arm();
	return () => clearTimeout(timer);
}
const MENTION_ROWS = 6;
const MAX_HISTORY = 200;

/** Where the sent messages outlive the window (the yena app's own folder). */
export type SentHistory = {load: () => string[]; add: (text: string) => void};

const sentHistory: string[] = [];
let keepSent: ((text: string) => void) | undefined;
export const rememberSent = (text: string): void => {
	if (sentHistory.at(-1) === text) return;
	sentHistory.push(text);
	if (sentHistory.length > MAX_HISTORY) sentHistory.shift();
	keepSent?.(text);
};
export const clearSentHistory = (): void => {
	sentHistory.length = 0;
	keepSent = undefined;
};
/** The messages of earlier runs, kept where the window runs; read once, at its first chat. */
export function restoreSentHistory(store: SentHistory): void {
	if (keepSent) return;
	sentHistory.unshift(...store.load());
	sentHistory.splice(0, Math.max(0, sentHistory.length - MAX_HISTORY));
	keepSent = text => store.add(text);
}
const COMMAND_LIST_MS = 1000;
export type ViewerLine = string | {render(width: number): string[]};
type Viewer = {lines: ViewerLine[]; top: number; wrapped?: {width: number; rows: string[]}};

export function viewerRowsOf(v: Viewer, columns: number): string[] {
	const width = Math.max(1, columns - 1);
	if (v.wrapped?.width !== width) v.wrapped = {width, rows: v.lines.flatMap(l => (typeof l === 'string' ? wrapRows(l, width, {mode: 'char'}) : l.render(width)))};
	return v.wrapped.rows;
}

const MODE_NAME: Record<ChatMode, string> = {default: 'default', acceptEdits: 'accept-edits', sandbox: 'sandbox', plan: 'plan', auto: 'auto'};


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
	if (!planRef.current) planRef.current = createStore<PlanView>({items: tRef.current.plan, running: false, stale: false, expanded: false});
	const planStore = planRef.current;
	const planState = useSyncExternalStore(planStore.subscribe, planStore.get);
	const lookFor = (cols: number, height: number) => ({columns: cols, rows: height, scrub});
	const headerOf = (cols: number, height: number) => headerLayout(planStore.get(), agents.get(), lookFor(cols, height));
	const panelOf = (cols: number, height: number) => headerOf(cols, height).panel;
	const focusBox = (focus: Parameters<typeof focusAgent>[1]) => {
		const next = focusAgent(agents.get(), focus);
		const {panelMax} = headerLayout(planStore.get(), next, lookFor(columns, rows));
		agents.set(revealAgent(next, {...lookFor(columns, rows), maxRows: panelMax}));
	};
	const header = headerLayout(planState, agentsState, lookFor(columns, rows));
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
			if (cur.items !== next.plan || cur.running !== running || cur.stale !== next.planStale) {
				planStore.set({...cur, items: next.plan, running, stale: next.planStale, ...(next.plan.length === 0 && {expanded: false})});
			}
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
		[render, planStore, clock, onPaceTick, stopPace, controller],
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
		const now = Date.now();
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

	const save = props.saveFile;
	const fileArrived = useCallback(
		async (file: ChatFile): Promise<void> => {
			// Without a way to save it here the chat runs on this computer, and the path is its own.
			if (!save) return print(formatFileLine(file.path, scrub));
			let line: string;
			try {
				const got = await controller.file?.(file.id);
				if (!got) throw new Error('the server did not send it');
				line = formatFileLine(await save(file.name, Buffer.from(got.data, 'base64')), scrub);
			} catch (error) {
				line = formatFileLine(file.path, scrub, error instanceof Error ? error.message : String(error));
			}
			if (!closedRef.current) print(line);
		},
		[controller, print, save, scrub],
	);

	const feed = useCallback(
		(event: ChatEvent) => {
			if (closedRef.current) return;
			const reduced = reduceAgents(agents.get(), event, Date.now());
			const tracker = tRef.current.profile;
			agents.set(tracker ? hideBoxes(reduced, box => isProfileBox(tracker, box)) : reduced);
			if (event.type === 'turn-end' || event.type === 'sent' || event.type === 'state' || (event.type === 'ui' && event.event.kind === 'task')) {
				reconcileNow();
			}
			const printOuts = (outs: Out[]): void => {
				for (const out of outs) {
					if (out.kind === 'blank') continue;
					if (out.kind === 'file') {
						void fileArrived(out.file);
						continue;
					}
					if (out.kind === 'limit-notice') {
						print(formatWarning(limitNoticeText(out.info, clock), scrub));
						continue;
					}
					if (out.kind === 'turn-summary') {
						print(formatOut(out, scrub, reveal, lastWidthRef.current || undefined, props.profile), {render: w => formatOut(out, scrub, reveal, w, props.profile)});
						continue;
					}
					if (out.kind === 'assistant') {
						const width = lastWidthRef.current > 1 ? lastWidthRef.current - 1 : undefined;
						const block = assistantPrint(out.text, scrub, {interrupted: out.interrupted, width, copyLabel: true});
						print(block.text, block.options);
						continue;
					}
					if (out.kind === 'profile-line' || out.kind === 'direction' || out.kind === 'no-answer') {
						props.onProfileRecord?.(out.kind === 'profile-line' ? {kind: 'line', agent: out.agent, text: out.text} : out.kind === 'direction' ? {kind: 'direction', text: directionRecordText(out.text)} : {kind: 'silence'});
					}
					if (out.kind === 'tool' || out.kind === 'tool-group' || out.kind === 'audit' || out.kind === 'route-block' || out.kind === 'profile-line' || out.kind === 'direction' || out.kind === 'no-answer') {
						const width = lastWidthRef.current > 1 ? lastWidthRef.current - 1 : undefined;
						const text = formatOut(out, scrub, reveal, width, props.profile);
						const options: PrintOptions = out.kind === 'tool-group' ? foldOptions(out) : {render: w => formatOut(out, scrub, reveal, w, props.profile)};
						if (out.kind === 'audit') printNotice(text, options);
						else print(text, options);
						continue;
					}
					if (out.kind === 'plan-note' && out.notes.some(n => n.kind === 'done')) {
						const last = out.notes.filter(n => n.kind === 'done').at(-1);
						if (last?.kind === 'done') planStore.set({...planStore.get(), flash: {text: last.text, until: Date.now() + PLAN.flashMs}});
					}
					const text = formatOut(out, scrub, reveal, lastWidthRef.current || undefined, props.profile);
					if (out.kind === 'mode' || out.kind === 'account' || out.kind === 'route') printNotice(text);
					else print(text);
				}
			};
			if (event.type === 'mode') {
				const asked = askedModeRef.current;
				if (event.error !== undefined && asked !== undefined && asked !== event.mode) refusedModesRef.current.add(asked);
				if (event.error !== undefined || asked !== event.mode) askedModeRef.current = undefined;
			}
			if (event.type === 'sent') {
				frameTurnRef.current ??= startFrameTurn();
				const sentStep = reduceTranscript(tRef.current, event);
				dropSending(event.text);
				setT(sentStep.state);
				printOuts(sentStep.out);
				// A blank row on each side sets the user's message apart, even right after a notice.
				gapRef.current = true;
				print(formatSentLine(event.text, scrub));
				return;
			}
			if (event.type === 'steer-failed') {
				dropSending(event.text);
				if (tRef.current.phase !== 'idle' && queueRef.current.length < MAX_QUEUED) setQueue([...queueRef.current, event.text], fromModuleRef.current);
				else {
					const draft = edRef.current.text;
					edRef.current = editorReduce(emptyEditor, {type: 'insert', text: draft ? `${event.text}\n${draft}` : event.text});
				}
				render();
				return;
			}
			if (event.type === 'permission-resolved') {
				batchRef.current = event.pending === 0 ? 0 : batchRef.current + 1;
			}
			const step = reduceTranscript(tRef.current, event);
			if (tRef.current.phase === 'idle' && step.state.phase !== 'idle') {
				sinceRef.current = Date.now();
				frameTurnRef.current ??= startFrameTurn();
			}
			if (event.type === 'turn-end') {
				const refused = sendingRef.current.filter(e => !e.steer).map(e => e.text);
				if (refused.length > 0) {
					sendingRef.current = sendingRef.current.filter(e => e.steer);
					const back = refused.join('\n\n');
					const draft = edRef.current.text;
					edRef.current = editorReduce(emptyEditor, {type: 'insert', text: draft ? `${back}\n${draft}` : back});
				}
			}
			if (event.type === 'state' && (event.state === 'idle' || (event.state as string) === 'closed')) sendingRef.current = [];
			if (event.type === 'turn-end') {
				frameTurnRef.current?.end(event.outcome);
				frameTurnRef.current = undefined;
			}
			if (event.type === 'turn-end') keyHintRef.current = undefined;
			setT(event.type === 'turn-end' ? {...step.state, notice: undefined} : step.state);
			if (event.type === 'turn-end') refreshBranch();
			if (event.type === 'ui' && event.event.kind === 'rate-limit') armLimitReset(event.event.info);
			printOuts(step.out);
			if (event.type === 'turn-end' && queueRef.current.length > 0) {
				if (event.outcome === 'interrupted' || event.outcome === 'limit' || event.outcome === 'context') {
					const back = queueRef.current.join('\n\n');
					setQueue([]);
					const draft = edRef.current.text;
					edRef.current = editorReduce(emptyEditor, {type: 'insert', text: draft ? `${back}\n${draft}` : back});
					render();
				} else {
					setTimeout(flushQueue, 0);
				}
			}
		},
		[print, printNotice, scrub, reveal, setT, render, setQueue, agents, refreshBranch, reconcileNow, armLimitReset, clock, dropSending, fileArrived],
	);

	const flushQueue = useCallback(() => {
		if (closedRef.current || queueRef.current.length === 0 || controller.state !== 'idle') return;
		const text = queueRef.current.join('\n\n');
		const typedLines = queueRef.current.filter((_, i) => fromModuleRef.current[i] !== true);
		const typedText = typedLines.length > 0;
		setQueue([]);
		render();
		const context = text.startsWith('/') || !typedText ? undefined : peekContext();
		try {
			trackSend(text, false, () => sendWithTime(controller, text, {...(context && {context}), ...picturesOf(typedLines.join('\n'))}, clock.now()));
		} catch (error) {
			const draft = edRef.current.text;
			edRef.current = editorReduce(emptyEditor, {type: 'insert', text: draft ? `${text}\n${draft}` : text});
			print(formatError(error instanceof Error ? error.message : String(error), scrub));
			render();
			return;
		}
		if (context) consumeContext();
		if ((controller.state as string) === 'running') feed({type: 'state', state: 'running'});
	}, [controller, print, render, scrub, setQueue, peekContext, consumeContext, clock, trackSend, picturesOf]);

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

	const insertPasted = useCallback(
		(raw: string) => {
			const before = edRef.current;
			edit({type: 'insert', text: sanitizeMultilineInput(raw)});
			const after = edRef.current;
			const requested = sanitizeMultilineInput(raw).length;
			if (after.truncated || after.text.length - before.text.length < requested) {
				setT(setNotice(tRef.current, `Input truncated to ${MAX_INPUT} characters`));
			}
		},
		[edit, setT],
	);

	const imageSource = props.images;
	const starting = props.start !== undefined;
	// Puts a picture into the draft as its mark; `none` runs when there is no picture to read.
	const attach = useCallback(
		(read: (source: ImageSource) => Promise<ChatImage | undefined>, none: () => void): void => {
			if (!imageSource) return none();
			read(imageSource).then(
				image => {
					if (closedRef.current) return;
					if (!image) return none();
					insertPasted(`${holdImage(image)} `);
				},
				(error: unknown) => {
					if (!closedRef.current) setT(setNotice(tRef.current, scrub(error instanceof Error ? error.message : String(error))));
				},
			);
		},
		[imageSource, insertPasted, scrub, setT],
	);
	const attachClipboard = useCallback(() => {
		// The starting view does not know yet; the send checks again.
		if (!starting && !controller.takesImages) return setT(setNotice(tRef.current, NO_IMAGES_MESSAGE));
		attach(s => s.clipboard(), () => setT(setNotice(tRef.current, 'No picture in the clipboard')));
	}, [attach, controller, setT, starting]);
	const paste = useCallback(
		(text: string) => {
			const takes = imageSource !== undefined && (starting || controller.takesImages === true);
			// A terminal pastes nothing when the clipboard holds only a picture, and the path when a file is dropped.
			if (takes && text === '') return attachClipboard();
			const file = takes ? droppedImagePath(text) : undefined;
			if (file === undefined) return insertPasted(text);
			attach(s => s.file(file), () => insertPasted(text));
		},
		[attach, attachClipboard, controller, imageSource, insertPasted, starting],
	);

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

	const steerOrQueue = useCallback(
		(text: string, typed = true): boolean => {
			// Steering carries no shell context, so typed text with a pending context waits in the queue.
			const steerable = !typed || peekContext() === undefined;
			if (tRef.current.phase === 'running' && controller.steer && queueRef.current.length === 0 && steerable) {
				try {
					const steer = controller.steer.bind(controller);
					const pictures = typed ? picturesOf(text) : {};
					trackSend(text, true, () => (pictures.images ? steer(text, pictures) : steer(text)));
					return true;
				} catch {
				}
			}
			if (queueRef.current.length >= MAX_QUEUED) return false;
			setQueue([...queueRef.current, text], [...fromModuleRef.current, !typed]);
			return true;
		},
		[controller, setQueue, peekContext, trackSend, picturesOf],
	);

	const submitShell = useCallback(
		(raw: string) => {
			const command = shellCommandOf(raw);
			if (command === '') return;
			const refuse = (notice: string) => setT(setNotice(tRef.current, notice));
			if (/[\r\n]/.test(command)) return refuse(SHELL_NOTICES.oneLine);
			if (command.length > SHELL_LIMITS.commandChars) return refuse(SHELL_NOTICES.tooLong);
			if (shellActive()) return refuse(SHELL_NOTICES.running);
			if (!props.runShell) return refuse(SHELL_NOTICES.unavailable);
			historyRef.current = {index: -1, draft: emptyEditor};
			rememberSent(raw);
			edRef.current = emptyEditor;
			setT(setNotice(tRef.current, undefined));
			startShell(command);
		},
		[props.runShell, setT, shellActive, startShell],
	);

	// Only Enter typed in the view may start a shell run: text that arrives otherwise always goes to the model.
	// A click on a printed group's first row opens it into its calls; the next message closes every open group.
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
	const submit = useCallback((typed: boolean) => {
		const raw = edRef.current.text;
		closeFolds();
		if (typed && isShellLine(raw)) {
			if (props.start) return setT(setNotice(tRef.current, STARTING_SHELL_NOTICE));
			return submitShell(raw);
		}
		const text = raw.trim();
		if (text === '') return;
		if (text === ':q' || text === ':q!') {
			edRef.current = emptyEditor;
			if (host?.quit) host.quit();
			else leave();
			return;
		}
		const slash = parseSlash(text);
		const commands = commandHost(host);
		const line = slash?.kind === 'command' ? ((typed ? clearLine(slash.line, commands?.listCommands() ?? []) : undefined) ?? slash.line) : undefined;
		if (line !== undefined && commands?.runLine(line)) {
			historyRef.current = {index: -1, draft: emptyEditor};
			rememberSent(text);
			edRef.current = emptyEditor;
			setT(setNotice(tRef.current, undefined));
			printNotice(formatNotice(`/${line} → console`, scrub));
			return;
		}
		// "/compact", "/resume" and the like: the provider's own commands and those of `chat`, as in Claude Code.
		const route = typed && slash?.kind === 'command' ? routeSlash(slash.line, commands?.listCommands() ?? [], providerCommands(controller)) : undefined;
		if (route) {
			const taken = () => {
				historyRef.current = {index: -1, draft: emptyEditor};
				rememberSent(text);
				edRef.current = emptyEditor;
				setT(setNotice(tRef.current, undefined));
			};
			if (route.kind === 'console') {
				if (!commands?.runLine(route.line)) return setT(setNotice(tRef.current, CONSOLE_BUSY_NOTICE));
				taken();
				printNotice(formatNotice(`/${route.line} → console`, scrub));
				return;
			}
			if (tRef.current.phase !== 'idle' || props.start) return setT(setNotice(tRef.current, COMMAND_WAIT_NOTICE));
			try {
				trackSend(route.text, false, () => controller.send(route.text, {command: true}));
			} catch (error) {
				print(formatError(error instanceof Error ? error.message : String(error), scrub));
				render();
				return;
			}
			taken();
			if (controller.state === 'running') feed({type: 'state', state: 'running'});
			return;
		}
		const message = slash?.kind === 'literal' ? slash.text : text;
		const t = tRef.current;
		historyRef.current = {index: -1, draft: emptyEditor};
		rememberSent(text);
		if (t.phase !== 'idle' || props.start) {
			if (!steerOrQueue(message)) {
				keyHintRef.current = BUSY_HINT;
				render();
				return;
			}
			edRef.current = emptyEditor;
			setT(setNotice(tRef.current, undefined));
			return;
		}
		edRef.current = emptyEditor;
		setT(setNotice(tRef.current, undefined));
		const context = message.startsWith('/') ? undefined : peekContext();
		try {
			trackSend(message, false, () => sendWithTime(controller, message, {...(context && {context}), ...(typed && picturesOf(message))}, clock.now()));
		} catch (error) {
			edRef.current = editorReduce(emptyEditor, {type: 'insert', text});
			print(formatError(error instanceof Error ? error.message : String(error), scrub));
			render();
			return;
		}
		if (context) consumeContext();
		if (controller.state === 'running') feed({type: 'state', state: 'running'});
	}, [controller, feed, host, leave, print, printNotice, props.start, render, requestMode, scrub, setT, steerOrQueue, submitShell, peekContext, consumeContext, clock, trackSend, picturesOf]);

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

	const onHeaderMouse = (raw: ViewMouseEvent): boolean => {
		const shown = shownRef.current;
		const current = headerOf(shown.columns, shown.rows);
		const layout = current.panel;
		const planShown = ease.plan.shown();
		const panelShown = ease.panel.shown();
		if (raw.kind === 'wheel') {
			const scroll = Math.min(layout.maxScroll, Math.max(0, layout.scroll + (raw.wheel === 'up' ? -1 : 1)));
			agents.set({...agents.get(), scroll});
			render();
			return true;
		}
		if (raw.kind !== 'press' || raw.button !== 'left') return true;
		if (controller.pendingPermissions.length > 0 || searchRef.current || pendingModeRef.current) return true;
		if (raw.y < planShown) {
			if (ease.moving()) {
				ease.finish();
				render();
				return true;
			}
			pressRef.current.flash('plan');
			planStore.set({...planStore.get(), expanded: !planStore.get().expanded});
			render();
			return true;
		}
		if (raw.y - planShown >= panelShown) return true;
		const id = layout.hit(raw.x, raw.y - planShown);
		ease.finish();
		if (id === undefined) return true;
		pressRef.current.flash(`agent:${id}`);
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
			if (agents.get().open !== undefined && controller.pendingPermissions.length === 0) {
				scroll.by(sign * wheelAccel.rows(sign, 'agent'));
				return true;
			}
			if (!viewerRef.current) return false;
			scroll.by(sign * wheelAccel.rows(sign, 'viewer'));
			return true;
		}
		if (raw.kind !== 'press' || raw.button !== 'left') return false;
		if (controller.pendingPermissions.length > 0 || viewerRef.current || searchRef.current || pendingModeRef.current || agents.get().open !== undefined) return false;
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
	useEffect(() => {
		const setHeader = headerHost(host);
		if (!setHeader) return;
		setHeader(createElement(ChatHeader, {plan: planStore, agents, press: pressRef.current, ease, ...(host !== undefined && {host}), scrub}));
		return () => setHeader(null);
	}, [host, agents, planStore, scrub, pressRef, ease]);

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
		if (prompt) return promptKey(prompt, input, key);
		if (pendingModeRef.current) return modeKey(key);
		if (key.ctrl && input === 'c') return ctrlC();
		if (agents.get().open !== undefined) return openAgentKey(input, key);
		if (agents.get().selected !== undefined && selectAgentKey(input, key)) return;
		if (viewerRef.current) return viewerKey(input, key);
		if (key.ctrl && input === 'o' && props.loadTranscript) return openViewer();
		if (searchRef.current) return searchKey(input, key);
		const vimNormalNow = props.inputMode?.() === 'vim' && vimRef.current.mode === 'normal';
		const downward = (key.downArrow && !key.shift && !key.ctrl && !key.meta) || (vimNormalNow && input === 'j' && !key.ctrl && !key.meta);
		if (downward && edRef.current.text === '' && historyRef.current.index === -1) {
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

	usePaste((text: string) => {
		if (closedRef.current) return;
		props.intro?.finish();
		ease.finish();
		flushPace();
		if (host?.isHostKey(text)) return;
		const prompt = currentPrompt();
		if (prompt) return promptPaste(prompt, text);
		if (pendingModeRef.current || agents.get().open !== undefined) return;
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
	const fallbackPanel = headerSlot ? null : <ChatHeader plan={planStore} agents={agents} press={pressRef.current} ease={ease} {...(host !== undefined && {host})} scrub={scrub} rows={rows} />;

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
					{hintRowText({keyHint: keyHintRef.current, confirm: confirmText, notice: t.notice, vimNormal}, Math.max(1, columns - 1)) || ' '}
				</Text>
			)}
			<ChatStatusBar {...statusProps} part="info" />
		</Box>
	);
}
