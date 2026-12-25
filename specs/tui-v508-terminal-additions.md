# Terminal UI additions from ledger v508: cleared drafts, history search, several skills, leader key, raw scrollback, footer pet and screen-reader mode

Ledger rows 1649 (CLI part), 1651 (CLI part), 1652 (CLI part), 1663 (CLI part), 1669, 1670 and
1671 (CLI part). Design references: Claude Code v2.1.288 (restore a cleared prompt), the Claude
Code commands reference (several skills at the start of one message) and its screen-reader mode,
Codex CLI 0.163.0 (leader key with a hint overlay), the Codex developer commands (`/raw`, `/pets`,
Ctrl+R). Only their public behaviour descriptions were read; no code or art was copied. Every
sprite in this document is original.

Everything here is local to the machine running the CLI: no network, no telemetry, no account.
The general rules of `specs/tui.md` (preference file ownership, keymap syntax, the TUI owning only
input/layout state) apply unchanged.

## Ownership

- **The CLI** owns `~/.orvlet/cli/tui.json` (validated with zod in `tui-preferences/file.ts`), the
  pet sprite file read, the `--screen-reader` flag and the input-history store query. Preference
  commands (`/raw`, `/leader`, `/pets`, `/screen-reader`) save one key and return the change in
  `tuiPreferences`, as `/vim` does.
- **The TUI** owns the running screen's state only: the cleared-draft slot, the history-search bar,
  the leader overlay, the raw rendering switch for the session and the pet's animation frame. None
  of these is written to disk by the TUI.
- **The runtime** keeps owning prompts, history persistence, skills and permissions. The
  screen-reader front end uses exactly the same `submitPrompt` / permission broker path as the
  full-screen TUI.

## Preferences file additions

```json
{
  "rawScrollback": false,
  "screenReader": false,
  "reducedMotion": false,
  "leader": { "key": "ctrl+x", "bindings": { "n": "/new", "r": "toggleRaw" } },
  "pet": { "name": "off" }
}
```

- Every key is optional. Defaults: `rawScrollback` false, `screenReader` false, `reducedMotion`
  false, `leader` `{ "key": "ctrl+x", bindings: <defaults below> }`, `pet` `{ "name": "off" }`.
- An invalid value makes the whole file invalid, exactly like the existing keys ("~/.orvlet/cli/
  tui.json is invalid (leader.key: …); using defaults.").
- New keymap actions: `searchHistory` (default `ctrl+r`) and `toggleRaw` (unbound by default; the
  leader binding `r` toggles it). They follow the existing keymap rules (rebindable, conflicts and
  reserved keys reported, whole keymap falls back on a problem).

## Restore a cleared unsent draft (row 1649, CLI)

- Clearing a non-empty draft with `ctrl+c` or the `clearDraft` key saves the draft text and its
  attachments (pasted images, `@` file attachments) into one in-memory slot, replacing what the
  slot held. Clearing an empty draft saves nothing.
- `Up` on an empty draft restores the slot first, before input history: the text and the
  attachments come back exactly, the cursor goes to the end, and the status says "Restored the
  cleared draft." (or "… with N attachments."). The slot is then empty; the next `Up` walks input
  history as before.
- The slot is emptied when any prompt is sent (including the restored one), on `/new`, `/resume`
  and `/fork` (a result with `resetSessionProjection`), and when the TUI exits. It is never
  persisted or sent anywhere.

## Prompt-history reverse search (row 1671, CLI)

- The `searchHistory` key (default `ctrl+r`) opens a "Search prompt history" bar above the
  composer. While it is open every key goes to it: printable keys and `Backspace` edit the query,
  `ctrl+u` clears it, `ctrl+r` or `Up` moves to the next older match, `Down` to the next newer one,
  `Enter` puts the current match into the composer as an editable draft (not sent, attachments kept)
  and closes the bar, `escape` closes it and restores the draft that was there before.
- Matches are case-insensitive substrings of the user's own earlier prompts: first the prompts sent
  on this screen, then the current workspace's stored prompts newest first, then other workspaces'
  stored prompts newest first; duplicates (same text) appear once. Slash commands are included as
  typed.
- The stored prompts come from the CLI's existing local input-history store (at most 100 entries,
  `specs/history-persistence.md`) through a new read-only `searchInputHistory` query. When history
  persistence is off (the CLI config or the Host setting), the query returns nothing: only the
  prompts sent on this screen are searchable. The query reads; it never writes or reorders history.
