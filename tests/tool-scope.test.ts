import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {CommandBridge} from '../../../src/api.js';
import {isToolName, meetScopes, scopeBridge, scopeCovers, usesConsole, withoutTools} from '../src/contract/tool-scope.js';

test('names: four kinds, the console and its commands', () => {
	for (const t of ['read', 'write', 'bash', 'web', 'yena', 'yena:web']) assert.ok(isToolName(t), t);
	for (const t of ['Read', 'yena:', 'yena:a b', 'yena:web read', '', 1, undefined]) assert.ok(!isToolName(t), String(t));
});

test('no scope is everything; a scope only takes away', () => {
	assert.ok(scopeCovers(undefined, 'bash'));
	assert.ok(scopeCovers(['yena'], 'yena:web'));
	assert.ok(!scopeCovers(['yena:web'], 'yena'));
	assert.deepEqual(withoutTools(['read']), ['write', 'bash', 'web']);
	assert.deepEqual(withoutTools(undefined), []);
	assert.equal(usesConsole(['read']), false);
	assert.deepEqual(meetScopes(['yena', 'read'], ['yena:web', 'bash']), ['yena:web']);
	assert.deepEqual(meetScopes(['read'], undefined), ['read']);
	assert.deepEqual(meetScopes([], ['read']), []);
});

test('the console of a scope lists and runs only its commands, however the line is written', async () => {
	const ran: string[] = [];
	const bridge = {
		list: () => [{name: 'web'}, {name: 'account'}],
		run: async (req: {line: string}) => (ran.push(req.line), {status: 'ok', output: '', truncated: false, ms: 0}),
	} as unknown as CommandBridge;
	const some = scopeBridge(bridge, ['yena:web']);
	assert.deepEqual(some.list().map(c => c.name), ['web']);
	assert.equal((await some.run({line: ' web read x', caller: 'yena'})).status, 'ok');
	for (const line of ['account list', '"account" list', 'acc\\ount', 'web"x"', '', 'website x']) {
		const r = await some.run({line, caller: 'yena'});
		assert.equal(r.status, 'denied', line);
		assert.match(r.output, /It has: web/);
	}
	assert.deepEqual(ran, [' web read x']);
	assert.equal(scopeBridge(bridge, ['read', 'yena']), bridge);
});
