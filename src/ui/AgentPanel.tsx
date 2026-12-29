import React, {useSyncExternalStore} from 'react';
import {fixedRowBudget} from '../deps/core.js';
import type {ViewHost} from '../../../../src/api.js';
import {layoutPanel} from './agent-panel.js';
import type {AgentStore} from './agent-store.js';
import {anyRunning} from './agents.js';
import {SpanRows, useEnteringKeys, useSpinner, useViewHost, useTerminalSize} from '../deps/core-ui.js';
import type {Scrub} from './present.js';

export type AgentPanelProps = {store: AgentStore; host?: ViewHost; scrub: Scrub; rows?: number; maxRows?: number; pressed?: string};

export function AgentPanel({store, host, scrub, rows, maxRows, pressed}: AgentPanelProps) {
	const state = useSyncExternalStore(store.subscribe, store.get);
	const {columns} = useViewHost(host);
	const terminal = useTerminalSize();
	const active = anyRunning(state);
	const spinner = useSpinner(active, 'blink');
	const entering = useEnteringKeys(state.order);
	const total = rows ?? terminal.rows;
	const layout = layoutPanel(state, {columns, rows: total, maxRows: maxRows ?? fixedRowBudget(total), scrub, spinner, entering, ...(pressed !== undefined && {pressed})});
	if (layout.height === 0) return null;
	return <SpanRows rows={layout.rows} />;
}
