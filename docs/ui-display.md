# What the chat draws

The views are provider-neutral (`src/ui/`). More, with the reasons: `architecture/chat/ui.md`. How text, Markdown and colours look is in [ui-text.md](ui-text.md). Back to the [README](../README.md).

**On this page:** [Layout](#layout) · [Starting](#starting) · [Scrollback](#scrollback) · [Tool rows](#tool-rows) · [Commands](#commands-in-the-chat) · [File cards](#file-cards) · [Live area](#live-area) · [Status bar](#status-bar) · [Prompts](#permission-prompts) · [Agent panel](#agent-panel) · [Plan](#plan-widget) · [Turn summary](#turn-summary) · [Viewer](#the-ctrlo-viewer) · [Live Bash](#live-bash-output) · [Limits](#usage-limits) · [Motion](#motion)

## Layout

From top to bottom:

1. **Title bar:** only the chat's name (`host.setTitle`).
2. **Header:** the [team panel](#team-panel) above the agent panel, and one row of the [plan](#plan) while its tab is not on the screen (`ChatHeader.tsx`). Ctrl+F folds the two panels to single rows and brings them back.
3. **Scrollback:** finished blocks, each printed once.
4. **Live area:** running tools, the activity, the input, one hint row.
5. **Status bar:** the last row.

No cost is shown.

**The chat's name** is `New chat`, then the first message (first line, at most 60 characters), then the title Claude Code generates (`ai-title`, or a `/rename` `custom-title`). The title is read from the session transcript `config/projects/<project>/<session>.jsonl` after each turn and again 3 s and 10 s later; a resumed chat reads it at once (`src/chat/title.ts` of claude).

Leaving prints `[chat closed · session <id8> · model <model>]`.

## Starting

The frame (header, banner, input and status bar) is drawn at once, while `provider.open` still runs. The status bar says `starting session…` with the spinner. The typed text and the queue carry over to the ready view. Details: `architecture/chat/commands.md` (Open flow).

### Banner

A new chat (not a resumed or reattached one) opens with a dim box at the top of the transcript (`src/ui/banner.ts`), at most 100 columns wide.

| Width | Logo, in the `running` tone |
|---|---|
| From 60 columns | A shadowed paw print beside the `YENA` wordmark |
| From 23 | The paw alone |
| From 8 | The plain word `YENA`; narrower, no box |

- **Next to it:** `yena <version> · model <model or default>`, a `dev <path>` row when yena runs from a working copy (`BuildInfo.root.mode` is `dev`), and the installed modules with versions. They go on the right when all of it fits there and is no taller than the logo, otherwise below. When narrow the head splits into two lines, and the module list moves under its `modules` label or is left out.
- **Versions** come from the host's `PluginHost.build`; without it the version reads `unknown` and there is no module list.
- **Width changes:** it is printed with `PrintOptions.render`, so core lays it out again. An older core keeps the box of the opening width.
- **Intro:** the paw steps down on the logo and a glint runs over it diagonally, about 1.6 s; any key skips it. It is static when Banner animation is Off (`bannerAnimation: false` in `prefs.json`), with `NO_COLOR`, on a non-TTY stdout, in a headless run, or when core's Motion is Reduced.

## Scrollback

One empty line before every block; a permission audit line stays attached to the block after it.

| Block | How it looks |
|---|---|
| Your message | A grey `> …` block |
| An answer | Starts with `●`; its lines hang two cells under it |
| A tool call | One row, see [Tool rows](#tool-rows) |
| A file change | A [file card](#file-cards) |
| Thinking | One muted row, `✻ thinking · 12s (ctrl+o)`. The engine measures the time from the thinking start to the first text or tool call (`durationMs` on the `thinking-text` event, optional); without it the row reads `✻ thinking (ctrl+o)` |
| A permission audit line | One row, cut in the middle so the end (a symlink's resolved target) stays |

yena wraps answers at the chat width. They are laid out again (`PrintOptions.render`) whenever the transcript width changes, e.g. on resize or when the console opens or closes. A resumed chat's earlier answers too.

## Tool rows

`src/ui/tool-card.ts` draws them over core's `statusRow`, `ruledRows`, `paintTokens` and `formatElapsed`. Families are in `src/ui/tool-kind.ts`; names, arguments, summaries and refusals in `src/ui/tool-args.ts`.

One row per call: `<mark> <Name> <args> · detail … duration`. The name is bold, arguments plain, the detail and the duration muted. The duration shows once it is 1 s or more (`1.2s`, `14s`, `2m 05s`, `1h 02m`).

| Mark | Meaning |
|---|---|
| `✓` in `ok` | Done |
| Muted `✗` | Failed. Never red: the assistant reads the error and works around it, nothing went wrong for the user |
| Muted `✗` with a word as the detail | Refused: denied, cancelled, dismissed. No result rows |

### Names

- Only the shell family (Bash, BashOutput, KillShell, KillBash, Monitor, yena's `run_command`) has a glyph after the mark, so a command reads apart from a tool name. The other families choose the fold title and the MCP wording.
- yena's console tools show as `Yena <args>`.
- Other MCP tools show as `server:tool`, with a family taken from the tool's name (search, fetch, read, edit and so on).

### Results

The chat keeps calls short, because Ctrl+O has everything (`formatToolBlock`, which is `formatToolCard`, and `formatAudit`).

| Call | What stands for the result |
|---|---|
| Read | `· 120 lines` |
| Glob | `· 3 files` |
| Grep | `· 3 files`, `· 12 lines` or `· no matches` |
| LS | `· N entries` |
| TodoWrite | `· 2/5 done` |
| AskUserQuestion | `· answered` |
| Others | Hanging rows under `  ⎿  `, at most 5 at the chat width (`TOOL_RESULT_ROWS`; wrapped rows count, not source lines). The last is `… +N lines (ctrl+o to expand)` when there is more |
| An error | One `  ⎿  <reason>` row in the normal text colour: the first non-empty line without the `<tool_use_error>` tags and a leading `Error:`, cut to one row (`failed` when empty) |

### Folding reads

Consecutive successful Read, Grep, Glob and LS calls become one row:

```
✓ Read 5 files, searched 2 patterns, matched 1 glob, listed 1 dir  <names>  <duration>
```

- The counts are distinct paths, patterns, globs and directories. The names are cut to fit. The duration spans the first start to the last end, only when every call has both times.
- A run of one prints as its own row. A failed or refused call ends the run and prints alone.
- The pending run waits in the transcript reducer (`state.fold`). It is printed before any other output, on turn end, on idle, at a permission prompt, and at 100 calls.
- The subagent view folds finished runs the same way.

### Running tools

A running tool blinks a muted `⏺` and shows the elapsed time from the start event. An approval wait is not counted: the start restarts when the decision is made. A running Agent row shows the agent's current activity as `→ …`. The pending fold row comes first. Calls from an older runner carry no times, so the row shows the seconds of its last progress event when above zero, else no duration.

## Commands in the chat

Bash and yena's `run_command`.

| | Header | Below it |
|---|---|---|
| With a `description` (the model's short summary) | `✓ $ <description>`, the description in bold | The command in the text tone (at most 3 rows, `COMMAND_ROWS`), then the muted output, on one rule |
| Without one | `✓ $ <command>  +N lines`, the first line highlighted as shell (plain until the highlighter is ready) | The output |
| Running | `⏺ $ <description>  · <command>` | |

- **`run_command`** looks the same, led by a muted `Y` instead of `$` (`YENA_MARK`) and without the `Yena` name.
- **On the right:** `exit N` only when it is non-zero, muted like the duration. It is read from a first result line `Exit code N`, which is then removed from the output. `in background` for `run_in_background` comes before the duration.
- **The output tail** is a muted box (`  │ ` rows, at most 5), the tail kept, with `… +N earlier lines (ctrl+o to expand)` first when cut. No box for empty output. An error without an exit code gets the reason row, then the box.

### Grouping commands

Finished commands wait in a fold of their own (`foldClass` in `src/ui/tool-kind.ts`), shown in the live area one row each (the newest kept, `+N earlier` on top).

- **They fold only when the model answers in text after them.** Any other output, the turn ending or a prompt prints the commands one by one instead.
- **One command** stays its own card. More print as one muted row (`commandGroupTitle`):

  ```
  [✓✓✗✓] Ran 10 Bash commands and 2 Yena commands
  ```

  The box has one mark per command in order (`commandBox`); past a quarter of the row it ends in `…`. A failed command stays in its run as `✗`, unlike a failed read, which prints alone. A kind with none is left out; a multi-line yena call counts each line.
- **A click** on the group's first row opens it into its calls' own cards (`formatToolGroupOpen`, core's `PrintAction` `press`); a second click closes it. The next message you send closes every open group (`refreshPrints`, core's `MountControl.refresh`).

## File cards

Edit, MultiEdit, NotebookEdit and Write (`src/ui/file-card.ts` over core's `renderDiffCard`).

**Header:** `✓ Edit <dir/>name  +N −M`, or `new file` for a created file, with the duration on the right from 1 s. A path too long keeps the name and cuts the directory with `…`.

**Body:**

- Old and new line numbers in two gutters (one below 60 columns).
- Removed lines red with `-`, added green with `+`, both tinted across the row with the changed words emphasised and syntax colours on top.
- Unchanged runs of more than seven lines fold to `⋯ N unchanged lines`, three lines kept on each side.
- From 160 columns the card is side by side (a short side left blank); narrower it is unified.

**Length:**

| Card | What it shows |
|---|---|
| Over 40 rows | Its first 31 and last 8, with `… +N lines (ctrl+o to expand)` between (`FILE_CARD_ROWS`, `FILE_CARD_TAIL`) |
| A new file (a Write that creates it, a new notebook cell) | Its first 10 lines (`WRITE_HEAD_LINES`), highlighted without tint, then the same row |

**Where the diff comes from:** the SDK's `tool_use_result.structuredPatch` (`toolPatch` in claude's `chat/normalize.ts`), capped at 200 hunks, 2000 lines, 20 000 chars per line and 256 KiB. It travels in the `tool-result` event, the runner frame and the transcript's tool `patch`. Without a patch (history replay, an oversized or unreadable one) Edit falls back to a diff of `old_string`/`new_string` without line numbers.

## Live area

Top to bottom:

1. the streaming tail, only on a core without `ViewHost.setTail`. Otherwise it is the live end of the scrollback and scrolls with it (`view-tail.ts`);
2. running tools;
3. queued messages;
4. menus;
5. the activity row while the model works: `⣾ Sniffing… 1m 12s`, `awaiting approval`, `Interrupting…`. None while idle or while the session starts;
6. the input under one rule;
7. one hint row: the Esc hint, a mode confirmation, a notice or `-- NORMAL --`.

**Blank rows.** One goes above the live text and tools when the last print wants a gap, so a sent message has a blank row on each side. One goes above the activity row when the budget has room. When the model is not working, that row stays alone, so the answer never touches the input rule; it goes first when rows are short.

**The row budget** (`src/ui/chat-layout.ts`, core's `allocateRows`):

- The live area is kept shorter than the terminal: rows-3, or rows-1 under 12 rows. The header plus the fixed live rows take at most half of the rows.
- When rows run out, the streaming tail goes first, then the queued messages, the extra rows and the running tools, and the rule last. Several tools then show as `N tools running`.
- Below 12 rows only the status bar, the input, the hint row and the menus stay.
- The prompt and the status bar share the budget; the permission prompt's tier is picked from it (`PROMPT_ROWS` in `src/ui/prompt-state.ts`).
- Inside a turn the input does not move except at block boundaries and prompts (the table in `architecture/chat/ui.md`).

## Status bar

`src/ui/ChatStatusBar.tsx` over the pure `src/ui/status-bar.ts` and core's `segmentBar`. One row, the last of the chat in every view (chat, prompt, Ctrl+O viewer, agent view), in this order:

| Segment | What it shows |
|---|---|
| Activity | Only in the prompt and viewer views; in the chat view it is the row above the input |
| Permission mode | A badge: `⏵⏵ edits` violet, `⏸ plan` accent, `⏵⏵ auto` in the `running` tone; none in default mode |
| Model | `opus-4-5 (task light · chat strong)`, or `(strong, pinned)` when a tier is pinned. The `claude-` prefix and the date suffix are dropped, `[1m]` stays |
| Context | `ctx 72%`: the tokens used over the auto-compact point. Shown only from 60 % (warn), error from 85 %; nothing without a limit |
| Account | Only when pinned: `*work`, or `work -> *b` when the pin differs; and the usage limit in warn |
| Agents | `2 agents · 1 in background`, `✦ 2` when narrow; hidden when there are none. While the agent panel shows them, only `1 in background` remains, if any |
| Project | `yena` |

**When it is narrow,** every segment takes its shorter form before any is dropped. Then segments drop from the right: project, agents, account, context, model. The activity and the mode badge are never dropped, and the row is cut to the width less one.

**The context** comes from the engine's `context` events: after each main message, and after each turn and compaction from the SDK's `getContextUsage` (3 s bound; a failure is logged at debug and ignored).

### The activity phrase

`⣾ Sniffing… (1m 12s · ↓ 1.2k tokens)`, the parenthesis muted. It drops its parts from the right when narrow; live counters tick in whole seconds (`formatLiveElapsed` in `src/ui/tool-kind.ts`).

- **The verb** is a hyena verb picked at random from `WORKING_VERBS` in `src/ui/present.ts`, one for the whole turn.
- **Tokens** show while Claude Code reports an estimate (thinking, or a tool call's input as it streams); none while answer text streams.
- **Other phrases:** `Writing Edit…` while a tool call's input streams, `Compacting…`, `Retrying …`, `Interrupting…` (warn); `awaiting approval` (warn) and `idle` (muted) without a spinner.
- **After 60 s without any event:** `no response 1m 5s` in warn.
- **Colour:** the spinner and the phrase are in the `running` tone. How the phrase shimmers is under [Motion](#motion).

## Permission prompts

- **A file change with a preview** (Edit, MultiEdit, NotebookEdit, Write) is shown as a file card at the prompt width (columns − 4), without the header row. A long one is cut, then `… [preview truncated]` (`previewCardRows` in `src/ui/file-card.ts`, `previewRows` in `src/ui/prompt-state.ts`).
- **A read** (`Read` or `Grep`, `toolName` in the contract; a rules file asks about the path) shows `Path:` (and `Pattern:` for Grep, dim) and the warning that the file's content goes into the conversation and to the model provider. There is no "always" choice for it.
- **The "always" choice:** a request's `always` may carry a `pattern` (`npm test *`), what the provider will remember. The prompt then names it (`Always allow npm test *`) instead of showing the whole command.

## Agent panel

A fixed region under the title bar (`ViewHost.setHeader`; on an older core it is drawn inside the live area, in the prompt and viewer views too). Every `Agent` call gets one row: `⣾ <name> · <latest>`.

- **The name** is the agent's type, in bold. **The latest step** is a muted one-liner: the last tool call like `Read foo.ts`, else its last text line, else its prompt's description.
- **Nested agents** (when Claude Code gives subagents the Agent tool) are indented two cells under their caller.
- **A finished row** turns grey with its outcome: `✓ <name> · done`, `✗ <name> · failed`, `■ <name> · stopped` (`usage limit` when the limit stopped it).
- **Rows** come from `headerLayout` (`maxRows`: the header's share of the screen, the plan first; hidden below 12 rows). With too many agents the rest scroll (wheel over the panel, `↑ N more` / `↓ N more`).

- **Folding:** from two agents on, `▾` at the end of the first row (or Ctrl+F) folds the list to one row, `⏺ 3 agents · 2 working · ▸`; a click on it unfolds the list. New agents do not unfold it.

### Opening an agent

Select with ↓ on an empty input: arrows move, Enter opens, any other key returns to the input, Esc too. Or click a row (it flashes for 100 ms).

An open row shows the whole subagent chat read-only, as the main chat looks: the prompt, text, thinking, tool calls with short results and diffs, the final report. The input is disabled meanwhile.

| Key | What it does |
|---|---|
| ←/→ | Switch between rows |
| ↑↓ j k, PgUp/PgDn, space b f, g G, the wheel | Scroll |
| Esc, or another click on the row | Close |

While a subagent view is open, or a permission prompt, search or mode switch is active, pastes and header clicks are ignored.

### How long a row stays

- A row stays until the end of the main turn in which it finished, and the next message clears it. A background agent stays while it runs and, once finished, until the end of the next turn.
- **It finishes** on its agent's `SubagentHandback` call (its message is the report), or on its task's `completed`, `failed` or `stopped` notification. So a background agent ends without its spawning call's result.
- **It reopens** on a `SendMessage` to a known agent (its name, its task id, or the call's `to`): it runs again, a `Resumed` notice follows the earlier entries, and it finishes again on its next hand-back. Messages of a resumed agent under a new id are matched by its task id, which stays the same.
- **Safety net:** while the main turn is idle, a row still running after 10 s with no running task in the session's task list is removed when it is a placeholder (made from messages whose spawning call the panel did not see), or finished as STOPPED otherwise. A reopened row that got no new message returns to its earlier status, and a stopped row that gets a new message runs again.
- **After a reattach** to a background runner the panel shows the running agents (seeded from the task list) without their earlier history.

**Caps:** 32 agents (the oldest finished is dropped), depth 4, 300 entries and 512 KiB per agent (tool inputs count; an input over 64 KiB is cut on arrival; the oldest entries are dropped and the view says so). A message carries at most 64 items.

## Team panel

`src/ui/team-panel.ts` (rows), `TeamPanel.tsx`, `chat-view/team-keys.ts`; the data is `TeamTree` (`src/contract/team-tree.ts`), sent by the host in `team` frames (`src/host/team-frames.ts`).

Who works for this chat, on every level: the role, the provider and the model, what it does now, how many agents it called, the time and the tokens. It shows by itself above the conversation, in at most half of the rows, and goes when all work is accepted.

- **What does not work is folded** into one row for each leader (`▸ 2 branches do not work: 1 done, 1 queued`). Who asks is always in sight, also in a folded branch. In a low window who asks comes first, then who works.
- **Agents:** `✦ 2 12k`, how many it called and, from 96 columns, what they took; the tokens at the end of the row include that.
- **Who waits long** for an answer or for its turn says how long, from 5 minutes on: `asks for 12m: …`.
- **A plan** the chat of an agent keeps shows as `3/5` with its step at work in place of the title; the selected row shows how many steps are done, the one at work and the next.
- **Folding:** a click on the title `▾ Team`, or Ctrl+F, folds the tree to one row; the same unfolds it.
- **When nobody works**, and in the window of a subchat, the tree is one row.
- **Keys:** ↓ on an empty input selects a row, which shows what the work was given. ↑↓ move, ← → fold and unfold, Enter opens the chat (in a subchat's window the first row goes back to the main chat), `x` accepts work that ended, Esc goes back to the input. A click selects, a second one opens.
- After a restart the work not yet accepted is there again.

## Plan

The steps the model works by, with boxes, in a [tab over the console](../../core/docs/screen.md#tabs-over-the-console). `src/ui/plan-tab.ts` (the tab), `plan-widget.ts` (rows), `PlanWidget.tsx` (the row over the conversation).

### Where the plan comes from

| Model | Its plan |
|---|---|
| Claude | Its own tools, see below (`PlanTracker`, claude's `src/chat/plan.ts`) |
| Grok | The `plan` update of ACP |
| Gemini | yena's tool `update_plan`, because its CLI tells none (connector's `src/plan.ts`) |

All are asked to keep one for work of 3 steps or more (`PLAN_RULE` in the connector). Of Claude, only the main agent's own successful tool results count; subagent calls are ignored.

| Tool | Effect |
|---|---|
| TodoWrite | Replaces the list |
| TaskCreate | Appends the item with the id from `Task #<id> created successfully` |
| TaskUpdate | Patches by id when its result starts with `Updated task` (the bundled CLI's result text) |
| TaskList | Rebuilds the list from its lines (`[blocked by …]` stripped); `No tasks found` empties it |
| TaskGet, failed calls | Nothing |

Caps: 50 items, 200 code points of text per item, ids of 32 characters. The engine emits one `plan` UI event per change, and the runner snapshot carries the optional `plan`, so a reattached chat shows its widget at once.

### What it shows

**The tab** `Plan 2/5` is there while the open chat has a plan:

```
✔ Read the parser              1m
◼ Write the tests              4m
  Edit tests/parse.test.ts
◻ Update the docs
```

- **The step at work** blinks while the turn runs; under it is what is done for it now, when there are 4 rows or more.
- **The time** of a step counts only while a turn runs. The host keeps it (`timePlan` in `src/contract/plan.ts`), so it is the same in every window and after coming back.
- **Too many steps:** first those that are done go into one row (`✔ 9 done`), then the far ones (`▸ 11 more`). The step at work always stays.

**The row over the conversation** stands in while the tabs are not on the screen (the panel is closed, or the window narrow): `Plan 2/5 · ◼ Write the tests · next: Update the docs`. A click on it opens the console. A completed step flashes there for 3 s. It is hidden below 12 rows or 30 columns.

**Neither is shown** with no plan, once every step is done, when the plan is stale (a turn ended without touching it while it still had open steps), and after a reset.

### In the conversation

Nothing while the plan moves; one line when it is done: `✓ Plan done · 5/5 · 11m`.

## Turn summary

`src/ui/turn-summary.ts` over `turn-end.summary`, built by the engine with chat's `TurnStats`. One row after the turn's last block:

```
✓ 2m 14s · 3 files +42 −7
```

- **When:** the outcome is not ok, the turn used a tool, or it took 30 s or more.
- **The mark** is `✓` in ok, `✗` in error. An interruption reads `✗ interrupted …` in warn and replaces the `Interrupted.` notice; the other failures keep their message row and get the `✗` row after it.
- **The duration** is the engine's clock from the turn's start to its end.
- **The files** and their `+`/`−` are the ones the file cards show (Edit, MultiEdit, Write and NotebookEdit, subagents included; failed calls are not counted). At most 200 files are sent; `filesTotal` counts all. When the row does not fit it drops the file counts.
- The summary also carries tool counts (each call once, subagent calls included) and output tokens, which the row does not show.

The chat view keeps only the last summary, so after a reattach it is missing until the next turn. An older runner sends none and the row is not shown.

## The Ctrl+O viewer

The whole transcript of the chat, read from the session file and wrapped once per width (`viewerRowsOf`), so scrolling stays smooth on long chats.

- **It shows** prompts, answers rendered as Markdown with code blocks in full, thinking, and every tool call with its input and up to 400 lines of its result. A file change is its whole file card, without the row cap.
- **At the end:** a `Plan` section, then `Changed in the last turn` when the last turn changed files: one row per file (`✎ path  +12 −3`, the path relative to the project and cut in the middle), `… +N more` past 200.
- **Keys:** ↑↓ or j k scroll, space/b by a page, g/G to the ends; Esc, q or Ctrl+O close.
- **Easing:** moves ease (core's `createScrollEase`), a wheel burst accelerates, and any other key finishes the ease.

## Live Bash output

While a foreground Bash call runs for 500 ms or more and the chat has focus, the console panel opens without taking focus. It shows `$ <command> · Ns` and the tail of the output as it is written (polled every 200 ms). It closes when the call ends; core's 3 s grace then applies.

- **One attempt** per Bash call, and only when the chat has focus and the panel is free.
- **How it finds the output:** the SDK sends no start or progress events for a foreground Bash call. So the chat watches Claude Code's own output file (`<tmp>/claude-<uid>/<project>/<session>/tasks/<task>.output`, an undocumented layout) and binds it to a call only when exactly one candidate matches.
- **What it keeps:** lines are scrubbed like all other text; at most 200 lines / 32 KiB, lines cut at 1024 characters, the last line shown once its newline arrives.
- **Not shown:** parallel Bash calls (ambiguous), background Bash, more than 4 simultaneous calls, subagent Bash.

**The temp folder.** For this, chats start Claude Code with `CLAUDE_CODE_TMPDIR=/tmp/yena-claude-<uid>`: created 0700, it must be owned by you and closed to others, else live output is off and `shell tmp unavailable` is logged. Claude Code's other temp files, such as background task output, move there too; `ask` and `bin/claude` are unchanged. The same env sets:

- `npm_config_cache` to `npm-cache` in the CLI's tmp dir: the sandbox does not let npm write `/root/.npm/_cacache`, and npm then fails with a bare `ENOENT`;
- `NODE_USE_ENV_PROXY=1`, so `node` `fetch` in Bash goes through the sandbox's proxy.

## Usage limits

- **A `rate-limit` event** prints one warning line per window: rejected, or `allowed_warning` from 90%; keyed by kind, type and `resetsAt`.
- **A rejected limit** arms one unref'd timer that prints `Usage limit reset; you can continue.` when `resetsAt` passes (a later event cancels it). Nothing is resumed or retried.
- **A failed task or subagent** whose error text is a rate-limit refusal (`usageLimitLabel`) shows the badge `USAGE LIMIT` and `stopped: usage limit, resets …` in the agent view. A background task row prints the same label.

## Motion

Everything here is off under `NO_COLOR` and reduced motion; the static print is never animated.

| What | How it moves |
|---|---|
| The status bar's context percentage | Eases to a new value over about 300 ms; the tone changes when it settles (core's `useTween`) |
| A panel folding, an agent row coming or going | Four 50 ms ticks, the content laid out at its final size (core's `createEasedSize`). A key, a paste or a left press finishes the ease at once; a click during it only finishes it |
| New live blocks: a running tool row, an agent row, the plan row, the permission card | Enter over two 50 ms ticks in a muted tone (core's `fadeStyled`) |
| A finished fold's ✓ | Highlighted for three ticks (core's `highlightTone`) |
| A clicked agent or plan row | Flashes for 100 ms |
| The model's activity | Spins a `star` (core's `SPINNER_STYLES`), painted apart from the phrase |
| Running tools, `!` runs, agent rows, the plan's active step | `blink` a `⏺` in the muted tone (core's checklist `spinnerTone`, `OutputTail` `mark`) |

**The activity phrase** follows the setting Phrase animation (`phraseMotion` in prefs, `src/ui/phrase-motion.ts`):

| Value | Look |
|---|---|
| `glint` (default) | A soft light that slides and pauses |
| `pingpong`, `breathe`, `wave` | Variants of the light |
| `sweep` | A pale gold spot |
| `band` | A bold band |
| `off` | Still |

Truecolor draws the light by mixing the `running` tone towards white, gold or black. Fewer colours keep bold for the brightest and dim for the darkest.
