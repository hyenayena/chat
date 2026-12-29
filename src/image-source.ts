import {execFile} from 'node:child_process';
import {mkdtemp, open, readFile, rm, stat} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {IMAGE_LIMITS, imageTypeOf, longestSide, type ChatImage} from './contract/images.js';

// Pictures for a message, read where the user is: from the clipboard (Ctrl+V) or from a file dropped into the terminal.

export type ImageSource = {clipboard(): Promise<ChatImage | undefined>; file(p: string): Promise<ChatImage | undefined>};

export type Exec = (cmd: string, args: readonly string[]) => Promise<Buffer | undefined>;

const MAX_FILE = 50 * 1024 * 1024;
// Larger ones are made smaller where the system has a tool for it: providers scale to about this size anyway.
const SMALL_BYTES = 750 * 1024;
const LONG_EDGE = 2000;
// Claude refuses larger ones (8000), and above 3000 once a chat has more than 20 pictures.
const MAX_EDGE = 3000;
const NAME = /\.(png|jpe?g|gif|webp|heic|heif|tiff?|bmp)$/i;
const CONVERTIBLE = /\.(heic|heif|tiff?|bmp)$/i;

const run: Exec = (cmd, args) =>
	new Promise(resolve => {
		execFile(cmd, [...args], {encoding: 'buffer', maxBuffer: MAX_FILE, timeout: 20_000, windowsHide: true}, (err, stdout) => resolve(err ? undefined : stdout));
	});

/** The path a terminal pastes for one dropped picture: quoted, with escaped spaces, or a file: URL. */
export function droppedImagePath(pasted: string, platform: NodeJS.Platform = process.platform): string | undefined {
	let s = pasted.trim();
	if (s === '' || s.length > 4096 || /[\r\n\0]/.test(s)) return undefined;
	const quoted = /^(['"])(.*)\1$/.exec(s);
	if (quoted) s = quoted[2]!;
	else if (s.startsWith('file://')) {
		try {
			s = fileURLToPath(s);
		} catch {
			return undefined;
		}
	} else if (platform !== 'win32') {
		// An unescaped space: a sentence or several files, not one path.
		if (/(^|[^\\])\s/.test(s)) return undefined;
		s = s.replace(/\\(.)/g, '$1');
	}
	if (s.startsWith('~/')) s = path.join(homedir(), s.slice(2));
	return NAME.test(s) && (platform === 'win32' ? path.win32 : path).isAbsolute(s) ? s : undefined;
}

async function withTemp<T>(use: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(path.join(tmpdir(), 'yena-image-'));
	try {
		return await use(dir);
	} finally {
		await rm(dir, {recursive: true, force: true});
	}
}

async function readCapped(file: string): Promise<Buffer | undefined> {
	// quiet: no such file: the caller tells
	const st = await stat(file).catch(() => undefined);
	if (!st?.isFile()) return undefined;
	if (st.size > MAX_FILE) throw new Error('The picture is larger than 50 MB');
	return readFile(file);
}

export function createImageSource(o: {platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; exec?: Exec} = {}): ImageSource {
	const platform = o.platform ?? process.platform;
	const env = o.env ?? process.env;
	const exec = o.exec ?? run;

	// A smaller JPEG of the file, or undefined when no tool here can make one.
	const shrink = (file: string): Promise<Buffer | undefined> =>
		withTemp(async dir => {
			const out = path.join(dir, 'small.jpg');
			if (platform === 'darwin') {
				const sizes = (await exec('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file]))?.toString('utf8') ?? '';
				const longest = Math.max(0, ...[...sizes.matchAll(/pixel(?:Width|Height): (\d+)/g)].map(m => Number(m[1])));
				await exec('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', ...(longest > LONG_EDGE ? ['-Z', String(LONG_EDGE)] : []), file, '--out', out]);
			} else if (platform !== 'win32') {
				const args = [`${file}[0]`, '-auto-orient', '-resize', `${LONG_EDGE}x${LONG_EDGE}>`, '-quality', '80', out];
				if ((await exec('magick', args)) === undefined) await exec('convert', args);
			}
			return readCapped(out);
		});

	const file = async (p: string): Promise<ChatImage | undefined> => {
		let bytes = await readCapped(p);
		if (!bytes) return undefined;
		let mediaType = imageTypeOf(bytes);
		if (mediaType === undefined && !CONVERTIBLE.test(p)) return undefined;
		// An animation stays as it is while it fits.
		const fits = bytes.length <= (mediaType === 'image/gif' ? (IMAGE_LIMITS.dataChars * 3) / 4 : SMALL_BYTES) && (longestSide(bytes) ?? 0) <= MAX_EDGE;
		if (mediaType === undefined || !fits) {
			const small = await shrink(p);
			const type = small && imageTypeOf(small);
			if (small && type && (mediaType === undefined || small.length < bytes.length || (longestSide(bytes) ?? 0) > MAX_EDGE)) {
				bytes = small;
				mediaType = type;
			}
		}
		if (mediaType === undefined) throw new Error('This picture format needs converting to PNG or JPEG first');
		if ((longestSide(bytes) ?? 0) > MAX_EDGE) throw new Error(`The picture is too large; save one of at most ${MAX_EDGE} pixels a side`);
		if (Math.ceil(bytes.length / 3) * 4 > IMAGE_LIMITS.dataChars) throw new Error('The picture is too large; save a smaller one (at most 2 MB)');
		return {mediaType, data: bytes.toString('base64')};
	};

	const clipboard = (): Promise<ChatImage | undefined> =>
		withTemp(async dir => {
			const out = path.join(dir, 'clipboard.png');
			if (platform === 'darwin') {
				// A file copied in Finder: the file itself, not the icon that comes with it.
				const copied = (await exec('/usr/bin/osascript', ['-e', 'POSIX path of (the clipboard as «class furl»)']))?.toString('utf8').trim();
				if (copied && NAME.test(copied)) return file(copied);
				if (copied) return undefined;
				await exec('/usr/bin/osascript', [
					'-e', 'on run argv',
					'-e', 'set png to the clipboard as «class PNGf»',
					'-e', 'set f to open for access POSIX file (item 1 of argv) with write permission',
					'-e', 'write png to f',
					'-e', 'close access f',
					'-e', 'end run',
					out,
				]);
				return file(out);
			}
			if (platform === 'win32') {
				await exec('powershell.exe', [
					'-NoProfile', '-NonInteractive', '-STA', '-Command',
					`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $i = [System.Windows.Forms.Clipboard]::GetImage(); if ($i) { $i.Save('${out.replaceAll("'", "''")}', [System.Drawing.Imaging.ImageFormat]::Png) }`,
				]);
				return file(out);
			}
			const got = (env['WAYLAND_DISPLAY'] ? await exec('wl-paste', ['--no-newline', '--type', 'image/png']) : undefined) ?? (await exec('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o']));
			if (!got || got.length === 0) return undefined;
			const handle = await open(out, 'wx', 0o600);
			try {
				await handle.writeFile(got);
			} finally {
				await handle.close();
			}
			return file(out);
		});

	return {clipboard, file};
}
