# Terminal minimum contrast and dim stripping (row 2090)

`TerminalSession` creates xterm with `minimumContrastRatio` 4.5, or 7 while the interface is in
increased-contrast mode (`data-contrast="more"` on the root, set by appearance preferences); a
change of that attribute updates the live terminal. xterm lifts text under the ratio against the
live background without changing the palette. In increased-contrast mode PTY output also has SGR 2
(dim) removed (`stripDimAttribute`, `terminalContrast.ts`); 256-colour and truecolour parameters are preserved.

## Executed
- `cd packages/ui && pnpm exec tsx --test test/terminalContrast.row2090.test.ts` (4 pass)

- Real Electron: `tests/fixtures/terminal-replay-real-app.row2088.mjs`: SGR 233 text rendered at >= 4.4:1 against the dark background, >= 6.9:1 with `data-contrast="more"`; the dim class is present normally and removed in increased contrast.

## Not run
- A dim sequence split across two PTY chunks is not stripped.
