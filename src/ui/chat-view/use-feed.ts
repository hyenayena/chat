import {useCallback} from 'react';
import type {PrintOptions} from '../../../../../src/api.js';
import type {ChatController, ChatEvent, ChatImage, ChatMode, Clock, RateLimitInfo} from '../../public.js';
import {type ChatFile, limitNoticeText} from '../../public.js';
import {hideBoxes, reduceAgents} from '../agents.js';
import {isProfileBox} from '../../contract/profile-calls.js';
import {PLAN, type PlanView} from '../plan-widget.js';
import {editorReduce, type EditorState, emptyEditor} from '../editor.js';
import {assistantPrint, directionRecordText, formatError, formatFileLine, formatOut, formatSentLine, formatWarning, type Scrub} from '../present.js';
import {type FrameTurn, startFrameTurn} from '../../deps/core-ui.js';
import {sendWithTime} from '../../send-time.js';
import {type Out, reduceTranscript, type TranscriptState} from '../transcript.js';
import {MAX_QUEUED} from './limits.js';
import type {ChatViewProps} from '../ChatView.js';
import type {AgentStore} from '../agent-store.js';
import type {Store} from '../store.js';

export type UseFeedScope = {
	props: ChatViewProps;
	controller: ChatController;
	scrub: Scrub;
	gapRef: React.RefObject<boolean>;
	print: (text: string, options?: PrintOptions) => void;
	printNotice: (text: string, options?: PrintOptions) => void;
	sinceRef: React.RefObject<number>;
	frameTurnRef: React.RefObject<FrameTurn | undefined>;
	reveal: (s: string) => string;
	clock: Clock;
	tRef: React.RefObject<TranscriptState>;
	batchRef: React.RefObject<number>;
	askedModeRef: React.RefObject<ChatMode | undefined>;
	refusedModesRef: React.RefObject<Set<ChatMode>>;
	edRef: React.RefObject<EditorState>;
	closedRef: React.RefObject<boolean>;
	queueRef: React.RefObject<string[]>;
	fromModuleRef: React.RefObject<boolean[]>;
	sendingRef: React.RefObject<{text: string; steer: boolean}[]>;
	dropSending: (text: string) => void;
	setQueue: (next: string[], fromModule?: readonly boolean[]) => void;
	agents: AgentStore;
	planStore: Store<PlanView>;
	render: () => void;
	trackSend: (text: string, steer: boolean, run: () => void) => void;
	picturesOf: (text: string) => {images?: ChatImage[]};
	lastWidthRef: React.RefObject<number>;
	keyHintRef: React.RefObject<string | undefined>;
	peekContext: () => string | undefined;
	consumeContext: () => void;
	setT: (next: TranscriptState) => void;
	refreshBranch: () => void;
	reconcileNow: () => void;
	armLimitReset: (info: RateLimitInfo) => void;
	foldOptions: (out: Extract<Out, {kind: 'tool-group'}>) => PrintOptions;
};

/** Takes the events of the chat into the transcript, prints what is finished and sends what waits. */
export function useFeed({props, controller, scrub, gapRef, print, printNotice, sinceRef, frameTurnRef, reveal, clock, tRef, batchRef, askedModeRef, refusedModesRef, edRef, closedRef, queueRef, fromModuleRef, sendingRef, dropSending, setQueue, agents, planStore, render, trackSend, picturesOf, lastWidthRef, keyHintRef, peekContext, consumeContext, setT, refreshBranch, reconcileNow, armLimitReset, foldOptions}: UseFeedScope) {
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
			// What this window missed is told late: its times are those of the work, not of the return.
			const at = controller.eventAt ?? Date.now();
			const reduced = reduceAgents(agents.get(), event, at);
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
						if (last?.kind === 'done') planStore.set({...planStore.get(), flash: {text: last.text, until: at + PLAN.flashMs}});
					}
					if (out.kind === 'plan-note' && !out.notes.some(n => n.kind === 'finished')) continue;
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
				const sentStep = reduceTranscript(tRef.current, event, at);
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
			const step = reduceTranscript(tRef.current, event, at);
			if (tRef.current.phase === 'idle' && step.state.phase !== 'idle') {
				sinceRef.current = at;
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
		[controller, print, printNotice, scrub, reveal, setT, render, setQueue, agents, refreshBranch, reconcileNow, armLimitReset, clock, dropSending, fileArrived],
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

	return {flushQueue, feed};
}
