# The chat in yena's service

`src/host/`. While yena's background service runs, the user's chats live there; a window opens or joins one and only drives it. More: `architecture/chat/host.md`. Back to the [README](../README.md).

- The `chat-host` service command starts the host. Windows talk to it over `/tmp/yena-serve-<uid>/chat.sock`.
- Closing the window (or the yena app) leaves the chat working.
- The pin talks to the current chat, the one used last.
- Without a service (or with an older one) the window opens the chat itself.
- `chat-host status` counts the chats and those waiting.

## Several chats at once

- A new chat opens beside the ones there, never in their place; at most `MAX_CHATS` (8).
- Past that, the oldest idle chat with no window and no waiting question ends. Chats at work or shown are never too many: then more are open for a while.
- A chat nobody wrote in and nobody shows ends when another opens.
- How many work at once is not limited, unless the user sets it (Chat settings, `Chats at once`; `src/chat-limit.ts`). It counts for each provider.

## Which chat an open joins

`#find` in `src/host/server.ts`:

| Command | What it does |
|---|---|
| A resume of a session held here | Joins it, never a second copy. A fork is new |
| `chat` at the start of the app (fresh, attach) | Joins a chat with a question waiting first, then one at work, then one that finished what its window left it with and nobody has seen, else opens a new one |
| `chat continue` | Resumes the chat the user wrote in last, of any provider (below), so it joins it when it is held here |

The host notes each chat a window's message went to in `recent-chats.json` (`src/recent-chats.ts`; a chat a window runs without the service is noted by the window). `lastWritten` in `src/last-chat.ts` picks from it: a subchat stands for its main chat; a module chat, a session that is gone and a provider that is not installed are passed over. With nothing noted, the chat open now is joined, else the newest session of all the providers opens. A module chat that is the current one is joined.

The chat menu (`chat resume`) lists the chats of every provider, each with its provider's name when there are several. The held chats come first: ⚠ a question waits for the user, ● at work. Subchats are not in the menu: they are in the team panel of their chat, and a question of one marks that chat. In the yena app the app shows `!` and `*` where its terminal has no such glyphs.

## Subchats

A chat's subchats live here too, see [subchats.md](subchats.md). They count as chats; a main chat with working subchats is not closed to make room.

## Questions with no window

Questions and permissions wait without a time limit while no window shows the chat. The next window that joins asks them (the snapshot carries them).

The `io` module calls the user meanwhile on every output they have. It gets the list from `waiting()` in `src/host/server.ts` over the host's event bus; the contract is `src/contract/waiting.ts`. A subchat's question is left out while the one who gave it the work answers it (`Sub.asksUp`); its permissions never are.

## A window that opens in the middle of a turn

A window that shows the chat says so in its open (`view`, set by `OpenEnv.view`; `src/host/turns.ts`).

- It gets the turn at work from its start, as events, then a snapshot (`back: 'replay'`): the text so far, the tools, the questions. So does a turn that ended with nobody there to see it; the window tells what it has shown (`seen`).
- `history` for that window ends where those events begin, so nothing shows twice.
- Its view reads the history first. What the chat does meanwhile waits in `RemoteChat` until the view listens (`ChatController.listening`).
- A turn longer than the log comes with its messages and a notice that its beginning is not shown.

## Times

Each event carries when it happened (`at`), and the answer to an open carries the service's clock (`now`). While an event is told late (a replay, or more than 5 s on the way), `ChatController.eventAt` is its time on this computer's clock and `catchingUp` is true: the view counts the turn's time from when it began, shows the text at once and raises no notification.

## A window that lost its connection

For example, the app's link started a new session after the computer slept. The window joins its chat again by the host's id (`OpenedInfo.chat`, the open's `chat`) and the number of the last event it saw (`seq`, the open's `since`).

1. The host keeps each chat's events numbered (`LOG_LIMITS`: 8 MiB or 50 000 events) and sends the ones missed, then a snapshot (`back: 'replay'`), so the view goes on as if it had never left.
2. The missed events reach the view in one go (`ChatController.catchingUp`), and their text shows at once, not paced like a live stream.
3. What the window wrote meanwhile waits and goes out once it is back.

| What happened meanwhile | What the window shows |
|---|---|
| It was away longer than the log reaches | A notice (`back: 'gap'`): Ctrl+O shows the whole transcript |
| The chat ended | The chat ends in the window with that reason |

`RemoteChat` tries again (0.5 s up to every 30 s) until it is back, the chat is gone or the view left. A window on the service's own machine gives up after a minute.

## After a reload of modules

`mod reload`, an install, an update or a new start of the whole service takes sessions down with their module. The chats stay (`src/host/comeback.ts`):

| What was loaded again | What happens |
|---|---|
| The module of the chat's model | The windows stay where they are; the session opens again under them |
| The chat module, or all of yena | The chats wait in `open-chats.json`; the next host opens them under the same ids, and the windows join as after a lost connection |

1. A chat without its session is `away`: what the window writes waits, and a stop holds for the turn that would go on.
2. The host of modules says that the reload is done (`yena.modules-reloaded`), and each session opens again (`bringBack`).
3. The assistant gets a note: what was loaded again, what did not load, and which questions were open and are gone.

Then the chat goes on by what it was doing:

- **A turn was running:** it goes on at once, with the note. A subchat too.
- **It was idle:** the note goes with the user's next message.
- **It was cut off five times in a row, each within 30 s of coming back:** it waits for the user.
- **Its module did not load:** it waits for the next reload, half an hour at most. The window shows the reason.
- **Its module was removed:** it ends.

After a new start of the service only chats left less than half an hour ago come back: those at work, shown in a window, last used, or with an answer nobody has seen.
