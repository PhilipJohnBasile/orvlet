# Terminal UI additions from the October 2026 comparator refresh (ledger v537)

Rows 1756, 1761, 1764, 1807, 1851, 1852, 1858, 1860, 1870, 1917, 1921, 1933, 1935 and 1942.
Design references: the public Codex CLI release notes and developer-settings documentation and the public
Claude Code changelog (links in the ledger rows). Only the public behaviour descriptions were read; no code or
art was copied. Everything here is local to the machine running the CLI: no network, no telemetry, no account.
The rules of `specs/tui.md` (the CLI owns `~/.orvlet/cli/tui.json`, the TUI owns input/layout state) apply unchanged.

## Action-required terminal title (row 1860, extends row 999)

While a turn waits for the user (a tool approval, or a question from the model) the CLI sets the terminal title to
`Orvlet · Approval needed` or `Orvlet · Input needed` even when no title fields are chosen (`/title off` was the
default). With fields chosen, the `status` field shows the same wording and the other fields keep their place. When
the request is answered the title returns to what the fields say (or, with none, to the title the terminal had: the
CLI saved it with `CSI 22;2 t` and restores it with `CSI 23;2 t`, `cli/src/tui-terminal-title.ts`). Terminals without a
restorable title (tmux, screen, unknown terminals) keep their title, as before. The title never contains prompt text.
Tests: `tui/test/tui-terminal-title-action-required.row1860.test.tsx`.

## Reasoning heading in the status row (row 1870, extends row 860)

While the model streams a reasoning summary, the active status row (spinner and `esc to interrupt`) also shows the
latest completed heading of the summary: a line that is only `**Heading**` or a Markdown `# Heading` (at most 72
cells). The row reads `⠋ Checking the migration plan (esc to interrupt)`; when the width cannot hold both, the
heading alone is shown. The heading clears when the reasoning ends, when answer text or a tool call starts, and when
the turn ends. It is presentation state only (`app-reasoning-heading.ts`, owned by `app.tsx`), never saved.
Tests: `tui/test/tui-reasoning-heading.row1870.test.tsx`.

## Prompt-history size cap (row 1935, extends row 910)

See `specs/history-persistence.md`, "Size cap": `history.maxBytes`.

## Command output amount (row 1858)

