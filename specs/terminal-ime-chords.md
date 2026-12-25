# Terminal Ctrl-chords and Escape during IME composition (row 2089)

With an input method composing, xterm ignores key events (`keyCode` 229). Both terminal key
handlers in `TerminalSession.tsx` first call `imeControlBytes` (`terminalImeChords.ts`): for a
keydown while composing, `event.code` `KeyC` or `KeyD` with Ctrl (no Alt/Meta/Shift) sends `^C` /
`^D`, and `Escape` without Ctrl/Shift sends ESC, through `term.input` so the normal write path applies.

## Executed
- `cd packages/ui && pnpm exec tsx --test test/terminalImeChords.row2089.test.ts` (3 pass)

- Real Electron: `tests/fixtures/terminal-replay-real-app.row2088.mjs`: keydown events with `isComposing` and keyCode 229 interrupted `sleep 30`, sent ESC to `cat -v` and ended it with Ctrl+D.

## Not run
- A real CJK input method (OS input source) was not driven; the events carry the flags Chromium sets during composition.
