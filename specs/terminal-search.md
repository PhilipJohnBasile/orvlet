# Integrated terminal search

## Goal

⌘F inside the integrated terminal (bottom panel and side-pane terminals) searches the terminal's
scrollback, like the find bar of Terminal.app, iTerm and VS Code. It never searches the
conversation and never sends anything to the shell.

## Behavior

- ⌘F (Ctrl+F off Apple) while keyboard focus is inside a terminal opens a small find bar in the
  top-right corner of that terminal and focuses its field. The window's **Find in Task** command
  (`findInTask`, same key) does nothing while focus is in a terminal, exactly like the file
  editor's own find bar (`specs/file-editor.md`). With the focus elsewhere, ⌘F keeps opening Find in
  Task.
- Typing searches incrementally. Every match in the scrollback is highlighted with
  `--color-find-highlight`; the current match uses `--color-find-highlight-active` and is scrolled
  into view. The bar shows "`<current>` of `<total>`" (or "No results"); the total is capped at
  1,000 ("1000+") by the xterm search addon.
- **Enter** / **↓** / ⌘G go to the next match, **Shift+Enter** / **↑** / ⇧⌘G to the previous one.
  Both wrap around.
- Toggles: **Match case** (`Aa`, off by default) and **Regular expression** (`.*`, off by
  default). An invalid regular expression shows "Invalid regular expression" and highlights
  nothing; it never throws. Whole-word matching is not offered.
- **Escape** or the close button closes the bar, clears every highlight and returns focus to the
  terminal. Reopening restores the last query of that terminal (selected, so typing replaces it).
- The query and toggles live in the renderer for the lifetime of the terminal tab; nothing is
  stored.
- Output that arrives while the bar is open is searched again by the addon (it re-highlights after
  writes), so the count stays correct.
- The bar covers the top-right corner of the terminal while it is open.
- **Visible Search action.** The bottom-panel and side-pane terminal toolbar opens the existing
  find bar for its selected terminal through that terminal's registered element. It does not use
  whichever terminal last held keyboard focus, and native-menu key-echo suppression does not
  suppress an explicit toolbar click. A disposed or unregistered target does nothing. No search
  action sends a key or text to the shell.
- The find bar remains inside its terminal at 240-pixel pane width: query/result and controls may
  occupy separate rows. Match case, regular expression, previous/next and Close remain available.
  Resizing changes presentation only; the input, query, toggles and target remain mounted.
- **Menu commands.** Edit ▸ Find, Find Next and Find Previous (the native menu, clicked or by
  their accelerators) with keyboard focus inside a terminal run in that terminal's find bar: Find
  opens it, Find Next / Previous move (and open the bar when it is closed). The terminal registers
  itself for this (`registerTerminalSearchTarget`, `runFocusedTerminalSearch` in
  `terminalSearch.ts`); Find in Task never opens while focus is in a terminal. ⌘F / ⌘G also reach
  the terminal as renderer key events; a menu command that repeats the terminal's own handling of
  the same key press (within 300 ms) is ignored, so one press never moves twice.

## Implementation

- `@xterm/addon-search` (MIT, xterm.js authors; version 0.15.0, the release that matches
  `@xterm/xterm` 5.5) does the matching and decorations. It is loaded into each xterm instance next
  to the fit and clipboard addons. Its license text is recorded in `THIRD-PARTY-NOTICES.md`.
- `packages/ui/src/terminal/terminalSearch.ts` holds the pure logic (option building, regex
  validation, result label, key decisions) and is unit tested; `TerminalSearchBar.tsx` is the view.
- Decoration colors are read from the CSS tokens at open time, so light, dark and accent themes
  follow automatically.

## Verification

`packages/ui/test/terminalSearch.test.ts`: option building (case, regex, decoration colors),
invalid-regex detection, result labels (none, n of m, capped), key decisions (Enter, Shift+Enter,
Escape, ⌘G / ⇧⌘G), the find-in-task bypass while focus is in a terminal, and the menu commands
(routing to the focused terminal, opening on Find Next, ignoring the echo of a handled key).
Real app: search a terminal's scrollback in the isolated profile, with screenshots.

## One search box across terminals and conversations (row 2386)

Command Center (`⌘K`) searches the scrollback of every terminal mounted in this window in addition
to commands, tasks/conversations and files. A terminal result shows its tab label, a snippet of the
matching line and the line number; matches are literal and case-insensitive and are found even when
the line has scrolled out of the visible screen. Selecting one focuses that terminal and opens its
find bar with the same query at the match. The **Terminals** scope (`!query`) narrows the box to
terminal scrollback; **All** shows terminal and conversation results together, so one query finds
both kinds and jumps to either. Only mounted terminals are searched; closed sessions live in the
archive instead (specs/terminal-tabs-groups-notes-archives.md).
