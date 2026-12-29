/** The shape of the profile store, apart from the store itself: the yena app names it, and has no host code. */
export type ProfileBinding = {id: string; owner: string; noun?: string; args: string[]; at: number; last: number};
export type BoundSession = ProfileBinding & {sessionId: string};
export type SavedRecord =
	| {n: number; at: number; agent: string; text: string}
	| {n: number; at: number; kind: 'direction'; text: string}
	| {n: number; at: number; kind: 'silence'};
export type NewRecord = {n: number; kind?: 'line'; agent: string; text: string} | {n: number; kind: 'direction'; text: string} | {n: number; kind: 'silence'};

export type ProfileStore = {
	bind(sessionId: string, binding: {id: string; owner: string; noun?: string; args?: readonly string[]}): Promise<void>;
	touch(sessionId: string): Promise<void>;
	lookup(sessionId: string): Promise<ProfileBinding | undefined>;
	has(sessionId: string): Promise<boolean>;
	ids(): Promise<ReadonlySet<string>>;
	listFor(id: string, limit: number): Promise<BoundSession[]>;
	addRecord(sessionId: string, record: NewRecord): Promise<void>;
	addLine(sessionId: string, line: {n: number; agent: string; text: string}): Promise<void>;
	lines(sessionId: string): Promise<SavedRecord[]>;
};
