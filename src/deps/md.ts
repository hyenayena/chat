import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const ENTRY = new URL('../../../md/src/public.ts', import.meta.url);
const MANIFEST = new URL('../../../md/yena.json', import.meta.url);

/** The hub of the md module, and what of it every chat sees; undefined when the module is not installed. The rest is knowledge. */
export async function loadHub(moduleDataDir: string): Promise<{dir: string; shared: readonly string[]} | undefined> {
	if (!existsSync(fileURLToPath(MANIFEST))) return undefined;
	const mod = (await import(ENTRY.href)) as {hubDirFor: (dataDir: string) => string; HUB_SHARED?: readonly string[]};
	return {dir: mod.hubDirFor(moduleDataDir), shared: mod.HUB_SHARED ?? []};
}
