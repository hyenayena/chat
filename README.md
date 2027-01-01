# chat

The chat of yena, for any model. It holds the chat contract (the events an engine emits, the controller a UI drives, the permission requests a provider raises), the `chat` commands and the chat UI. Provider modules such as `claude`, `gemini` and `grok` open the sessions.

| | |
|---|---|
| Category | `io` |
| Commands | `chat`, `fix`, and the service commands `subchat` and `chat-host` |
| Settings | the `Chat` tab |
| Depends on | `core`, optional `project` (its isolated projects' files for `@`, worktrees of subchats); npm: highlight.js 11.12.0 (exact pin, zero dependencies) |
| Credentials | none |
| Data | `<YENA_DATA>/chat`, see [Data](#data) |
| Not exported | `reload-resume.json`, `subchats.json`, `open-chats.json` |
| For other modules | `src/public.ts` (pure), `src/public-ui.ts` (React and Ink) |

**More detail**

| Read | When you need |
|---|---|
| [docs/provider.md](docs/provider.md) | To write or change a chat provider: the contract, the provider API |
| [docs/module-api.md](docs/module-api.md) | To talk with a model, or into the user's chat, from another module: sessions, messages, profiles |
| [docs/host.md](docs/host.md) | How chats live in yena's service and windows join them |
| [docs/subchats.md](docs/subchats.md) | Subchats, message types, what yena may send into a chat by itself |
| [docs/ui-input.md](docs/ui-input.md) | Keys, slash and shell lines, pictures, editing, vim, mouse |
| [docs/ui-display.md](docs/ui-display.md) | What the chat draws: layout, tool rows, file cards, status bar, prompts, agent panel, plan |
| [docs/ui-text.md](docs/ui-text.md) | Markdown, streaming, syntax highlighting, colours, the gallery |

The architecture notes are in the md hub, `/data/md/architecture/chat/`.

## Commands

`chat [subcommand] [args…]` starts with yena (autostart). Without a subcommand it opens a new chat, or attaches to a background chat when one runs.

| Subcommand | Assistant |
|---|---|
| `new [--carry] [--provider <id>] [model]`, `continue`, `ask [--new] <text…>`, `resume [session]`, `rewind`, `fork`, `copy [n]` | deny |
| `start [--provider <id>] <message…>` (20 000 characters at most), `send <message…>`, `rename <name…>`, `export [file]`, `stop [session]` | confirm |
| `tasks`, `mcp [subcommand]` (`mcp reconnect <server>` inherits), `session`, `sessions` | safe |
| `chat` itself, and any command of the open chat, see below | deny |

- **Commands of the open chat:** `chat compact` sends `/compact` to the chat. The names come from the chat's `commands`, else from the default provider's `commandHints()`. The own names above win.
- **`chat new --carry`** begins the new chat with a short summary of the one before, written by a small model of its provider. The new chat may be of another provider. The user sees the summary; the model gets it unseen with the first message. When no summary can be written, the last messages go along instead (`src/carry.ts`, `src/contract/carry.ts`).
- **`fix`** (deny) starts a chat like `chat start` with the dev-start failure record as the message.
- **After `mod reload`, a module update or a new start of the service**, the chats open there go on: the same window, the same session, and the assistant is told what was loaded again. More: [docs/host.md](docs/host.md#after-a-reload-of-modules).
- **After a `reload`** typed in the chat or run by its assistant, the next bare `chat` reopens the same session (a profile chat included) once. If it cannot, it opens a new chat with a notice.
- **Providers** are registered by other modules (`registerChatProvider`). The default one is the one saved in the settings, else the one a chat was last opened with, else the only one installed. No provider is preferred by its name or its place in a list: with several and none chosen the command says so and lists them. With none, every command that needs one fails with `No chat provider is installed`.

### Who is asking: the origin

Every open, ask and send passes an origin (`src/origin.ts`).

| Run context | Origin |
|---|---|
| No `ctx.signal` | `user` |
| `ctx.caller === 'yena'` | `assistant` |
| Anything else, a missing caller included | `unattended` |

- A provider treats everything that is not `user` or `assistant` as key-only.
- Two more origins only send, never open: `report` and `event`, see [docs/subchats.md](docs/subchats.md).
- `chat send` into the open chat from a non-interactive origin calls `OpenedChat.admitSend(origin)`. When the provider has none, it is refused with `The open chat does not take messages from unattended runs`. The same check guards a command of the open chat.

### Opening a chat

`src/hub.ts`, `src/open-flow.ts`. Replacing a chat:

1. runs `provider.admit(origin)`; a refusal leaves the open chat untouched;
2. ends an idle background chat, unless attaching;
3. closes the previous chat;
4. opens the new one.

This module does the view half: files, the `ChatView`, history replay, banner, shell panel, the closing line. The provider opens the session. `chat` closes then flushes an opened chat exactly once.

## Settings

The `Chat` tab: Permission mode (the options follow the default provider's modes), Input mode, Keep working after exit, Banner animation, Phrase animation and Default provider.

They are saved in `prefs.json`: `{v: 1, permissionMode?, inputMode?, keepRunning?, bannerAnimation?, phraseMotion?, provider?}`, written atomically; an invalid file is ignored.

When the file is missing and a provider is registered, the first non-empty `legacyPrefs()` is written once and then `clearLegacyPrefs()` runs on each provider. A failed write clears nothing and logs `prefs hand-over failed`.

## For other modules

1. Declare `chat` in your `yena.json` dependencies with a range: `{"source": "chat", "version": "^0.7.0"}`.
2. Import `src/public.ts` through your own `src/deps/chat.ts`.
3. Import `src/public-ui.ts` only through a lazily loaded adapter, so `ping`, `ask` and the background runner never load React or Ink. (chat's own open flow is the one that loads it; claude loads no UI.)

Fields in the contract are optional: a provider that lacks a feature does not emit it. Never rename a field: the claude module's runner protocol (version 1) carries these shapes on the wire.

**`src/public.ts`** is the contract, pure, the persona-line tracker's `newTracker`, `trackEvent`, `dropCalls` and `pendingPersonas` included.

**`src/public-ui.ts`** is the UI:

- **Elements:** `createChatElement`, `createPermissionElement`, `createPickerElement`, `createShellElement`, `createWaitingElement`.
- **Printed blocks:** `formatBanner`, `formatFileCard`, `formatDirection`, `formatNotice`, `formatProfileLine`, `formatUserLine`, `assistantPrint`, `assistantRows`.
- **Banner:** `bannerAnimates`, `createBannerIntro`.
- **Files:** `listProjectFiles`.
- **Types:** `ChatUiHelpers`, `ChatViewProps`, `ListPickerProps`, `PermissionElementProps`, `WaitingViewProps`, `Scrub`, `BannerIntro`.

## Data

Under `<YENA_DATA>/chat`:

| Path | What it holds |
|---|---|
| `prefs.json` | The settings above |
| `exports/<YYYY-MM-DD-HH-MM>-<session8>.md` | What `chat export` wrote. It may also write a file inside the provider's project directory; the path must stay inside one of the two, and an existing file is never overwritten |
| `profiles.json`, `profile-lines/` | Sessions of module chats, see [docs/module-api.md](docs/module-api.md#sessions-of-a-profile) |
| `reload-resume.json` | Which chat to reopen after a `reload` |
| `open-chats.json` | The chats open in the service, for the one that starts next |

## Logging

Through the injected `host.log` (`src/log.ts` is a noop logger when the host gives none).

| Record | Level | Fields |
|---|---|---|
| `plugin loaded` | debug | |
| `gallery section skipped` | warn | `{section?, err?}`: a gallery section did not register |
| `shell run` | info | `{exitCode?, ms, outputChars, truncated, aborted, timedOut, errClass?}`, one per `!` run (`src/shell-run.ts`): counts and outcome only, never the command or its output |

Per-turn frame metrics: `ChatView` opens a turn in core's frame collector and ends it at `turn-end` with the outcome. core writes the debug `frames` record in scope `core` (see its docs); chat logs nothing for it.

## Development

From `modules/chat`: `npm install && npm run typecheck && npm test` (runs the `.ts` and `.tsx` tests under `tests/`). `tsc` and `tsx` come from the host's `node_modules`, so this works inside the host tree.

- Every `.tsx` file must start with `import React from 'react'` (yena runs tsx from `/app`).
- `tests/index.test.ts` covers the plugin, `tests/kit-boundary.test.ts` that `src/index.ts` and `src/public.ts` never reach react, ink or `kit/ui`, and `tests/public-ui.test.ts` the UI entry's names.
- `bin/install` runs `npm install --prefix <module>` when `npm ls --omit=dev --depth=0` finds highlight.js missing or at another version. A failed install prints `Failed to install module dependencies` and the chat runs without syntax colours; nothing else fails.
