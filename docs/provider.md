# The contract and the provider API

For a module that brings a model to the chat. Back to the [README](../README.md).

## The contract (`src/contract/`)

Pure files: no `node:fs`, no React or Ink, no theme tables. `src/public.ts` re-exports all of them.

| File | What it holds |
|---|---|
| `events.ts` | `UiEvent`, `ChatEvent`, `ChatState`, `TurnOutcome`, `ToolPatch`, `AgentItem`, `TaskStatus`, `ContextInfo`, `AccountReason`, `RouteInfo`, `ChatController` |
| `permission.ts` | `ChatMode`, `PermissionRequest` (tool and question), `PermissionDecision`, `AuditEntry`, the preview shapes, the review limits and the deny/cancel messages |
| `plan.ts` | `PlanItem`, `parseTodos`, `planChanges` |
| `limits.ts` | `RateLimitInfo`, `Clock`, `formatReset`, `limitIndicator` |
| `tiers.ts` | The neutral scale: `TIERS`, `Tier`, `isTier`, `tierRank`, `maxTier` |
| `turn-stats.ts`, `diff.ts`, `truncate.ts`, `usage.ts` | Turn summaries, diff previews, text clamps and the usage meter |
| `tools.ts` | The canonical tool vocabulary (agent tools, the console MCP tool names) |
| `shell.ts` | `ShellCall`, `ShellSnapshot`, `ShellFeed` |
| `shell-context.ts` | The `!` runs: `ShellRun`, `ShellRunner`, `SHELL_LIMITS`, `formatShellContext`, `isShellContext` (`architecture/chat/contract.md`). `send` takes the formatted text as `context` |
| `device-context.ts` | Where a message came from outside yena's windows (the pin; spoken or typed), sent as `context`: `formatDeviceContext`. `isShellContext` knows it too |
| `carry.ts` | A chat in short for the next one (`chat new --carry`): what the small model is asked (`carryRequest`, `CARRY_SYSTEM`) and the text sent as `context` (`formatCarry`). `isShellContext` knows it too |
| `time-context.ts` | The `Current time:` line that `send` takes as `time`: `formatTimeContext`, `timeContextKey` and the strict `isTimeContext` |
| `images.ts` | The limits of pictures in a message |
| `module-session.ts`, `profile.ts` | Module sessions and chat profiles, see [module-api.md](module-api.md) |
| `provider.ts` | The provider API below |
| `validate.ts` | The event readers: `readChatEvent`, `readUiEvent`, `readPermissionRequest`, `readPermissionDecision`, `ContractError` |
| `scrub.ts` | `makeScrub(redact)`: core's `sanitizeBlock`, then the caller's redactor |
| `reveal.ts` | `makeReveal(redact)`: the same redaction with control and invisible characters shown as `⟦…⟧` tokens |

Next to the contract:

- `src/send-time.ts` (`sendWithTime`, exported from `public.ts`) attaches the time line to the first message of a chat and after a change of date, hour or zone.
- `src/files.ts` is not in `public.ts`, because it uses `node:fs/promises`: `listProjectFiles`, `matchFiles`, `mentionAt` for the `@` mentions. It is reached through the UI entry.

## Registering a provider

`src/contract/provider.ts` (pure, in `public.ts`) is what a provider implements; `src/registry.ts` is where it registers. The `chat` and `fix` commands and the open flow call the default provider.

`registerChatProvider(provider)` returns a function that removes only that registration, or `undefined` when the provider is refused (the caller logs it):

- the id must match `/^[a-z][a-z0-9-]{0,31}$/`;
- `label` is a non-empty string of at most 40 characters;
- `open`, `admit` and `ask` are functions;
- the first registration of an id wins.

`chatProviders()` lists `{id, label}` in registration order; `chatProvider(id)` returns the provider.

## `ChatProvider`

| Member | What it does |
|---|---|
| `admit(origin)` | Throws when a chat may not be opened now; runs before the open chat is replaced |
| `open(request, env)` | Returns an `OpenedChat`, or `undefined` when the user cancelled while it waited |
| `openingModel(request)`, optional | A model hint for the first frame |
| `ask(request, env)` | A single question |
| `sessions`, `history`, `prompts`, `detail`, `title`, `rename`, `lastSession`, `projectDir` | The session list and history |
| `summarize(id, {origin, signal})`, optional | The chat in short, by a small model without tools; `undefined` when there is nothing to tell. Without it `chat new --carry` takes the last messages |
| `running()`, `stop()` | Background chats |
| `commandHints()`, `describe()`, `validModel()` | What the UI shows |
| `legacyPrefs()`, `clearLegacyPrefs()`, optional | Old settings to hand over once |

### Origins

`Origin` is `user`, `assistant`, `report`, `event`, `unattended` or `module`. `isInteractive(origin)` is true for `user` and `assistant` only; a value it does not know counts as not interactive.

> A provider that may run without the user at the keyboard must refuse a subscription for such an origin (Anthropic's rules) and say why.

## `OpenedChat` and `ChatSession`

- `OpenedChat.close()` is followed by exactly one `await flush()`; the provider frees its locks at the end of `flush`.
- `OpenedChat.admitSend(origin)` throws when a message from that origin may not go into this chat.
- `report` and `event` (`isFollowUp`) are outcomes of work the user started from this same chat. A provider decides about them in `admitSend` apart from `module`; `admit` and `open` refuse them without an API key like any non-interactive origin. The limits on them are chat's ([subchats.md](subchats.md)).
- `workspaces: true` says the provider keeps `OpenRequest.workspace`: wrap the project module's reader with `narrowReader(reader, req.workspace)`. Subchats open only with such a provider.
- `closesReads: true` says it keeps `Workspace.read` too: of the projects and the hub only these folders are open to the chat's tools and commands, besides its checkout and the hub's `HUB_SHARED` (`reachOf` of `rules`). Without it no subchat opens either.
- `ChatSession` extends `ChatController`. Every extra member is optional: `commands`, `tasks`, `stopTask`, `mcpStatus`, `reconnectMcp`, `rewindFiles`, `setTitle`, `setKeep`, `usage`, `end`.
- `takesImages` says that a session takes pictures. Without it the view says so and sends nothing.
