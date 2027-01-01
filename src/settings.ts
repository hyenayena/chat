import type {Logger, Setting, SettingOption, SettingsTab} from '../../../src/api.js';
import type {ChatMode} from './contract/permission.js';
import {chatProviders} from './registry.js';
import type {Prefs} from './prefs.js';
import {DEFAULT_PHRASE_MOTION, PHRASE_MOTIONS, PHRASE_MOTION_INFO, type PhraseMotion} from './ui/phrase-motion.js';

const MODE_OPTIONS: SettingOption[] = [
	{value: '', label: 'Default', description: 'edits and commands ask first'},
	{value: 'acceptEdits', label: 'Accept edits', description: 'project edits go through without asking'},
	{value: 'plan', label: 'Plan', description: 'yena researches and proposes a plan first, no edits'},
	{
		value: 'auto',
		label: 'Auto',
		description: 'a classifier decides; what needs you is deferred and asked in a batch',
		details: [
			'a classifier approves or denies tool calls by itself',
			'deferred decisions: a call that needs your approval, or a question, is not put to you at once',
			'the assistant is told it was deferred and goes on with the work that does not depend on it',
			'when it cannot go on without you, it asks everything that piled up in one batch, then continues',
			'you answer in batches instead of watching every step; deny rules still refuse',
		],
	},
];
const INPUT_OPTIONS: SettingOption[] = [
	{value: '', label: 'Normal'},
	{value: 'vim', label: 'Vim', description: 'Esc for NORMAL mode, i/a/o to type'},
];
const KEEP_OPTIONS: SettingOption[] = [
	{value: '', label: 'Off'},
	{value: 'on', label: 'On', description: 'the chat finishes its work after you leave yena'},
];
const MOTION_OPTIONS: SettingOption[] = PHRASE_MOTIONS.map(m => ({value: m === DEFAULT_PHRASE_MOTION ? '' : m, label: PHRASE_MOTION_INFO[m].label, description: PHRASE_MOTION_INFO[m].description}));

const BANNER_OPTIONS: SettingOption[] = [
	{value: '', label: 'On', description: 'the paw steps in when a new chat opens'},
	{value: 'off', label: 'Off', description: 'the banner shows at once'},
];

const AT_ONCE_OPTIONS: SettingOption[] = [
	{value: '', label: 'No limit', description: 'every chat that has work does it at once'},
	...[2, 4, 6, 8, 12].map(n => ({value: String(n), label: String(n), description: 'chats of one provider; the next ones wait for a free place'})),
];

const APPLIES = (newOnly: boolean): string => (newOnly ? 'applies to new chats' : 'applies now and to new chats');

export type ChatTabHooks = {
	prefs: Prefs;
	applyMode?: (mode: ChatMode) => void;
	applyKeep?: (keep: boolean) => void;
	log?: Logger;
};

export function chatTab(hooks: ChatTabHooks): SettingsTab {
	const {prefs, log} = hooks;
	const known = (options: SettingOption[], value: string): void => {
		if (!options.some(o => o.value === value)) throw new Error('Unknown option');
	};
	const logged = (key: string, value: string): void => log?.info('chat setting set', {key, value: value === '' ? 'default' : value});

	const modeOptions = (): SettingOption[] => {
		let modes: readonly ChatMode[];
		try {
			modes = prefs.defaultProvider().modes;
		} catch {
			return MODE_OPTIONS;
		}
		return MODE_OPTIONS.filter(o => modes.includes(o.value === '' ? 'default' : (o.value as ChatMode)));
	};

	const settings: Setting[] = [
		{
			key: 'permissionMode',
			label: 'Permission mode',
			description: `How tool calls are approved; ${APPLIES(false)}`,
			get options() {
				return modeOptions();
			},
			get: async () => (await prefs.load()).permissionMode ?? '',
			set: async value => {
				known(modeOptions(), value);
				await prefs.update({permissionMode: value === '' ? undefined : (value as 'acceptEdits' | 'plan' | 'auto')});
				logged('permissionMode', value);
				hooks.applyMode?.(value === '' ? 'default' : (value as ChatMode));
			},
		},
		{
			key: 'inputMode',
			label: 'Input mode',
			description: `How the chat input edits text; ${APPLIES(false)}`,
			options: INPUT_OPTIONS,
			get: async () => (await prefs.load()).inputMode ?? '',
			set: async value => {
				known(INPUT_OPTIONS, value);
				await prefs.update({inputMode: value === 'vim' ? 'vim' : undefined});
				logged('inputMode', value);
			},
		},
		{
			key: 'keepRunning',
			label: 'Keep working after exit',
			description: `Let the chat finish its work in the background when you leave yena; ${APPLIES(false)}`,
			options: KEEP_OPTIONS,
			get: async () => ((await prefs.load()).keepRunning ? 'on' : ''),
			set: async value => {
				known(KEEP_OPTIONS, value);
				await prefs.update({keepRunning: value === 'on' ? true : undefined});
				logged('keepRunning', value);
				hooks.applyKeep?.(value === 'on');
			},
		},
		{
			key: 'bannerAnimation',
			label: 'Banner animation',
			description: `Animate the paw on the banner of a new chat; ${APPLIES(true)}`,
			options: BANNER_OPTIONS,
			get: async () => ((await prefs.load()).bannerAnimation === false ? 'off' : ''),
			set: async value => {
				known(BANNER_OPTIONS, value);
				await prefs.update({bannerAnimation: value === 'off' ? false : undefined});
				logged('bannerAnimation', value);
			},
		},
		{
			key: 'phraseMotion',
			label: 'Phrase animation',
			description: `How the phrase above the input (Sniffing…) shimmers while the model works; ${APPLIES(false)}`,
			options: MOTION_OPTIONS,
			get: async () => {
				const m = (await prefs.load()).phraseMotion;
				return m === undefined || m === DEFAULT_PHRASE_MOTION ? '' : m;
			},
			set: async value => {
				known(MOTION_OPTIONS, value);
				await prefs.update({phraseMotion: value === '' ? undefined : (value as PhraseMotion)});
				logged('phraseMotion', value);
			},
		},
		{
			key: 'chatsAtOnce',
			label: 'Chats at work at once',
			description: 'The most chats of one provider that work at the same time, subchats and teams too; applies to the next subchat',
			options: AT_ONCE_OPTIONS,
			get: async () => String((await prefs.load()).chatsAtOnce ?? ''),
			set: async value => {
				known(AT_ONCE_OPTIONS, value);
				await prefs.update({chatsAtOnce: value === '' ? undefined : Number(value)});
				logged('chatsAtOnce', value);
			},
		},
		{
			key: 'provider',
			label: 'Default provider',
			description: `The chat provider that "chat" opens; ${APPLIES(true)}`,
			get options() {
				return [{value: '', label: 'The one used last'}, ...chatProviders().map(p => ({value: p.id, label: p.label}))];
			},
			get: async () => (await prefs.load()).provider ?? '',
			set: async value => {
				if (value !== '' && !chatProviders().some(p => p.id === value)) throw new Error('Unknown option');
				await prefs.update({provider: value === '' ? undefined : value});
				logged('provider', value);
			},
		},
	];
	return {title: 'Chat', settings};
}
