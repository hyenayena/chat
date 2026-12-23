import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import React, {createElement} from 'react';
void React;
import type {ImageSource} from '../../src/image-source.js';
import {NO_IMAGES_MESSAGE, type ChatImage, type SendOptions} from '../../src/public.js';
import {ChatView, type ChatViewProps} from '../../src/ui/ChatView.js';
import {clearHeldImages} from '../../src/ui/held-images.js';
import {fakeController, mountHarness, wait} from './testkit.js';

const png: ChatImage = {mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'};
const CTRL_V = '\u0016';
const pasted = (text: string) => `\u001b[200~${text}\u001b[201~`;

let cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup) fn();
	cleanup = [];
	clearHeldImages();
});

function setup(o: {takes?: boolean; images?: Partial<ImageSource>; props?: Partial<ChatViewProps>} = {}) {
	const base = fakeController();
	const steers: Array<[string, unknown]> = [];
	const files: string[] = [];
	const controller = Object.assign(base, {
		...(o.takes !== false && {takesImages: true}),
		steer(text: string, opts?: Pick<SendOptions, 'images'>) {
			steers.push([text, opts?.images]);
			base.emit({type: 'sent', text});
		},
		file: async (id: string) => (id === 'f1' ? png : undefined),
	});
	const images: ImageSource = {
		clipboard: async () => png,
		file: async p => {
			files.push(p);
			return p === '/pics/a.png' ? png : undefined;
		},
		...o.images,
	};
	const printed: string[] = [];
	const h = mountHarness(createElement(ChatView, {controller, print: s => void printed.push(s), close() {}, scrub: (s: string) => s, images, ...o.props}));
	cleanup.push(() => h.unmount());
	return {c: controller, steers, files, printed, ...h};
}

const sentImages = (t: ReturnType<typeof setup>, at = 0) => (t.c.calls.sentOpts[at] as SendOptions | undefined)?.images;

test('Ctrl+V puts the clipboard picture into the message as a mark and sends it along', async () => {
	const t = setup();
	await t.settle(100);
	t.press('look ');
	await t.settle();
	t.press(CTRL_V);
	await t.until(() => t.lastFrame().includes('[Image #1]'));
	t.press('\r');
	await t.until(() => t.c.calls.sent.length === 1);
	assert.deepEqual(t.c.calls.sent, ['look [Image #1]']);
	assert.deepEqual(sentImages(t), [png]);
});

test('a dropped picture file and an empty paste attach; other pastes stay text', async () => {
	const t = setup();
	await t.settle(100);
	t.press(pasted('/pics/a.png '));
	await t.until(() => t.lastFrame().includes('[Image #1]'));
	t.press(pasted(''));
	await t.until(() => t.lastFrame().includes('[Image #2]'));
	t.press(pasted('/pics/none.png'));
	await t.until(() => t.lastFrame().includes('/pics/none.png'));
	t.press('\r');
	await t.until(() => t.c.calls.sent.length === 1);
	assert.deepEqual(t.files, ['/pics/a.png', '/pics/none.png']);
	assert.equal(t.c.calls.sent[0], '[Image #1] [Image #2] /pics/none.png');
	assert.equal(sentImages(t)?.length, 2);
});

test('a chat that takes no pictures says so and never loses one unsaid', async () => {
	const t = setup({takes: false});
	await t.settle(100);
	t.press(CTRL_V);
	await t.until(() => t.lastFrame().includes(NO_IMAGES_MESSAGE));
	assert.ok(t.lastFrame().includes(NO_IMAGES_MESSAGE));
	t.press(pasted('/pics/a.png'));
	await t.until(() => t.lastFrame().includes('/pics/a.png'));
	assert.deepEqual(t.files, []);
});

test('a read that fails shows why; an empty clipboard says so', async () => {
	let answer: () => Promise<ChatImage | undefined> = async () => {
		throw new Error('The picture is too large');
	};
	const t = setup({images: {clipboard: () => answer()}});
	await t.settle(100);
	t.press(CTRL_V);
	await t.until(() => t.lastFrame().includes('The picture is too large'));
	assert.ok(t.lastFrame().includes('The picture is too large'));
	answer = async () => undefined;
	t.press(CTRL_V);
	await t.until(() => t.lastFrame().includes('No picture in the clipboard'));
	assert.ok(t.lastFrame().includes('No picture in the clipboard'));
});

test('a message steered into a running answer carries its picture; a module message never does', async () => {
	let deliver: ((text: string) => void) | undefined;
	const t = setup({props: {onInbox: d => void (deliver = d)}});
	await t.settle(100);
	t.c.setState('running');
	t.press(CTRL_V);
	await t.until(() => t.lastFrame().includes('[Image #1]'));
	t.press('\r');
	await t.until(() => t.steers.length === 1);
	deliver!('see [Image #1]');
	await wait(20);
	assert.deepEqual(t.steers, [['[Image #1]', [png]], ['see [Image #1]', undefined]]);
});

test('a made file is saved where the window runs; without that its own path is shown', async () => {
	const file = {id: 'f1', name: 'grok-1.png', path: '/data/grok/images/grok-1.png', mediaType: 'image/png' as const, size: 70};
	const saved: Array<[string, number]> = [];
	const t = setup({props: {saveFile: async (name, bytes) => (saved.push([name, bytes.length]), `/home/me/Downloads/Yena/${name}`)}});
	await t.settle(100);
	t.c.ui({kind: 'file', file});
	await t.until(() => t.printed.some(p => p.includes('Image saved')));
	assert.ok(t.printed.some(p => p.includes('Image saved: /home/me/Downloads/Yena/grok-1.png')));
	assert.deepEqual(saved, [['grok-1.png', Buffer.from(png.data, 'base64').length]]);
	t.c.ui({kind: 'file', file: {...file, id: 'gone'}});
	await t.until(() => t.printed.some(p => p.includes('kept on the server')));
	assert.ok(t.printed.some(p => p.includes('Image kept on the server: /data/grok/images/grok-1.png')));
	const here = setup();
	await here.settle(100);
	here.c.ui({kind: 'file', file});
	await here.until(() => here.printed.some(p => p.includes('/data/grok/images/grok-1.png')));
	assert.ok(here.printed.some(p => p.includes('Image saved: /data/grok/images/grok-1.png')));
});
