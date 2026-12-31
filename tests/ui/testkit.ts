import {PassThrough} from 'node:stream';
import type {ReactElement} from 'react';
import {render} from 'ink';
import type {ChatController, ChatEvent, ChatState, UiEvent} from '../../src/public.js';
import type {ChatMode, PermissionDecision, PermissionRequest, QuestionRequest, ToolRequest} from '../../src/public.js';

const CONTROL_ONLY = new RegExp(String.fromCharCode(27) + '\\[[0-9;?]*[A-Za-z]', 'g');

// A streamed answer with wide glyphs, a table, a list and a fenced block.
export const ANSWER = [
	'# Заголовок ответа 🎉',
	'',
	'Текст на русском языке с **жирным** и `кодом`, а также 日本語のテキストと emoji 😀👍🏽 и\ttab.',
	'',
	'| Имя | Описание | 説明 | Значение |',
	'|---|---|---|---|',
	'| alpha | очень длинное описание колонки которое не помещается | 日本語日本語日本語日本語 | 😀😀😀😀😀😀 |',
	'| beta | short | x | y |',
	'',
	'- пункт один 😀',
	'- пункт два с длинным текстом, который переносится на следующую строку терминала',
	'',
	'```ts',
	'const s = "日本語日本語日本語日本語日本語日本語日本語日本語日本語日本語日本語😀😀😀😀";\t// tab',
	'const longer = "a very long line of code that for sure exceeds the narrow terminal width we test";',
	'```',
	'',
	'Конец.',
].join('\n');

export const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function mountHarness(element: ReactElement, size = {columns: 80, rows: 24}) {
	const stdin = Object.assign(new PassThrough(), {
		isTTY: true,
		raw: [] as boolean[],
		setRawMode(value: boolean) {
			this.raw.push(value);
			return this;
		},
		ref() {},
		unref() {},
	});
	const stdout = Object.assign(new PassThrough(), {isTTY: true, ...size});
	const chunks: string[] = [];
	stdout.on('data', chunk => chunks.push(String(chunk)));

	const instance = render(element, {
		stdin: stdin as unknown as NodeJS.ReadStream,
		stdout: stdout as unknown as NodeJS.WriteStream,
		stderr: new PassThrough() as unknown as NodeJS.WriteStream,
		debug: true,
		interactive: true,
		exitOnCtrlC: false,
		patchConsole: false,
	});

	return {
		chunks,
		press: (sequence: string) => stdin.write(sequence),
		settle: (ms = 30) => wait(ms),
		// A fixed settle can be too short for the first mount on a loaded machine.
		async until(done: () => boolean, timeoutMs = 2000) {
			const end = Date.now() + timeoutMs;
			while (!done() && Date.now() < end) await wait(10);
		},
		/** Asks something and waits `ms` from when it is drawn: its keys count from then, and the first frame can be slow. */
		async asked(ask: () => void, ms: number) {
			await this.until(() => this.lastFrame() !== '');
			const before = this.lastFrame();
			ask();
			await this.until(() => this.lastFrame() !== before);
			await wait(ms);
		},
		lastFrame: () => [...chunks].reverse().find(c => c.replace(CONTROL_ONLY, '') !== '') ?? '',
		resize(columns: number, rows: number) {
			Object.assign(stdout, {columns, rows});
			stdout.emit('resize');
		},
		resizeListeners: () => stdout.listenerCount('resize'),
		unmount: () => instance.unmount(),
	};
}

export interface FakeController extends ChatController {
	// How many views listen: above 0 once the ready chat view is mounted.
	readonly subscribed: number;
	calls: {
		sent: string[];
		sentOpts: Array<{command?: boolean; context?: string; time?: string} | undefined>;
		interrupts: number;
		resets: number;
		closes: number;
		modes: ChatMode[];
		answers: Array<{id: string; decision: PermissionDecision}>;
		steered: string[];
	};
	pendingPermissions: PermissionRequest[];
	request(req: PermissionRequest): void;
	resolved(id: string): void;
	emit(event: ChatEvent): void;
	ui(event: UiEvent): void;
	setState(state: ChatState): void;
	ack(): void;
	refuse(error: string): void;
	steerFail(): void;
}

