export const CONSOLE_SERVER_NAME = 'yena';
export const LIST_COMMANDS_TOOL = `mcp__${CONSOLE_SERVER_NAME}__list_commands`;
export const RUN_COMMAND_TOOL = `mcp__${CONSOLE_SERVER_NAME}__run_command`;
export const READ_OUTPUT_TOOL = `mcp__${CONSOLE_SERVER_NAME}__read_output`;
/** The segments of the chat: of a model over the connector, and of claude. */
export const SEGMENTS_TOOLS: readonly string[] = [`mcp__${CONSOLE_SERVER_NAME}__segments`, 'mcp__yena_segments__segments'];

export const AGENT_TOOLS = new Set(['Agent', 'Task', 'SendMessage']);
export const SPAWN_TOOLS = new Set(['Agent', 'Task']);
export const HANDBACK_TOOL = 'SubagentHandback';
