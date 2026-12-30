# Chats for other modules

Four ways to use the chat from a module, all exported from `src/public.ts`. Back to the [README](../README.md).

| You want | Use |
|---|---|
| An answer from a model, in the background | [`openSession`](#module-sessions) |
| To put a message into the user's open chat | [`postToChat`](#messages-to-the-open-chat) |
| To tell a chat about work it started | [`followUps`](#events-of-a-watch) |
| To open a chat with your own characters | [`openProfileChat`](#module-profiles) |
| To ask the user something, or show what waits for them | [`offerWaiting`, `offerOutput`](#what-waits-for-the-user) |

## Module sessions

`openSession(req)` and `collectAnswer(session, text, opts?)` (types in `src/contract/module-session.ts`) run a background conversation through a registered provider and read the final answer.

```ts
const session = await openSession({owner: 'clan', mode: 'plan'});
try {
	const {outcome, text} = await collectAnswer(session, 'Summarize the plan', {signal});
	if (outcome === 'ok') use(text);
} finally {
	await session.end();
}
```

The rules fail closed:

- **API key only.** The origin is always `module`. The session never attaches to a running runner, never waits for a lock and gets no console commands.
- **No way to allow.** `mode` is `default` or `plan`, and the handle has only `deny(id)` and cancel. An allow comes from the user's keypress in `createPermissionElement({session, request, host?, onDone?, armMs?})` (public-ui), which hides the "always" choice.
- **`prompts: 'deny'`** (default) denies every request at once. `'show'` keeps them for the element and cancels each after `promptTimeoutMs`.
- **One session per process.** It is refused while the user's chat is open or opening. The user's `chat` ends a running one, and its `collectAnswer` resolves `interrupted` with `The user opened a chat`.
- **Scrubbed text.** `collectAnswer` returns scrubbed text; use `session.scrub(text)` for anything shown from `subscribe`.

| Timeout | Default | Range |
|---|---|---|
| `promptTimeoutMs`, a shown request | 15 min | 1 s..1 h |
| `timeoutMs`, `collectAnswer` | 10 min | 1 s..1 h |
| `idleTimeoutMs`, an idle session ends | 15 min | 10 s..1 h |

`collectAnswer` also stops on an aborted signal; it then cancels pending requests and interrupts. `end()` is idempotent.

The event readers (`readChatEvent`, `readUiEvent`, `readPermissionRequest`, `readPermissionDecision`, `ContractError`) are exported too.

## Messages to the open chat

`postToChat({owner, text})` (`src/module-messages.ts`) puts a message from a module into the user's open chat. It resolves `'sent'`, or `'no-chat'` when none is open; it never opens one.

- `owner` is a module name (`[a-z][a-z0-9-]{0,31}`); `text` is non-empty and at most `MODULE_MESSAGE_MAX` (20000) characters.
- While the chat answers, the message is queued like the user's own.
- It goes through the same gate as `chat send`, with origin `module`. A refusal throws, and nothing is delivered:

| Refused by | Why |
|---|---|
| A profile chat | `A module chat takes messages only from the user` |
| A chat on a subscription | Only an API key chat accepts module messages |
| No chat module | `The chat module is not loaded` |

## Events of a watch

`followUps(ctx)` (`src/follow-ups.ts`) gives a module's service command the way back into the chat it was started from. The messages are of the type `event`: the view shows them as cards, and chat limits the turns they start ([subchats.md](subchats.md)).

- `{channel}`: `push({from, title, status, text})` is true when the event went in; false: keep it and try again on `onReady`. `onClosed` tells that the chat is gone, `scrub` is its redaction.
- `{refused}`: this chat takes none, with the reason.
- `undefined`: chats do not run in this process, or the caller is unattended. Use `postToChat`.

Call `bindToChat('<command> <subcommand>')` when the module loads, so that the line runs in the service with its chat known. `monitor` is the example.

## What waits for the user

`src/contract/waiting.ts`: two offers on the host's event bus, which the `io` module brings together. Without it nobody asks for them.

- `offerWaiting(events, list)` adds questions of your module to those of the chats; `answer` gets the user's decision.
- `offerOutput(events, output)` adds a place that shows them.
- `ioChanged(events)` after each change. All three keep their state on your side, so a reload of `io` loses nothing.

## Module profiles

A module opens a chat with its own characters through `openProfileChat(profile, ctx)` (`src/profiles.ts`).

### The profile

`ChatProfile` (`src/contract/profile.ts`) is plain data:

| Field | Meaning |
|---|---|
| `id`, `owner` | Who it belongs to |
| `banner`, optional | A text at the top |
| `appendSystemPrompt` | Appended to the system prompt |
| `mainTools` | What the main model may use |
| `agents`, up to 8 | `description`, `prompt`, `label`, `tone`, optional `tier` |
| `turnAgentCalls` | 1 to 8 |
| `keepAliveMs` | At most 30 minutes |
| `mainTier`, `loadInstructions: false`, `passWord` | The main model's tier; no user instructions; the word that means "no reply" |
| `mainText: 'direction'`, optional | The main model speaks only stage directions |
| `agentInput: 'turn'`, optional | Agents hear the user's words, the lines of the turn and what they missed, see [below](#what-an-agent-hears) |
| `noun`, optional | 2 to 16 lowercase letters, default `chat` |

- `checkProfile` validates it, applies the caps (`PROFILE_LIMITS`) and returns a deep-frozen copy. A bad field throws `Invalid chat profile: <field>`.
- **Tones** are the names of `PROFILE_TONES` (`teal`, `green`, `yellow`, `orange`, `blue`, `violet`), mapped onto existing theme tones.
- **`noun`:** while the profile is open the UI calls the conversation by that word in the title (`New clan`), the closing line, the console panel label, the mode and always-allow texts and the "is answering" console error (`nounOf`, `capNoun`). Command names stay `chat`.

### What an agent hears

With `agentInput: 'turn'` a provider builds an agent's input with `createTableLog` (`src/contract/table-log.ts`):

| Block | When |
|---|---|
| `Said at the table before` | What was said since the agent was last called: the user, the other agents, reports. One that starts anew (or whose call failed) gets its own lines too, marked `(you)` |
| `The user says`, or the report of a subchat | The message the round began with |
| `Said at the table since then` | The other agents' lines of this round |

- **Limits** (`TABLE_LIMITS`): 16 KiB in all; the oldest missed rows go first, and the block says how many.
- **No false speakers:** a line is one row, and each row of a report starts with `>`.
- **A chat opened again:** the host gives the provider what was said as `OpenRequest.table`, from the history and the saved lines. A window cannot send it.

### Who may open and write

- It opens only from the user's console, only on a provider that sets `profiles: true`, always as a new chat that attaches to nothing and is not kept running.
- While it is open, `chat send` and commands of the open chat from any origin but the user are refused (`A module chat takes messages only from the user`).
- Only the user can replace it. `chat start`, `chat new` or a resume from any other origin is refused (`A <noun> is open; only the user can replace it`).

### What the chat shows

**A persona's line.** The last text of a persona's `Agent`/`Task`/`SendMessage` call prints as one coloured line: `●` and the label in the persona's tone, Markdown body.

- It prints once the call's result or its background task ends. A background call still waiting at `turn-end` prints when its reply arrives.
- The tool card is hidden unless the call failed.
- A reply equal to the `passWord` (or starting with `<passWord>:`) prints nothing.
- The speaker's own name in front of the reply (`Skeptic: …`) is taken off.
- A turn that ends before the reply prints its `✓` row after that line.

**A stage direction,** with `mainText: 'direction'`. The main model's text prints muted and plain (at most 200 characters then `…`, 2 rows), only before a persona's call of the same turn. Text after the last persona call is dropped.

**Silence.** A `sent` that gets no line and no waiting call by `turn-end` prints `No one answered` (muted).

**While a call is pending** the live area shows a row `<Label>, <Label> typing…` above the input: labels in their tones, at most 3 names then `+N`.

- The profile's agents show no agent panel rows, no running tool rows and no background-task rows. The state is still reduced, so the viewer has it.
- A click on a name in the row opens that agent's raw run in the subagent viewer (Esc closes it; ←/→ do not switch to other agents). This click is the only way there: the panel selection keys (↓, Enter) and Ctrl+O never list it.
- An interrupt (Esc) drops the pending calls: no line is printed for them and the row goes away.

### Sessions of a profile

A module registers a source with `registerChatProfile({id, owner, build(args)})`. The profile's opaque `args` (at most 16 names) let it rebuild the profile later.

| Function | What it does |
|---|---|
| `profileSessions(id, limit)` | Lists a module's sessions |
| `resumeProfileChat(sessionId, ctx)` | Reopens one with the profile rebuilt and the saved lines put back after the user messages they followed |

| Kept in | What |
|---|---|
| `<YENA_DATA>/chat/profiles.json` | Which profile each session belongs to (1000 newest) |
| `<YENA_DATA>/chat/profile-lines/<session>.jsonl` | The finished persona lines, the directions and the silence notices, replayed in order (at most 500 records and 1 MiB each) |

### Work from a module chat

`profileTable(id, ctx)` gives a module's command the module chat the user has open: `args`, `lines()` and `start({title, task, project?})`, which gives the task to a [subchat](subchats.md).

- Only the user's own command gets it. The chat's assistant and its agents start nothing.
- The report comes back to the module chat like any subchat's: a card for the user, a turn for the main model.
- The module writes the task, so it can say in whose role the work is done (clan does).

### Where such sessions do not show

Such sessions are not in the `chat resume` picker or prefix match (a full id reopens them through their module), and `chat fork` and `chat rewind` refuse them.

## Activity in the console panel

The user's chat (`chat:user`) and each module session (`chat:module-<owner>`, label `chat · <owner>`) report through core's `reportActivity` on the host bus (`src/activity.ts`): `running` while they answer, `ok` after an idle turn, `gone` when they end. Only sessions this yena holds are shown.
