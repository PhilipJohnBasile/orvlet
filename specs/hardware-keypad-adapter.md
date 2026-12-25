# Hardware keypad

## Goal

A macro keypad (Codex Micro, a stream deck, any programmable USB or Bluetooth keypad) can drive
Orvlet: new task, Quick Entry, jump to the task needing attention, approve or deny the request on
screen, toggle panels. Reference: OpenAI's Codex Micro keypad. Such keypads present themselves to
macOS as keyboards and send ordinary key presses, usually F13–F24 or a modifier chord the user
programs; Orvlet binds those keys as system-wide shortcuts. It does not open the HID device, so no
driver, no vendor software and no Input Monitoring permission is involved.

## Behavior

- **Where:** Settings → General → **Hardware keypad** (desktop, macOS). A switch (off by default)
  and, while on, one row per action with **Set key** (press the keypad key; Escape cancels) and
  **Clear**. Rows show why a key is not active ("Another app or macOS already uses this key", bound to
  another action, not usable).
- **Keys:** Electron accelerators accepted by the Quick Entry rules: F-keys alone (F1–F24), or a
  key with ⌘/⌃/⌥; the macOS system shortcuts Quick Entry refuses are refused here too. One key per
  action and one action per key; invalid or duplicate entries are skipped.
- **Actions** (`@orvlet/shared/hardware-keypad`):
  | Action | What it does |
  | --- | --- |
  | Show Orvlet | brings the front main window forward (creates one if none) |
  | New task | the File ▸ New Task command in the front main window |
  | Quick Entry | toggles the Quick Entry panel (`specs/desktop-windows.md`) |
  | Next task needing attention | shows Orvlet and runs `nextAttentionTask` |
  | Approve / Deny the shown request | runs `approvePendingRequest` / `denyPendingRequest` **only when an Orvlet main window is already focused**, exactly like the keyboard shortcut; from another app the key only shows Orvlet on the waiting task (`nextAttentionTask`), so nothing is approved unseen; while the panel is still in its arming delay after that (or any other) activation the command is consumed without answering (`specs/tool-approvals.md`, "Keyboard arming after focus changes") |
  | Toggle sidebar / terminal | shows Orvlet and runs `toggleSidebar` / `toggleTerminal` |
  Window commands go to the front main window over `orvlet:run-window-shortcut-command`, the same
  path as the menu. No action can select Full access or change the permission mode.
- **Settings:** `hardwareKeypadEnabled` (default false) and `hardwareKeypadBindings`
  (`[{ action, accelerator }]`, at most one per action; an invalid stored list reads as empty).
- **Main owns registration** (`desktopHardwareKeypad.ts`): registers the valid bindings with
  `globalShortcut` while the switch is on, re-registers on every settings patch, unregisters all while
  any shortcut is being recorded in Settings and on quit. `orvlet:hardware-keypad-status` reports the
  registered and failed keys.

## Verification

- `tests/hardware-keypad.test.ts`: binding normalization (invalid, duplicate key, duplicate action),
  registration with a fake `globalShortcut` (off registers nothing, in-use keys reported, suspension
  and re-apply, dispose), each action's effect with fakes, the focus rule for approve/deny, the
  settings schema, and the Settings helpers.
- Owner check (a real keypad, no macOS permission): program a key to F13, bind it to New task, press
  it with another app in front.
