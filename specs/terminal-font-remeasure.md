# Terminal font re-measure (row 2091)

After `term.open`, both terminal creation paths in `TerminalSession.tsx` start a bounded wait
(`waitForTerminalFonts`, at most 1.5 s) for the terminal font to load with a Latin and a wide (CJK) probe glyph.
The PTY is created only after that wait and a re-fit, with the re-fitted `term.cols` and `term.rows`, so the
shell's first size already matches the glyph cells. A failed or slow font never blocks the terminal beyond the
bound; later window changes keep using the existing resize path.

## Executed
- `cd packages/ui && pnpm exec tsx --test test/terminalFontReady.row2091.test.ts test/terminalAgentNotifications.row1415.test.tsx test/terminalPresentationRow1579.test.tsx` (pass)
- Real Electron: `tests/fixtures/terminal-replay-real-app.row2088.mjs`: `document.fonts.status` loaded and `stty size` columns matched the xterm cell grid.

## Not run
- A CJK web font; the bundled terminal font stack is Latin.
