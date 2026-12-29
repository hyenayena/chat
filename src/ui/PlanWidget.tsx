import React, {useSyncExternalStore} from 'react';
import {Box, Text} from 'ink';
import {fadeStyled, pressedRow} from '../deps/core.js';
import type {ViewHost} from '../../../../src/api.js';
import {useEntering, useFrameDeadline, useSpinner, useViewHost, useTerminalSize} from '../deps/core-ui.js';
import {PLAN, planVisible, planWidgetRows, type PlanView} from './plan-widget.js';
import type {Scrub} from './tool-args.js';
import type {Store} from './store.js';

export type PlanWidgetProps = {store: Store<PlanView>; host?: ViewHost; scrub: Scrub; rows?: number; maxRows?: number; pressed?: boolean};

export function PlanWidget({store, host, scrub, rows, maxRows, pressed}: PlanWidgetProps) {
	const view = useSyncExternalStore(store.subscribe, store.get);
	const {columns} = useViewHost(host);
	const terminal = useTerminalSize();
	const animated = planVisible(view) && view.running && view.items.some(i => i.status === 'in_progress');
	const step = useEntering(planVisible(view) ? 'plan' : undefined);
	const spinner = useSpinner(animated, 'blink');
	useFrameDeadline(view.flash?.until);
	const lines = planWidgetRows(view, {columns, rows: rows ?? terminal.rows, maxRows: maxRows ?? PLAN.expandedMax, scrub, spinner, now: Date.now()});
	if (lines.length === 0) return null;
	return (
		<Box flexDirection="column">
			{lines.map((line, i) => (
				<Text key={i} wrap="truncate">
					{pressed === true && i === 0 ? pressedRow(line) : fadeStyled(line, step)}
				</Text>
			))}
		</Box>
	);
}
