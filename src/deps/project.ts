import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

// The project module is optional: it is loaded at runtime when it is there.
const ENTRY = new URL('../../../project/src/public.ts', import.meta.url);
const MANIFEST = new URL('../../../project/yena.json', import.meta.url);

type Reader = {read(): Promise<{writable?: unknown} | undefined>};

/** The folders of the isolated projects, their docs and stages; none without the project module or a work session. */
export async function isolatedFolders(moduleDataDir: string): Promise<string[]> {
	if (!existsSync(fileURLToPath(MANIFEST))) return [];
	try {
		const mod = (await import(ENTRY.href)) as {accessReader?: (dataDir: string) => Reader};
		const folders = (await mod.accessReader?.(moduleDataDir).read())?.writable;
		return Array.isArray(folders) ? folders.filter((f): f is string => typeof f === 'string') : [];
	} catch {
		return [];
	}
}
