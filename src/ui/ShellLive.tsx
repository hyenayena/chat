import React from 'react';
import {Box, Text} from 'ink';
import {glyph, inkTone, truncateCells} from '../deps/core.js';
import {formatLiveElapsed} from './tool-kind.js';
import {OutputTail, useSpinner} from '../deps/core-ui.js';
import {SHELL_LIVE_MAX_ROWS} from './chat-layout.js';
import type {Scrub} from './tool-args.js';
import type {RunningShell} from './use-shell-run.js';

export const shellLiveRows = (running: RunningShell | undefined, pending: number): number => {
	if (running) return SHELL_LIVE_MAX_ROWS;
	return pending > 0 ? 1 : 0;
};

export const pendingText = (pending: number): string => `${pending} shell run${pending === 1 ? '' : 's'} go${pending === 1 ? 'es' : ''} with your next message`;

export function ShellLive({running, pending, width, maxRows, scrub, now}: {running: RunningShell | undefined; pending: number; width: number; maxRows: number; scrub: Scrub; now?: number}) {
	const frame = useSpinner(running !== undefined, 'blink');
	if (maxRows <= 0) return null;
	if (!running) {
		if (pending === 0) return null;
		return <Text {...inkTone('muted')}>{truncateCells(pendingText(pending), width)}</Text>;
	}
	const elapsed = formatLiveElapsed((now ?? Date.now()) - running.startedAt);
	const head = truncateCells(`${glyph('shell')} ${scrub(running.command).replace(/\s+/g, ' ')} · ${elapsed}`, Math.max(1, width - 2));
	return (
		<Box flexDirection="column" minHeight={maxRows}>
			<Text>
				<Text {...inkTone('muted')}>{`${frame} `}</Text>
				<Text {...inkTone('shell')}>{head}</Text>
			</Text>
			{maxRows > 1 && running.live.lines.length > 0 && <OutputTail lines={running.live.lines.map(scrub)} width={width} rows={maxRows - 1} />}
		</Box>
	);
}
