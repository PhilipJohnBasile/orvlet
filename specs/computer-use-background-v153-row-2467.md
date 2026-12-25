# Background input to an approved window (ledger row 2467)

## Goal

Computer-use clicks, plain text and non-Command keys can target the exact approved app window
without bringing it forward. The window identity is re-checked immediately before each input, and a
foreground action's focus restore is skipped when the user switched apps while it ran.

## Approved window

`get_app_state` records the window it read: process id, window-server number, frame and title
(`WindowIdentity`, `AppSnapshot.window`). The identity comes from the Accessibility window and the
WindowServer entry that agree on the frame; the title is present only with Screen Recording.

Immediately before every background input (`click`, `typeText`, `pressKey`) the helper:

1. Re-reads the app's focused/main Accessibility window and its frame and title.
2. Requires the approved window number to still belong to the same process, at the same frame
   (within one point) and with the same title when both titles are readable.
3. For an element action, walks the element's Accessibility parents to its window and requires that
   window to be the approved one.

A moved, resized, replaced, closed or unreadable window fails with `window_changed` and sends
nothing. A snapshot that carries no identity fails with `window_identity_unavailable`. The old
`stale_element` check still runs first for indexes.

## Inputs

- **Click** and **plain text** keep the row 1389 accessibility branches (`AXPress`,
  `AXSelectedText`) with the identity checks above.
- **Non-Command keys** (`background: true` on `pressKey`): a combo without Command or Fn is posted
  to the approved process with `CGEvent.postToPid`, key down then up, 30 ms apart for repeats, with
  the identity checked before each press. The helper does not call `focus`, activate, raise or post
  to the event stream. Command and Fn combos are refused with `background_action_unavailable`; the
  tool schema refuses Command before the helper is reached. Without a snapshot the action fails
  with `no_snapshot`.
- Every background action still carries the row 1389 observation (frontmost app, pointer,
  clipboard change count, target terminated) read before and 150 ms after it.

## Focus restore

Foreground `click`, `typeText`, `pressKey`, `scroll`, `drag` and `moveMouse` remember the app that
was frontmost before they take focus. After the action and its `after` observation, focus returns to
that app only when the target is still frontmost. If the frontmost app is something else, the user
switched during the action and focus stays where the user put it. A previous app that quit is not
activated. Background actions take no focus, so they restore none.

## Tool surface

`computer_use_press_key` accepts `background: true` and forwards `background` to the helper's
`pressKey`. Its description tells the model that the app needs a fresh `get_app_state`, that keys
must not hold Command, and that the app is not activated. The result uses the background report
text (for example "Pressed tab in TextEdit. Orvlet did not activate TextEdit; Mail stayed in
front."). Batch actions stay foreground.

## Verification

- `packages/desktop/native/computer-use/protocol-tests.swift`: window identity match and refusals
  (other process, moved, resized, replaced, different title, missing title), `matchingWindowInfo`,
  background key support (text/shift/return/ctrl yes, Command and Fn no), `PressKeyParams.background`
  decoding, and the focus-restore decision (restore, user switched, no previous app, target already
  frontmost, previous app quit). All pass.
- `tests/computer-use-background-key.row2467.test.ts`: the tool schema refuses Command in the
  background and accepts it in the foreground, the command schema refuses it too, the tool forwards
  `background` and returns the background report, and source anchors hold the re-check before each
  background branch and the foreground-only restore. 4/4 pass.
- **Real helper run** (`tests/fixtures/computer-use-background-key-real-app.row2467.mjs`) against a
  disposable AppKit target, with Accessibility and Screen Recording already granted:
  `get_app_state` gave the window and indexes; a background click moved the target's window without
  changing the frontmost app, pointer or clipboard; the same snapshot then refused a background key
  with `window_changed`; a fresh snapshot delivered `tab` to the target without activation; plain
  text landed in the field without focus; a foreground press activated the target and focus
  returned to the app the user was in. 6/6 checks passed. Receipt:
  `docs/parity-workstreams/receipts/w64-20261030/2467/real-helper-run.log`.

## Not run

The "user switched during the action" skip is proven by the pure decision test, not by a real race
between the user and the helper. The Electron task surface was not driven in a window for this row;
the tool handler and native helper were run directly. Background key delivery is verified against
the AppKit target and the helper's observation; an arbitrary third-party app may still ignore or
route posted keys differently.
