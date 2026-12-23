import assert from 'node:assert/strict';
import {mkdtemp, readdir, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {saveFile} from '../src/file-save.js';
import {createImageSource, droppedImagePath, type Exec} from '../src/image-source.js';
import {readClientFrame} from '../src/host/wire.js';
import {checkImages, IMAGE_LIMITS, imageMarks, imageTypeOf, longestSide, readImages, readUiEvent, type ChatImage} from '../src/public.js';
import {clearHeldImages, holdImage, imagesIn} from '../src/ui/held-images.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
const png: ChatImage = {mediaType: 'image/png', data: PNG};
const pngOf = (width: number, bytes = 64): Buffer => {
	const b = Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.alloc(bytes)]);
	b.writeUInt32BE(width, 16);
	return b;
};
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc0, 0, 11, 8, 0x0b, 0xb8, 0x03, 0xe8, 1, 1, 0x11, 0]);

const inTemp = async (run: (dir: string) => Promise<void>): Promise<void> => {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'chat-images-'));
	try {
		await run(dir);
	} finally {
		await rm(dir, {recursive: true, force: true});
	}
};

test('the bytes tell the type and the size', () => {
	assert.equal(imageTypeOf(Buffer.from(PNG, 'base64')), 'image/png');
	assert.equal(imageTypeOf(JPEG), 'image/jpeg');
	assert.equal(imageTypeOf(Buffer.from('GIF89a')), 'image/gif');
	assert.equal(imageTypeOf(Buffer.from('RIFF1234WEBP')), 'image/webp');
	assert.equal(imageTypeOf(Buffer.from('%PDF-1.7')), undefined);
	assert.equal(longestSide(pngOf(4000)), 4000);
	assert.equal(longestSide(JPEG), 3000);
});

test('pictures from another process are checked: type, base64, count, size', () => {
	assert.equal(readImages(undefined), undefined);
	assert.equal(readImages([]), undefined);
	assert.deepEqual(readImages([{...png, extra: 1}]), [png]);
	for (const bad of ['x', [null], [{mediaType: 'image/svg+xml', data: PNG}], [{mediaType: 'image/jpeg', data: PNG}], [{mediaType: 'image/png', data: `${PNG.slice(0, -4)}\n==`}], Array(9).fill(png)]) assert.throws(() => readImages(bad));
	assert.throws(() => checkImages([{mediaType: 'image/png', data: PNG.slice(0, 80) + 'A'.repeat(IMAGE_LIMITS.dataChars)}]), /too large/);
	assert.deepEqual(readClientFrame({t: 'send', text: 'see', images: [png]}), {t: 'send', text: 'see', images: [png]});
	assert.deepEqual(readClientFrame({t: 'steer', text: 'see'}), {t: 'steer', text: 'see'});
	assert.throws(() => readClientFrame({t: 'steer', text: 'see', images: [{mediaType: 'image/png', data: 'nope'}]}));
});

test('a file event is read with a plain name only', () => {
	const file = {id: 'ab12', name: 'grok-1.jpg', path: '/data/grok/images/grok-1.jpg', mediaType: 'image/jpeg', size: 10};
	assert.deepEqual(readUiEvent({kind: 'file', file}), {kind: 'file', file});
	assert.throws(() => readUiEvent({kind: 'file', file: {...file, name: '../x.jpg'}}));
	assert.throws(() => readUiEvent({kind: 'file', file: {...file, mediaType: 'text/html'}}));
});

test('marks bring their pictures back, each once; an unknown mark stays text', () => {
	clearHeldImages();
	const mark = holdImage(png);
	assert.equal(mark, '[Image #1]');
	assert.deepEqual(imageMarks(`${mark} and ${mark} [Image #7]`), [1, 7]);
	assert.deepEqual(imagesIn(`${mark} and ${mark} [Image #7]`), [png]);
	clearHeldImages();
	assert.deepEqual(imagesIn(mark), []);
});

