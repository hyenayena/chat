# Typing in the chat

Keys, slash and shell lines, pictures, editing, vim and mouse. Back to the [README](../README.md).

## Keys at a glance

| Key | What it does |
|---|---|
| Enter | Sends. While an answer runs, it hands the message to that answer, see [Sending while an answer runs](#sending-while-an-answer-runs) |
| Alt+Enter, Shift+Enter | A new line |
| Esc | Interrupts a running answer; clears the draft; leaves the chat when the draft is empty, see [Esc](#esc-and-ctrlc) |
| Ctrl+C | Interrupts at once, or leaves the chat when idle |
| Shift+Tab | Cycles the permission mode: default, accept-edits, sandbox (Claude only: sandboxed commands run without asking), plan, auto |
| Tab | Completes when a `@` or `/` list is open; otherwise opens or closes the console |
| ↑/↓ | The messages sent before; the draft comes back after the newest. The yena app keeps the last 200 between its runs. On an empty input ↓ selects a row of the [team panel](ui-display.md#team-panel), then of the agent panel |
| Shift+↑/↓ | Scroll |
| Ctrl+O | The whole transcript, see [ui-display.md](ui-display.md#the-ctrlo-viewer) |
| Ctrl+V | A picture from the clipboard |
| Ctrl+P | Shows a subchat's question that waits, or puts the shown one aside |
| Ctrl+F | Folds the team panel and the agent panel to single rows, or brings them back |
| Ctrl+R | Searches the sent messages |
| Ctrl+G | Opens the draft in the external editor |
| `:q`, `:q!` as the whole message | Exits yena (through `host.quit()`; without a host it leaves the chat). Never sent |

### Next to core's console

With `control.host` present the chat reads keys only while focused and lays out in the width the host gives.

- It ignores core's host keys, via `host.isHostKey(input, key)`: Shift+←/→ move the focus, `§` or Ctrl+T toggle the console, Ctrl+N goes to the next tab over it.
- Tab opens or closes the console through `host.togglePanel()`.
- Plain → never leaves the draft. Esc never opens the console, and never leaves the chat (only Ctrl+C does): it clears the draft or interrupts, and does nothing while an interrupt is pending.

### Esc and Ctrl+C

- **In the first 10 s of a turn** Esc interrupts at once.
- **After that** the first Esc only shows `Press Esc again to interrupt`, and a second within 2 s interrupts. So a stray Esc (a split mouse report, for example) does not end a long turn (`escapeInterrupts` in `src/ui/chat-view/words.ts`).
- The next message continues the same conversation.

## The input

- It soft-wraps by words over up to 10 rows (half the free space at most), so all of a typed line stays visible. Widths go by grapheme; wide characters count as two. A longer text keeps the cursor's rows in view.
- A bracketed paste is inserted sanitized and never submitted.
- It is limited to 32000 characters (`Input truncated to 32000 characters`).
- In permission prompts and questions the header, the options and the key hint wrap instead of being cut, and the typed `Your answer:` / `Reason:` wraps under its label. The framed body gives up the rows they take.
- While a chat starts, Enter queues the text and sends it when the session is ready, see [Starting](ui-display.md#starting).

## Sending while an answer runs

Enter sends the message into the running turn, as Claude Code's own REPL does (`ChatSession.steer`: a user message with `priority: 'next'`), so the model reads it at the next step instead of after the turn.

1. It shows at once as a `> … · sending…` row above the queue.
2. It is printed in the transcript when the runner's `sent` comes back; a local chat prints at once.
3. When it arrives too late for the turn, Claude Code answers it in a turn of its own. A result with `queued_turn_count > 0` (`queuedTurns`) keeps the chat running until the last result.

A background chat sends a `steer` frame. The runner sends it as a new message when its turn has just ended, and answers `steer-failed` when it can do neither; that puts the text back into the queue (or the draft when nothing runs). The service answers the same for a chat whose provider takes nothing into a running answer (Grok, Gemini), so there the message waits in the queue.

**The queue** (`↳ queued: …`, at most 20) is the fallback: while the turn is being interrupted, when steering is refused, and for messages after a queued one, so they keep their order. It is sent as one message when the turn ends. It goes back into the draft if the turn was interrupted or failed with a limit or context error.

## Slash lines

They need `ViewHost.runLine`/`listCommands` (feature-detected in `src/ui/view-commands.ts`); on an older core every line goes to the model. `routeSlash` decides where a one-line `/<command> [args]` goes:

| The word is | What happens | Example |
|---|---|---|
| `/clear` | It starts a new chat (`chat new`); the old one stays in `/resume`. `clear` typed in the console clears the screen | `/clear` |
| A yena console command | It runs in the console, which opens beside the chat; the input stays in the chat and the chat prints a dim `/<line> → console` | `/project list`, `/settings`, `/chat` |
| One of the provider's own (`ChatSession.commands`) | It runs as that command between turns. While the model answers, the line stays in the input with a notice | `/compact`, `/context` |
| One of `chat`'s | It runs in the console as `chat <word>` | `/resume`, `/rewind` |
| None of these | It is sent to the model as written (`client_composed`, so Claude Code does not run it as a command; such a turn also skips Claude Code's per-turn attachments) | `/foo` |

`//text` sends `/text` to the model. Claude Code commands also run as `/claude <command>`, forwarded to the open chat as `/<command>`.

**The list.** Typing `/` lists the matching commands with their descriptions above the input (`slashHints` in `src/ui/slash.ts`): prefix matches first, at most 6.

- ↑/↓ choose and Tab takes the highlighted one. Enter takes it too, unless the typed name is complete or the line ends with a space (then Enter runs it). Esc hides the list.
- After a command and a space the list goes on with its subcommands (aliases count too), e.g. `/claude ` or `/project `. Nothing is hinted for arguments.
- The list is read at most once a second while typing.

## Shell lines

An input line that starts with `!` runs as a shell command in the project folder. Only an Enter typed in the view starts it; a leading space sends the line to the model instead.

- The output is printed as a block and goes to the model with the next message typed while idle (not with a `/` line, not with a steer).
- Esc or Ctrl+C stops a running one.
- Details: `architecture/chat/ui.md`.

## Pictures

**Adding one:**

- Ctrl+V takes the picture (or the copied picture file) from the clipboard. An empty bracketed paste also looks there.
- A picture file dropped into the terminal is taken by its path.

**The mark.** The input shows `[Image #1]`; the bytes go beside the text (`images` of `ChatController.send` and `steer`), for every mark a typed message has. So queued, steered and recalled messages keep their pictures, and deleting the mark takes the picture out.

**Reading.** `src/image-source.ts` reads them where the window runs: macOS `osascript`, Linux `wl-paste`/`xclip`, Windows PowerShell.

**Size.** A picture over 750 KB or 3000 pixels a side, or a HEIC/TIFF/BMP, becomes a JPEG of at most 2000 pixels (macOS `sips`, Linux ImageMagick; without a tool it says what to do). PNG, JPEG, GIF and WebP are told by their bytes. One message takes at most 8 pictures and 3 MiB of base64 (`src/contract/images.ts`).

## Files from the model

A provider keeps a picture the model made and emits a `file` event; the view prints where it is.

When the window runs on another computer (`saveFile` of `runChatView`, the yena app), the view fetches the bytes (`ChatController.file`, the host's `file` rpc, at most 2.8 MB) and saves them there. It never replaces another file, and prints the server's path when saving fails.

## Editing

| Key | What it does |
|---|---|
| Ctrl+A, Ctrl+E | Line start, line end |
| Ctrl+U, Ctrl+K | Kill to the start, to the end |
| Ctrl+W, Alt+Backspace | Kill the word back |
| Alt+D | Kill the word forward |
| Ctrl+Y | Put the last kill back |
| Alt+B/F, Ctrl/Alt+←/→ | Move by word |
| Ctrl+_, Ctrl+/ | Undo |

**Ctrl+R:** type to narrow, Ctrl+R again for older, Enter takes the match into the input, Esc cancels.

**`@`** lists the files of the isolated projects (by full path) and of yena's own folder; ↑↓ choose, Tab or Enter completes. It skips node_modules, vendor, .git, build output, git worktrees, .yena and secret-looking names. It is read on the first `@` and again every 15 s while used. Claude Code reads mentioned files, images included.

### Vim mode

The `Input mode` setting. Esc enters NORMAL (`-- NORMAL --` in the hint row under the input).

| In NORMAL | Keys |
|---|---|
| Back to INSERT | `i a I A o O s S C` and `:` |
| Move | `h l 0 ^ $ w e b` |
| Edit | `x X D dd dw de db d$ cc cw yy p u` |
| Walk the history | `j k` |
| Send | Enter |

Esc in NORMAL, or while an answer runs, does what Esc does in the chat.

## Mouse

It needs a core whose `ViewHost` provides `subscribeMouse` (feature-detected, `src/ui/view-mouse.ts`).

- **A left click in the input** moves the cursor, only while it is editable: not during permission or question prompts, the Ctrl+O viewer, Ctrl+R search, a pending mode switch or the Waiting row. In vim NORMAL it lands on a character.
- **The wheel** scrolls the Ctrl+O viewer and the open agent view in eased steps while they are open (a fast burst moves further). Otherwise core scrolls the transcript.
- Clicks account for the rows around the input (`topRules`, `belowInput` and `hintRows` in `src/ui/ChatView.tsx`). A click can land on the wrong row if a key that changes the input's line count has not been rendered yet.
