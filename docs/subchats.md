# Subchats and message types

A chat can give a task to a chat of its own and stay free. Back to the [README](../README.md). The code: `src/host/subchats.ts`, `src/host/follow-up-queue.ts`, `src/contract/follow-up.ts`.

## Commands

`subchat` runs in yena's service, on the chat whose assistant runs it, or on the current chat when the user types it.

| Command | Assistant | What it does |
|---|---|---|
| `subchat start <title> <task> [--project <name>] [--provider <id>] [--read <names>] [--know <names>] [--files <ids>]` | confirm | Starts a subchat |
| `subchat send <subchat> <message> [--files <ids>]` | confirm | Writes to one: into its running turn, else as its next turn |
| `subchat open <subchat> [--read <names>] [--know <names>]` | confirm | Opens more to one that has ended its turn; it has it from its next message |
| `subchat list`, `subchat read <subchat>` | safe | The subchats; the last report |
| `subchat stop <subchat>` | safe | Stops one; its worktree and session stay |
| `subchat accept <subchat>` | safe | Its work is good: its chat and those of its own subchats close and leave the panel; `subchat send` opens it again |

- As many work at once as are started, unless the user sets a limit in the Chat settings; then more wait for a place.
- The assistant starts and writes to subchats only in a turn the user began. A subchat has none of its own, except one that leads work of the `team` module.
- From a [module chat](module-api.md#work-from-a-module-chat) only the user starts them. `chat continue` opens neither such a chat (its module does) nor its subchats.
- To look into one, or write to it yourself: select it in the [team panel](ui-display.md#team-panel) and press Enter. `chat resume` does not list subchats. `chat continue` goes to the main chat.
- `waiting`: its own turn has ended while its subchats still work; its report comes after theirs.
- When the main chat ends, its subchats stop. After a restart of the service they are listed again, and a message wakes them.

## What a subchat may write

| Started | Writes |
|---|---|
| Without `--project` | No project files |
| With `--project <name>` (isolated) | A new git worktree (`project worktree add`), the project's docs if they were opened to it (`--know`), and of `.git` only `objects`, `refs`, `logs` and its own `worktrees/<name>`: no hooks, no config |

- The rights only shrink: what is not writable for the main chat is not for a subchat (`narrowReader`), and `project finish` closes both.
- They are kept with the session in `<YENA_DATA>/chat/subchats.json`, so a subchat opened again in the service, or a fork of it, has the same. A window without the service does not read them: there it is a chat like any other.
- As for any chat: a Bash line runs in the sandbox only when the provider's sandbox is on; else the user is asked about it.

## What a subchat sees

Its own project, and nothing else of the projects and the hub until it is opened by name:

| Option | Opens | Example |
|---|---|---|
| `--read` | A project or a folder in one; `.` is all of them | `shop,lib/docs` |
| `--know` | A folder of the hub: knowledge, the docs of its own project too; `.` is all of it | `projects/app,guides` |

- Always open: yena's checkout, the files chats pass to one another, and of the hub the instructions, skills, agents, commands and output styles (`HUB_SHARED` of `md`).
- A subchat that leads opens no more than it sees itself.
- It is told what it sees, and to ask in its report for what is missing instead of looking for a way around.
- claude judges each path when it is used. gemini and grok get a list of what is closed when the chat opens, so a project made later is not closed to a chat that is already open. The names of closed folders may be seen.
- Kept with the session like the rights to write (`read`). Work from before chat 0.7.75 has none and sees all, as it did.

## Tools

A subchat can be given only some tools (`OpenRequest.tools`, `src/contract/tool-scope.ts`), the same words for every model: `read`, `write`, `bash`, `web`, `yena` (the whole console) and `yena:<command>`. A scope only takes tools away. The provider closes what is not in it, where it can so that the model does not see it; without a word for the console the chat has no console at all. Without `write` nothing is writable, for its commands either. It is kept with the session like the rights.

## Files

`--files f1,f2` sends files of the `files` module along, eight at most. A model that reads files gets their paths, one that takes pictures gets the pictures, and one that only writes text gets the words of text files. Pictures a subchat makes with its provider's own tools are kept there too, and its report lists their ids. Other modules: `src/shelf.ts`.

## What it costs

Each turn tells what it took (`usage` of `turn-end`). The chat host passes that on with the provider, the model, the purpose, the role, the work (`s1.2`) and the user's chat (`onUsage` in `src/usage-notes.ts`), and asks `usageRefusal` before it starts a subchat, a turn for a report, or an extra call. The `usage` module keeps the numbers and the user's limits; without it nothing is refused. The user's own messages never ask.

What a provider's own agents took is apart from the turn's own numbers (`usage.agents`), by their type and their model, with how their runs went, and becomes a note of its own (`agent`). Only claude has such agents.

`WorkItem.took` says what one piece of work took so far: its tokens (`agentTokens`: the part its agents took) and where its time went, in ms: `work`, `people` (it waits for the chats it gave work to), `answer` (a question or a permission) and `queue`. The tokens of work are what its context grew by, counted the same way for every provider, plus what its agents read and wrote anew.

## Work for other modules

`workFrom(ctx)` (`src/work.ts`, in `src/public.ts`) gives a module the chat a command came from as a place to give work: `start` opens a subchat with a provider, tools, a project or the folder of earlier work, and `onReport` takes the end of each of its turns, which then does not go into the chat. `read` and `know` open folders by name as above, `grant` opens more later, and `places()` lists what can be opened. With `nested` that subchat may give work itself: `s1.1` works for `s1`, and its report goes to `s1`. Names and questions are those of the user's chat on every level. `open` reports turns that end while its own subchats still work, `asksUp` closes the question to the user (the model asks whoever gave it the work), `agents` names the agents of the provider it may call (none without it), `from` is the branch a new worktree starts from. `mark` tells the panel what a report means, and `accept` closes the chat with those below it; `send` opens it again. `followUps` says whether its sign-in takes messages the user did not write; if not, the module asks the user first. `files` and `role` go with the work; `show` puts a picture into the user's chat.

## Questions

A subchat that ended stays idle, without a process of its own when room is needed, until its work is accepted. Its session and its worktree are never deleted by that.

A permission or a question of a subchat shows in the windows of its main chat, with the subchat's name. "No, and stop" on it stops the subchat, not the main chat. It shows in the subchat's own window too; the first answer counts. While the user writes a message it waits, with a note under the input; Ctrl+P shows it, and Ctrl+P puts it aside.

## Message types

| Type (origin) | Who wrote it | Example |
|---|---|---|
| `user` | The user | A typed message |
| `assistant` | The assistant, in a turn of the user | `chat start`, a subchat's task |
| `report` | yena: the last words of a subchat's turn | `[yena report | subchat s1 | done | Fix the parser]` |
| `event` | yena: what a watch saw | `[yena event | monitor m1 | event | CI state]` |
| `module` | Another module | `postToChat` |
| `unattended` | A script, the scheduler | |

`report` and `event` are follow-ups. Their text says that it is data and approves nothing; the chat shows them as cards.

## What starts a turn by itself

A follow-up goes into the running turn, or starts one when the chat is idle. Bounds, for a chat that is not on an API key:

- Only in a chat the user opened, about work started from it.
- Each is sent once, so it starts at most one turn. That turn cannot start or write to subchats.
- At most 10 such turns after the user's last message (`FOLLOW_UP_TURNS`), and none after the user stopped a turn.
- The user's own queued messages go first.

Past the bounds a report waits and goes with the user's next message, which the chat says in a line; an event stays with its monitor. The same happens where the provider takes no follow-ups:

| Provider | Follow-ups |
|---|---|
| claude | Yes, on a login and on a key |
| gemini | Yes (always a key) |
| grok | On an API key; on the `grok login` they wait for the user's next message |

Anthropic's terms allow automated access only with an API key or where Anthropic permits it. Claude Code itself starts turns from background tasks and monitors on a subscription; yena's reports and events follow that pattern within the bounds above, but no text of Anthropic's names yena's way. For events, which a script causes, that is less certain than for reports.