- Existing behaviour kept: when the newest transcript row is a retryable failed compaction, `ctrl+r`
  still retries the compaction (that row says so) instead of opening the bar.

## Several skills in one message (row 1651, CLI)

- `/skill <name>[,<name>…] [task]` loads up to six skills, in the order given, for one turn. Each
  name must be a skill the session's skill catalog lists; an unknown name refuses the whole command
  ("No skill named review-x is available. Use /skill to list skills.") and nothing is sent.
- Seven or more names are refused with "At most six skills can be used in one message." A name
  given twice is refused with "List each skill once.". Nothing is sent when the command is refused.
- The single-skill form is unchanged. The prompt sent for several skills asks the model to call
  the `Skill` tool for each name in order before doing the task; the context meter counts each
  loaded skill as it would one loaded on its own (the skill text is a tool result of the turn).

## Leader key (row 1663, CLI)

The desktop leader key (Settings → Shortcuts) is specified in `specs/keyboard-navigation.md`.

- `leader.key` is a key spec (the keymap syntax) or `null` (off). Default `ctrl+x`.
- Pressing the leader key opens a "Leader" hint panel above the composer listing each second key
  and what it does, sorted by key. The panel stays open until a listed key is pressed (its command
  runs and the panel closes), an unlisted key is pressed (the panel stays and says "No command on
  <key>."), or `escape` closes it. While it is open no other key reaches the composer.
- `leader.bindings` maps a single lowercase letter or digit to either a TUI action
  (`searchHistory`, `searchTranscript`, `toggleRaw`, `toggleVim`, `clearDraft`, `copySelection`,
  `pasteImage`, `switchMode`, `toggleSidebar`, `toggleModifiedFiles`, `toggleApis`) or a slash
  command starting with `/`, which is submitted exactly as if typed (so it goes through the normal
  command and permission paths). Defaults: `a` `toggleApis`, `b` `toggleSidebar`, `c` `/compact`,
  `f` `searchTranscript`, `h` `searchHistory`, `m` `toggleModifiedFiles`, `n` `/new`,
  `p` `/pets`, `r` `toggleRaw`, `v` `toggleVim`.
- The former two-second Ctrl+X sidebar prefix (B sidebar, M modified files, A APIs) becomes these
  default leader bindings: the same keys do the same things, and opening the leader panel still says
  "Press B for sidebar, M for files, A for APIs, …". With the leader off (or on another key) the old
  Ctrl+X prefix works exactly as before.
- Conflicts are reported, never silently resolved: a leader key equal to a reserved key
  (`ctrl+c`, `escape`) or to any key of the resolved keymap turns the leader off for the session and
  the status bar says "Leader key ctrl+f is already bound to searchTranscript; leader off." A
  binding value that is neither a known action nor a `/command` makes the file invalid.
- `/leader` shows the key and bindings. `/leader off` saves `key: null`. `/leader key <spec>`
  validates the spec against the keymap and reserved keys before saving and refuses a conflict
  with the same message (nothing is saved). `/leader bind <char> <action|/command>` and
  `/leader unbind <char>` change one binding; `/leader default` restores the defaults.

## Raw scrollback mode (row 1669)

- Raw mode prints the transcript as plain text into the terminal's own scrollback: each message is
  the exact text the model or user wrote (no Markdown rendering, no syntax colours, no backgrounds,
  no padding, no boxes), one `You` / `Orvlet` / `System` label line before each message, a blank
  line after each message, and tool calls as one plain line "Tool <name>: <status>". Thoughts and
  timeline rows are omitted.
- How: entering raw mode switches the renderer from the alternate screen to OpenTUI's
  `split-footer` screen mode with `externalOutputMode: "capture-stdout"` and
  `externalOutputRendering: "terminal-native"`. The composer, status and panels stay in a footer at
  the bottom of the main screen (18 rows, or the terminal height less 6 when that is smaller, but at
  least 8 and never more than the terminal height); the area above it belongs to the terminal. The raw text is written
  through the renderer's captured stdout, so OpenTUI places it above the footer and the terminal
  receives the text itself, with `\n` line ends (the terminal's output processing adds the carriage
  return; a `\r` before the newline would make OpenTUI measure a long row as one terminal row and
  paint the footer over its wrapped rows): no cell padding, no trailing spaces, and lines longer
  than the terminal width are wrapped by the terminal (soft wraps), not by the TUI.
- A message is written once, when it is complete (not while it streams), in transcript order; a
  streaming message holds back the messages after it. Leaving raw mode returns to the alternate
  screen (the formatted transcript); the plain text stays in the terminal's main-screen scrollback.
  Entering raw mode again in the same TUI writes only the messages not yet written; if the
  transcript was replaced (`/new`, `/resume`, `/fork`: the written messages are no longer its
  prefix), the new transcript is written in full.
- In the footer, the transcript pane shows one line instead of messages: "Raw scrollback: the
  transcript is printed above as plain text."
- The text is sanitised before it reaches the terminal: `\r\n` becomes `\n`, and every other C0
  control character except tab and newline, DEL, and every C1 control character (U+0080 to U+009F)
  is replaced by U+FFFD, so model text cannot send escape sequences to the terminal. Tabs are kept
  (the terminal moves to its tab stop).
- In raw mode mouse reporting is turned off (`renderer.useMouse = false`) so the terminal's own
  selection and copy work on the printed text; leaving raw mode turns it back on. Copy-on-select
  and right-click paste of the TUI therefore pause in raw mode. Terminal notification sequences
  written while raw mode is on go through the same captured stdout unchanged.
- `/raw` toggles it and saves `rawScrollback`; `/raw on` and `/raw off` set it. The `toggleRaw` key
  and the leader `r` toggle it for this session only. Stored transcripts and the session are
  unchanged: raw mode is presentation only.
- Copy result (receipt `docs/parity-workstreams/receipts/1669-closeout-20261020/`): with xterm.js,
  a mouse-drag selection of a reply copies the model text byte for byte, including a line longer
  than the terminal (the terminal joins its soft-wrapped rows). Limits: a tab is copied as the
  terminal reports it (xterm.js copies the cells it skipped as spaces); a selection that starts or
  ends inside a row copies only that part; text with a character that a terminal draws two cells
  wide is copied as the terminal stores it.
- Earlier design, replaced on 2026-10-20: the raw transcript was drawn by the TUI inside the
  alternate screen. A real xterm.js selection then copied a two-column indent and the space cells
  the renderer paints to the right edge of every row, and long lines came back with a hard line
  break at each wrap, so the copy was not byte-identical.

## Ambient pet in the footer (row 1670)

- Off by default. `pet.name` is `off`, a built-in (`pip`, a small robot; `moth`, a moth) or
  `custom` with `pet.spritePath` (an absolute path).
- The pet is drawn at the right of the footer status row and reflects the task state: `running`
  while a turn runs, `input` while an approval, question or selection waits for the user, `done`
  for 8 seconds after a turn finished, else `idle`. Frames advance every 400 ms only while
  `running`; with `reducedMotion` true the first frame of each state is shown and nothing animates.
- The pet is hidden when the terminal is narrower than 72 columns, in raw mode and in
  screen-reader mode.
- **Sprite file** (custom): UTF-8 JSON at most 8 KiB:
  `{ "version": 1, "name": "…", "frames": { "idle": [...], "running": [...], "input": [...], "done": [...] } }`.
  `idle` is required; a missing state uses `idle`. At most 8 frames per state; a frame is one or
  two lines (`\n`), each at most 16 columns of printable ASCII, optionally coloured with ANSI SGR
  foreground sequences (`ESC[3Xm`, `ESC[9Xm`, `ESC[38;5;Nm`, `ESC[38;2;R;G;Bm`, `ESC[0m`/`ESC[39m`).
  Any other control character or escape sequence makes the file invalid. The CLI reads and validates
  it at startup and when `/pets custom <path>` saves it. At startup an invalid or unreadable file is
  reported ("Pet sprite …: …; the pet is off.") and the pet is off. `/pets custom <path>` with an
  invalid or unreadable file reports "Pet sprite …: …. Nothing was saved." and keeps the current pet
  and `tui.json` unchanged. The TUI receives only the validated frames, never a path to read.
- `/pets` opens a picker (off, pip, moth, and custom when a sprite path is saved); `/pets <name>`
  sets one; `/pets custom <absolute path>` validates and saves a sprite file.

## Written clarification questions

A question that explicitly requests written text starts in the answer field. Enter opens
review, Tab returns to the saved draft, and Escape declines. Review submits only on Enter.
Screen-reader mode reads the question, then accepts a line of text or an empty line to skip.
Numbered questions keep the existing choice controls.

## Screen-reader mode (row 1652, CLI)

- `orvlet --screen-reader` (any interactive start) or `screenReader: true` in `tui.json` starts the
  linear front end instead of the full-screen TUI. `/screen-reader on|off` saves the preference
  for the next start (the running screen says so).
- The linear front end writes plain lines to the terminal and reads whole lines from it: no
  alternate screen, no cursor movement, no colours or escape sequences, no box-drawing characters,
  no spinners or animation. States are said in words: "Ready.", "Working.", "Running tool
  <name>.", "Tool <name> finished." / "Tool <name> failed.", "Waiting for your approval.",
  "Done.", "Stopped.", "Failed: <reason>.". The model's reply is printed as its exact text after
  "Orvlet:".
- An approval is printed as numbered plain lines ("Approval needed for Bash: <description>",
  "Command: <command>", "1. Allow once", "2. Always allow in this project", "3. Deny", "Type a number
  and press Enter.") and the next line answers it; anything other than 1–3 asks again. A selection
  result (pickers such as `/resume`) is printed as a numbered list; a number runs that item's
  command, an empty line cancels. Clarification questions (`AskUserQuestion`) are printed with
  numbered options in the same way.
- `ctrl+c` while a turn runs stops it ("Stopped."); at the prompt, `ctrl+c` twice within two
  seconds or `/exit` exits.
- It uses the same `submitPrompt`, permission broker and startup options as the full-screen TUI;
  sessions, history and permissions behave identically. It never sends the OSC 7501 program-status
  query (`specs/program-status-osc7501.md`), so not even a terminal query appears in its output.

## Verification

- `apps/orvlet-cli/packages/tui/test/tui-v508-additions.test.tsx`: the real `TuiApp` in OpenTUI's
  test renderer: cleared-draft restore with an attachment and its discard on send; Ctrl+R search
  over screen and stored prompts, Enter inserting unsent, Escape restoring; the leader overlay
  listing bindings, running a binding, Escape closing, an unlisted key, and a conflicting leader
  reported; raw mode switching to the split footer and writing a Markdown reply with a code block
  and a table to the captured stdout exactly (LF line ends, nothing else), restoring the screen mode
  and the formatted view, and writing nothing again on a second toggle; pure tests for the
  sanitiser, the write-once log and the footer height; the pet states and reduced motion; pure tests for the
  sprite validator and the keymap/leader resolution.
- `apps/orvlet-cli/packages/tui/test/tui-screen-reader.test.ts`: the linear front end with
  in-memory streams: no escape sequence or box-drawing character in the output for a turn with an
  approval, state words, numbered approval answered by number.
- `apps/orvlet-cli/packages/cli/test/tui-v508-preferences.test.ts`: the new preference commands
  through the command center with an isolated home (save, refuse conflicts, sprite validation),
  `/skill a,b` building the multi-skill prompt and refusing seven, duplicates and unknown names,
  and `searchInputHistory` ordering and the history-persistence-off gate on a real session
  database.
- Scripted PTY run (`apps/orvlet-cli/packages/cli/test/fixtures/tui-v508-pty.py`): the stock built CLI in a private PTY with a scripted loopback provider, rendered
  through a headless xterm; it also drives `orvlet voice serve` and a second CLI for row 1685
  (receipts in `docs/parity-workstreams/receipts/1669-cli-v508-20261020/`).
- Terminal-emulator selection run (`apps/orvlet-cli/packages/cli/test/fixtures/tui-v508-xterm-selection.py`
  with `xterm-selection-host.cjs`): the stock built CLI in a PTY rendered by
  a full `@xterm/xterm` Terminal (DOM renderer, clipboard addon) in one isolated Electron window;
  keys go through the terminal; the reply is selected with Chromium mouse-drag events and copied
  through xterm.js's own copy handler (a private `DataTransfer`, never the system clipboard), then
  compared byte for byte with the scripted model text, including a line wider than the terminal;
  toggling back restores the formatted view and mouse reporting
  (receipts in `docs/parity-workstreams/receipts/1669-closeout-20261020/`).
- Not exercised: a native macOS terminal's selection (Terminal.app, iTerm2) in raw mode, and a
  screen reader (VoiceOver) reading the linear output.
  (receipts in `docs/parity-workstreams/receipts/1669-cli-v508-20261020/`). Its `pet` phase
  (fourth argument `pet`, also run by default) covers row 1670 during real turns: the running
  frames advancing about every 400 ms, the input sprite while an approval waits, the done sprite
  and the return to idle about 8 seconds later, `/pets custom` with a valid and two invalid sprite
  files, an invalid sprite at startup, `reducedMotion` keeping the first frame, and the 72-column
  limit after resizing the PTY (receipts in
  `docs/parity-workstreams/receipts/1670-closeout-20261020/`).
- Not exercised: a named terminal emulator's native selection in raw mode, and a screen reader
  (VoiceOver) reading the linear output.
