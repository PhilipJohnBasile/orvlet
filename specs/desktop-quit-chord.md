# Confirmed quit chord (row 2202)

On macOS, **Command+Q** quits Orvlet only when it is held for 1.2 seconds or pressed twice within 0.5 seconds. A single
tap shows the hint "Hold ⌘Q to quit, or press it twice." and changes nothing. Choosing **Orvlet → Quit** from the
menu quits immediately.

- `packages/desktop/src/main/quitChord.ts` is the Electron-free state machine (`createQuitChord`, injected clock and
  timers): the first non-repeat key-down starts a 1.2 s hold timer and sends the hint; a second key-down within 0.5 s
  of the first quits; auto-repeat key-downs do not restart the hold; key-up cancels it.
- Main attaches it in `browser-window-created` (`before-input-event`, Command+Q with no other modifier, default
  prevented). The application menu's Quit item keeps `role: "quit"` and shows the shortcut but has
  `registerAccelerator: false`, so only the chord handler sees the key.
- The existing `before-quit` confirmation (running work) still applies after the chord or the menu choice.
- The hint travels `QuitChordHint` (Main → renderer, preload `onQuitChordHint`) and is shown as a toast by
  `UpdateInstallHost` (mounted once in Root).

## Verification

`tests/quit-chord-row2202.test.ts` (4 tests: tap, hold with auto-repeat, early release, fast and slow double press) and
the real Electron run `tests/fixtures/quit-chord-real-app.row2202.mjs` (Command+Q injected with
`webContents.sendInputEvent`; the menu choice performed with `Menu.sendActionToFirstResponder("terminate:")`).
