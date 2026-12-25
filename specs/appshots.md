# Window capture

## Goal

With one global keyboard shortcut the user captures the front window of another app (a design, an
error dialog, a chart) and gets it as an image attachment in Orvlet's composer, ready to ask about.
Nothing is captured without the keypress, and the image stays on this Mac until the user sends a
message with it.

The user-facing name is **Window capture**. Setting keys, IPC channels, test ids and file names keep
the internal `appshot` identifier so stored settings carry over unchanged.
`tests/retired-feature-names.test.mjs` checks display copy case-insensitively, including UI text, shared shortcut labels, help and website prose. Code identifiers, imports and comments are outside its scope.

## Setting

- **Settings → Computer Use → Window capture**: a switch (`AppSettings.appshotEnabled`, default `false`)
  and, while it is on, a shortcut recorder (`AppSettings.appshotShortcut`, default
  `CmdOrCtrl+Shift+2`, shown as ⇧⌘2). It uses the same recorder, validation and conflict
  checks as Quick Entry (`specs/desktop-windows.md` §3): system combinations, Orvlet's own
  shortcuts and the Quick Entry shortcut are refused, and Main reports when another app owns the
  combination ("in use").
- The setting is independent of **Computer Use** being on: window capture never gives the agent any
  capability. It is macOS only; elsewhere the rows are not shown.
- Main registers the global shortcut only while the switch is on (and not while any shortcut is
  being recorded), and unregisters the previous accelerator before registering a new one.

## Capture

```
keypress ─▶ Main: Screen Recording granted? (status only) ─no─▶ window: "permission missing" message
                 │ yes
                 ▼
            helper `frontmostWindow` ─▶ Orvlet itself or a forbidden app? ─yes─▶ window: message
                 │ no
                 ▼
            helper `screenshot {app: pid, windowId}` (JPEG, longest edge ≤ 2048)
                 ▼
            focus the last active Orvlet main window, send `AppshotCaptured`
                 ▼
            renderer: attach the image to the focused composer (or say that none is open)
```

- **Main owns it** (`packages/desktop/src/main/appshots/`): the shortcut, the permission check, the
  capture through the Computer Use helper (`specs/computer-use.md`, `frontmostWindow` and
  `screenshot` with `windowId`) and delivery to a window. There is no new capture path and no
  Electron `desktopCapturer`, which would show the system prompt.
- **Permission status only.** Main reads the Screen Recording state with
  `systemPreferences.getMediaAccessStatus("screen")`, which never prompts. The helper's capture
  also checks `CGPreflightScreenCaptureAccess` first and fails with
  `screen_recording_permission_missing` instead of prompting. Window capture never requests the
  permission. When it is missing the window shows: "Window capture needs the Screen Recording permission.
  Grant it to Orvlet in System Settings → Privacy & Security → Screen & System Audio Recording,
  then restart Orvlet.", with a button that opens that settings page.
- **Which window.** The frontmost app is `NSWorkspace.frontmostApplication`; its window is the
  first normal-layer window of that app in the window server's front-to-back order that is on
  screen and at least 40×40 points. When Orvlet itself is frontmost, nothing is captured and the
  message says to switch to the app first. The same apps Computer Use refuses (password managers,
  Keychain Access, the login window) are never captured (`app_forbidden`).
- **Delivery.** The image goes to the main window that window-level commands go to (the focused
  main window, else the one focused most recently; `specs/desktop-windows.md`), which is restored,
  shown and focused. The renderer adds it to the composer that
  currently listens for add-to-chat events (the focused task's composer) as a normal image
  attachment named `Window capture <App> <time>.jpg`; the user can remove it before sending. When no
  composer is open, the window says "Open a task to attach the window capture." and drops the image.
  When the delivery carries `appText`, the same composer also takes the text as an inspectable context chip (see "Include app text" above); a pending capture keeps its text with its image. A capture that no composer took is kept as pending on this device. It attaches, once, to whichever composer listens next: at
  launch if one already does, otherwise to the composer that mounts later (a restored task's composer after a reload, or a task
  opened after Settings). A composer announces that it listens (`orvlet:image-composer-ready`); the intake then offers each
  pending capture to it, and an attached capture leaves the pending list at once, so a second composer never gets it too (row 3151).
- The capture runs in the **capture helper**, the agent's Computer Use helper process, which is
  the only process that captures with ScreenCaptureKit (`specs/computer-use.md`, "One capture
  process"). A window capture waits behind an agent command already running in that helper; it is never
  interrupted by the agent and never interrupts it, and Main waits 12 s for the screenshot (above
  the helper's 10-second capture budget) so a slow capture does not end the shared helper. When the helper is missing (no Swift toolchain in the build) the
  message says window capture is unavailable in this build. Capturing does not show the Computer Use
  indicator, because no app is controlled. A second press while a capture runs is ignored.

## Include app text (row 3151)

With **Settings → Computer Use → Window capture → Include app text** (`AppSettings.appshotIncludeAppText`,
default `false`) a capture also attaches the front window's accessibility text: after the screenshot
Main asks the helper for `getAppState {app: pid, screenshot: false}` and formats the element tree as
indented `- role "title" value/description` lines, capped at 20 000 characters. The text rides to the
renderer on the same delivery (`appText`) and lands in the draft as a prompt context shown by an
inspectable chip: the chip's icon opens the text, and a sent message carries it to the provider
alongside the image.

- **Accessibility is asked only then.** Window capture keeps using the screenshot-only status checks for the
  image; only this switch makes Main touch the Accessibility permission. When it is not yet granted,
  the capture calls the helper's `requestPermission {kind: accessibility}` — the one place window capture
  can prompt — sends the image without text, and the next capture after the user grants it includes
  text. With the switch off, window capture never reads the accessibility tree and never prompt.
- **Failures never cost the image.** If `getAppState` fails, times out or returns nothing, the
  capture delivers the image alone; logs record only that text was skipped, never its content.
- The same forbidden apps and the same "never capture Orvlet" rules apply; the text comes from the
  same window that was captured.

## Capture a screen region (row 1844)

The composer's add menu also offers **Capture screen region**: Main runs macOS's region selection
(`screencapture -i -s`), and the chosen rectangle is attached as a PNG. See
`specs/browser-pane-refresh-2026-10.md`. Same Screen Recording rules as above: status only, never a prompt.

## Privacy

- One keypress captures one window. Nothing is recorded continuously, nothing is written to disk
  by Main, and nothing is sent anywhere until the user sends the message; then the image travels
  like any other attachment, to the provider the user selected.
- Logs record only that a capture happened and why it failed, never the image or window title.

## Verification

- `tests/appshots.test.ts`: shortcut registration off by default, reconciled on change, suspended
  while recording and never registered off macOS; the permission-missing path never calls the
  helper and the helper's own preflight never prompts; Orvlet-frontmost, forbidden apps and apps
  without a window are refused; a capture requests the exact `windowId` of the resolved process;
  delivery restores and focuses the command window; one capture per press.
- `packages/ui/test/appshotIntake.test.ts`: the renderer turns a delivery into an image file for
  the listening composer and says why when none listens or the capture failed.
- With **Include app text** on, `tests/appshots.test.ts` covers the exact helper sequence (`permissions` → `requestPermission` only while Accessibility is missing → `getAppState`), the 20 000-character cap and that a text failure still delivers the image; with it off no accessibility call is made.
- The Swift `protocol-tests.swift` cover front-window selection.
- A real capture needs Screen Recording granted to the Orvlet (or development Electron) binary and
  is verified by hand; without it only the "permission missing" path can be observed.