`commandOutput` in `~/.orvlet/cli/tui.json` (`off`, `short` 3 lines, `normal` 8 lines, `long` 40 lines; default `normal`,
the amount the transcript always showed for restored sessions) sets how many output lines the transcript shows under each
shell command, followed by `[truncated N lines]` when more were left out; `off` hides the output block. Shell (`Bash`)
results now keep their text output on the transcript part when they arrive, so live commands show it too (at most
20 000 characters are kept per command; the model's own copy is unaffected). The running value is held by the
preferences controller and written to `app-command-output.ts` during render, like the look, so changing it (with
`/config commandOutput <level>`) re-renders every command already in the transcript. Secret masking applies as before.
Tests: `tui/test/tui-command-output-and-scroll.row1858-1921.test.tsx`.

## Scroll speed (row 1921)

`scrollSpeed` in `tui.json` (a number from 0.25 to 8, default 1; `/config scrollSpeed <n>`) multiplies mouse-wheel and
trackpad scrolling in the full-screen transcript. Terminals report one wheel notch as one to many events, so the
multiplier is normalised by the time between events (`app-scroll-speed.ts`): the first event of a gesture and any event
more than 16 ms after the previous one count in full times the speed; an event that follows within 16 ms counts
proportionally less (never below a quarter), so distance per second does not depend on how many events a terminal sends.
The transcript scroll box takes it as its `scrollAcceleration`. Keyboard scrolling is unchanged.
Tests: `tui/test/tui-command-output-and-scroll.row1858-1921.test.tsx` (the multiplier maths, the scroll box holding it) and
`cli/test/tui-scroll-speed-pty.row1921.test.ts` (the real renderer in a PTY receives the same twelve SGR wheel events at
speed 1 and speed 4; a headless xterm shows the transcript moved about four times as far).

## Narrow-terminal Markdown tables (row 1807)

A GFM table (header row, delimiter row, body rows) outside a code fence whose grid would be wider than the text area
(the terminal width less the message padding) is drawn as one record per row instead of a wrapped grid:

    **Row 1**
    - Package: alpha
    - Docs: guide <https://example.com/alpha/guide>

Header cells are the keys; `[text](url)` becomes `text <url>` and a bare URL becomes `<url>`, so the destination stays
visible and clickable (OSC 8) and the link-admission rules of `specs/tui.md` still apply. A table that fits, a table
still streaming without its delimiter row, and tables inside code fences are left to the Markdown renderer.
`app-markdown-tables.ts`, `prepareTerminalMarkdown(content, { width })`. Tests:
`tui/test/tui-markdown-narrow-tables.row1807.test.tsx`.

## Inline `/model` and `/permissions` (row 1761, extends row 1006)

`/model <name> [effort] [speed]` applies the choice without a picker. `<name>` is a catalog id (`provider/model`), a model
id, a label, or a unique substring of those; several matches are listed. `effort` is one of the model's reasoning levels
(default: the model's default). `speed` is `fast` (priority tier), `standard` (default tier), `flex` or `auto`
(inherit), set on the task's processing tier (`specs/session-fast-mode.md`); effort and speed may come in either order.
Every word is checked before anything changes: an unknown model answers `Unknown model: x. Available models: ...`, an
unknown or repeated effort/speed answers `Unknown effort or speed: x. Valid efforts for provider/model: ... Valid speeds:
fast, standard, flex, auto.` and the model, effort and speed stay as they were. If the task cannot store the speed, the
model still switches and the answer says the speed was not changed. Typing `/model` alone, `/model list`, or a partial
word still opens the picker, because the picker takes the key only while some model matches the whole text.
`/permissions [profile]` lists the permission profiles or switches to one without a picker through the same `setMode` as
`/mode`: `plan` (`read-only`), `build` (`ask`), `edit` (`auto-edit`), `yolo` (`full-access`); an unknown profile answers
`Unknown permission profile: x. Valid profiles: ...` and changes nothing. Tests:
`cli/test/model-inline-permissions.row1761.test.ts`.

## Recent models switcher (row 1851, extends row 1006)

The CLI keeps the last five models the user switched to (`/model ...`, the picker, or the switcher itself) in `tui.json`
(`recentModels`, newest first, no duplicates). `/model recent`, or the `recentModels` keymap action (default `Alt+M`,
rebindable like any other action), opens a short selection of those still in the catalog (the current one marked) whose
rows run `/model <provider/model>`. With no recents it says so. While a turn runs the key shows a status instead of
switching (the same rule as typing `/model`). Tests: `cli/test/recent-models.row1851.test.ts`,
`tui/test/tui-recent-models-key.row1851.test.tsx`.

## `/config` (row 1756)

`/config` (terminal UI only) opens a searchable list of settings grouped by category (Editing,
Appearance, Transcript, Notifications, History, Status and title): type to filter, Enter opens a setting, which offers its
values; choosing one saves and applies it at once (the answer says `Applied now.`). `/config <words>` narrows the list by
key, label, category and description; `/config list` prints everything as text; `/config <setting> <value>` sets
directly. Settings: `vimMode`, `look`, `syntaxTheme`, `reducedMotion`, `screenReader`, `rawScrollback`, `commandOutput`,
`scrollSpeed`, `notifications.method` (stored in `tui.json`, applied through the same `tuiPreferences` result as `/vim`
and the other preference commands) and `history.persistence`, `history.maxBytes` (stored in the CLI config
`~/.orvlet/cli/config.json`, other keys kept). `screenReader` and the two history settings are marked `restart required`
in the list and in the answer: they are saved now and take effect after the CLI restarts (history: for tasks started
afterwards). `statusLine` and `terminalTitle` are listed read-only with their own commands (`/statusline`, `/title`),
which stay their only owners. A value that is not valid is answered with the valid ones and nothing is written.
`command-center/config-settings.ts` holds the registry; `handlers/config.ts` the command. Tests:
`cli/test/config-command.row1756.test.ts`, `cli/test/config-tui-flow.row1756.test.tsx` (the real terminal UI wired to the
real command center).

## `!command` during a running turn (row 1852, extends row 869)

See `specs/composer-context-references.md`, "While a turn is running".

## Suspend with Ctrl+Z (row 1917)

`Ctrl+Z` (the `suspend` keymap action, rebindable) suspends the terminal UI to the shell. The terminal is in raw mode,
so the key arrives as input, not as a signal: the renderer leaves the alternate screen and raw mode (the shell sees its
own screen, cursor and prompt, and the title the CLI saved), the process stops itself with `SIGTSTP` (job control reports
`Stopped`), and `fg` delivers `SIGCONT`, on which the renderer re-enters its screen and repaints everything, with the
composer cursor where it was (`tui/src/tui-suspend.ts`, OpenTUI `suspend()` / `resume()`). Only this process stops
(`kill(pid)`, not the process group, so an unrelated parent is never stopped). A second `Ctrl+Z` while stopped cannot
happen; on Windows (unsupported) and when the signal cannot be sent the UI says "Suspending is not available in this
terminal." and stays. The key works from the composer; an open approval or selection panel keeps its own keys.
Tests: `tui/test/tui-suspend.row1917.test.ts` (sequencing with fakes), `cli/test/tui-suspend-pty.row1917.test.ts` (a real
interactive bash with job control in a PTY runs the source TUI and the native renderer; the bytes are replayed in a
headless xterm: alternate screen before, the shell's normal screen with `Stopped` and its prompt while suspended, the same
alternate-screen lines and cursor after `fg`, the normal screen again after quitting).

## External editor and the last response as commented context (row 1933, extends row 716)

`Ctrl+G` (the `editExternally` keymap action, rebindable) opens the composer draft in the user's editor: `$VISUAL`,
else `$EDITOR`, else `vi` (words split with simple quoting, run without a shell, with the user's environment). The CLI
writes the draft to `draft.md` in a private (0700) temporary folder (file 0600), the renderer releases the alternate screen
and raw mode for the editor and repaints afterwards (the same `suspend()` / `resume()` as Ctrl+Z), and the folder is
removed when the editor returns (`cli/src/tui-external-editor.ts`, `tui/src/tui.tsx`). Returned text replaces the draft
(attachment tokens stay); an editor that fails to start or exits non-zero keeps the draft and says why; unchanged text says
so.

The `editorLastResponse` setting (`/config editorLastResponse on`, default off) adds the agent's last response (the latest
agent message's text) below the draft as commented-out lines:

    <draft>

    # Agent's last response (commented out; these lines are removed when you save and close):
    # <response line 1>
    #
    # <response line 2>

On return the marker line and the `#` / `# ...` lines that follow it directly are removed, and trailing blank lines are
trimmed, so only the user's own text comes back. If the user deletes the marker, nothing is removed, and the user's own `#`
lines (Markdown headings) are never touched because only the block under the exact marker is. Responses longer than 40 000
characters are cut with `[truncated]`. Tests: `cli/test/tui-external-editor.row1933.test.ts` (real editor processes),
`tui/test/tui-external-editor-key.row1933.test.tsx`, `cli/test/tui-editor-pty.row1933.test.ts` (the real renderer in a PTY:
screen released and re-entered around the editor, the editor saw the draft and the commented response as a plain file,
the repainted composer holds the edit and never the commented block).

Note for the keymap: `ctrl+g` was free before this change. A leader key (`/leader key ctrl+g`) saved earlier now conflicts with
`editExternally`, which the keymap check reports at startup ("Leader key ctrl+g is already bound to editExternally; leader
off."); choose another leader key or rebind `editExternally` in the `keymap` of `tui.json`.
