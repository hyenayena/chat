import {watchChatActivity} from './activity.js';
import type {BuildInfo, CommandContext, Logger, MountControl, PrintOptions, UiElement, ViewHost} from '../../../src/api.js';
import {NO_ANSWER_TEXT, nounOf} from './contract/profile.js';
import type {ChatProvider, OpenedChat, OpenEnv, OpenRequest} from './contract/provider.js';
import type {ShellFeed} from './contract/shell.js';
import type {ShellRunner} from './contract/shell-context.js';
import {clockTime} from './clock-time.js';
import {colorDepth, reducedMotion, type BannerNotes, type ColorDepth} from './deps/core.js';
import {readGitBranch} from './git-head.js';
import {noopLog} from './deps/core.js';
import {errClass} from './log.js';
import type {ProfileStore} from './profile-store.js';
import {createShellPanel} from './shell-panel.js';
import {createImageSource, type ImageSource} from './image-source.js';
import {createShellRunner} from './shell-run.js';
import {editInEditor} from './terminal.js';
import {mentionFiles} from './files.js';
import type {ChatStartProps, ChatUiHelpers, ChatViewProps, ListPickerProps, SentHistory} from './public-ui.js';
import {createStartingController, createStartStore, type StartHandoff, type StartStore} from './chat-start.js';
import {makeScrub} from './contract/scrub.js';
import type {PhraseMotion} from './ui/phrase-motion.js';

export const NEEDS_MOUNT_MESSAGE = '"chat" needs an interface that can show views';
export const UI_MISSING_MESSAGE = 'The chat interface dependencies (ink, react) are not installed in yenapi. Run ./yenapi build and ./yenapi rebuild on the server.';
const HISTORY_MESSAGES = 40;

export type ChatUi = ChatUiHelpers & {
	createChatElement: (props: ChatViewProps) => UiElement;
	createPickerElement: (props: ListPickerProps) => UiElement;
	createShellElement: (feed: ShellFeed, host?: ViewHost) => UiElement;
	createStartElement: (props: ChatStartProps) => UiElement;
};

export type FlowRequest = OpenRequest & {send?: string; notice?: string};

export type FlowDeps = {
	log?: Logger;
	build?: BuildInfo;
	inputMode?: () => 'normal' | 'vim';
	phraseMotion?: () => PhraseMotion;
	onOpened?: (opened: OpenedChat) => void;
	onMount?: (close: () => void) => void;
	onInbox?: (deliver: ((text: string) => void) | undefined) => void;
	registerAbort?: (c: AbortController) => () => void;
	loadUi?: () => Promise<ChatUi>;
	waitPollMs?: number;
	profiles?: ProfileStore;
	bannerAnimation?: () => boolean;
	/** Updates the banner offers (the yena app's: the server's and its own); it is drawn again when they change. */
	bannerNotes?: BannerNotes;
	isTTY?: () => boolean;
	/**
	 * The project lives elsewhere (the yena app on another machine): its branch and files are read there, and `!` shell
	 * lines run there or not at all (no runShell: the view says they are not available).
	 */
	/** The folders of the isolated projects, whose files `@` offers too. */
	projectFolders?: () => Promise<string[]>;
	remote?: {readBranch: (dir: string) => Promise<string | undefined>; listFiles: (dir: string) => Promise<string[]>; runShell?: ShellRunner};
	/** Where the window runs: pictures come from there (this computer's clipboard and files by default). */
	images?: ImageSource;
	/** Keeps the sent messages (↑, Ctrl+R) for the next run of the window; without it they last as long as this one. */
	sentHistory?: SentHistory;
	/** The window runs on another computer than the chat: a file the model made is saved there; gives its path. */
	saveFile?: (name: string, bytes: Uint8Array) => Promise<string>;
};

const defaultIsTTY = (): boolean => process.stdout.isTTY === true;

export const bannerAnimationOn = (o: {pref: boolean; depth: ColorDepth; tty: boolean; headless: boolean; reduced: boolean}): boolean =>
	o.pref && o.depth !== 'none' && o.tty && !o.headless && !o.reduced;

export const isMissingModule = (err: unknown): boolean => {
	const code = (err as {code?: unknown} | null)?.code;
	return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND' || code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
};

const FILES_TTL_MS = 15_000;

