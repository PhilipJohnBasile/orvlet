# Background Computer Use (row 1389)

## Scope

For an already-running, user-approved app, three Computer Use operations run through
Accessibility without Orvlet activating, unhiding or raising the target app, moving the pointer,
posting mouse or keyboard events or touching the clipboard:

- `computer_use_click` with `background: true`: one indexed single left click on a latest-snapshot
  element that offers `AXPress` (not a text-entry role);
- `computer_use_type_text` with `background: true` and an `element_index`: the text replaces the
  selected range (`AXSelectedText`) of an enabled, non-secure text control;
- `computer_use_select_menu_item`, which is always an accessibility press.

Whether a particular app honors the action while another app stays frontmost is a real-app
acceptance question. The agent's existing Computer Use approval, per-app allow-list and Local Host
admission remain in force. The full contract is `specs/computer-use.md`, "Explicit background
accessibility input (row 1389)".

## Owner and behavior

The native Computer Use helper in Electron Main remains the single owner of native input. The
existing `click`, `typeText` and `selectMenuItem` commands remain the public entrypoints; no
parallel command, permission or session state is added.

- An eligible background action calls `AXUIElementPerformAction` / `AXUIElementSetAttributeValue`
  without `focus()`.
- If the action fails, the helper returns `background_action_unavailable` (or `app_terminated` when
  the target quit). It does not fall through to CGEvent input, since that fallback would activate
  the target app and take over focus.
- Coordinate clicks, non-pressable elements, right/middle/double clicks, foreground typing, key
  presses, scrolling and dragging retain their explicit foreground/focus behavior. Starting or
  opening an app is also outside this background-action scope.

## Reporting

Before and 150 ms after each background action the helper reads the frontmost app, the pointer
location, the pasteboard change count and whether the target quit. These reads need no permission
and change nothing. The tool result reports, in plain English, that the frontmost app, pointer and
clipboard stayed unchanged, or which of them changed (the target bringing itself forward is named
as such) and whether the target quit. The helper never re-activates the previous app or restores
the clipboard.

## Invariants and failure behavior

- User approval and the existing app policy are checked before a command reaches the helper.
- Background eligibility is based on the latest snapshot element and its current supported AX
  action. Stale element and Accessibility failures remain errors; without Accessibility permission
  nothing is read or sent.
- The AX branch sends no CGEvents and does not invoke the activation/raise helper.
- The helper never retries a failed background AX action as foreground input.
- This feature does not promise background pointer events or background keyboard shortcuts:
  `pressKey` keeps its foreground behavior. Non-Command background keys are row 2467
  (`specs/computer-use-background-v153-row-2467.md`).
- Orvlet's own operation indicator must not change the frontmost app either (see "Operation
  indicator and stop" in `specs/computer-use.md`): when Orvlet itself is the app the user works in,
  showing the indicator on the first action must leave it in front.

## Verification boundary

`tests/computer-use-background-v153-row-1389.test.ts` (source anchors of the native branches and
the observation functions, the report text, sanitizing and the click/type/menu tool outputs),
`packages/desktop/native/computer-use/protocol-tests.swift` (the observation logic and the encoded
result) and `tests/standalone-computer-use.test.ts` (schemas, approvals, Main routing, older
helper refusal). Runtime qualification additionally needs a Mac session with Accessibility granted
to the process that runs the helper, another app kept frontmost during control/menu actions, and
observation that the frontmost app, pointer and clipboard do not change while the user keeps
working. The source checks alone do not establish that real applications implement background
`AXPress` or `AXSelectedText` reliably.
