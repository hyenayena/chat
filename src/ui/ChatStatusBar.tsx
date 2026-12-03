import React, {useMemo, useRef} from 'react';
import {Text} from 'ink';
import {useFrame, useReducedMotion, useSettled, useSpinner, useTween} from './kit.js';
import {pickWorkingVerb} from './present.js';
import type {PhraseMotion} from './phrase-motion.js';
import {SHIMMER_STEP_MS, chatStatusRow, isActive, type StatusInput, type StatusPart} from './status-bar.js';

export type ChatStatusBarProps = Omit<StatusInput, 'elapsedMs' | 'quietMs' | 'verb' | 'awaiting'> & {
	pending: number;
	since: number;
	lastEventAt?: number;
	columns: number;
	now?: () => number;
	part?: StatusPart;
	motion?: PhraseMotion;
};

export function ChatStatusBar({pending, since, lastEventAt, columns, now = Date.now, part = 'all', motion, ...input}: ChatStatusBarProps) {
	const turn = isActive({...input, awaiting: pending > 0});
	const running = part === 'activity' ? turn : part === 'info' ? !turn && input.starting === true : turn || input.starting === true;
	const frame = useSpinner(running, 'star');
	const reduced = useReducedMotion();
	const ft = useFrame(running, reduced ? 1000 : SHIMMER_STEP_MS);
	const verbRef = useRef<string | undefined>(undefined);
	const verb = useMemo(() => (verbRef.current = pickWorkingVerb(Math.random, verbRef.current)), [since]);
	const fraction = input.context?.limit !== undefined && input.context.limit > 0 ? input.context.used / input.context.limit : undefined;
	const shown = useTween(fraction ?? 0);
	const toneAt = useSettled(fraction ?? 0, shown === (fraction ?? 0));
	const t = now();
	const row = chatStatusRow(
		{...input, ...(fraction !== undefined && {contextShown: {fraction: shown, toneAt}}), awaiting: pending > 0, elapsedMs: Math.max(0, t - since), quietMs: lastEventAt === undefined || pending > 0 ? 0 : Math.max(0, t - lastEventAt), verb},
		Math.max(1, columns - 1),
		{frame, part, ...(motion !== undefined && {motion}), ...(running && !reduced && {glint: Math.floor(ft / SHIMMER_STEP_MS)})},
	);
	if (part === 'activity' && row === '') return null;
	return <Text wrap="truncate">{row || ' '}</Text>;
}
