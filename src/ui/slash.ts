import type {ViewCommandInfo} from './view-commands.js';

export type Slash = {kind: 'command'; line: string} | {kind: 'literal'; text: string};

export function parseSlash(text: string): Slash | undefined {
	if (text.startsWith('//')) return {kind: 'literal', text: text.slice(1)};
	if (!text.startsWith('/') || text.includes('\n')) return undefined;
	const line = text.slice(1).trim();
	return line === '' ? undefined : {kind: 'command', line};
}

export function matchCommands(commands: ViewCommandInfo[], query: string, max: number): ViewCommandInfo[] {
	const q = query.toLowerCase();
	const prefix = commands.filter(c => c.name.toLowerCase().startsWith(q));
	const inner = commands.filter(c => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
	return [...prefix, ...inner].slice(0, Math.max(0, max));
}

export function slashQuery(text: string, cursor: number): string | undefined {
	if (!text.startsWith('/') || text.startsWith('//') || cursor !== text.length || /\s/.test(text)) return undefined;
	return text.slice(1);
}

export type SlashHints = {
	path: string[];
	query: string;
	matches: ViewCommandInfo[];
};

const MAX_DEPTH = 4;

const named = (list: ViewCommandInfo[], word: string): ViewCommandInfo | undefined =>
	list.find(c => c.name === word) ?? list.find(c => Array.isArray(c.aliases) && c.aliases.includes(word));

export function slashHints(commands: ViewCommandInfo[], text: string, cursor: number, max: number): SlashHints | undefined {
	if (!text.startsWith('/') || text.startsWith('//') || cursor !== text.length) return undefined;
	const body = text.slice(1);
	if (/[^\S ]/.test(body) || body.startsWith(' ')) return undefined;
	const words = body.split(/ +/);
	const query = words.pop() ?? '';
	if (words.length > MAX_DEPTH) return undefined;
	let level = commands;
	for (const word of words) {
		const next = named(level, word);
		if (!next?.subcommands || next.subcommands.length === 0) return undefined;
		level = next.subcommands;
	}
	const matches = matchCommands(level, query, max);
	return matches.length > 0 ? {path: words, query, matches} : undefined;
}

// The subcommands of `chat` that are its own (`src/commands.ts`); they win over a provider command of the same name.
export const CHAT_OWN: ReadonlySet<string> = new Set([
	'new', 'continue', 'start', 'send', 'ask', 'resume', 'rewind', 'fork', 'rename', 'export', 'copy', 'tasks', 'mcp', 'session', 'sessions', 'stop', 'help',
]);

/** "/clear" in the chat is Claude Code's: a new chat (the old one stays in "chat resume"). The screen is cleared by `clear` in the console. */
export function clearLine(line: string, commands: ViewCommandInfo[]): string | undefined {
	return line === 'clear' && named(chatSubs(commands), 'new') ? 'chat new' : undefined;
}

export type SlashRoute = {kind: 'console'; line: string} | {kind: 'provider'; text: string};
type Named = {name: string; description?: string};

const chatSubs = (commands: ViewCommandInfo[]): ViewCommandInfo[] => commands.find(c => c.name === 'chat')?.subcommands ?? [];

/**
 * Where a typed "/name args" goes when no console command has that name: to the open chat's provider as its own command
 * ("/compact"), or to the console as "chat name args" ("/resume"). Undefined: the line is a message for the model.
 */
export function routeSlash(line: string, commands: ViewCommandInfo[], provider: readonly Named[]): SlashRoute | undefined {
	const name = line.split(/\s+/, 1)[0] ?? '';
	if (name === '') return undefined;
	if (!CHAT_OWN.has(name) && provider.some(c => c.name === name)) return {kind: 'provider', text: `/${line}`};
	return named(chatSubs(commands), name) ? {kind: 'console', line: `chat ${line}`} : undefined;
}

/** The commands a bare "/" offers: the console's, then `chat`'s own and the provider's that no console command hides. */
export function slashCommands(commands: ViewCommandInfo[], provider: readonly Named[]): ViewCommandInfo[] {
	const taken = new Set(commands.flatMap(c => [c.name, ...(Array.isArray(c.aliases) ? c.aliases : [])]));
	const clears = clearLine('clear', commands) !== undefined;
	const out = commands.map(c => (clears && c.name === 'clear' ? {...c, description: 'Start a new chat; this one stays in /resume'} : c));
	const add = (c: ViewCommandInfo) => {
		if (taken.has(c.name)) return;
		taken.add(c.name);
		out.push(c);
	};
	for (const c of chatSubs(commands)) add(c);
	for (const c of provider) add({name: c.name, description: (c.description ?? '').replace(/\s+/g, ' ').trim()});
	return out;
}
