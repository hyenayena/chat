import {existsSync, readdirSync, realpathSync, statSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {within, type Grants, type Places} from '../contract/workspace.js';
import {loadHub} from './md.js';

const ENTRY = new URL('../../../project/src/public.ts', import.meta.url);
const MANIFEST = new URL('../../../project/yena.json', import.meta.url);

type Access = {roots: string[]; docs: string};
type ProjectModule = {
	isolatedProjects?: (dataDir: string) => string[];
	accessReader?: (dataDir: string) => {readSync(): Access | undefined};
	worktreeWrites?: (project: {dir: string; docs: string}, name: string) => string[];
};

export type Workplace = {
	/** `dir`: the project itself. `writes`: what work in a git worktree of it may write, the worktree first. Undefined when it is not isolated now (nothing may write there). */
	project(name: string): {dir: string; writes(worktree: string): string[]} | undefined;
	/** The folders the names stand for; a name that is none is an error that says so. */
	folders(grants: Grants): string[];
	/** The path is in the hub: knowledge, and not a project's files. */
	isKnowledge(p: string): boolean;
	/** What can be opened: the projects, and the folders of the hub down to two levels. */
	places(): Places;
};

const LISTED_MAX = 200;

const subfolders = (dir: string): string[] => {
	try {
		return readdirSync(dir, {withFileTypes: true}).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name).sort();
	} catch {
		// quiet: there is no such folder yet, so there is nothing to open
		return [];
	}
};

const real = (p: string): string | undefined => {
	try {
		return realpathSync(p);
	} catch {
		// quiet: it is not there; the caller says so by its name
		return undefined;
	}
};

const shown = (name: string): string => JSON.stringify(name.slice(0, 200));

/** A folder by its name below one of the roots, or by its whole path in one; links may not lead out. */
function folderIn(roots: readonly string[], name: string, what: string): string {
	const found = roots.flatMap(root => {
		const top = real(root);
		const at = real(path.resolve(root, name));
		return top !== undefined && at !== undefined && within(at, top) && statSync(at).isDirectory() ? [at] : [];
	})[0];
	if (found === undefined) throw new Error(`There is no ${what} ${shown(name)}`);
	return found;
}

async function loadProject(): Promise<ProjectModule | undefined> {
	if (!existsSync(fileURLToPath(MANIFEST))) return undefined;
	try {
		return (await import(ENTRY.href)) as ProjectModule;
	} catch {
		// quiet: as if the module were not installed: no project can be opened or written
		return undefined;
	}
}

/** The projects of the project module and the hub of the md module, read anew at every call. */
export async function loadWorkplace(moduleDataDir: string): Promise<Workplace | undefined> {
	const {dir: hub, shared = []} = (await loadHub(moduleDataDir)) ?? {};
	const mod = await loadProject();
	const {isolatedProjects, accessReader, worktreeWrites} = mod ?? {};
	const access = (): Access | undefined => (typeof accessReader === 'function' ? accessReader(moduleDataDir)?.readSync() : undefined);
	if (hub === undefined && mod === undefined) return undefined;
	return {
		project: name => {
			if (typeof isolatedProjects !== 'function' || typeof worktreeWrites !== 'function' || !isolatedProjects(moduleDataDir).includes(name)) return undefined;
			const a = access();
			const root = a?.roots[0];
			if (!a || !root) return undefined;
			const dir = path.join(root, name);
			return {dir, writes: worktree => worktreeWrites({dir, docs: path.join(a.docs, name)}, worktree)};
		},
		folders: ({read = [], know = []}) => [
			...read.map(name => folderIn(access()?.roots ?? [], name, 'project or folder of one')),
			...know.map(name => folderIn(hub === undefined ? [] : [hub], name, 'knowledge folder')),
		],
		isKnowledge: p => hub !== undefined && (within(p, hub) || within(p, real(hub) ?? hub)),
		places: () => ({
			read: subfolders(access()?.roots[0] ?? '').slice(0, LISTED_MAX),
			know: (hub === undefined ? [] : subfolders(hub).filter(n => !shared.includes(n)).flatMap(n => [n, ...subfolders(path.join(hub, n)).map(s => `${n}/${s}`)])).slice(0, LISTED_MAX),
		}),
	};
}
