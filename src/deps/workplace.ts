import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ENTRY = new URL('../../../project/src/public.ts', import.meta.url);
const MANIFEST = new URL('../../../project/yena.json', import.meta.url);

type Access = {roots: string[]; docs: string};
type ProjectModule = {
	isolatedProjects?: (dataDir: string) => string[];
	accessReader?: (dataDir: string) => {readSync(): Access | undefined};
};

export type Workplace = {
	/** The project's own folder and its docs; undefined when it is not isolated now (nothing may write there). */
	project(name: string): {dir: string; docs: string} | undefined;
};

/** The project module's isolated projects, read anew at every call; undefined when the module is not installed. */
export async function loadWorkplace(moduleDataDir: string): Promise<Workplace | undefined> {
	if (!existsSync(fileURLToPath(MANIFEST))) return undefined;
	try {
		const mod = (await import(ENTRY.href)) as ProjectModule;
		const {isolatedProjects, accessReader} = mod;
		if (typeof isolatedProjects !== 'function' || typeof accessReader !== 'function') return undefined;
		return {
			project: name => {
				if (!isolatedProjects(moduleDataDir).includes(name)) return undefined;
				const access = accessReader(moduleDataDir)?.readSync();
				const root = access?.roots[0];
				return access && root ? {dir: path.join(root, name), docs: path.join(access.docs, name)} : undefined;
			},
		};
	} catch {
		return undefined;
	}
}
