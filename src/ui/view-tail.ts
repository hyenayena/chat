export type SetTail = (rows: readonly string[]) => void;

/** Core's transcript takes the streaming answer as its live end; undefined on an older core, which has no place for it. */
export function tailHost(host: unknown): SetTail | undefined {
	const fn = (host as {setTail?: unknown} | null | undefined)?.setTail;
	if (typeof fn !== 'function') return undefined;
	return (fn as SetTail).bind(host);
}
