import assert from 'node:assert/strict';
import {test} from 'node:test';
import React from 'react';
import {fakeController} from './ui/testkit.js';

void React;

test('the UI entry exposes exactly the stable names', async () => {
	const ui = await import('../src/public-ui.js');
	assert.deepEqual(Object.keys(ui).sort(), [
		'assistantPrint',
		'assistantRows',
		'bannerAnimates',
		'createBannerIntro',
		'createChatElement',
		'createPermissionElement',
		'createPickerElement',
		'createShellElement',
		'createStartElement',
		'createWaitingElement',
		'formatBanner',
		'formatDirection',
		'formatFileCard',
		'formatNotice',
		'formatProfileLine',
		'formatSentLine',
		'formatUserLine',
		'listProjectFiles',
		'restoreSentHistory',
	]);
});

test('createChatElement returns an element for a controller', async () => {
	const {createChatElement} = await import('../src/public-ui.js');
	const element = createChatElement({controller: fakeController(), print() {}, close() {}, scrub: s => s});
	assert.equal(typeof element, 'object');
	assert.ok(element);
});

test('createPermissionElement refuses a handle that openSession did not return', async () => {
	const {createPermissionElement} = await import('../src/public-ui.js');
	assert.throws(() => createPermissionElement({session: {} as never, request: {} as never}), /Not a module session/);
});

test('formatDirection is part of the UI entry', async () => {
	const {formatDirection} = await import('../src/public-ui.js');
	assert.match(formatDirection('Skeptic, **check** this', s => s, 40), /Skeptic, check this/);
});
