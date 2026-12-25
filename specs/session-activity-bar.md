# Session activity bar (row 2709)

A bar beside the side pane switches between four groups of a session's side-pane tabs: Changes, Files, Browser and Canvases.

- Changes: `git` tabs. Files: `code-viewer`, `find-in-files` and `specs` tabs. Browser: `browser` and `browser-use` tabs. Canvases: `whiteboard`, `artifact` and `treemapping` tabs.
- Selecting a group activates that group's most recently opened tab; a group with no open tab is shown disabled with its count at 0.
- Keyboard: Ctrl+Alt+1..4 (Cmd+Alt+1..4 on macOS) select Changes, Files, Browser, Canvases.
- The model lives in `packages/ui/src/lib/sessionActivityBar.ts` (pure, no I/O). Wiring it into the side-pane host is a separate step.

## Wiring (row 2709)

`SessionActivityBar` (`packages/ui/src/app-shell/SessionActivityBar.tsx`) renders above the side pane tab strip whenever the pane has tabs. Buttons activate the group's latest tab (`aria-pressed` marks the active group, disabled when empty); the window listens for the shortcuts above and activates the same tab.