// With lateAck the controller behaves like a background chat: send and steer answer only after ack().
export function fakeController(options: {lateAck?: boolean} = {}): FakeController {
	const unacked: {text: string; steer: boolean}[] = [];
	const listeners = new Set<(e: ChatEvent) => void>();
	const calls: FakeController['calls'] = {sent: [], sentOpts: [], interrupts: 0, resets: 0, closes: 0, modes: [], answers: [], steered: []};
	let state: ChatState = 'idle';
	let mode: ChatMode = 'default';
	const fake: FakeController = {
		calls,
		get subscribed() {
			return listeners.size;
		},
		get state() {
			return state;
		},
		sessionId: undefined,
		model: undefined,
		title: undefined as string | undefined,
		needsNewSession: false,
		get mode() {
			return mode;
		},
		pendingPermissions: [],
		setMode(next) {
			calls.modes.push(next);
			mode = next;
			fake.emit({type: 'mode', mode: next});
		},
		answerPermission(id, decision) {
			const i = fake.pendingPermissions.findIndex(r => r.id === id);
			if (i < 0) return false;
			calls.answers.push({id, decision});
			fake.pendingPermissions.splice(i, 1);
			fake.emit({type: 'permission-resolved', id, pending: fake.pendingPermissions.length});
			return true;
		},
		request(req) {
			fake.pendingPermissions.push(req);
			fake.emit({type: 'permission-requested', request: req, pending: fake.pendingPermissions.length});
		},
		resolved(id) {
			const i = fake.pendingPermissions.findIndex(r => r.id === id);
			if (i >= 0) fake.pendingPermissions.splice(i, 1);
			fake.emit({type: 'permission-resolved', id, pending: fake.pendingPermissions.length});
		},
		send(text, opts) {
			calls.sent.push(text);
			calls.sentOpts.push(opts);
			if (options.lateAck) {
				state = 'running';
				unacked.push({text, steer: false});
				return;
			}
			fake.emit({type: 'sent', text});
		},
		async interrupt() {
			calls.interrupts++;
		},
		reset() {
			calls.resets++;
			if (mode !== 'default') {
				mode = 'default';
				fake.emit({type: 'mode', mode});
			}
		},
		close() {
			calls.closes++;
			state = 'closed';
		},
		subscribe(cb) {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		emit(event) {
			for (const cb of [...listeners]) cb(event);
		},
		ui(event) {
			fake.emit({type: 'ui', event});
		},
		setState(next) {
			state = next;
			fake.emit({type: 'state', state: next});
		},
		ack() {
			const next = unacked.shift();
			if (!next) return;
			fake.emit({type: 'sent', text: next.text});
			fake.emit({type: 'state', state: 'running'});
		},
		refuse(error) {
			unacked.length = 0;
			fake.emit({type: 'turn-end', outcome: 'error', error});
			fake.setState('idle');
		},
		steerFail() {
			const at = unacked.findIndex(e => e.steer);
			if (at < 0) return;
			const [failed] = unacked.splice(at, 1);
			fake.emit({type: 'steer-failed', text: failed!.text});
		},
	};
	if (options.lateAck) {
		fake.steer = text => {
			calls.steered.push(text);
			unacked.push({text, steer: true});
		};
	}
	return fake;
}

export function toolReq(over: Partial<ToolRequest> = {}): ToolRequest {
	return {
		kind: 'tool',
		id: 'r1',
		seq: 1,
		toolName: 'Bash',
		input: {command: 'ls -la'},
		cwd: '/app',
		highlights: [],
		defaultToNo: false,
		always: {label: 'Always allow this exact command in this chat'},
		oversize: false,
		...over,
	};
}

export function questionReq(over: Partial<QuestionRequest> = {}): QuestionRequest {
	return {
		kind: 'question',
		id: 'q1',
		seq: 1,
		questions: [
			{
				question: 'Which color?',
				header: 'Color',
				multiSelect: false,
				options: [
					{label: 'Red', description: 'warm'},
					{label: 'Blue', description: 'cold'},
				],
			},
		],
		...over,
	};
}

export function fakePin(read: () => string | undefined) {
	const subs = new Set<() => void>();
	const safeRead = (fallback: string | undefined): string | undefined => {
		try {
			return read();
		} catch {
			return fallback;
		}
	};
	let value = safeRead(undefined);
	return {
		current: () => value,
		refresh: () => {
			const next = safeRead(value);
			if (next === value) return;
			value = next;
			for (const cb of [...subs]) cb();
		},
		subscribe: (cb: () => void) => {
			subs.add(cb);
			return () => {
				subs.delete(cb);
			};
		},
	};
}
