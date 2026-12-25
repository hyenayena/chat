# Text, streaming and colours

Markdown, code, the streaming tail, colours and the gallery. The rest of the UI is in [ui-display.md](ui-display.md). Back to the [README](../README.md).

## Markdown

| File | What it does |
|---|---|
| `src/ui/markdown-parse.ts` | A linear block parser and inline tokenizer |
| `src/ui/markdown.ts` | Rows already fitted to the width. Closed blocks are cached by source and layout, so the streaming tail re-renders only the block that changed |
| `src/ui/markdown-table.ts` | Tables |

**Blocks:** paragraphs keep their line breaks; headings; nested lists up to 6 levels with `•`/`◦`/`▪` markers, aligned numbers and task boxes; quotes with a rule per level; rules; fenced code with `~~~`, longer markers and fences indented in a list; GFM tables.

**Inline:**

| Element | Look |
|---|---|
| Headings | The `heading` tone (H1/H2) or bold |
| Inline code | The `code.inline` tint; backticks stay at colour depth `none` |
| Links | The label in the `link` tone, then a muted ` (url)`; only the label when it equals the url. No OSC 8 is ever written |
| Bold, italic, strikethrough | Attributes |

### Code blocks

core's `renderCodeFrame` draws `╭─ typescript ──── copy ─` over the full width, a `│ ` gutter, `│↪` on the rows of a wrapped line, a bottom border and no right edge. Lines wrap between tokens; a token is split only when it alone is wider than the row.

- **The language** goes through `fenceLanguage` (`src/ui/highlight.ts`: names, extensions and aliases such as `sh`, `shell`, `golang`, `c++`) to the same highlighter as the file cards. An unknown language or a block over its caps stays plain.
- **Copy:** in the chat (and the resumed history) the top border ends with an underlined `copy`. A click on that row copies the code as written (scrubbed, without the frame; needs a core with print actions). The gallery and plain forms never show it, and with the mouse preference off the click does nothing.
- **Length:** a printed block shows at most 120 rows (`CODE_BLOCK_ROWS`), then `╰─ ⋯ +N lines ─…`. Copy still copies all, and the Ctrl+O viewer shows all.

### Tables

Laid out to the chat width: a framed box with a bold header row, cells wrap (columns keep at least 3 cells). Too narrow means one `Header: value` record per row. At most 200 body rows, then `⋯ +N rows`. Pipes inside code spans do not split cells. Tables with more than 64 columns stay plain text.

### Limitations

- Tables inside lists or blockquotes are not recognised.
- `<br>` and setext headings are not interpreted.
- CJK or emoji at a column width of 1-2 cells may exceed it by one cell.
- An older core, which ignores a `render` that returns text and actions, keeps the layout of the printing width.

## Streaming

### Pace

`src/ui/stream-pace.ts` runs core's pace over `liveRaw`, so the tail shows a steady flow instead of the provider's bursts. `ChatView` shows `liveRaw.slice(0, shown)` and subscribes to the frame clock (`frameClock`) only while text is pending. The constants are `STREAM_PACE` in core.

- **The Markdown hold** keeps a line whole until its block marker and first word are in, keeps fence lines whole, shows a table line whole (its first row waits for the next line), and moves a cut out of an inline span or a backslash escape.
- **Everything shows at once** on any key or paste (Esc and Ctrl+O included), when the run ends or when the text stops growing. A non-streaming update renders at once.
- **Reduced motion** paces the text too: pacing is how text arrives, not a decoration.

### The tail

- Its height only grows within a turn, in steps of 4 rows, padded with blank rows. It resets when the live text is printed.
- Its window is 16 000 characters; the window's start moves in 4 000-character steps. A code fence opened before the window still frames the code in it.
- Every row is clamped to `columns - 1` cells.
- An open fence (`liveTail`, without the `copy` label) has its top border and no bottom border. Its finished lines are highlighted; the partial last line is plain until its newline.
- A table without its separator row stays a paragraph.

## Syntax highlighting

highlight.js is loaded lazily by `src/ui/highlight.ts`; it has no install script. Only `src/ui/` imports it (the background runner does not).

