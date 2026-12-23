import {lstat, mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {FILE_NAME} from './contract/images.js';

/** Writes a file the model made into `dir` and gives its path. Never replaces another file; the same bytes are written once. */
export async function saveFile(dir: string, name: string, bytes: Uint8Array): Promise<string> {
	if (!FILE_NAME.test(name)) throw new Error('The file name is not valid');
	await mkdir(dir, {recursive: true});
	const {name: stem, ext} = path.parse(name);
	for (let n = 1; n <= 1000; n++) {
		const target = path.join(dir, n === 1 ? name : `${stem}-${n}${ext}`);
		try {
			await writeFile(target, bytes, {flag: 'wx', mode: 0o644});
			return target;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
		}
		const st = await lstat(target);
		if (st.isFile() && st.size === bytes.length && (await readFile(target)).equals(bytes)) return target;
	}
	throw new Error(`Too many files named ${name}`);
}
