import React from 'react';
import {Box, Text} from 'ink';
import {HIGHLIGHT_STEPS, fadeStyled, inkTone, truncateCells} from '../deps/core.js';
import {useEntering, useEnteringKeys, useSpinner} from '../deps/core-ui.js';
import {formatToolCard, formatToolGroup, runningToolRow} from './tool-card.js';
import {foldClass} from './tool-kind.js';
import type {Scrub} from './tool-args.js';
import {LIVE, type RunningTool, type ToolOut} from './transcript.js';

export function LiveTools({
	tools,
	fold,
	scrub,
	maxRows,
	width,
	now,
}: {
	tools: RunningTool[];
	fold: readonly ToolOut[];
	scrub: Scrub;
	maxRows: number;
	width: number;
	now?: number;
}) {
	// Finished commands wait here one row each until the model's text folds them; reads show as their group row.
	const commands = fold.length > 0 && foldClass(fold[0]!.name) === 'command';
	const folded = commands ? fold.length : fold.length > 0 ? 1 : 0;
	const active = tools.length > 0 || folded > 0;
	const frame = useSpinner(active, 'blink');
	const entering = useEnteringKeys(tools.map(t => t.id));
	const lift = useEntering(fold.length > 0 ? `fold:${fold.length}` : undefined, HIGHLIGHT_STEPS);

	const {shown, more} = toolLayout(tools.length + folded, maxRows);
	if (!active || maxRows <= 0) return null;
	const clock = now ?? Date.now();
	const all = [
		...(commands
			? fold.map((t, i) => ({key: `done:${i}`, text: formatToolCard(t, scrub, width).split('\n')[0] ?? ''}))
			: folded > 0
				? [{key: 'fold', text: formatToolGroup(fold, scrub, width, lift).split('\n')[0] ?? ''}]
				: []),
		...tools.map(tool => ({key: tool.id, text: fadeStyled(runningToolRow(tool, scrub, width, frame, clock), entering.get(tool.id))})),
	];
	// A long run of commands keeps the newest rows; the count of the earlier ones goes on top.
	const rows = commands && all.length > shown ? all.slice(all.length - shown) : all.slice(0, shown);
	const earlier = commands && all.length > shown ? all.length - shown : 0;
	return (
		<Box flexDirection="column">
			{earlier > 0 && <Text {...inkTone('muted')}>{truncateCells(`+${earlier} earlier`, width)}</Text>}
			{rows.map(row => (
				<Text key={row.key}>{row.text}</Text>
			))}
			{more > 0 && earlier === 0 && <Text {...inkTone('muted')}>{moreRow(shown, more, width)}</Text>}
		</Box>
	);
}

function moreRow(shown: number, more: number, width: number): string {
	const text = shown === 0 ? `${more} tools running` : `+${more} more`;
	return text.length > width ? text.slice(0, Math.max(0, width)) : text;
}

export function toolLayout(count: number, maxRows: number): {shown: number; more: number; rows: number} {
	if (count === 0 || maxRows <= 0) return {shown: 0, more: 0, rows: 0};
	const cap = Math.min(maxRows, LIVE.maxTools + 1);
	if (count <= cap && count <= LIVE.maxTools) return {shown: count, more: 0, rows: count};
	const shown = Math.min(cap - 1, LIVE.maxTools);
	return {shown, more: count - shown, rows: shown + 1};
}
