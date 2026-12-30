import type {ArgumentDoc, Subcommand} from '../../../../src/api.js';

/** The help and the refusals of the chat command. */
export const START_MAX = 20_000;

export const NEW_USAGE = 'Usage: chat new [--carry] [--provider <id>] [model]';

export const START_USAGE = 'Usage: chat start [--provider <id>] <message…>';

export const SEND_USAGE = 'Usage: chat send <message…>';

export const ASK_USAGE = 'Usage: chat ask [--new] <text…>';

export const RESUME_USAGE = 'Usage: chat resume [session]';

export const STOP_USAGE = 'Usage: chat stop [session]';

export const MCP_USAGE = 'Usage: chat mcp [reconnect <server>]';

export const NO_CHAT = 'No chat is open; start one with "chat".';

export const PROFILE_OPEN_REFUSED = "A module chat opens only from the user's console";

export const PROFILE_SEND_REFUSED = 'A module chat takes messages only from the user';

export const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/;

export const SLOT_WORD = /^(?:<([A-Za-z0-9_][\w-]*)(?:…|\.\.\.)?>|\[([A-Za-z0-9_][\w-]*)(?:…|\.\.\.)?\])(?:…|\.\.\.)?$/u;

export const SESSION_ARG = (what: string): ArgumentDoc => ({name: 'session', description: `Session id or a prefix of it; ${what}`});

export const MESSAGE_ARG: ArgumentDoc = {name: 'message', description: 'Text of the message'};

export const PROVIDER_OPTION = {name: '--provider', value: '<id>', description: 'Chat provider to use (default: the one in the Chat settings)'};

export const OWN_SUBCOMMANDS: Subcommand[] = [
	{
		name: 'new',
		usage: 'chat new [--carry] [--provider <id>] [model]',
		description: 'Start a new chat',
		agent: 'deny',
		args: [{name: 'model', description: 'Model of the chat (default: the one in the provider settings)'}],
		options: [{name: '--carry', description: 'Give it a short summary of the chat before it'}, PROVIDER_OPTION],
	},
	{name: 'continue', usage: 'chat continue', description: 'Open the chat you wrote in last', agent: 'deny'},
	{
		name: 'start',
		usage: 'chat start [--provider <id>] <message…>',
		description: 'Start a new chat and send it the message',
		agent: 'confirm',
		args: [MESSAGE_ARG],
		options: [PROVIDER_OPTION],
		notes: ['The open chat is saved and can be resumed.'],
	},
	{
		name: 'send',
		usage: 'chat send <message…>',
		description: 'Send the message to the open chat, or start one',
		agent: 'confirm',
		args: [MESSAGE_ARG],
		notes: ['While the chat answers, the message goes into the running answer.'],
	},
	{
		name: 'ask',
		usage: 'chat ask [--new] <text…>',
		description: 'Ask yena a question in the last session',
		agent: 'deny',
		args: [{name: 'text', description: 'The question; put "--" before text that starts with "--"'}],
		options: [{name: '--new', description: 'Ask in a new session'}],
	},
	{
		name: 'resume',
		usage: 'chat resume [session]',
		description: 'Continue an earlier chat',
		agent: 'deny',
		args: [SESSION_ARG('without it, pick from a list')],
	},
	{name: 'rewind', usage: 'chat rewind', description: 'Go back to before one of your messages (files and conversation)', agent: 'deny'},
	{name: 'fork', usage: 'chat fork', description: 'Continue the current chat on a new branch', agent: 'deny'},
	{
		name: 'rename',
		usage: 'chat rename <name…>',
		description: 'Name the current chat',
		agent: 'confirm',
		args: [{name: 'name', description: 'New name of the chat'}],
	},
	{
		name: 'export',
		usage: 'chat export [file]',
		description: 'Save the current chat as Markdown',
		agent: 'confirm',
		args: [{name: 'file', description: 'Target file in the project (default: a new file in the exports folder)'}],
	},
	{
		name: 'copy',
		usage: 'chat copy [n]',
		description: "Copy yena's last answer to the clipboard",
		agent: 'deny',
		args: [{name: 'n', description: 'Which answer, counted from the end (default: 1, the last)'}],
	},
	{name: 'tasks', usage: 'chat tasks', description: 'Background tasks and subagents of the chat; pick one to stop it', agent: 'safe'},
	{
		name: 'mcp',
		usage: 'chat mcp [subcommand]',
		description: 'MCP servers of the chat and their status',
		agent: 'safe',
		args: [{name: 'subcommand', description: 'reconnect <server>, or nothing to list the servers'}],
		subcommands: [
			{
				name: 'reconnect',
				usage: 'chat mcp reconnect <server>',
				description: 'Reconnect an MCP server of the chat',
				args: [{name: 'server', description: 'Server name, as "chat mcp" lists it'}],
			},
		],
	},
	{name: 'session', usage: 'chat session', description: 'Show the current session, model and runtime', agent: 'safe'},
	{name: 'sessions', usage: 'chat sessions', description: 'Show the running chat or ask, in any yena or in the background', agent: 'safe'},
	{
		name: 'stop',
		usage: 'chat stop [session]',
		description: 'Stop the running chat or ask',
		agent: 'confirm',
		args: [SESSION_ARG('stops only when the running one matches')],
	},
];

export const OWN_NAMES = new Set([...OWN_SUBCOMMANDS.map(s => s.name), 'help']);
