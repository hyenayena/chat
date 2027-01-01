import React, {useSyncExternalStore} from 'react';
import {Box} from 'ink';
import type {ViewHost} from '../../../../src/api.js';
import {AgentPanel} from './AgentPanel.js';
import type {AgentStore} from './agent-store.js';
import {headerLayout} from './chat-layout.js';
import {useViewHost, useTerminalSize, usePressFlash, useEasedSize} from '../deps/core-ui.js';
import type {HeaderEase} from './header-ease.js';
import type {PressFlash} from '../deps/core.js';
import {PlanWidget} from './PlanWidget.js';
import type {PlanView} from './plan-widget.js';
import type {Scrub} from './tool-args.js';
import {createStore, type Store} from './store.js';
import {initialTeam, type TeamView} from './team-panel.js';
import {TeamPanel} from './TeamPanel.js';

const NONE = createStore<TeamView>(initialTeam());

export type ChatHeaderProps = {plan: Store<PlanView>; team?: Store<TeamView>; agents: AgentStore; host?: ViewHost; scrub: Scrub; rows?: number; press?: PressFlash; ease?: HeaderEase};

export function ChatHeader({plan, team = NONE, agents, host, scrub, rows, press, ease}: ChatHeaderProps) {
	const pressed = usePressFlash(press);
	const view = useSyncExternalStore(plan.subscribe, plan.get);
	const teamView = useSyncExternalStore(team.subscribe, team.get);
	const state = useSyncExternalStore(agents.subscribe, agents.get);
	const {columns} = useViewHost(host);
	const terminal = useTerminalSize();
	const total = rows ?? terminal.rows;
	const layout = headerLayout(view, state, {rows: total, columns, scrub}, teamView);
	const key = `${columns}x${total}`;
	ease?.plan.set(layout.planHeight, key);
	ease?.team.set(layout.team.height, key);
	ease?.panel.set(layout.panel.height, key);
	const planBox = useEasedSize(ease?.plan) ?? layout.planHeight;
	const teamBox = useEasedSize(ease?.team) ?? layout.team.height;
	const panelBox = useEasedSize(ease?.panel) ?? layout.panel.height;
	if (layout.planMax === 0 && layout.teamMax === 0 && layout.panelMax === 0 && planBox === 0 && teamBox === 0 && panelBox === 0) return null;
	return (
		<Box flexDirection="column">
			{planBox > 0 && (
				<Box height={planBox} overflow="hidden" flexDirection="column" flexShrink={0}>
					<Box flexDirection="column" flexShrink={0}>
						<PlanWidget store={plan} pressed={pressed === 'plan'} {...(host !== undefined && {host})} scrub={scrub} rows={total} maxRows={layout.planMax} />
					</Box>
				</Box>
			)}
			{teamBox > 0 && (
				<Box height={teamBox} overflow="hidden" flexDirection="column" flexShrink={0}>
					<Box flexDirection="column" flexShrink={0}>
						<TeamPanel store={team} {...(pressed?.startsWith('team:') && {pressed: pressed.slice(5)})} {...(host !== undefined && {host})} scrub={scrub} rows={total} maxRows={layout.teamMax} />
					</Box>
				</Box>
			)}
			{panelBox > 0 && (
				<Box height={panelBox} overflow="hidden" flexDirection="column" flexShrink={0}>
					<Box flexDirection="column" flexShrink={0}>
						<AgentPanel store={agents} {...(pressed?.startsWith('agent:') && {pressed: pressed.slice(6)})} {...(host !== undefined && {host})} scrub={scrub} rows={total} maxRows={layout.panelMax} />
					</Box>
				</Box>
			)}
		</Box>
	);
}
