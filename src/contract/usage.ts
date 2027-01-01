export type Usage = {calls: number; input: number; cacheWrite: number; cacheRead: number; output: number};

export type ChatUsage = {main: Usage; agents: Usage};

export const emptyUsage = (): Usage => ({calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0});
export const emptyChatUsage = (): ChatUsage => ({main: emptyUsage(), agents: emptyUsage()});

/** How the runs of the provider's own agents went: `ms` and `tools` (its actions) of those that ended. */
export type AgentRuns = {runs: number; failed: number; stopped: number; tools: number; ms: number};
/** What the agents of one type on one model took. */
export type AgentUsage = Usage & AgentRuns & {type: string; model?: string};

/**
 * What one turn took. `about`: the provider tells no numbers, and this is what its context grew by. `agents`: what its own
 * agents took since the last turn told, not in the numbers of the turn itself.
 */
export type TurnUsage = Usage & {model?: string; about?: true; agents?: readonly AgentUsage[]};

/** What was read and written anew: what is read again from a cache costs next to nothing. */
export const newTokens = (u: Pick<Usage, 'input' | 'cacheWrite' | 'output'>): number => u.input + u.cacheWrite + u.output;

const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

const MAX_SEEN = 2000;
const MAX_CALLS = 500;
const MAX_NAME = 200;
const name = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v.slice(0, MAX_NAME) : undefined);

/** One call of an agent, by the id of the tool call that started it. */
type AgentCall = {type?: string; model?: string; counted?: true};

const addUsage = (into: Usage, u: Record<string, unknown>): void => {
	into.calls++;
	into.input += n(u['input_tokens']);
	into.cacheWrite += n(u['cache_creation_input_tokens']);
	into.cacheRead += n(u['cache_read_input_tokens']);
	into.output += n(u['output_tokens']);
};

export class UsageMeter {
	private readonly seen = new Set<string>();
	total: ChatUsage = emptyChatUsage();
	lastMain: {at: number; context: number} | undefined;
	readonly #calls = new Map<string, AgentCall>();
	#agents = new Map<string, AgentUsage>();

	add(message: unknown, now: number = Date.now()): void {
		if (!isRecord(message)) return;
		if (message['type'] === 'system') return this.#task(message);
		if (message['type'] === 'user') return this.#answer(message);
		if (message['type'] !== 'assistant') return;
		const inner = message['message'];
		if (!isRecord(inner) || !isRecord(inner['usage'])) return;
		const id = typeof inner['id'] === 'string' ? inner['id'] : undefined;
		if (id !== undefined) {
			if (this.seen.has(id)) return;
			if (this.seen.size >= MAX_SEEN) this.seen.delete(this.seen.values().next().value!);
			this.seen.add(id);
		}
		const u = inner['usage'];
		const parent = message['parent_tool_use_id'];
		if (parent != null) {
			const call = this.#call(name(parent) ?? '');
			call.model = name(inner['model']) ?? call.model;
			addUsage(this.total.agents, u);
			addUsage(this.#row(call), u);
		} else {
			addUsage(this.total.main, u);
			this.lastMain = {at: now, context: n(u['input_tokens']) + n(u['cache_creation_input_tokens']) + n(u['cache_read_input_tokens'])};
		}
	}

	/** What the agents took since this was asked last, those in the background too. */
	takeAgents(): AgentUsage[] {
		const all = [...this.#agents.values()];
		this.#agents = new Map();
		return all;
	}

	#call(id: string): AgentCall {
		const known = this.#calls.get(id);
		if (known) return known;
		if (this.#calls.size >= MAX_CALLS) this.#calls.delete(this.#calls.keys().next().value!);
		const call: AgentCall = {};
		this.#calls.set(id, call);
		return call;
	}

	#row({type = 'agent', model}: AgentCall): AgentUsage {
		const key = JSON.stringify([type, model]);
		const row = this.#agents.get(key) ?? {...emptyUsage(), type, ...(model !== undefined && {model}), runs: 0, failed: 0, stopped: 0, tools: 0, ms: 0};
		this.#agents.set(key, row);
		return row;
	}

	#ran(call: AgentCall, status: unknown, tools: unknown, ms: unknown): void {
		if (call.counted) return;
		call.counted = true;
		const row = this.#row(call);
		row.runs++;
		if (status === 'failed') row.failed++;
		if (status === 'stopped') row.stopped++;
		row.tools += n(tools);
		row.ms += n(ms);
	}

	/** Shells and monitors are tasks too: only one with the type of an agent counts. */
	#task(m: Record<string, unknown>): void {
		const id = name(m['tool_use_id']);
		if (id === undefined) return;
		if (m['subtype'] === 'task_started') {
			const type = name(m['subagent_type']);
			if (type === undefined && m['task_type'] !== 'local_agent') return;
			const call = this.#call(id);
			if (type !== undefined) call.type = type;
			// Resumed, it runs once more.
			delete call.counted;
		} else if (m['subtype'] === 'task_notification') {
			const call = this.#calls.get(id);
			const u = isRecord(m['usage']) ? m['usage'] : {};
			if (call) this.#ran(call, m['status'], u['tool_uses'], u['duration_ms']);
		}
	}

	/** An agent that ended in the foreground: its last call, which only wrote its answer, is told here and nowhere else. */
	#answer(m: Record<string, unknown>): void {
		const r = m['tool_use_result'];
		if (!isRecord(r) || r['status'] !== 'completed' || typeof r['agentId'] !== 'string' || !isRecord(r['usage'])) return;
		const inner = m['message'];
		const blocks = isRecord(inner) && Array.isArray(inner['content']) ? inner['content'] : [];
		const id = blocks.flatMap((b: unknown) => (isRecord(b) ? (name(b['tool_use_id']) ?? []) : []))[0];
		if (id === undefined) return;
		const call = this.#call(id);
		call.type ??= name(r['agentType']);
		call.model ??= name(r['resolvedModel']);
		addUsage(this.total.agents, r['usage']);
		addUsage(this.#row(call), r['usage']);
		this.#ran(call, 'completed', r['totalToolUseCount'], r['totalDurationMs']);
	}
}

export const subtract = (a: Usage, b: Usage): Usage => ({
	calls: a.calls - b.calls,
	input: a.input - b.input,
	cacheWrite: a.cacheWrite - b.cacheWrite,
	cacheRead: a.cacheRead - b.cacheRead,
	output: a.output - b.output,
});

const k = (v: number): string => (v < 1000 ? `${v}` : v < 1_000_000 ? `${(v / 1000).toFixed(1)}k` : `${(v / 1_000_000).toFixed(2)}M`);

export const usageLines = (u: ChatUsage): string[] =>
	(['main', 'agents'] as const).map(part => {
		const x = u[part];
		const context = x.input + x.cacheWrite + x.cacheRead;
		return `${part}: ${x.calls} calls, context ${k(context)} (cache write ${k(x.cacheWrite)}), output ${k(x.output)}`;
	});