export const loadChatUi = async (): Promise<ChatUi> => import('./public-ui.js');

const active = new Set<AbortController>();
let exitHook: (() => void) | undefined;

const abortAll = (): void => {
	for (const c of active) c.abort();
};

const registerExitAbort = (controller: AbortController): (() => void) => {
	active.add(controller);
	if (!exitHook) {
		exitHook = abortAll;
		process.once('exit', exitHook);
	}
	return () => {
		active.delete(controller);
	};
};

/** The module's reload: the chats this copy opened stop, and its exit hook goes. */
export function releaseOpenFlows(): void {
	abortAll();
	active.clear();
	if (exitHook) process.off('exit', exitHook);
	exitHook = undefined;
}

export async function loadUiChecked(load: () => Promise<ChatUi>, log: Logger): Promise<ChatUi> {
	try {
		return await load();
	} catch (err) {
		const missing = isMissingModule(err);
		log.error('chat dependencies failed to load', {missingModule: missing});
		if (missing) throw new Error(UI_MISSING_MESSAGE);
		throw err;
	}
}

export async function runChatView(provider: ChatProvider, req: FlowRequest, ctx: CommandContext, deps: FlowDeps = {}): Promise<void> {
	if (!ctx.mount) throw new Error(NEEDS_MOUNT_MESSAGE);
	const mount = ctx.mount;
	const log = deps.log ?? noopLog;
	const ui = await loadUiChecked(deps.loadUi ?? loadChatUi, log);
	const {send, notice, ...openReq} = req;
	const {formatBanner, formatFileCard, assistantPrint, assistantRows, formatDirection, formatNotice, formatProfileLine, formatSentLine, listProjectFiles} = ui;
	if (deps.sentHistory) ui.restoreSentHistory(deps.sentHistory);
	const startedAt = Date.now();
	const profileStore = req.profile ? deps.profiles : undefined;
	const projectDir0 = provider.projectDir();
	const preScrub = makeScrub(t => provider.redact(t));
	const freshGuess = req.fresh && !req.resume;
	const branchOf = deps.remote?.readBranch ?? readGitBranch;
	// quiet: without the list of projects only the chat's own folder is offered
	const listFiles = deps.remote?.listFiles ?? (async (dir: string) => mentionFiles(dir, await (deps.projectFolders?.() ?? Promise.resolve([])).catch(() => []), listProjectFiles));

	const unread = (what: string) => (err: unknown) => (log.warn('chat history not read', {what, errClass: errClass(err)}), []);
	const readReplay = async (id: string) => {
		const wide = profileStore ? await provider.history(id, {limit: Number.MAX_SAFE_INTEGER}).catch(unread('messages')) : undefined;
		const [all, saved] = await Promise.all([
			wide ?? provider.history(id, {limit: HISTORY_MESSAGES, ...(req.historyUntil && {until: req.historyUntil})}).catch(unread('messages')),
			profileStore ? profileStore.lines(id).catch(unread('lines')) : Promise.resolve([]),
		]);
		return {wide, all, saved};
	};
	const [hint, title, replay0] = await Promise.all([
		// quiet: only a hint; the opened chat tells its model
		openReq.model !== undefined ? Promise.resolve(openReq.model) : (provider.openingModel?.(openReq) ?? Promise.resolve(undefined)).catch(() => undefined),
		// quiet: the chat opens without its old title
		req.resume ? provider.title(req.resume).catch(() => undefined) : Promise.resolve(undefined),
		// A remote chat (the yena app) reads its history once it opened: the server has it then.
		req.resume && !deps.remote ? readReplay(req.resume) : Promise.resolve(undefined),
	]);

	let opened: OpenedChat | undefined;
	let model = hint;
	let projectDir = projectDir0;
	let chatHost: ViewHost | undefined;
	let out: ((text: string, options?: PrintOptions) => void) | undefined;
	let viewControl: MountControl | undefined;
	let viewClosed = false;
	let endWait: (() => void) | undefined;
	let intro: ReturnType<ChatUi['createBannerIntro']> | undefined;
	const closeView = (): void => {
		viewClosed = true;
		endWait?.();
		intro?.finish();
		viewControl?.close();
	};
	const banner = (columns: number, pawStep?: number, glint?: number): string =>
		formatBanner({build: deps.build, model: opened?.model ?? model, columns, ...(deps.bannerNotes && {notes: deps.bannerNotes.get()})}, opened?.scrub ?? preScrub, pawStep === undefined ? undefined : {pawStep, ...(glint !== undefined && {glint})});

	let projectFiles: readonly string[] = [];
	const images = deps.images ?? createImageSource();
	let listedAt = -Infinity;
	const files = (): readonly string[] => {
		// Read again now and then: a project may be isolated, or files made, while the chat is open.
		if (Date.now() - listedAt > FILES_TTL_MS) {
			listedAt = Date.now();
			void listFiles(projectDir).then(
				list => {
					projectFiles = list;
				},
				() => {},
			);
		}
		return projectFiles;
	};

	const printReplay = (print: NonNullable<typeof out>, scrub: (s: string) => string, replay: NonNullable<typeof replay0>): void => {
		const {all, saved} = replay;
		const profile = req.profile;
		const earlier = all.slice(-HISTORY_MESSAGES);
		let users = all.slice(0, all.length - earlier.length).filter(m => m.role === 'user').length;
		const printLines = (): void => {
			const columns = chatHost?.columns() ?? 0;
			const width = columns > 1 ? columns - 1 : undefined;
			for (const l of saved) {
				if (l.n !== users) continue;
				if ('kind' in l) {
					if (l.kind === 'silence') print(formatNotice(NO_ANSWER_TEXT, scrub));
					else print(formatDirection(l.text, scrub, width), {render: w => formatDirection(l.text, scrub, w)});
					continue;
				}
				const agent = profile && Object.hasOwn(profile.agents, l.agent) ? profile.agents[l.agent] : undefined;
				const view = {label: agent?.label ?? l.agent, tone: agent?.tone ?? ('teal' as const), text: l.text};
				print(formatProfileLine(view, scrub, width), {render: w => formatProfileLine(view, scrub, w)});
			}
		};
		printLines();
		for (const m of earlier) {
			if (m.role !== 'user' && profile?.mainText === 'direction') continue;
			print(' ');
			if (m.role === 'user') {
				print(formatSentLine(m.text, scrub));
				users++;
				printLines();
				continue;
			}
			const columns = chatHost?.columns() ?? 0;
			const block = assistantPrint(m.text, scrub, {width: columns > 1 ? columns - 1 : undefined, copyLabel: true});
			print(block.text, block.options);
		}
		if (earlier.at(-1)?.role === 'user') print(' ');
		if (earlier.length > 0) print(formatNotice('Resumed — earlier messages above.', scrub));
	};

	const store: StartStore = createStartStore({kind: 'starting'});
	const env: OpenEnv = {
		print: text => ctx.print(text),
		notice: text => ctx.print(ui.formatNotice(text, s => s)),
		wait: check =>
			new Promise<boolean>(resolve => {
				if (viewClosed) return resolve(false);
				const finish = (freed: boolean): void => {
					if (!endWait) return;
					endWait = undefined;
					if (!viewClosed) store.set({kind: 'starting'});
					resolve(freed);
				};
				endWait = () => finish(false);
				store.set({kind: 'waiting', wait: {check, pollMs: deps.waitPollMs ?? 1000, onFree: () => finish(true), onCancel: () => finish(false)}});
			}),
		...(ctx.commandBridge && {commandBridge: ctx.commandBridge}),
		// A window that reads the chat's files itself would show the turn at work twice.
		...(deps.remote && {view: true as const}),
	};

	let shellPanel: ReturnType<typeof createShellPanel> | undefined;
	let unregister: (() => void) | undefined;
	let unwatchClosed: (() => void) | undefined;
	let unwatchActivity: (() => void) | undefined;
	let unwatchRecord: (() => void) | undefined;
	let unwatchNotes: (() => void) | undefined;
	try {
		const placeholder = createStartingController({mode: req.mode ?? 'default', ...(hint !== undefined && {model: hint}), ...(title !== undefined && {title})});
		const mounted = mount(control => {
			const base = control.print ?? ctx.print;
			chatHost = control.host;
			viewControl = control;
			intro =
				freshGuess &&
				bannerAnimationOn({pref: deps.bannerAnimation?.() ?? true, depth: colorDepth(), tty: (deps.isTTY ?? defaultIsTTY)(), headless: ctx.headless === true, reduced: reducedMotion()}) &&
				ui.bannerAnimates(Math.max(1, (control.host?.columns() || 80) - 1))
					? ui.createBannerIntro({render: banner, columns: () => chatHost?.columns() || 80, print: base})
					: undefined;
			const live = intro;
			unwatchNotes ??= deps.bannerNotes?.subscribe(() => viewControl?.refresh?.());
			out = live ? live.print : base;
			deps.onMount?.(closeView);
			return ui.createStartElement({
				store,
				skeleton: {
					controller: placeholder,
					print: out,
					close: closeView,
					...(live && {intro: live}),
					...(control.host && {host: control.host}),
					scrub: preScrub,
					readBranch: () => branchOf(projectDir0),
					projectDir: projectDir0,
					...(req.profile && {profile: req.profile}),
					...(hint !== undefined && {initialModel: hint}),
					...(req.resume && !req.fork && {initialSessionId: req.resume}),
					...(req.draft && {initialDraft: req.draft}),
					files,
					images,
					...(deps.inputMode && {inputMode: deps.inputMode}),
					...(deps.phraseMotion && {phraseMotion: deps.phraseMotion}),
					...(control.refresh && {refreshPrints: control.refresh}),
					...(ctx.suspend && {
						openEditor: (text: string) => ctx.suspend!(() => editInEditor(text, process.env)),
					}),
				},
			});
		});
		const ended = (): void => {
			unwatchNotes?.();
			viewClosed = true;
			endWait?.();
		};
		mounted.then(ended, ended);
		let replayed = false;
		if (out) {
			const print = out;
			if (replay0) {
				printReplay(print, preScrub, replay0);
				replayed = true;
			} else if (freshGuess && !intro) print(banner(chatHost?.columns() || 80), {render: w => banner(w)});
			if (req.profile?.banner) print(formatNotice(req.profile.banner, preScrub));
			if (notice) print(formatNotice(notice, preScrub));
		}
		await Promise.race([mounted, Promise.resolve()]);

		try {
			opened = await provider.open(openReq, env);
		} catch (err) {
			closeView();
			// quiet: the start failure is logged below
			await mounted.catch(() => {});
			log.error('chat start failed', {errClass: errClass(err)});
			throw err;
		}
		if (!opened) {
			closeView();
			await mounted;
			return;
		}

		const {session, scrub, reveal, resume} = opened;
		projectDir = opened.projectDir;
		model = opened.model;
		// The banner drawn before the chat opened named the model it guessed: drawn again with the chat's.
		if (opened.model !== hint) viewControl?.refresh?.();
		const shell = opened.shell;
		shellPanel = shell
			? createShellPanel({
					feed: shell.feed,
					mount,
					isFocused: () => chatHost?.isFocused() ?? false,
					build: (feed, control: MountControl) => ui.createShellElement(feed, control.host),
					hasTmp: shell.hasTmp,
					log,
				})
			: undefined;

		const runShell: ShellRunner | undefined = deps.remote ? deps.remote.runShell : createShellRunner({cwd: projectDir, log});
		const lifetime = new AbortController();
		unregister = (deps.registerAbort ?? registerExitAbort)(lifetime);
		lifetime.signal.addEventListener('abort', () => session.close());

		deps.onOpened?.(opened);
		const replay = resume ? (resume === req.resume && replay0 ? replay0 : await readReplay(resume)) : undefined;
		let sentCount = replay?.wide?.filter(m => m.role === 'user').length ?? 0;
		let boundId: string | undefined;
		const failed = (err: unknown): void => log.warn('profile record failed', {errClass: errClass(err)});
		if (profileStore && req.profile) {
			const profile = req.profile;
			unwatchRecord = session.subscribe(e => {
				if (e.type === 'ui' && e.event.kind === 'session' && boundId !== e.event.sessionId) {
					boundId = e.event.sessionId;
					profileStore.bind(boundId, {id: profile.id, owner: profile.owner, ...(profile.noun !== undefined && {noun: profile.noun}), args: profile.args ?? []}).catch(failed);
				} else if (e.type === 'sent') {
					sentCount++;
					const id = session.sessionId;
					if (id) profileStore.touch(id).catch(failed);
				}
			});
		}
		unwatchActivity = watchChatActivity(session, {id: 'user', label: nounOf(req.profile)});
		// A provider that closes its session (a stop from another yena) ends the view too.
		unwatchClosed = session.subscribe(e => {
			if (e.type === 'state' && e.state === 'closed') closeView();
		});

		if (!viewClosed && out) {
			const print = out;
			if (replay && (resume !== req.resume || !replay0)) {
				printReplay(print, scrub, replay);
				replayed = true;
			} else if (!freshGuess && !replayed && !resume && !opened.reattached) print(banner(chatHost?.columns() || 80), {render: w => banner(w)});
			if (opened.reattached) print(formatNotice(`Reattached to a session working since ${clockTime(opened.reattached.startedAt)}`, scrub));
			const live = intro;
			store.set({
				kind: 'ready',
				props: {
					controller: session,
					print,
					close: closeView,
					...(live && {intro: live}),
					...(chatHost && {host: chatHost}),
					scrub,
					reveal,
					readBranch: () => branchOf(projectDir),
					projectDir,
					...(opened.pin && {pin: opened.pin}),
					...(opened.team && {team: opened.team}),
					...(req.profile && {profile: req.profile}),
					...(profileStore && {
						onProfileRecord: (record: Parameters<NonNullable<ChatViewProps['onProfileRecord']>>[0]) => {
							const id = session.sessionId ?? boundId;
							if (id) profileStore.addRecord(id, {n: sentCount, ...record}).catch(failed);
						},
					}),
					...(opened.model !== undefined && {initialModel: opened.model}),
					...(opened.account !== undefined && {initialAccount: opened.account}),
					...(resume && !req.fork && {initialSessionId: resume}),
					...(send && {initialSend: send}),
					...(deps.onInbox && {onInbox: deps.onInbox}),
					...(runShell && {runShell: (req: Parameters<ShellRunner>[0]) => runShell({...req, signal: AbortSignal.any([req.signal, lifetime.signal])})}),
					files,
					images,
					...(deps.saveFile && {saveFile: deps.saveFile}),
					loadTranscript: async () => {
						const id = session.sessionId;
						if (!id) return [];
						const detail = await provider.detail(id);
						return detail.map(item => {
							if (typeof item === 'string') return item;
							if (item.kind === 'text') return {render: (width: number) => assistantRows(item.text, scrub, width, {full: true})};
							return {render: (width: number) => formatFileCard(item, scrub, width, {full: true}).split('\n')};
						});
					},
					...(deps.inputMode && {inputMode: deps.inputMode}),
					...(deps.phraseMotion && {phraseMotion: deps.phraseMotion}),
					...(viewControl?.refresh && {refreshPrints: viewControl.refresh}),
					...(ctx.suspend && {
						openEditor: (text: string) => ctx.suspend!(() => editInEditor(text, process.env)),
					}),
				},
			});
			const handoff: StartHandoff | undefined = store.get().handoff;
			log.info('chat ready', {ms: Date.now() - startedAt, typed: (handoff?.text ?? '') !== '', queued: handoff?.queue.length ?? 0});
		}
		await mounted;
	} finally {
		intro?.dispose();
		if (opened) {
			const {session} = opened;
			const sessionId = session.sessionId;
			const sessionModel = session.model;
			const stillHosted = opened.hosted === true && session.state !== 'closed';
			shellPanel?.dispose();
			unwatchClosed?.();
			unwatchActivity?.();
			unwatchRecord?.();
			try {
				opened.close();
			} finally {
				unregister?.();
				await opened.flush();
			}
			log.info('chat closed', {ms: Date.now() - startedAt, session8: sessionId?.slice(0, 8), model: sessionModel});
			const left = opened.detachedWhileRunning();
			const noun = nounOf(req.profile);
			const scrub = opened.scrub;
			const stays = stillHosted ? 'left open in yena' : undefined;
			ctx.print(
				scrub(
					sessionId
						? `[${noun} ${left ? 'left running in the background' : (stays ?? 'closed')} · session ${sessionId.slice(0, 8)} · model ${sessionModel ?? 'unknown'}]`
						: `[${noun} closed]`,
				),
			);
		}
	}
}
