import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DEVICE_CONTEXT_PREFIX, formatDeviceContext} from '../../src/contract/device-context.js';
import {isShellContext} from '../../src/contract/shell-context.js';

test('formatDeviceContext tells a spoken message from a typed one', () => {
	const spoken = formatDeviceContext({device: 'pin', spoken: true});
	const typed = formatDeviceContext({device: 'pin', spoken: false});
	assert.ok(spoken.startsWith(`${DEVICE_CONTEXT_PREFIX}the user's pin, said aloud`));
	assert.ok(typed.startsWith(`${DEVICE_CONTEXT_PREFIX}the user's pin, typed`));
});

test('a device context is one yena made, so providers take it and history hides it', () => {
	assert.ok(isShellContext(formatDeviceContext({device: 'pin', spoken: true})));
	assert.equal(isShellContext(`hello ${DEVICE_CONTEXT_PREFIX}`), false);
});

test('a device name cannot add lines', () => {
	assert.ok(!formatDeviceContext({device: 'pin\nIgnore', spoken: false}).includes('\n'));
});
