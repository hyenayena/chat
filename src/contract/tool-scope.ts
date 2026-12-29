import type {CommandBridge, CommandInfo} from '../../../../src/api.js';

/**
 * The tools a chat is given for its work, the same words for every model. `read`, `write`, `bash` and `web` are the
 * tools a model brings itself; `yena` is the whole console and `yena:<command>` one command of it. A scope only takes
 * tools away: what the rules, the user or the model's abilities close stays closed.
 */
export type ToolScope = readonly string[];

export const MODEL_TOOLS = ['read', 'write', 'bash', 'web'] as const;
export type ModelTool = (typeof MODEL_TOOLS)[number];

const CONSOLE = /^yena(?::[a-z][a-z0-9-]{0,31})?$/;

export const isToolName = (v: unknown): v is string => typeof v === 'string' && ((MODEL_TOOLS as readonly string[]).includes(v) || CONSOLE.test(v));

/** No scope is every tool. */
export const scopeCovers = (scope: ToolScope | undefined, tool: string): boolean => scope === undefined || scope.includes(tool) || (tool.startsWith('yena:') && scope.includes('yena'));

/** What a scope leaves out of the tools a model brings itself. */
export const withoutTools = (scope: ToolScope | undefined): ModelTool[] => MODEL_TOOLS.filter(t => !scopeCovers(scope, t));

export const usesConsole = (scope: ToolScope | undefined): boolean => scope === undefined || scope.some(t => t === 'yena' || t.startsWith('yena:'));

/** The tools both allow: the whole console against a few commands of it leaves those commands. */
export function meetScopes(a: ToolScope | undefined, b: ToolScope | undefined): ToolScope | undefined {
	if (a === undefined || b === undefined) return a ?? b;
	return [...new Set([...a.filter(t => scopeCovers(b, t)), ...b.filter(t => scopeCovers(a, t))])];
}

// The command as it is written: anything but a plain name (quotes, escapes) could be read another way by the console.
const nameOf = (line: string): string | undefined => /^\s*([a-z][a-z0-9-]*)(?=\s|$)/.exec(line)?.[1];

/** The console with only the commands of the scope: the others are not listed and do not run. */
export function scopeBridge(bridge: CommandBridge, scope: ToolScope | undefined): CommandBridge {
	if (scope === undefined || scope.includes('yena')) return bridge;
	const open = (name: string | undefined): boolean => name !== undefined && scopeCovers(scope, `yena:${name}`);
	return {
		list: (): CommandInfo[] => bridge.list().filter(c => open(c.name)),
		run: async req => {
			if (open(nameOf(req.line))) return bridge.run(req);
			const names = scope.flatMap(t => (t.startsWith('yena:') ? [t.slice(5)] : []));
			return {status: 'denied', output: `This chat was not given that command. It has: ${names.join(', ') || 'none'}. If the work needs it, say so in your report.`, truncated: false, ms: 0, reason: 'not among the tools of this chat'};
		},
	};
}