test('a dropped file is one absolute picture path', () => {
	assert.equal(droppedImagePath("'/a b/c.png' ", 'darwin'), '/a b/c.png');
	assert.equal(droppedImagePath('/a\\ b/c\\(1\\).JPG', 'darwin'), '/a b/c(1).JPG');
	assert.equal(droppedImagePath('file:///a%20b/c.webp', 'linux'), '/a b/c.webp');
	assert.equal(droppedImagePath('"C:\\Pics\\a b.png"', 'win32'), 'C:\\Pics\\a b.png');
	for (const text of ['look at /a/c.png', '/a/c.txt', 'c.png', '/a.png /b.png', '/a.png\n/b.png', '']) assert.equal(droppedImagePath(text, 'darwin'), undefined, text);
});

test('a small picture goes as it is; a large one is made smaller; one that stays large is refused', () =>
	inTemp(async dir => {
		const small = path.join(dir, 'small.png');
		await writeFile(small, pngOf(100));
		const calls: string[][] = [];
		const sips: Exec = async (cmd, args) => {
			calls.push([cmd, ...args]);
			if (args[0] === '-g') return Buffer.from('  pixelWidth: 4000\n  pixelHeight: 100\n');
			await writeFile(args.at(-1)!, JPEG);
			return Buffer.alloc(0);
		};
		const mac = createImageSource({platform: 'darwin', exec: sips});
		assert.deepEqual(await mac.file(small), {mediaType: 'image/png', data: pngOf(100).toString('base64')});
		assert.equal(calls.length, 0);
		const wide = path.join(dir, 'wide.png');
		await writeFile(wide, pngOf(4000));
		assert.equal((await mac.file(wide))?.mediaType, 'image/jpeg');
		assert.ok(calls.at(-1)!.includes('-Z'));
		const none = createImageSource({platform: 'linux', exec: async () => undefined});
		await assert.rejects(none.file(wide), /3000 pixels/);
		const heavy = path.join(dir, 'heavy.png');
		await writeFile(heavy, pngOf(100, 3 * 1024 * 1024));
		await assert.rejects(none.file(heavy), /too large/);
		const text = path.join(dir, 'text.png');
		await writeFile(text, 'not a picture');
		assert.equal(await none.file(text), undefined);
		assert.equal(await none.file(path.join(dir, 'missing.png')), undefined);
		await writeFile(path.join(dir, 'a.heic'), 'heic');
		await assert.rejects(none.file(path.join(dir, 'a.heic')), /converting/);
	}));

test('the clipboard: a copied file, a picture, nothing', async () => {
	const linux = createImageSource({platform: 'linux', env: {}, exec: async cmd => (cmd === 'xclip' ? pngOf(10) : undefined)});
	assert.equal((await linux.clipboard())?.mediaType, 'image/png');
	assert.equal(await createImageSource({platform: 'linux', env: {}, exec: async () => undefined}).clipboard(), undefined);
	const mac = createImageSource({
		platform: 'darwin',
		exec: async (_cmd, args) => {
			if (args.length === 2) return undefined;
			await writeFile(args.at(-1)!, pngOf(10));
			return Buffer.alloc(0);
		},
	});
	assert.equal((await mac.clipboard())?.mediaType, 'image/png');
	assert.equal(await createImageSource({platform: 'darwin', exec: async () => undefined}).clipboard(), undefined);
});

test('a saved file never replaces another, and the same bytes are saved once', () =>
	inTemp(async dir => {
		const to = path.join(dir, 'Yena');
		const first = await saveFile(to, 'a.jpg', Buffer.from('one'));
		assert.equal(first, path.join(to, 'a.jpg'));
		assert.equal(await saveFile(to, 'a.jpg', Buffer.from('one')), first);
		assert.equal(await saveFile(to, 'a.jpg', Buffer.from('two')), path.join(to, 'a-2.jpg'));
		await symlink(path.join(dir, 'outside'), path.join(to, 'b.jpg'));
		assert.equal(await saveFile(to, 'b.jpg', Buffer.from('x')), path.join(to, 'b-2.jpg'));
		await assert.rejects(saveFile(to, '../x.jpg', Buffer.from('x')));
		assert.equal((await readFile(first)).toString(), 'one');
		assert.deepEqual(await readdir(dir), ['Yena']);
	}));
