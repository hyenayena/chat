# The chat in yena's service

`src/host/`. While yena's background service runs, the user's chats live there; a window opens or joins one and only drives it. More: `architecture/chat/host.md`. Back to the [README](../README.md).

- The `chat-host` service command starts the host. Windows talk to it over `/tmp/yena-serve-<uid>/chat.sock`.
- Closing the window (or the yena app) leaves the chat working.
- The pin talks to the current chat, the one used last.
- Without a service (or with an older one) the window opens the chat itself.
- `chat-host status` counts the chats and those waiting.

## Several chats at once

- A new chat opens beside the ones there, never in their place; at most `MAX_CHATS` (8).
- Past that, the oldest idle chat with no window and no waiting question ends. When each works or is shown, the new one is refused.
- A chat nobody wrote in and nobody shows ends when another opens.
- How many work at once is the provider's limit (4 for every model here).

## Which chat an open joins

`#find` in `src/host/server.ts`:

| Command | What it does |
|---|---|
| A resume of a session held here | Joins it, never a second copy. A fork is new |
| `chat` at the start of the app (fresh, attach) | Joins a chat with a question waiting first, then one at work, else opens a new one |
| `chat continue` | Resumes the chat the user wrote in last, of any provider (below), so it joins it when it is held here |

The host notes each chat a window's message went to in `recent-chats.json` (`src/recent-chats.ts`; a chat a window runs without the service is noted by the window). `lastWritten` in `src/last-chat.ts` picks from it: a subchat stands for its main chat; a module chat, a session that is gone and a provider that is not installed are passed over. With nothing noted, the chat open now is joined, else the newest session of all the providers opens. A module chat that is the current one is joined.

The chat menu (`chat resume`) lists the chats of every provider, each with its provider's name when there are several. The held chats come first: ⚠ a question waits for the user, ● at work. In the yena app the app shows `!` and `*` where its terminal has no such glyphs.

## Subchats

A chat's subchats live here too, see [subchats.md](subchats.md). They count as chats; a main chat with working subchats is not closed to make room.

## Questions with no window

Questions and permissions wait without a time limit while no window shows the chat. The next window that joins asks them (the snapshot carries them).

The `io` module calls the user meanwhile on every output they have. It gets the list from `waiting()` in `src/host/server.ts` over the host's event bus; the contract is `src/contract/waiting.ts`. A subchat's question is left out while the one who gave it the work answers it (`Sub.asksUp`); its permissions never are.

## A window that lost its connection

For example, the app's link started a new session after the computer slept. The window joins its chat again by the host's id (`OpenedInfo.chat`, the open's `chat`) and the number of the last event it saw (`seq`, the open's `since`).

1. The host keeps each chat's events numbered (`LOG_LIMITS`: 8 MiB or 50 000 events) and sends the ones missed, then a snapshot (`back: 'replay'`), so the view goes on as if it had never left.
2. The missed events reach the view in one go (`ChatController.catchingUp`), and their text shows at once, not paced like a live stream.
3. What the window wrote meanwhile waits and goes out once it is back.

| What happened meanwhile | What the window shows |
|---|---|
| It was away longer than the log reaches | A notice (`back: 'gap'`): Ctrl+O shows the whole transcript |
| The chat ended | The chat ends in the window with that reason |

`RemoteChat` tries again (0.5 s up to every 30 s) until it is back, the chat is gone or the view left.
