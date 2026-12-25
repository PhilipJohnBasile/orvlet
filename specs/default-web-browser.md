# Orvlet as an optional default web browser

Ledger row 3189. The packaged Orvlet app can be chosen, by the user and only by the user, as the Mac's default web browser. A link
another app opens then shows up inside Orvlet, and an HTML file opened from Finder does the same.

## Registration

- The packaged app declares the `http` and `https` URL schemes (macOS `CFBundleURLTypes`, `electron-builder` `protocols`, a second
  entry next to `orvlet://`). That makes Orvlet a choice in **System Settings → Desktop & Dock → Default web browser**.
- Orvlet never calls `setAsDefaultProtocolClient` for `http` or `https` and never changes the default itself. Development copies do not
  declare the schemes (only the packaged app does, as for `orvlet://`). Nothing is registered at install or start-up.

## What happens to a link or file

`open-url` events for http/https links go to `externalWebLinks.ts`:

1. **Validate.** Only `http:` and `https:` URLs without user name or password, at most 2048 characters, without control characters,
   with a host; (the same validator accepts an absolute `.html` path, kept for the HTML-file work below). Anything else (`file:`, `javascript:`, `data:`, `orvlet:`
   from this route, relative paths) is refused and logged; no window is touched.
2. **Window.** The focused main window, else the first; when none is open the primary window is opened first and the page waits until
   its renderer has loaded. The window is brought forward.
3. **Mode** (Settings → Browser Use → *Links and HTML files from other apps*, `externalWebLinkMode`, read each time):
   - `tab` (default): the page opens as a foreground tab in the active task's browser panel (`OpenBrowserUrl`, the same path a link in a
     conversation uses, so the browser pane's navigation policy still applies; a `file:` page opens only where that policy allows it).
   - `task`: a new task is started (`NewTask`) and the page opens in its browser panel. Nothing is sent to a model; the new task is an empty draft.

## HTML files from Finder (2026-11-10)

- An `open-file` path that `parseExternalWebTarget` accepts as an HTML file (absolute path ending
  `.html`, `.htm` or `.xhtml`) is routed like a link, per the mode setting above, instead of being
  attached to a new task. Other files keep the attach-to-task behavior (`specs/dock-file-drop.md`).
- **Policy decision:** the embedded browser's guest navigation policy
  (`embeddedBrowserNavigationPolicy.ts`) allows `file:` top-level navigations only to HTML documents
  (`.html`/`.htm`/`.xhtml`, no credentials, host empty or `localhost`). That is the whole allowance:
  other `file:` paths (directories, text, images as pages) stay blocked, new windows stay
  http/https only, and the agent's browser tools keep their http/https-only policy
  (`browserCommandState.ts` is unchanged), so a model cannot navigate the panel to local files.
  Relative subresources of an opened HTML file load as Chromium normally allows from a `file:` page.

## Verification

- `packages/desktop/test/externalWebLinks.row3189.test.ts`: accepted and refused targets, mode choice, no-window and not-ready cases.
- `packages/desktop/test/desktopCrashParallelShutdownAndBrowser.row3318.test.ts`: OOPIF keyboard
  routing, popout `did-navigate` stability, main-window renderer crash recovery filtering,
  deduplication, reload/restart/dismiss semantics, and parallel Host shutdown.
- `tests/default-web-browser.row3189.electron.mjs`: the real app receives the macOS `open-url` event for a loopback page
  (emitted into Main's handler) and shows the page in the browser panel; the mode setting; a refused link opens nothing;
  an `open-file` HTML file shows as a browser page.
- Not run: choosing Orvlet in System Settings, which only the owner can do, with a packaged and signed build (BLOCKED-OWNER).

## Embedded browser OOPIF input, popout stability, crash recovery, and parallel Host shutdown (row 3318)

- **OOPIF keyboard routing (`packages/desktop/src/main/browserView/browserCommandInput.ts`):**
  `dispatchKeyPress` and `dispatchKey` resolve the currently focused frame's CDP session via
  `withFocusedFrameSession` (when no explicit `sessionId` is supplied) so `Input.dispatchKeyEvent`
  delivers key events into cross-process OOPIF iframes and always detaches temporary target
  sessions in `finally`.
- **Popout window navigation stability (`packages/desktop/src/main/desktopWindowChrome.ts`):**
  `restrictAppWindowNavigation` closes a side-pane popout child window on the owner's committed
  `did-navigate` event rather than `did-start-navigation`, so external links cancelled by
  `will-navigate` never dismiss an open side-pane popout.
- **Multi-window-aware renderer crash recovery and `RestartAfterCrash` (`desktopCrashRecovery.ts`, `desktopCrashCapture.ts`, `desktopCommandHandlers.ts`):**
  Main owns crash recovery dialogs and emergency restart for main business windows only (never
  auxiliary windows or embedded guests). `render-process-gone` ignores `clean-exit`, `killed` with
  `exitCode === 0`, destroyed windows, and shutdown-in-progress. Active dialogs are deduplicated to
  one native English prompt across the multi-window app:
  - When another healthy main window is still open (`hasHealthySiblingMainWindow`), **Reload Window**
    is promoted to the primary default button (`defaultId: 0`) alongside **Restart Orvlet** and
    **Dismiss**, allowing the user to recover only the crashed window without disrupting healthy
    sibling windows.
  - When no healthy sibling main window is open, **Restart Orvlet** is the primary default button
    alongside **Reload Window** and **Dismiss**.
  Stale responses after the window closes, recovers, or quit starts are ignored. Choosing Restart or
  invoking `DesktopCommandIds.RestartAfterCrash` flushes logs and executes `app.relaunch()` followed
  by `app.exit(0)` at most once without blocking on hung renderers or Host quit barriers.
- **Parallel Host shutdown (`packages/desktop/src/host/index.ts`, `hostShutdownPhases.ts`):**
  Window Host shutdown runs `remote-registry-dispose` and local `service-dispose` concurrently via
  `Promise.allSettled` so a hung remote SSH/Docker disconnect cannot starve local CLI graceful
  cleanup. Main's opt-in persistent provider-host keeper exception (`specs/persistent-provider-hosts.md`)
  is preserved unchanged.
