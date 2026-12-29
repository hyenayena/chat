import {useCallback} from 'react';
import {editorReduce, type EditorState, emptyEditor} from '../editor.js';
import {formatError, formatNotice, type Scrub} from '../present.js';
import {clearLine, parseSlash, routeSlash} from '../slash.js';
import {commandHost} from '../view-commands.js';
import {SHELL_LIMITS} from '../../contract/shell-context.js';
import {sendWithTime} from '../../send-time.js';
import {isShellLine, SHELL_NOTICES, shellCommandOf} from '../shell-mode.js';
import {setNotice, type TranscriptState} from '../transcript.js';
import {rememberSent} from './sent-history.js';
import {BUSY_HINT, COMMAND_WAIT_NOTICE, CONSOLE_BUSY_NOTICE, STARTING_SHELL_NOTICE} from './words.js';
import {MAX_QUEUED, providerCommands} from './limits.js';
import type {ChatViewProps} from '../ChatView.js';
import type {ChatController, ChatEvent, ChatImage, ChatMode, Clock} from '../../public.js';
import type {PrintOptions, ViewHost} from '../../../../../src/api.js';

export type UseSubmitScope = {
	props: ChatViewProps;
	controller: ChatController;
	scrub: Scrub;
	print: (text: string, options?: PrintOptions) => void;
	printNotice: (text: string, options?: PrintOptions) => void;
	host: ViewHost | undefined;
	clock: Clock;
	tRef: React.RefObject<TranscriptState>;
	edRef: React.RefObject<EditorState>;
	queueRef: React.RefObject<string[]>;
	fromModuleRef: React.RefObject<boolean[]>;
	setQueue: (next: string[], fromModule?: readonly boolean[]) => void;
	historyRef: React.RefObject<{index: number; draft: EditorState}>;
	render: () => void;
	trackSend: (text: string, steer: boolean, run: () => void) => void;
	picturesOf: (text: string) => {images?: ChatImage[]};
	keyHintRef: React.RefObject<string | undefined>;
	peekContext: () => string | undefined;
	consumeContext: () => void;
	startShell: (command: string) => void;
	shellActive: () => boolean;
	setT: (next: TranscriptState) => void;
	closeFolds: () => void;
	feed: (event: ChatEvent) => void;
	leave: () => void;
	requestMode: (mode: ChatMode) => void;
};

/** Sends the line: to the model, its queue, the shell or a command. */
export function useSubmit({props, controller, scrub, print, printNotice, host, clock, tRef, edRef, queueRef, fromModuleRef, setQueue, historyRef, render, trackSend, picturesOf, keyHintRef, peekContext, consumeContext, startShell, shellActive, setT, closeFolds, feed, leave, requestMode}: UseSubmitScope) {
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
					// quiet: not taken into the running turn: it is sent the common way below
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

	return {submit, steerOrQueue};
}
