import path from 'node:path';

/**
 * What a chat may touch when that is less than usual. `write`: a subchat has its own worktree, or nothing. `read`: of the
 * projects and the hub's knowledge only these folders; without it, all of them.
 */
export type Workspace = {write: readonly string[]; read?: readonly string[]};

/** What the one who gives work opens of it, by name: projects or folders in them, and folders of knowledge in the hub. */
export type Grants = {read?: readonly string[]; know?: readonly string[]};

export type Places = {read: string[]; know: string[]};

type Access = {writable: string[]};
type Reader<A extends Access> = {read(): Promise<A | undefined>; readSync?(): A | undefined};

export const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/** Only what is writable anyway is kept: a workspace takes rights away and never gives any. */
export function narrowAccess<A extends Access>(access: A, workspace: Workspace): A {
	const write = workspace.write.map(w => path.resolve(w));
	return {...access, writable: write.filter(w => access.writable.some(a => within(w, path.resolve(a))))};
}

/** The project module's reader for a chat with a workspace; read anew each time, so a project no longer isolated closes. */
export function narrowReader<A extends Access, R extends Reader<A>>(reader: R & Reader<A>, workspace: Workspace | undefined): R {
	if (!workspace) return reader;
	const cut = (a: A | undefined): A | undefined => a && narrowAccess(a, workspace);
	const out = {...reader, read: async () => cut(await reader.read())} as R & Reader<A>;
	if (reader.readSync) out.readSync = () => cut(reader.readSync!());
	return out;
}