- **Loading:** `preloadHighlighter()` runs when the chat mounts and when the `diff`, `tools` and `markdown` gallery sections load. It imports `highlight.js/lib/core` and the 26 languages in `HIGHLIGHT_LANGUAGES` once, on its own instance. Until that resolves, or after a failed import (not logged yet), cards, Bash command rows and code blocks render without syntax colours.
- **The language of a file:** `languageFor(path, firstLine)`: an extension table, basenames (`Dockerfile`, `Makefile`, `.bashrc`, `.profile`, `.zshrc`), then a shebang on the first line. A code fence's tag goes through `fenceLanguage(tag)`.
- **Limits:** highlighting runs per contiguous block between folds. It is skipped for a block over 2000 lines, 64 KiB or a line over 1000 characters; at most 256 KiB is highlighted per card.
- **Colours** only at truecolor and 256.

## Colours

The chat takes its colours from core's kit theme (`src/ui/sgr.ts`) and writes no SGR codes. Each formatting call reads the table for the active depth once. Dark theme only.

| Tone | Used for |
|---|---|
| `surface` | Your message |
| `muted` | Thinking, `(interrupted)`, a file card's context, fold and metadata lines, refusals, durations, details, glyphs, the plan's item text, quote text |
| `ok` | The `✓` mark, the plan's `✓` |
| `error` | The turn summary's `✗`, the context from 85 % |
| `warn` | Warnings, the context from 60 % |
| `running` | The activity |
| `added`, `removed` | File card additions and removals, the summary's counts |
| `addedBg`, `removedBg`, `addedWord`, `removedWord` | Row tint and changed words, only at truecolor and 256 |
| `heading`, `link`, `code.inline` | Markdown headings, links, inline code |
| `accent` | List markers |
| `frame` | Frames and rules |
| `code.*` | Highlighted code: strings, numbers, keywords, comments, mapped from highlight.js scopes by `HLJS_SCOPE_TONE` |

**The depth** is core's `colorDepth()`, detected once per process: `NO_COLOR` (non-empty), the Colours setting off (Appearance tab, `colors` in `appearance.json`) or `YENA_COLOR` / `COLORTERM` / `TERM` decide it.

## Gallery

`ui gallery <section> [--width <n>] [--rows <n>] [--depth <depth>]` (core's command) shows the chat's pieces without a live chat. The plugin registers these sections when it loads (`src/index.ts`, `registerGallerySection`, first registration wins). One that does not register logs `gallery section skipped`, and the plugin still works.

| Section | Title | What it shows |
|---|---|---|
| `chat` | | User line, assistant Markdown, thinking, an Edit diff, a failed Bash call, notice, warning, error |
| `diff` | `File changes` | File cards: an Edit with a word diff and a fold, side by side from 160 columns; a new file; a long change capped |
| `tools` | `Tool calls` | A running row, Read, a fold of reads and searches, Glob, a Bash call with a tail box, a failed Bash with `exit 1` and 12 s, a multi-line Bash, an Edit with 2.1 s, an Edit error, a denied Bash, WebFetch, an Agent with activity, yena's `run_command` (one line and a batch), yena's `read_output` with a grep, an MCP tool, a failed TodoWrite and three `!` shell runs (clean, failed, stopped) |
| `status` | `Status bar and turn summary` | The bar at 40, 80 and 120 columns for idle, running, awaiting approval and high context; the summary row for ok, interrupted and error; `context meter easing`: ten frames 50 ms apart from the pure tween (48% to 72%, then a retarget to 90%), the tone switching only at the end |
| `plan` | `Plan widget` | The summary at 40, 80 and 120 columns, running and idle, in the tall tier; a note in the other tiers; the line mode; the expanded window (`--rows` sets the tier); the flash; all done; the transcript notes |
| `layout` | `Chat layout` | A mock frame (plan, agent boxes, tail, running tools, prompt rule, status bar) through the real `headerLayout` and `liveLayout` at `--width` and `--rows`; then plan expand, plan collapse and agent box added per 50 ms tick (header rows, live rows against `liveRowCap`) |
| `markdown` | `Assistant text` | Headings, nested and task lists, a quote, inline styles, a TypeScript and a bash block, a wrapped long line, a table, a capped block and the thinking row |
| `stream` | `Streaming pace` | A Markdown answer fed in three bursts; per frame the clock, the unshown backlog and the last row of the paced tail |
| `motion` | `Motion` | Each entering block and the press flash, frame by frame at 50 ms |
