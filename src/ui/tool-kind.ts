import {LIST_COMMANDS_TOOL, READ_OUTPUT_TOOL, RUN_COMMAND_TOOL, SEGMENTS_TOOLS} from '../public.js';
import {formatElapsed, type GlyphName} from '../deps/core.js';

export type ToolFamily = 'read' | 'search' | 'edit' | 'shell' | 'web' | 'agent' | 'task' | 'other';

export const FAMILY_GLYPH: Readonly<Record<ToolFamily, GlyphName>> = Object.freeze({
	read: 'toolRead',
	search: 'toolSearch',
	edit: 'toolEdit',
	shell: 'toolShell',
	web: 'toolWeb',
	agent: 'toolAgent',
	task: 'toolTask',
	other: 'toolOther',
});

export const DURATION_MIN_MS = 1000;

// A live counter ticks in whole seconds: tenths would redraw on every spinner frame.
export function formatLiveElapsed(ms: number): string {
	return Number.isFinite(ms) && ms >= 0 && ms < 10_000 ? `${Math.floor(ms / 1000)}s` : formatElapsed(ms);
}

export const FOLDABLE_TOOLS = ['Read', 'Grep', 'Glob', 'LS'] as const;

export const isFoldable = (name: string): boolean => (FOLDABLE_TOOLS as readonly string[]).includes(name);

// Commands fold too, but in a group of their own: a run of reads and a run of commands never share a row.
export const COMMAND_TOOLS: readonly string[] = ['Bash', RUN_COMMAND_TOOL];
export type FoldClass = 'look' | 'command';
export const foldClass = (name: string): FoldClass | undefined => (isFoldable(name) ? 'look' : COMMAND_TOOLS.includes(name) ? 'command' : undefined);

const FAMILIES: Readonly<Record<string, ToolFamily>> = {
	Read: 'read',
	NotebookRead: 'read',
	LS: 'read',
	[LIST_COMMANDS_TOOL]: 'read',
	[READ_OUTPUT_TOOL]: 'read',
	Grep: 'search',
	Glob: 'search',
	ToolSearch: 'search',
	Edit: 'edit',
	Write: 'edit',
	MultiEdit: 'edit',
	NotebookEdit: 'edit',
	Bash: 'shell',
	BashOutput: 'shell',
	KillShell: 'shell',
	KillBash: 'shell',
	Monitor: 'shell',
	[RUN_COMMAND_TOOL]: 'shell',
	WebFetch: 'web',
	WebSearch: 'web',
	Agent: 'agent',
	Task: 'agent',
	SendMessage: 'agent',
	TodoWrite: 'task',
	TaskCreate: 'task',
	TaskUpdate: 'task',
	TaskList: 'task',
	TaskGet: 'task',
	TaskOutput: 'task',
	TaskStop: 'task',
	EnterPlanMode: 'task',
	ExitPlanMode: 'task',
	...Object.fromEntries(SEGMENTS_TOOLS.map(name => [name, 'task' as const])),
};

const MCP = /^mcp__(.+?)__(.+)$/;

export function mcpParts(name: string): {server: string; tool: string} | undefined {
	const m = MCP.exec(name);
	return m === null ? undefined : {server: m[1]!, tool: m[2]!};
}

const WORD_FAMILIES: readonly [RegExp, ToolFamily][] = [
	[/search|find|query|grep/, 'search'],
	[/fetch|http|url|browse|web/, 'web'],
	[/read|get|list|show|view/, 'read'],
	[/write|edit|create|update|delete|set|put/, 'edit'],
];

export function toolFamily(name: string): ToolFamily {
	if (Object.hasOwn(FAMILIES, name)) return FAMILIES[name]!;
	const mcp = mcpParts(name);
	if (mcp === undefined) return 'other';
	const tool = mcp.tool.toLowerCase();
	return WORD_FAMILIES.find(([re]) => re.test(tool))?.[1] ?? 'other';
}
