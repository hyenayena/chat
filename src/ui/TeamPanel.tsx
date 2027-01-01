import React, {useSyncExternalStore} from 'react';
import {Text} from 'ink';
import type {ViewHost} from '../../../../src/api.js';
import {useSpinner, useTerminalSize, useViewHost} from '../deps/core-ui.js';
import {isWorking} from '../public.js';
import type {Store} from './store.js';
import {layoutTeam, type TeamView} from './team-panel.js';
import type {Scrub} from './tool-args.js';

export type TeamPanelProps = {store: Store<TeamView>; host?: ViewHost; scrub: Scrub; rows?: number; maxRows: number; pressed?: string};

export function TeamPanel({store, host, scrub, rows, maxRows, pressed}: TeamPanelProps) {
	const view = useSyncExternalStore(store.subscribe, store.get);
	const {columns} = useViewHost(host);
	const terminal = useTerminalSize();
	// Its blinks draw the clocks again too.
	const spinner = useSpinner(view.tree.nodes.some(isWorking), 'blink');
	const layout = layoutTeam(view, {columns, rows: rows ?? terminal.rows, maxRows, scrub, now: Date.now(), spinner, ...(pressed !== undefined && {pressed})});
	return (
		<>
			{layout.rows.map((row, i) => (
				<Text key={i} wrap="truncate">
					{row === '' ? ' ' : row}
				</Text>
			))}
		</>
	);
}
