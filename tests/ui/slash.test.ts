import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createChatCommands} from '../../src/commands.js';
import {CHAT_OWN, clearLine, matchCommands, parseSlash, routeSlash, slashCommands, slashHints, slashQuery} from '../../src/ui/slash.js';
import {commandHost} from '../../src/ui/view-commands.js';

test('"/x" is a console command, "//x" a literal message, the rest is not a slash line', () => {
	assert.deepEqual(parseSlash('/project list'), {kind: 'command', line: 'project list'});
	assert.deepEqual(parseSlash('//compact'), {kind: 'literal', text: '/compact'});
	assert.equal(parseSlash('/'), undefined);
	assert.equal(parseSlash('/a\nb'), undefined);
	assert.equal(parseSlash('hello /x'), undefined);
});

test('hints: prefix matches first, only while the bare "/name" is typed at the end', () => {
	const cmds = [{name: 'settings', description: ''}, {name: 'test', description: ''}, {name: 'dev', description: ''}];
	assert.deepEqual(matchCommands(cmds, 'te', 5).map(c => c.name), ['test']);
	assert.deepEqual(matchCommands(cmds, 'e', 5).map(c => c.name), ['settings', 'test', 'dev']);
	assert.deepEqual(matchCommands(cmds, '', 2).map(c => c.name), ['settings', 'test']);
	assert.equal(slashQuery('/pro', 4), 'pro');
	assert.equal(slashQuery('/pro', 2), undefined);
	assert.equal(slashQuery('/project ', 9), undefined);
	assert.equal(slashQuery('//x', 3), undefined);
	assert.equal(slashQuery('pro', 3), undefined);
});

test('commandHost feature-detects the host and never throws', () => {
	assert.equal(commandHost(undefined), undefined);
	assert.equal(commandHost({runLine: () => true}), undefined);
	const h = commandHost({runLine: () => {
		throw new Error('x');
	}, listCommands: () => [{name: 'a', description: 'b'}, {nope: 1}, null]})!;
	assert.equal(h.runLine('a'), false);
	assert.deepEqual(h.listCommands(), [{name: 'a', description: 'b'}]);
	assert.deepEqual(commandHost({runLine: () => 'yes', listCommands: () => 'x'})!.listCommands(), []);
	assert.equal(commandHost({runLine: () => 'yes', listCommands: () => []})!.runLine('a'), false);
});

test('slash hints walk the typed command and subcommands, aliases included, and stop at arguments', () => {
	const cmds = [
		{name: 'claude', description: 'c', subcommands: [{name: 'mcp', description: 'm', aliases: ['servers'], subcommands: [{name: 'list', description: 'l'}]}, {name: 'memory', description: 'mem'}]},
		{name: 'chat', description: 'new chat'},
	];
	const names = (h: ReturnType<typeof slashHints>) => h?.matches.map(m => m.name);
	assert.deepEqual(names(slashHints(cmds, '/', 1, 6)), ['claude', 'chat']);
	assert.deepEqual(slashHints(cmds, '/claude m', 9, 6), {path: ['claude'], query: 'm', matches: cmds[0]!.subcommands});
	assert.deepEqual(names(slashHints(cmds, '/claude ', 8, 6)), ['mcp', 'memory']);
	assert.deepEqual(names(slashHints(cmds, '/claude mcp ', 12, 6)), ['list']);
	assert.deepEqual(names(slashHints(cmds, '/claude servers ', 16, 6)), ['list']);
	assert.equal(slashHints(cmds, '/claude memory ', 15, 6), undefined, 'arguments');
	assert.equal(slashHints(cmds, '/chat ', 6, 6), undefined, 'no subcommands');
	assert.equal(slashHints(cmds, '/nope ', 6, 6), undefined);
	assert.equal(slashHints(cmds, '/claude ', 3, 6), undefined, 'cursor not at the end');
	assert.equal(slashHints(cmds, '//claude ', 9, 6), undefined);
	assert.equal(slashHints(cmds, '/claude\tm', 9, 6), undefined);
	assert.equal(slashHints(cmds, '/claude x', 9, 6), undefined, 'nothing matches');
});

const CONSOLE = [
	{name: 'project', description: 'p', aliases: ['pr']},
	{name: 'chat', description: 'c', subcommands: [{name: 'resume', description: 'r', aliases: ['r']}, {name: 'compact', description: 'Claude Code: compact'}]},
];

test('a slash name no console command has: the provider\'s command, a subcommand of chat, or a message', () => {
	const provider = [{name: 'compact'}, {name: 'yena-modules:pin'}, {name: 'resume'}];
	assert.deepEqual(routeSlash('compact keep the plan', CONSOLE, provider), {kind: 'provider', text: '/compact keep the plan'});
	assert.deepEqual(routeSlash('yena-modules:pin', CONSOLE, provider), {kind: 'provider', text: '/yena-modules:pin'});
	assert.deepEqual(routeSlash('resume abc', CONSOLE, provider), {kind: 'console', line: 'chat resume abc'}, "chat's own name wins");
	assert.deepEqual(routeSlash('compact', CONSOLE, []), {kind: 'console', line: 'chat compact'}, 'known only from the hints, before the first message');
	assert.equal(routeSlash('etc/hosts is missing', CONSOLE, provider), undefined);
	assert.equal(routeSlash('compact', [], []), undefined);
});

test('a bare "/" offers the console commands, then those of chat and the provider, each name once', () => {
	const list = slashCommands(CONSOLE, [{name: 'compact', description: 'x'}, {name: 'context', description: 'Show\nthe context'}, {name: 'pr'}]);
	assert.deepEqual(list.map(c => c.name), ['project', 'chat', 'resume', 'compact', 'context']);
	assert.equal(list.at(-1)?.description, 'Show the context');
});

test("CHAT_OWN names every subcommand of chat", () => {
	const [chat] = createChatCommands({dataDir: '/nonexistent'});
	assert.deepEqual([...CHAT_OWN].sort(), [...(chat!.subcommands ?? []).map(s => s.name), 'help'].sort());
});

test('"/clear" is a new chat where chat has one, else the console command', () => {
	const chat = {name: 'chat', description: 'Chat', subcommands: [{name: 'new', description: 'New'}]};
	const clear = {name: 'clear', description: 'Clear the screen'};
	assert.equal(clearLine('clear', [clear, chat]), 'chat new');
	assert.equal(clearLine('clear', [clear]), undefined);
	assert.equal(clearLine('clear all', [clear, chat]), undefined);
	assert.match(slashCommands([clear, chat], []).find(c => c.name === 'clear')!.description, /new chat/);
	assert.equal(clear.description, 'Clear the screen');
});
