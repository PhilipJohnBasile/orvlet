# Computer Use

## Goal

The agent can operate native apps on this Mac the way a person does: see which apps are running,
read the focused window's controls, look at a screenshot of that window, and click, type, press
keys, scroll and drag. Everything runs on this Mac through a helper that ships with Orvlet. There
is no vendor service, no helper download, no account and no network listener.

Computer Use is off until the user turns it on in **Settings → Computer Use**. It is supported on
macOS 14 or later in the desktop app with a local workspace. Everywhere else (Windows, Linux, the
web client, remote SSH/WSL/Docker workspaces) it reports "not supported" and registers no tools.

The retired placeholder (`packages/orvlet-cua`, the vendor helper installer, the permission drag
panel and the picture-in-picture session) is not part of this design and must not be restored.

## Processes and ownership

```
agent runtime (apps/orvlet-cli) ──stdio JSON-RPC──▶ Local Host (utility process)
    tools + approvals                                  setting gate, session routing
                                                            │ parentPort message
                                                            ▼
                                                     Electron Main
                                          supervisor, safety checks, indicator, stop
                                                            │ stdin/stdout JSON lines
                                                            ▼
                                            orvlet-computer-use (Swift helper)
                                         Accessibility, ScreenCaptureKit, CGEvent
```

- **Agent runtime** owns the tools, their schemas and the approval flow. It sends one
  `interaction/computerUseExecute` request per action to its Host.
- **Local Host** validates the request, rejects it when Computer Use is turned off, and forwards it
  to Main with the session and turn ids. It never talks to the helper.
- **Main** owns the helper process, the app safety checks, the operation indicator and the stop
  shortcut. It holds no session or task state beyond "which session/turn is currently acting".
- **Helper** performs one request at a time and keeps only the latest element snapshot per app.
- The **renderer** never talks to the helper. It reads status and asks for permission prompts
  through `IPlatformService` (`getComputerUseStatus`, `requestComputerUsePermission`,
  `openComputerUsePermissionSettings`, `stopComputerUse`, `onComputerUseStateChanged`).

## Helper

Source: `packages/desktop/native/computer-use/` (`main.swift`, `ElementActions.swift`,
`TextRecognition.swift`, `Protocol.swift`, `protocol-tests.swift`). Built by `packages/desktop/scripts/build-computer-use-helper.mjs` as part
of `prepare:runtime-assets` into `packages/desktop/resources/computer-use/orvlet-computer-use` and
packaged with `extraResources` at `Contents/Resources/computer-use/`. Without a Swift toolchain, or
on another OS, the build is skipped and Computer Use reports the helper as missing; nothing is
faked.

Because Main spawns the helper, macOS attributes Accessibility and Screen Recording to the Orvlet
app (in development: the Electron binary that runs Orvlet). The helper is a plain executable
without its own bundle, Dock icon or menu bar.

### macOS permission identity and recovery

The status remains the helper's actual non-prompting Accessibility and Screen
Recording preflight. An enabled System Settings switch is not a substitute for
successful preflight: macOS can retain the requirement for an older ad-hoc build.
Production replacements use stable Developer ID signing as specified in
`specs/local-macos-preview.md`; they preserve the app identifier and never reset
privacy grants or change tool approvals.

Main includes the running application bundle's `permissionOwnerPath` for both
packaged and development builds. Settings shows this exact copy of the app, and
when either permission is denied it explains how the user can remove the stale
entry, add this copy and quit/reopen Orvlet. Refresh uses the existing status hook;
Restart Orvlet uses the existing desktop relaunch command and quit barrier. Both
are explicit user actions. No permission is requested on refresh or relaunch,
no agent action is replayed and no user data is cleared. Switching from ad-hoc to
certificate signing requires one fresh user grant; future compatible signed
updates must be checked separately for persistence.

### Wire protocol (version 5)

- Transport: the helper's stdin and stdout, one UTF-8 JSON object per line. JSON escaping keeps
  payloads free of raw newlines. A line is at most 32 MiB. stderr carries diagnostics only.
- On start the helper writes `{"type":"ready","protocolVersion":5,"helperVersion":"…","osVersion":"…"}`.
  Main refuses a helper whose `protocolVersion` differs.
- Request: `{"id":<int>,"method":"<name>","params":{…}}`.
- Response: `{"type":"response","id":<int>,"ok":true,"result":{…}}` or
  `{"type":"response","id":<int>,"ok":false,"error":{"code":"…","message":"…"}}`. A line that
  cannot be parsed yields an error response with `id` absent.
- Requests are handled strictly in order; input actions never interleave.
- When a request ends the helper (it exits, times out or is stopped), requests queued behind it fail
  at once with the same reason instead of being written to the dead process; the next request
  starts a fresh helper.
- The helper exits when stdin closes. On ordinary app disposal, Main closes stdin only when the
  existing client has no admitted or queued requests and no pending response. It retains stdout,
  stderr and the actual child until `close`, and accepts idle disposal only after natural exit 0,
  no signal and both readers reaching EOF. The existing app-quit barrier awaits this disposal;
  idle EOF has no timeout kill or forced fallback. A failed natural close remains a failure.
- Closing an idle client refuses new request admission and controller disposal prevents creation
  of another helper. If the client reports admitted or pending work, idle closure returns an
  explicit busy result; controller disposal retains the existing immediate termination policy for
  that busy helper. User Stop, tool cancellation, startup failure and request timeout retain
  their existing immediate termination behavior. This distinction does not approve or replay any
  tool call, change the operation queue, or grant new Computer Use permissions. If no helper is
  running, the client reports `absent`; this is not evidence of a natural child exit.

| Method | Params | Result |
| --- | --- | --- |
| `ping` | – | `{pong:true}` |
| `permissions` | – | `{accessibility, screenRecording}` |
| `requestPermission` | `{kind:"accessibility"\|"screenRecording"}` | `{granted}` (shows the system prompt) |
| `resolveApp` | `{app}` | `{name, bundleId?, pid?, running}` |
| `listApps` | – | `{apps:[{name, bundleId?, pid, active, hidden, windows:[{windowId, title?, frame, onScreen}]}]}` |
| `openApp` | `{app}` | app info after it has launched and shown a window (≤10 s) |
| `getAppState` | `{app, screenshot?, maxElements?, maxImageEdge?}` | `{snapshotId, app, windowTitle?, windowWidth, windowHeight, coordinateSpace, elements[], truncated, screenshot?, screenshotError?}` |
| `screenshot` | `{app, maxImageEdge?}` | `{app, windowTitle?, coordinateSpace, screenshot}` |
| `click` | `{app, elementIndex? \| x,y, button?, clickCount?, modifiers?, background?}` | `{performed, x?, y?, after?}` |
| `typeText` | `{app, text, background?, elementIndex?}` | `{performed}` |
| `pressKey` | `{app, key}` | `{performed}` |
| `scroll` | `{app, direction, amount?, elementIndex? \| x,y}` | `{performed}` |
| `drag` | `{app, fromX, fromY, toX, toY}` | `{performed}` |
| `readClipboard` | `{maxChars?}` | `{text?, types[], characters, truncated, concealed}` |
| `writeClipboard` | `{text}` | `{performed, characters}` |
| `listMenuItems` | `{app, path?}` | `{path[], items:[{title, enabled, checked?, shortcut?, hasSubmenu}]}` |
| `selectMenuItem` | `{app, path}` | `{performed, path[]}` |
| `zoom` | `{app, x, y, width, height, maxImageEdge?}` | `{app, region, coordinateSpace, screenshot}` |
| `listDisplays` | – | `{displays:[{displayId, name, frame, visibleFrame, scale, main}]}` |
| `moveWindowToDisplay` | `{app, displayId}` | `{performed, frame}` |
| `setFullScreen` | `{app, fullScreen}` | `{performed, fullScreen, frame?}` |
| `resolveRegion` | `{app, elementIndex? \| x,y,width,height}` | `{rect}` (global points; for teach mode) |
| `recognizeText` | `{data, languages?}` (base64 JPEG/PNG) | `{text, lines:[{text, confidence}]}` (Vision; no permission; Main only, for Chronicle and the demonstration recorder, on a separate text recognition helper instance with a 120 s bound: `specs/chronicle-screen-memory.md`, "Text recognition helper") |
| `wait` | `{seconds}` (≤ 10) | `{performed}` |
| `batch` | `{app, actions:[{method, params}]}` (1–20) | `{completed, results[], failedIndex?, error?}` |
| `frontmostWindow` | – | `{app, window?}` (Main only, for window capture) |
| `focusedTextInput` | `{app}` | `{state: "editable"\|"secure"\|"none", role?}` (Main only, for global dictation; Accessibility read only, `specs/global-transcription-hotkey.md`) |
| `insertFocusedText` | `{app, text}` | `{inserted, method?: "accessibility"\|"keystrokes", reason?: "unverified"\|"no_text_field"\|"secure_field"}` (Main only, for global dictation; sets the focused text element's `AXSelectedText`, or types keystrokes when the element ignores that, and measures the element's character count and selection before and after; never returns text; additive to protocol 5, so an older helper answers `unknown_method`; `specs/global-transcription-hotkey.md`) |
| `findElements` | `{app, query?, role?, maxResults?, maxElements?}` | `{snapshotId, app, windowTitle?, coordinateSpace, matches[], matchCount, scanned, truncated, unresponsive?}` (additive to protocol 5; "Finding controls") |
| `findText` | `{app, query?, maxResults?}` | `{app, windowTitle?, coordinateSpace, lines:[{text, confidence, frame}], recognizedLines, matchCount}` (additive; "Finding controls") |
| `moveMouse` | `{app, elementIndex? \| x,y}` | `{performed, x, y, after?}` (additive; hover) |
| `performAction` | `{app, elementIndex, action}` | `{performed, action, background}` (additive; "Element actions") |
| `setValue` | `{app, elementIndex, value}` | `{performed, verified, valueAfter?, background}` (additive; "Element actions") |
| `focusedSelection` | `{app}` | `{state: "selection"\|"secure"\|"none", role?, element?, location?, length?, sha256?}` (Main only, for selected-text AI actions; Accessibility read only, never the text itself; additive to protocol 5, so an older helper answers `unknown_method`; `specs/selected-text-ai-actions-v153-row-1409.md`) |

`screenshot` also accepts `windowId` (from `listApps` or `frontmostWindow`) to capture that exact
window. `listApps` windows carry the `displayId` of the display that shows most of them.

Version 2 added the rows from `readClipboard` on; version 3 added `setFullScreen` and the drag
bounds check. Main refuses a helper of any other version left over from an older build
(`helper_unavailable`) instead of failing on the first new method.

`app` is a bundle identifier, an app name (case-insensitive, `.app` optional) or `pid:<n>`.

Error codes: `invalid_request`, `unknown_method`, `app_not_found`, `app_not_installed`,
`open_failed`, `no_window`, `no_snapshot`, `stale_element`, `app_not_frontmost`,
`accessibility_permission_missing`, `screen_recording_permission_missing`, `screenshot_failed`,
`response_too_large`, `menu_item_not_found`, `menu_item_disabled`, `clipboard_concealed`,
`display_not_found`, `drag_out_of_bounds`, `full_screen_unsupported`, `full_screen_transition_timeout`,
`full_screen_state_unavailable`, `app_unresponsive`, `action_unsupported`, `action_failed`, `value_unsupported`,
`internal`. Main adds `not_supported`, `helper_unavailable`,
`app_forbidden`, `app_read_only`, `stopped_by_user`, `disabled` and `timeout`.

### App state

`getAppState` reads the Accessibility tree of the app's focused window (else main window, else
first window) depth-first, up to `maxElements` (default 400, at most 1500), depth 40 and 5 seconds
(and never past 19 seconds after the request started, so Main's 25-second `getAppState` timeout is
not reached). Every Accessibility call is bounded: 1.5 s on the app element, 1 s on the window and
0.4 s on each element (elements otherwise start with the system default of several seconds per
call). An app whose main thread stops answering ends the walk at once: an element whose role read
times out is skipped (the result is then `truncated`), and when the window itself or the next
element times out too, the elements read so far are returned with `truncated: true` and
`unresponsive: true`; the tool then tells the model the list is partial because the app stopped
answering (rather than to raise `max_elements`). Accessibility requests queue behind a busy main
thread, so continuing would only spend the request's time on timeouts: against
`tests/fixtures/computer-use-slow-ax-fixture.swift` (an app that blocks its main thread on
Accessibility) the helper before 2026-10-06 spent up to 19.8 s of Main's 25 s, the 2026-10-06
helper 6.6 s and reported a placeholder `AXUnknown` window as a complete tree, and this helper
answers in about 2 s with `unresponsive: true` (`tests/computer-use-real-slow-ax.test.ts`, opt-in).
When the app does not answer the window question at all (the focused-window, main-window or
windows read times out), `getAppState` fails at once with `app_unresponsive` ("not answering
Accessibility … wait and call get_app_state again; if it stays this way, tell the user the app
seems frozen") instead of `no_window`, and the window title is not read again after the walk found
the app unresponsive.
Listing the windows (`SCShareableContent`) and capturing one (`SCScreenshotManager`) share one
10-second budget (`captureBudgetSeconds`); when it runs out the request answers with the tree and a
`screenshotError` (`screenshot_failed`). The deadline (`withDeadline`, `Protocol.swift`) returns
at that moment even when the ScreenCaptureKit call ignores cancellation; a task group, as used
before, waited for the stalled call (a 0.5 s deadline returned after 6.4 s in a probe), and listing
the windows had no bound at all. Worst case per phase: window at most 4.5 s (three app-element reads)
+ 2 s (window frame), capture 10 s, walk until 19 s after the request started plus one element's
reads (at most about 4.4 s), so the helper answers before Main's 25 seconds whatever the target or
the window server does.
CUA04 replay (row 778). On the helper wire (`scripts/replay-cua04-get-app-state.mjs` with
`tests/fixtures/computer-use-cua04-target.swift`, a two-window app as CUA04's `list_apps` showed)
the v218-era helper (source `22af674f1`) and this helper were sent CUA04's `listApps` then
`getAppState` against the target on screen, busy (blocking views), slow-but-answering (2-5.5 s per
attribute), hung, hidden, minimized, off screen, transparent and ordered out, with and without a
screenshot. The v218 helper answered every one within Main's 25 s (slowest 22.1 s,
slow-but-answering), so no target-app state reproduces the timeout. The one phase that helper (and
the helper before this change) left unbounded is ScreenCaptureKit's window listing. Through the real
desktop (`scripts/verify-computer-use-cua04-real-app.mjs`: source Electron app, Local Host, stdio
agent, Main's controller and its 25-second timeout, scripted model, `list_apps` then
`get_app_state`) a held listing reproduces CUA04's symptom exactly with the helper before this
change (`list_apps` answers, `get_app_state` fails `timeout` at 25.0 s) and this helper answers the
tree with `screenshotError` after 10 s. The hold is injected by a replay-only build
(`-D ORVLET_REPLAY_STALLED_SCREEN_CAPTURE`, `scripts/build-cua04-replay-helpers.mjs`; the listing
awaits a completion that never arrives; nothing is captured); the shipped helper is never built with
it. What held the listing in v218 (for example a system capture-consent alert) was not recorded and
is not reproduced; a cause outside the helper is not visible to these replays. The same real-desktop
fixture also shows the hung target answering `app_unresponsive`, the slow target a partial tree and
Orvlet's own window `app_forbidden`, every request well under 25 s.
Containers without text or actions are folded into their children. Accessibility tree walks (`collectTree`, `axOwningWindow`, and `findOptionChild`) track visited `AXUIElement` identities with `CFHash`/`CFEqual` and enforce a bounded maximum recursion depth (`defaultMaxTreeRecursionDepth`, 64, independent of folded structural depth), so cyclic accessibility graphs cannot infinite-loop or stack-overflow. Each element has an `index`
(stable only within this snapshot), `parent`, `depth`, `role`, `subrole`, `title`, `value`,
`description`, `identifier`, `frame`, `actions`, `enabled` and `focused`. Text is trimmed and
truncated to 300 characters. The value of a secure text field is never returned.

### Coordinates

The model works in **window coordinates**: origin at the top-left of the target window, one unit
per pixel of the latest screenshot of that window, or per screen point when no screenshot was
taken. Element frames use the same space, so a frame or a screenshot position can be clicked
directly. Screenshots are JPEG, captured from that single window with ScreenCaptureKit (a window
covered by another app is still captured; visible windows are preferred), longest edge at most
1280 px by default and never above the window's native resolution. Window enumeration (`windowServerWindows`, `frontmostWindow`) and ScreenCaptureKit window capture (`captureWindow`) filter out macOS ScreenCaptureKit / Control Center window privacy indicator pills (`isPrivacyIndicatorWindow`) so system privacy indicators are never enumerated or captured as target app windows. As defense in depth, the TypeScript window capture layer (`packages/shared/src/appshots.ts`, `packages/desktop/src/main/computerUse/computerUseAppshotCapture.ts`) mirrors the same privacy-indicator pill refusal (`isAppshotPrivacyIndicatorWindow`) and clamps helper AX element depth (`0..64`) and element counts (`<= 2,000`) before formatting text. An app whose only window
belongs to another process (TextEdit's launch-time Open panel) has no window to capture.

### Input

A left single click on an indexed control that offers `AXPress` (and is not a text input)
uses that accessibility action without activating or raising the app. A failed `AXPress` returns
an error; it never falls back to pointer events. Choosing an enabled menu item likewise performs
its `AXPress` without activation. Other ordinary input activates the app, raises its window and
confirms it is frontmost; otherwise it fails with `app_not_frontmost` and sends nothing.
Foreground typing stops as soon as another app comes to the front. Pointer input posts CGEvents
at the element centre or the given coordinates. Foreground text uses Unicode keyboard events
in short chunks, line breaks as Return. Key combos use US key positions (`cmd+shift+t`, `return`,
`escape`, `f5`, `⌘S`).

### Explicit background accessibility input (row 1389)

The existing click and type-text tools accept `background: true`. The request follows the same
runtime approval, Host admission, Main resolved-process safety checks and owned helper path.
Main remains the process owner; the helper retains only its existing latest app snapshot.
There is no background state queue, setting, new display, network operation or permission grant.

- A background click requires one latest-snapshot `element_index`, left button and one click.
  Coordinates, double clicks and pointer-button variants are rejected before dispatch. The native
  helper requires an enabled non-text control with `AXPress`; absent or failed support returns
  `background_action_unavailable` without activation, window raising or any pointer/key event.
- Background type-text requires an explicit latest-snapshot `element_index` identifying an
  enabled text field, text area, combo box or search field. Secure/password fields are refused.
  The helper writes only `AXSelectedText` when that exact element reports it as settable, inserting
  or replacing its selected range. It never overwrites the entire field, sets focus, presses
  Return, changes the clipboard or falls back to foreground typing. An unsupported attribute
  returns `background_action_unavailable`. The 10,000-character bound still applies.
- An `element_index` on type-text is valid only with `background: true`. Batches retain their
  original fields and reject these new options; callers issue individually approved background
  actions and inspect the app again afterwards. Keyboard shortcuts, dragging and scrolling keep
  their explicit foreground behavior.
- Protocol version 6 adds background non-Command keys and the approved-window identity re-check
  (row 2467); version 5 added the Main-only `focusedTextInput` read for global dictation, which must
  not type into a field it cannot classify. The current version is required before any command is
  sent: Main refuses an older helper, which could ignore `background` and activate the app (version
  4), lack `focusedTextInput` (version 5) or ignore the background key flag (version 5). Reverting
  source also requires its matching helper; settings and all user data are unchanged.
- **What changed around the action is reported.** Just before a background click, background
  type-text or a menu selection (which is always an accessibility press), the helper reads the
  frontmost app, the pointer location, the general pasteboard's change count and whether the
  target app has quit; it reads them again 150 ms after the action (`backgroundSnapshot`,
  `performBackgroundAction`, `observeBackgroundAction` in `Protocol.swift`). Reading them needs no
  permission and changes nothing. The result carries `background: { frontmostAppBefore,
  frontmostAppAfter, frontmostChanged, targetBecameFrontmost, pointerMoved, clipboardChanged,
  targetTerminated }`, which the agent validates (`ComputerUseBackgroundObservationSchema`) and
  states in plain English in the tool result (`computer-use-background-report.ts`): "Orvlet did not
  activate TextEdit; Mail stayed in front. The pointer did not move. The clipboard was not
  changed.", or, when something did change, "TextEdit brought itself to the front in response;
  Orvlet did not activate it.", "The frontmost app changed from Mail to Safari while the action
  ran; Orvlet did not change it.", "The clipboard changed while the action ran; Orvlet did not use
  the clipboard." and "TextEdit quit after the action." Nothing is corrected or retried: the
  helper never re-activates the previous app or restores the clipboard, because either would take
  over the user's focus or data. App names are stripped of control characters and bounded.
- **Failures.** Without Accessibility permission the action fails with
  `accessibility_permission_missing` before anything is read or sent. A target that quit before or
  during the action fails with `app_terminated` ("TextEdit quit before the background action
  completed. No pointer or keyboard event was sent."); the agent is told not to reopen the app
  unless the user still wants it.

The implementation sends no activation, focus or input-event operation on the background branch,
except the explicit non-Command key path of row 2467 (`CGEvent.postToPid`, which does not activate
the app or post to the event stream). A target app can independently open a window or change its
own focus in response to an AX action; the observation above reports it. Real app qualification
must demonstrate supported workflows while another app remains frontmost.
Source controls validate both schemas, the actual tool-to-Main payload, existing approval/Stop
behavior, old-helper refusal and the native no-fallback paths. Actual Accessibility permissions,
external-app selected-range editing, frontmost/focus and cursor preservation remain separate
acceptance gates. A supported AX subset does not qualify arbitrary background pointer operations.

### Finding controls

Two read-only searches let the agent locate a control without reading the whole tree, and find
text the accessibility tree does not carry. They are additive to protocol 5 (an older helper
answers `unknown_method`), need no new permission path and change no approval.

- **`findElements`** walks the target window like `getAppState` (same per-call bounds, same 19 s
  ceiling, same `unresponsive` handling) but reads up to 1500 elements by default and answers only
  the elements whose title, value, description or identifier contain the query (case, accents and
  width ignored; the whole query or every one of its words) and, when given, whose role or subrole
  is the requested one (`button`, `AXButton`, `text field`). A secure field's value never matches.
  At most `maxResults` matches are returned (default 30, at most 200) with the total `matchCount`
  and the number of elements `scanned`. The walk becomes the app's latest snapshot, so the returned
  indexes are valid for the next click or element action (the tool says they replace the indexes
  of the previous state). Frames stay in the coordinate space the model already uses for that app:
  the window origin is read again and the scale of the latest screenshot is kept (window points
  when there was none).
- **`findText`** is the on-device OCR fallback for canvas, web and custom views. It captures only
  the target window (ScreenCaptureKit, longest edge at most 2400 px, inside the same 10-second
  capture budget), runs Apple Vision text recognition on that image in memory, and returns each
  recognized line with its confidence and its frame converted from image pixels to global points and
  then into the app's current window coordinates (`visionBoxToImageRect`, `imageRectToWindowRect`
  in `Protocol.swift`), so the centre of a line can be clicked directly. No image is returned or
  kept, so it works for models without image input; the recognized text reaches the model like the
  element tree does (see "Privacy"). It needs Screen Recording and fails with
  `screen_recording_permission_missing` without it; Main waits up to 60 s because Vision may load
  cold, and the tool waits 90 s. Lines are filtered by the optional query like element text.

### Element actions

- **`performAction`** runs one allowlisted accessibility action on an indexed element of the latest
  snapshot: `press`, `show_menu`, `increment`, `decrement`, `confirm`, `cancel`, `pick`, `raise`,
  `scroll_to_visible`, `open` (`AXPress` … `AXOpen`). Any other name is refused before it reaches the
  helper, and an element that does not list the action fails with `action_unsupported` (naming the
  actions it offers) without sending anything. Like a background click it never activates the app,
  moves the pointer or posts a key, and it reports the same before/after observation (row 1389).
- **`setValue`** sets an indexed control's whole value through `AXValue`: the text of a text field,
  text area, combo box or search field, or the number of a slider, incrementor, stepper or level
  indicator. Secure and password fields, disabled controls, other roles and controls whose value is
  not settable fail with `value_unsupported` and nothing is changed. The value is at most 10 000
  characters. After setting it the helper reads the value back and reports `verified` (numbers
  compare numerically, text after trimming and line-ending normalization) and `valueAfter` (trimmed
  to 300 characters, never for a secure field); an unverified result tells the model the app may
  have changed or rejected the value. It never activates the app or posts keys, and reports the
  background observation. Because it enters text, setting a value in a terminal app is high risk
  exactly like typing into one (asks every time, reviewer hard limit, `isRiskierForResolvedApp`).
- **Hover** (`moveMouse`) brings the app to the front like other pointer input and moves the pointer
  over an element's centre or a window point without clicking, so tooltips, hover menus and hover
  states appear.
- **Click modifiers.** `click` (and a batch click) accepts `modifiers` (`cmd`, `shift`, `option`,
  `ctrl`; 1–4). The helper posts a modifier-state change, the click events carrying those flags,
  and a release, as a person holding the keys does. A click with modifiers never takes the
  accessibility-press shortcut, and `background: true` with modifiers is refused at every boundary.
  `click_count` 3 is a triple click. `scroll` accepts the same `modifiers` (shift scrolls sideways
  in many apps, cmd zooms in some), posted the same way.
- **Key repeat.** `pressKey` accepts `repeatCount` (tool field `repeat`, 1–50): the combo is pressed
  that many times 30 ms apart and stops with `app_not_frontmost` as soon as another app comes to the
  front. A repeated combo keeps the risk of the single combo (a high-risk combo asks every time).
- **Background keys (row 2467).** `pressKey` also accepts `background: true` for a combo without
  Command or Fn: the key is posted to the approved window's process with `CGEvent.postToPid` and no
  activation, raise or event-stream tap. The window identity from the latest `get_app_state` is
  re-checked immediately before each press; a moved, resized, replaced or closed window fails with
  `window_changed` and sends nothing. Command shortcuts stay foreground only and are refused by the
  schema and the helper. See `specs/computer-use-background-v153-row-2467.md`.
- **Focus restore (row 2467).** After a successful foreground `click`, `typeText`, `pressKey`,
  `scroll`, `drag` or `moveMouse`, the helper returns focus to the app that was frontmost before
  the action, but only when the target is still frontmost. If the user switched to another app
  while the action ran, focus is left where the user put it. Background actions take no focus and
  restore none.

### Action verification

About 120 ms after a foreground `click`, `typeText`, `pressKey`, `scroll`, `drag` or `moveMouse`
(not inside a batch, and not on the background branch, which has its own observation), the helper
reads, without changing anything and with every Accessibility call bounded to 0.5 s: which app is
frontmost and whether it is the target, the target's focused window title (at most 120 characters)
and window count, and the focused element's role and label (title, else description; never its
value). The result carries it as `after`; the agent validates it
(`ComputerUseActionObservationSchema`) and appends one sentence (`computer-use-action-report.ts`),
for example `After it: TextEdit is frontmost; window "Untitled"; focus on TextArea.` or
`After it: Finder is not frontmost (Safari is); later input may not reach it; …`. A malformed
observation is ignored. Nothing is retried or corrected.

### Drag bounds

Before a drag posts any event the helper converts both ends to global screen points with the app's
coordinate mapping and checks them against the target window's current frame and the connected
displays (`checkDragBounds`, `Protocol.swift`):

- The **start** must lie inside the target window (edges included). A drag that starts outside it
  would pick up another app's content, so it fails with `drag_out_of_bounds`, names the window's
  size in the current coordinate space and asks the model to read the app again.
- The **end** may lie outside the window (dropping a file onto another app or the desktop is an
  ordinary drag-and-drop), but it must lie on a connected display; an end point off every display
  fails with `drag_out_of_bounds`.
- Without a window frame (the app has no window) the drag fails with `no_window`.
- The same check runs for a drag inside a batch, so a batch stops at an out-of-bounds drag with
  nothing posted for it.
- The result reports whether the drop landed inside the window (`droppedInside`).

### Clipboard

`readClipboard` returns the general pasteboard's plain text, at most `maxChars` characters (default
20 000, at most 100 000), and the list of types on it. When the pasteboard carries
`org.nspasteboard.ConcealedType` (password managers mark copied secrets this way) the text is
never returned: the result has `concealed: true` and no text. `writeClipboard` replaces the
pasteboard with one plain-text item (at most 100 000 characters). Neither needs a permission.

### Menus

`listMenuItems` reads the app's menu bar through Accessibility (`AXMenuBar`): without `path` it
lists the top-level menus (File, Edit, …); with a path it lists the items of that menu or submenu.
`selectMenuItem` walks the same path and presses the last item (`AXPress`) after bringing the app
to the front. Titles match case-insensitively, `...` equals `…`, and surrounding whitespace is
ignored. A path that does not match fails with `menu_item_not_found` and names the titles that
exist at that level; a disabled item fails with `menu_item_disabled`. A path has 1–8 parts for
listing and 2–8 for selecting. Separators and items without a title are skipped.

### Zoom

`zoom` captures one region of the app's window at up to the window's native (Retina) resolution:
`x`, `y`, `width` and `height` are in the same window coordinates as clicks (the latest screenshot
or state of that app). The region is clamped to the window; an empty region fails with
`invalid_request`. The image's longest edge is at most `maxImageEdge` (default 1280). Zooming
never changes the coordinate space: positions inside the zoomed image are not click coordinates,
and the result says so.

### Displays

`listDisplays` lists the connected displays (id, name, frame and visible frame in global points
with the origin at the top-left of the main display, backing scale, and which one is the main
display). Choosing a display means moving the target app's window there: `moveWindowToDisplay`
moves the app's focused window onto the display with that id, keeping its relative position and
shrinking nothing (a window larger than the display is placed at the display's top-left). It needs
Accessibility, and it discards that app's element snapshot and coordinate mapping, so the next
action must read the app again.

`setFullScreen` puts the app's focused window into, or takes it out of, macOS full screen by
setting the window's `AXFullScreen` accessibility attribute (the same state as the green window
button and **View → Enter Full Screen**). It needs Accessibility and brings the app to the front
first. When the window does not support full screen (the attribute is missing or not settable) it
fails with `full_screen_unsupported`. After Accessibility accepts a change, the helper discards the
app's element snapshot and coordinate mapping, then waits up to 3 seconds for the current window to
report the requested state. It returns success and the new frame only after that state is observed;
it never treats a successful attribute write as proof that the app completed the transition. If
the state remains readable but does not reach the request, it fails with
`full_screen_transition_timeout`. If Accessibility cannot report the state, it fails with
`full_screen_state_unavailable`. Both errors tell the agent to refresh app state before acting,
because the window may have changed while the result was uncertain. Asking for the state the
window is already in performs nothing and returns that state. Orvlet never captures a whole
display: a display screenshot would include windows of every app, including those Computer Use
must never read.

### Batches

`batch` runs up to 20 actions on one app in order, in one request: `click`, `typeText`,
`pressKey`, `scroll`, `drag`, `selectMenuItem` and `wait`. Each action's params are those of the
method without `app`; the batch's app applies to all of them. On the helper wire each action is `{method, params}`; Main
converts the tool-facing flat action fields into `params` (`toHelperRequest`), and
`tests/computer-use-batch-wire-row-775.test.ts` fixes that shape. The batch stops at the first action
that fails and reports `completed`, the results of the completed actions, `failedIndex` and the
error. Stop, a timeout or a cancelled tool call ends the helper as for any request, so nothing of
the batch runs afterwards. Main validates every action and applies the app safety policy once,
for the batch's resolved app.

Schemas reject a batch before approval when its estimated action budget exceeds 230 seconds. The
estimate adds 15 seconds for each action, except `wait`, which adds its requested duration and one
second of action overhead; `typeText` adds a further 30 ms per character. It also includes the
helper's 80 ms pause between consecutive actions. A batch of 20 maximum waits therefore fits at
221.52 seconds. Main applies the same estimate as the helper deadline and refuses any direct
over-budget request before sending it to the helper. The CLI gives an admitted batch five seconds
for routing and cleanup, under its 235-second tool deadline. Cancellation and Stop continue to
terminate the helper immediately, regardless of the remaining estimate.

## Agent tools

Registered only when the session's runtime preferences report Computer Use as enabled and
supported. The tools are:

| Tool | Purpose | Approval |
| --- | --- | --- |
| `computer_use_list_apps` | Running apps and their windows | none (read-only) |
| `computer_use_open_app` | Launch or activate an app | per app |
| `computer_use_get_app_state` | Element tree (+ screenshot when the model accepts images) | per app |
| `computer_use_screenshot` | Screenshot of the app's window | per app |
| `computer_use_ground_target` | Suggest where a described control is in the app's window, using a local vision model, when the tree lacks its geometry (`specs/computer-use-local-grounding-v153-row-1413.md`); never acts | per app |
| `computer_use_click` | Click an element or a point | per app |
| `computer_use_type_text` | Type text | per app; into a terminal app every time |
| `computer_use_press_key` | Press a key combo | per app; high-risk combos every time |
| `computer_use_scroll` | Scroll | per app |
| `computer_use_drag` | Drag between two points | per app |
| `computer_use_wait` | Wait up to 10 s for the UI to settle | none |
| `computer_use_list_displays` | Connected displays | none (read-only) |
| `computer_use_move_to_display` | Move an app's window to a display | per app |
| `computer_use_set_full_screen` | Enter or leave full screen for an app's window | per app |
| `computer_use_list_menu_items` | Menus and menu items of an app | per app |
| `computer_use_select_menu_item` | Choose a menu item by path | per app; high-risk items and Paste into a terminal every time |
| `computer_use_zoom` | Higher-resolution image of a window region | per app (image models only) |
| `computer_use_batch` | Up to 20 actions on one app, stopping at the first error | per app; every time when any action would ask every time |
| `computer_use_highlight` | Teach mode: outline a control of an app with a note, no input | per app |
| `computer_use_clipboard_read` | Read the clipboard's text | every time |
| `computer_use_clipboard_write` | Put text on the clipboard | per project (`ComputerUseClipboard`) |
| `computer_use_find_elements` | Find controls by text and/or role; indexes valid for the next action | per app (read-only) |
| `computer_use_find_text` | On-screen text of the window by on-device OCR, with clickable frames | per app (read-only) |
| `computer_use_hover` | Move the pointer over an element or point without clicking | per app |
| `computer_use_perform_action` | One allowlisted accessibility action on an element, no activation | per app |
| `computer_use_set_value` | Set a field's or slider's value, read back to verify | per app; into a terminal every time |

- Screenshots are requested and returned to the model only when the selected model declares image
  input (`inputFormat.supportsImage`). Otherwise `get_app_state` returns the element tree as text,
  and `computer_use_screenshot` and `computer_use_zoom` fail with `images_unsupported`.
- Results are compact text: the element tree is rendered one element per line as
  `[index] Role "title" value=… (actions) @x,y,w,h`.

## Approvals and permission modes

- App-scoped tools share one permission rule key, `ComputerUse`, whose rule content is the
  normalized app argument (lowercased, `.app` removed). Approving **Always allow in this project**
  on any Computer Use prompt allows every Computer Use action on that app in that project. A rule
  under this key only matches built-in tools that declare it; an MCP tool cannot claim it.
- Apps in **Settings → Computer Use → Allowed apps** are approved in every project without a
  prompt. The runtime receives the list with the session's runtime preferences and refreshes it
  from every Computer Use response.
- Apps in **Settings → Computer Use → Read-only apps** (row 900) can only be looked at, never
  driven. Read-only actions on them (`getAppState`, `findElements`, `findText`, `screenshot`,
  `listMenuItems`, `zoom`, `highlight`, and the app-less `listApps`/`listDisplays` reads) are approved in every project
  without a prompt; every other action on the app (click, type, keys, scroll, drag, open,
  menu selection, window moves, full screen, and a whole batch) is refused with `app_read_only`
  before anything is sent to the app. The classification lives in `@orvlet/shared`
  (`classifyComputerUseAppAccess`, `isComputerUseReadOnlyMethod`); **read-only wins over the
  allowed-apps list and over a per-project always-allow rule**, so an app listed in both places
  stays read-only (fail closed). The runtime refuses from the app the agent names; Main refuses
  again from the resolved app's name and bundle id, so `pid:<n>` or another name for the same
  app cannot bypass it. The Host sends the current list with every execute request and refreshes
  the runtime's copy from every response, exactly like the allowed-apps list; an older Host that
  sends no list leaves Main's check with an empty list, and the runtime check still applies.
  Clipboard tools are not app-scoped and are unaffected.
- **Denied apps (row 1784).** Apps in **Settings → Computer Use → Denied apps**
  (`computerUseDeniedApps`, names or bundle ids) are never looked at or driven: any app-scoped tool
  call that names one fails before anything is asked, with `[app_denied]` ("… is in Settings >
  Computer Use > Denied apps … nothing was sent and the user was not asked"), reads included.
  Denied wins over Allowed apps, Read-only apps and a project always-allow rule. The tool's
  `validateInput` refuses first (no prompt), `execute` refuses again from the app the agent named,
  and Main refuses once more from the resolved name and bundle id (`pid:<n>` or another name for
  the same app does not get around it). The list rides the same channels as the read-only list
  (runtime preferences, every execute request and every response refresh it).
- **Fixed control tiers by app category (row 1784).** An approval grants a tier decided by the
  app's category (`computerUseAppCategory` / `computerUseAppTier`, `@orvlet/shared`), not by a
  setting:

  | Category | Apps (by name or bundle id) | Tier |
  | --- | --- | --- |
  | Browsers | Safari, Chrome, Firefox, Edge, Arc, Brave, Opera, Vivaldi, Orion, DuckDuckGo, Tor, Zen, Atlas, Comet, Dia and their variants | View only |
  | Trading apps | Robinhood, Webull, thinkorswim, TradingView, Interactive Brokers, E*TRADE, tastytrade, Coinbase, Binance, Kraken, MetaTrader, NinjaTrader, Fidelity, Schwab and similar | View only |
  | Terminals | The terminal list above | Click only |
  | IDEs and code editors | VS Code, Cursor, Windsurf, Zed, Xcode, Android Studio, JetBrains IDEs, Sublime Text, Nova, BBEdit, Emacs, MacVim, Eclipse, Kiro, Trae and similar | Click only |
  | Everything else | | Full control (still per-app approval) |

  **View only** allows the read-only methods, opening the app and waiting; every other method
  fails with `[app_view_only]` (use Browser Use for web pages). **Click only** also allows clicking,
  scrolling, dragging, menu choices and element actions, but `typeText`, `pressKey` and `setValue`
  fail with `[app_click_only]` (use Bash or the edit tools). A batch is refused when any of its
  actions is not allowed. These refusals come from the same three layers as Denied apps. A
  `pid:<n>` target has no category by name; Main judges it from the resolved app. Typing into a
  terminal is therefore refused outright, which replaces the earlier every-time ask for it.
- **Sessions started from the phone (row 1936).** In a task a paired device started
  (`specs/remote-control.md`, "Computer Use approvals expire") the prompt offers Allow once, Allow the
  app for 30 minutes and Deny; the 30-minute grant ends by itself and the app asks again.
- **Broad-reach warning (row 1784).** The approval prompt of Finder, a terminal, System Settings,
  Activity Monitor, Disk Utility, Script Editor, Automator or Shortcuts
  (`isComputerUseBroadReachApp`) carries an extra line under the risk text (`permission-warning`):
  "<app> reaches across this Mac: files, other apps, commands or settings. Allow it only if you
  want Orvlet to work there."
- Permission modes apply as for other tools: Build and Edit ask (unless allowed), Plan denies
  Computer Use actions (they are not read-only), YOLO runs without prompts.
- **High-risk key combos always ask**, in every mode, and cannot be always-allowed: `cmd+q`,
  `cmd+w`, `cmd+option+w`, `cmd+delete`, `cmd+shift+delete`, `cmd+option+esc`, `ctrl+cmd+q`,
  `cmd+shift+q`, `cmd+option+shift+q`, `cmd+option+delete`, `ctrl+cmd+power`-class combos, and
  anything with `cmd+option+ctrl`. The stop shortcut itself (`ctrl+option+cmd+.`) is rejected.
- **Typing into a terminal** is refused outright (click-only tier, row 1784). Before that tier existed it always asked, in every mode (YOLO included), and was not covered by
  **Always allow in this project** or the allowed-apps list, because typed text (a command followed
  by a newline) can run commands with the user's rights outside the command sandbox. Terminal apps
  are matched by name, bundle id or app path (`isComputerUseTerminalApp`, `@orvlet/shared`):
  Terminal, iTerm/iTerm2, Ghostty, Warp, Alacritty, kitty, WezTerm, Hyper, Tabby, Rio, Wave, xterm
  (XQuartz), Termius, Blink and cool-retro-term. Other actions on a terminal app (click, scroll,
  screenshot, ordinary keys) keep the per-app approval. The approval reviewer never auto-approves
  it (hard limit `computer_use_high_risk`). An editor's built-in terminal is not detected by app
  name; typing into such an app follows its per-app approval.
- The risk is decided from the app the agent names, before Main resolves it, so two rules keep a
  terminal from being reached by another name: an app named `pid:<n>` counts as a terminal for
  typing and pasting (they ask every time), and Main, after resolving the app, refuses
  (`invalid_request`, "Terminal is a terminal. Name it as …") an action that is high risk for the
  resolved app's name or bundle id but was not for the name the agent used
  (`isRiskierForResolvedApp`).
- **Reading the clipboard always asks**, in every mode (YOLO included), cannot be always-allowed,
  and the approval reviewer never auto-approves it (hard limit `computer_use_high_risk`): the
  clipboard can hold anything the user copied from any app. Like every always-asking action, it
  asks in plan mode too rather than being denied there. Writing the clipboard asks under the rule key `ComputerUseClipboard`
  (without rule content), so **Always allow in this project** covers later writes in that project.
- **Pasting into a terminal always asks**, like typing into one: `cmd+v`, `cmd+shift+v` and
  `cmd+option+shift+v` sent with `computer_use_press_key`, and a menu path ending in "Paste…"
  chosen with `computer_use_select_menu_item`, on a terminal app. Otherwise writing the clipboard
  and pasting would bypass the terminal typing rule.
- **High-risk menu items always ask**, in every mode: a last path part that starts with Quit,
  Force Quit, Close, Delete, Move to Trash / Bin, Empty Trash, Erase, Log Out, Shut Down, Restart,
  Lock Screen, Revert, Discard or Uninstall (`classifyComputerUseMenuPath`, `@orvlet/shared`).
- A **batch** uses the per-app approval of its app; it asks every time when any of its actions
  would (a high-risk key, typing or pasting into a terminal, a high-risk menu item), and the
  reviewer's hard limits apply to it the same way. The stop shortcut inside a batch rejects the
  whole batch before anything runs. The approval prompt lists the actions.
- Main refuses (`app_forbidden`) to act on Orvlet itself (its own process and bundle id),
  Keychain Access, the Passwords app, 1Password, Bitwarden, the system authentication agent and
  the login window, whatever the approval state, and leaves them out of `list_apps`. This keeps the
  agent from approving its own prompts or reading stored secrets.

- The allowed-apps list and the per-app rule cover the new app-scoped tools exactly like the
  existing ones; they never cover the clipboard tools, which are not app-scoped.

## Teach mode (highlight)

Parity row 778. The agent can teach the user a task step by step instead of doing it: it reads
the app (`computer_use_get_app_state`), outlines the control the user should use next with a short
note (`computer_use_highlight`), waits while the user does it (`computer_use_wait`), reads the app
again to check, and moves on.

- `computer_use_highlight { app, element_index | x, y, width, height, text, seconds? }` never sends
  input. Main resolves the app like any action (safety policy, forbidden apps), asks the helper for
  the region in global screen points (`resolveRegion`: the element's accessibility frame, or window
  coordinates through the same mapping as clicks), and shows the highlight.
- **What was outlined.** For an element index the helper also returns the element's live role and
  label (`element: { role, label? }`; the label is its title, else its description, trimmed to 80
  characters; never its value, so a secure field's contents cannot leak). The tool repeats it to the
  model ("Outlined element 3: AXTextArea (no label)") and asks it to read the app and outline the
  right control when that is not the control its note describes. A real 30B run (row 778) outlined
  a text area while its note said "Format menu"; the echo lets the model see such a mismatch.
- **The window moved since the last state.** An element index always uses the element's live
  frame. Window coordinates are relative to the window, so when the helper recorded the window
  element with the latest mapping (`get_app_state`, or a screenshot with Accessibility granted) it
  reads that window's live frame and, when it moved by half a point or more, shifts the mapping's
  origin by the movement (scale unchanged; `followMovedWindow` in `Protocol.swift`). The result
  carries `windowMoved: true` and the tool tells the model that the outline follows the window but
  coordinates from that state are stale for other actions, so it reads the app again. The stored
  mapping itself is not changed, so clicks by coordinates keep their existing behaviour. When the
  recorded window is gone or does not answer within 1 s, the highlight fails with `stale_element`
  ("call get_app_state again") instead of outlining the old place. Without a recorded window
  (Screen Recording only) the latest screenshot mapping is used as before. An outline already on
  screen does not follow a window that moves later; the next highlight does.
- **Overlay** (`packages/desktop/src/main/computerUse/teachOverlay.ts`, Main): one borderless,
  transparent, click-through (`setIgnoreMouseEvents`), non-focusable window at the screen-saver
  level, placed over the region plus room for the note; it draws a 3 px accent outline around the
  region and the note (at most 280 characters, shown as text, never as HTML) in a callout headed by
  a fixed, visible label "From the agent" (so the user never mistakes the note for a message from
  the app or the system), placed below the region, or above it when it would leave the display (`placeTeachCallout`). The page is
  a static document with no script and a CSP that allows nothing but inline style. It stays
  `seconds` (default 60, 2–60), until the next highlight replaces it, `text: ""` with
  `clear: true` removes it, or Stop Computer Use hides it. It never takes focus or clicks.
- Approval: the per-app Computer Use approval (`ComputerUse` rule key), like `zoom`. Plan mode
  denies it like every Computer Use action.
- Needs Accessibility for element frames (as `get_app_state`); window coordinates without an
  element work with the Screen Recording mapping of the latest screenshot. Nothing prompts.
- Verification: `tests/computer-use-teach.test.ts` (tool schema, approval, Main routing with a fake
  helper and a recording overlay, callout placement at every display edge, text escaping and
  clearing, Stop hiding the overlay); Swift `protocol-tests.swift` (`resolveRegion` params and the
  window-to-global conversion); `tests/computer-use-real-teach.test.ts` (opt-in
  `ORVLET_TEST_REAL_COMPUTER_USE=1`: real tool entries, Host bridge, Main controller and the built
  helper against `tests/fixtures/computer-use-teach-fixture.swift`; the region equals the control
  frame AppKit reports, by element index and by window coordinates; no input reaches the control;
  a user step is confirmed from `get_app_state`; Orvlet's own process is refused);
  `scripts/verify-computer-use-teach-real-app.mjs` (the real desktop, Local Host and agent with a
  scripted model: per-app approval, the real non-focusable Electron overlay over the real control,
  the model reads the changed app state). Both read the helper's non-prompting `permissions`
  first and stop when Accessibility is missing.
  `scripts/verify-computer-use-teach-textedit-real-model.mjs` (opt-in, `TEACH_MODEL_PORT` and
  `ORVLET_TEACH_USER`): the real desktop on a disposable home, a real local model behind a
  loopback recording proxy, and Apple's TextEdit on a disposable document (refused when TextEdit is
  already running, so the owner's documents are never touched). The model is asked to teach making
  the selected line bold and centered. The person is played by
  `tests/fixtures/computer-use-teach-user.swift`, which presses the TextEdit control under the
  centre of each outline through TextEdit's own Accessibility after bringing TextEdit to the front,
  as a person's click does (never through Orvlet or the helper);
  when the model ends its turn to let the person say the step is done instead of calling
  `computer_use_wait`, the simulated person, after doing the step, answers "Done. What's next?" in
  the composer (at most four times).
  It passes only when the model offered and used `computer_use_highlight` for at least two distinct
  outlines, called no tool that acts on app content (`computer_use_open_app`, filed with the
  observation tools, may bring TextEdit forward, but the document, selection and format bar must be
  unchanged until the person's first press), the outlines landed on bold and align center, TextEdit
  then shows the selection bold and centered, the model read TextEdit again before each next
  outline, no Computer Use call timed out, every overlay was non-focusable, and the window server
  (`CGWindowListCopyWindowInfo`, no titles or content) lists each overlay window on screen in front
  of the TextEdit window over the outlined control. Only when Screen Recording is already granted
  (checked without prompting) it also takes one still per step of only TextEdit's and this
  Electron's windows (ScreenCaptureKit with a window filter; nothing else on the screen is
  captured) and requires the amber outline on the border with TextEdit visible inside it.
  `ORVLET_TEACH_OWNER=1` runs the same walkthrough with nobody simulated, for the owner-present
  check (the owner answers the approvals, does each step and watches the outline).

## Operation indicator and stop

- While an action runs and for 4 seconds after the last one, Main shows a menu-bar item ("Orvlet is
  using <App>") with **Stop Computer Use**, and a small click-through pill at the top of the
  screen naming the app and the stop shortcut. Neither can receive clicks meant for the target app.
  Neither changes which app is frontmost: the pill (and the teach overlay) is shown inactive and
  made visible on all Spaces with `skipTransformProcessType`, because Electron otherwise turns
  Orvlet into a background process for a moment, which deactivates it and hands the front to
  another app (seen in the row 1389 real-app run).
- The global stop shortcut `Control-Option-Command-.` is registered only while the indicator is
  shown. Stop (shortcut, menu, or `IPlatformService.stopComputerUse`) immediately terminates the
  helper, which ends any in-flight input, fails pending requests with `stopped_by_user`, rejects
  every further action of the stopped turn, and asks the owning Host to interrupt that turn. The
  helper restarts on the next permitted request.

## Live preview

While the agent uses Computer Use, each main window shows a **Computer Use** panel docked at its
right edge with a live, low-frame-rate picture of the window the agent is acting on, the app's name,
and **Stop** (the same Stop as the menu-bar item and the shortcut).

- **Frames.** Two sources, both of the window the agent already targets and nothing else:
  - every screenshot the agent's own `screenshot` or `get_app_state` request returns (no extra
    capture);
  - while the panel is open and an app is being acted on, one refresh frame about every 1.5 s,
    taken with the helper's `screenshot` method (`maxImageEdge` 800) on the resolved process
    (`pid:<n>`). The refresh stops within one interval after the indicator hides, the panel is
    collapsed or the window closes.
- **One capture process.** Refresh frames are captured by the agent's own helper process, the
  only process that uses ScreenCaptureKit (see "One capture process" below). Main sends a refresh
  only while no agent command is in flight. A refresh already sent when an agent command arrives
  is answered first; the agent command then runs with its full deadline, because Main's deadline
  for a helper request starts when the request is written to the helper. A refresh is bounded by
  the helper's 10-second capture budget and Main waits 12 s for it, so a slow capture comes back
  as `screenshot_failed` and never ends the shared helper; a failed refresh never fails an agent
  action. Window capture (`specs/appshots.md`) captures through the same helper (`frontmostWindow`, then
  `screenshot` with `windowId`). A second instance of the helper binary, started when needed and
  ended 10 s after its last use (and on Stop and quit), still serves demonstration input capture,
  dictation's frontmost-app read, focused selection and typing into the frontmost app; it never
  captures. The permission path is unchanged: the same app-attributed Screen Recording
  permission applies.
- **Agent-first refresh admission.** Main marks an admitted agent command as in flight before
  activating its preview. A new background refresh is skipped while agent work is in flight; it
  does not wait in another queue or alter the agent's deadline. After asynchronous permission
  preflight, the preview rechecks the active actor, owner-window demand, agent activity, Stop,
  lock and quit (a generation counter) and the capture helper's identity before dispatching a
  screenshot. A cancelled/hidden/replaced preview or newly active agent therefore cannot admit
  that stale refresh. The panel remains visible and the ordinary periodic refresh can resume after
  agent work settles.
- **No prompt.** Before refreshing, Main reads the permissions with the helper's `permissions`
  method (`CGPreflightScreenCaptureAccess`, which never prompts). It never calls
  `requestPermission` for the preview. Without Screen Recording the panel says "The live preview
  needs the Screen Recording permission. Grant it in Settings → Computer Use." and shows only the
  app's name and **Stop**.
- **Delivery and failure behavior.** Main sends each valid frame
  (`{app, windowTitle?, mimeType, data, width, height, capturedAt, source}`) to the main windows on
  `orvlet:computer-use-preview-frame`, and the preview state (`idle`, `live`, `permission-missing`,
  `unavailable`) on `orvlet:computer-use-preview-state`. A refresh helper failure or a response
  without a valid image changes the active app's preview state to `unavailable`; the panel identifies
  that the last picture may be out of date and clears it. It also clears the picture when Screen
  Recording is missing. The next valid refresh frame restores `live`. These failures never delay or
  fail an agent action. Only the latest frame is kept, in renderer memory. Frames are never logged, written to
  disk or sent anywhere; they are not added to the conversation or the model request.
- **Panel.** It appears when an app is being acted on and hides 4 s after the indicator hides. It
  can be collapsed to a small chip (remembered per window in local storage) which stops the refresh
  frames; the agent's own screenshots still update the chip's tooltip-free thumbnail only when
  expanded again.
- **Verification.** `tests/computer-use-preview.test.ts` with a fake helper that returns images:
  frames from agent screenshots, refresh frames only while acting and subscribed, the permission
  check without a prompt (`requestPermission` is never called), refresh frames, window capture and the
  agent's `findText`, `screenshot` and `getAppState` all running in the one capture helper with no
  second helper started, a slow refresh delaying the next agent action only until the helper
  answers it, a failed refresh not ending the helper, stop and dispose ending the refresh.
  `tests/computer-use-preview-admission.test.ts` covers the admission fences.
  `tests/computer-use-real-elements.test.ts` ("find_text and screenshots answer while the live
  preview refreshes the same window", opt-in `ORVLET_TEST_REAL_COMPUTER_USE=1`) runs the built
  helper with the preview wanted and refreshing at its normal 1.5 s interval: four rounds of
  `find_text` and `screenshot` must succeed (the first within Main's 60 s, the rest within 10 s)
  while refresh frames keep arriving.

### One capture process

On the development Mac (macOS 27, 2026-10-20) ScreenCaptureKit window captures stall when two
processes of the helper capture: after a second helper process has captured or tried to capture,
`SCScreenshotManager.captureImage` in either process does not finish within the 10-second budget
(window listing still succeeds) until one of the processes exits. Each capture ran strictly after
the previous one finished, so this is not an overlap of two captures in flight. This is what made
`find_text` fail with "The window capture did not finish within 10 seconds" in the app while the
docked preview refreshed the same window from its own helper process (installed 2026.10.20 and
source-desktop acceptance runs, step 7; reproduced headlessly with the built helper). The
underlying system cause is not established.

Main therefore sends every request that captures (`getAppState` with a screenshot, `screenshot`,
`findText`, `zoom`, live-preview refreshes and window captures, which include Chronicle's frontmost
capture and the demonstration recorder's screenshots) to one helper process, the agent's helper.
The text recognition helper (`recognizeText`) and the observation helper above never capture.
When the agent's helper ends (Stop, lock, a timeout or cancellation) the next capture starts a new
one, so at most one live process captures at a time.

Orvlet's own captures in that helper (live-preview refreshes and window captures) send `observeOnly: true`
with `screenshot`: the helper returns the image but leaves the app's coordinate mapping, mapped
window and element snapshot as the agent's last request left them. Without it, an 800-pixel
preview refresh replaced the agent's mapping, so `find_text` reported frames in another scale and a
refresh between `find_text` and a click re-scaled the click (found on the installed app 2026-10-20:
the cmd-click on recognized text landed outside it). `tests/computer-use-preview.test.ts` and
`tests/appshots.test.ts` assert the flag. On the installed app,
`scripts/acceptance/computer-use-real-app.mjs` (allowlist and approve legs) pauses the scripted
model 3 s before that cmd-click, records the preview frames Main delivers (metadata only), and
requires a refresh frame captured between find_text's result and the click, with the click still
landing inside the text.

## Permissions (macOS)

- Accessibility is required for everything except `list_apps`, `open_app`, `list_displays`, the
  clipboard and screenshots. Screen Recording is required for screenshots, zoom and window titles.
- Settings shows both states, re-checks them live (on focus and every 2 seconds while the section
  is open), offers **Request** (the system prompt) and **Open System Settings** for each, and says
  honestly when a restart of Orvlet is needed after granting.
- In development the permission belongs to the Electron binary
  (`node_modules/electron/dist/Electron.app`), so it must be granted to that app.

## Demonstration input observation

Manual demonstration recording has its own opt-in event-observation session. It starts only from
the demonstration recorder's **Start recording** action; it does not change Computer Use's tool
approval, allowed-app, or control behavior. The helper preflights Accessibility with
`AXIsProcessTrusted()` and Input Monitoring with `CGPreflightListenEventAccess()` and never asks
macOS to show a permission prompt. If either is missing, it refuses to start and directs the user to
System Settings → Privacy & Security. The event listener is removed on Stop, lock, sleep, and helper
exit. It records no typed characters, clipboard data or accessibility values; secure fields and
protected apps are excluded at the helper boundary. Its bounded queue is drained by Main over stdio
and filtered again by the demonstration recorder's Chronicle window policy.

While observation is active, `drainDemonstrationInputCapture` returns the
`DemonstrationInputEventBatch` produced by `onMain`: it snapshots the queued events and dropped
count, clears the queue, and resets that count inside the same main-thread closure. If observation
is not active, it fails with `manual_input_capture_not_started` before draining.

## Privacy

- Screenshots and element text leave the Mac only inside the model request to the provider the
  user selected. When that provider's base URL is not on this Mac or the local network, the
  settings section and the composer indicator warn that screenshots and window contents are sent
  to that cloud provider.
- Screenshots are kept in the session history like other tool results, on this Mac only. The
  helper writes nothing to disk.
- No telemetry: approvals, targets and timings are logged only locally, without screenshots or
  typed text.

## Composer entry

`V4ComposerComputerUseEntry` sits in the composer's Options row. It is hidden on a desktop without
Computer Use support, on the web client and for remote workspaces (a path on this Mac is not a
remote workspace identity). For a supported local workspace it has four states:

- **off** (`computerUseEnabled` is false): a muted "Computer Use: off" chip. Clicking it opens
  Settings → Computer Use through the pending-section intent and changes nothing; it never turns
  Computer Use on and requests no permission. Its label is the first composer label to collapse
  (`COMPOSER_COLLAPSE_PRIORITY.computerUseOff`).
- **needs-permission** (on, Accessibility not granted), **ready** and **active** (an app is being
  acted on; clicking stops the run), as before.

When the Tool settings popover's Computer Use switch is turned on and the Accessibility permission
is not confirmed, the row says so at once with an **Open settings** link to Settings → Computer Use.
The link only navigates; macOS permissions are still granted by the user in System Settings.

## Settings

`AppSettings.computerUseEnabled` (default `false`), `AppSettings.computerUseAllowedApps`
(string list, default empty) and `AppSettings.computerUseReadOnlyApps` (string list, default
empty; row 900 — see "Approvals and permission modes" above). Enabling applies to sessions created
or resumed afterwards; turning it off also makes the Host reject every further action immediately.

## Acceptance

1. With Computer Use off, no Computer Use tool is registered and the Host rejects the method.
2. On macOS with the helper built, `list_apps` works without any permission; `get_app_state`
   without Accessibility fails with `accessibility_permission_missing`, not a fabricated tree.
3. The settings section reflects the real Accessibility and Screen Recording state and updates
   after the user changes it in System Settings.
4. The first action on an app asks for approval; **Always allow in this project** stops further
   prompts for that app only; high-risk keys and typing into a terminal app still ask
   (`tests/standalone-computer-use.test.ts`).
5. The stop shortcut halts an in-flight `type_text` and the turn ends.
6. A model without image input never receives a screenshot.
7. On Windows, Linux, web and remote workspaces the section says "not supported" and no tools are
   registered.
8. Clipboard read asks every time in every mode; clipboard write can be always-allowed per project;
   cmd+v into a terminal and "Paste" chosen from a terminal's menu ask every time; a batch with any
   such action asks every time (`tests/standalone-computer-use.test.ts`). Typing or pasting into a
   terminal addressed as `pid:<n>` asks every time, and Main refuses it when the agent reached the
   terminal by a name the risk check does not know (`tests/computer-use-gaps.test.ts`).
9. A menu path, a zoom region, the display list and a batch round-trip through the helper protocol
   (Swift `protocol-tests.swift`) and through Main's validation and safety policy with a fake
   helper (`tests/standalone-computer-use.test.ts`). Real menus, the window list, zoom images and
   batches are qualified by `tests/computer-use-real-menus-zoom-batch.test.ts` (opt-in,
   `ORVLET_TEST_REAL_COMPUTER_USE=1`, after `pnpm --dir packages/desktop prepare:computer-use`): the
   `computer_use_*` tool entries, the Host bridge, Main's controller and the real helper client
   drive the built helper against a disposable AppKit app
   (`tests/fixtures/computer-use-menu-fixture.swift`) that reports its own menu actions, typed text,
   Return, clicks, window number and frame. It lists top-level menus, a menu and a submenu (enabled,
   disabled, checked, shortcut, submenu flags), chooses items by case-insensitive path (AppKit
   confirms each action), refuses a disabled and a missing item without firing an action, matches
   the listed window to AppKit's window number and frame, zooms into a red half and a blue half of
   the window and checks the returned pixels, and runs a mixed batch in order (click, type, Return,
   menu, wait, click), a 20-action batch, and a batch that stops at its third action. It reads the
   non-prompting `permissions` method first and skips when Accessibility (and, for zoom, Screen
   Recording) is not already granted; it never asks and captures one window of its own fixture,
   never a display. Window coordinates are screenshot pixels (points x display scale). Multi-display
   moves and the clipboard are covered elsewhere (item 11 and the clipboard tests).
10. A drag that starts outside the target window, or ends off every display, is refused with
    `drag_out_of_bounds` before any event is posted; a drop outside the window but on a display
    is allowed (`checkDragBounds` in `protocol-tests.swift`).
11. `computer_use_set_full_screen` reaches the helper's `setFullScreen` through Main's app policy
    and per-app approval (`tests/computer-use-gaps.test.ts` with a fake helper). The real helper
    is qualified by `tests/computer-use-real-full-screen.test.ts` (opt-in,
    `ORVLET_TEST_REAL_COMPUTER_USE=1`, after `pnpm --dir packages/desktop prepare:computer-use`):
    the `computer_use_*` tool entries, the Host bridge, Main's controller and the real helper
    client drive the built helper against a disposable AppKit window
    (`tests/fixtures/computer-use-full-screen-fixture.swift`) that reports its own full-screen
    state and screen. It lists the real displays, moves the window to a second display when one
    is connected, enters full screen there (AppKit confirms), answers `none` when asked again,
    leaves full screen (original frame restored), moves the window back, refuses a window without
    full screen (`full_screen_unsupported`, the window never enters it), and Main refuses the
    same window as Orvlet's own process (`app_forbidden`). It reads the non-prompting
    `permissions` method first and skips when Accessibility is not already granted; it never asks.
    The agent → Host stdio hop and the approval sheet are not part of that test; the real app
    covers them: `scripts/verify-computer-use-full-screen-real-app.mjs` (fixture
    `tests/fixtures/computer-use-full-screen-real-app.mjs`) runs the source desktop with Computer
    Use on, a scripted model calling `computer_use_set_full_screen` on the same disposable window
    (on, then off), each call stopping at the per-app approval panel until Allow once, and the
    window's own AppKit events confirming the change. It checks Accessibility first through the
    helper's non-prompting `permissions` method and stops if it is missing.
12. An app in **Read-only apps** (row 900) can be looked at but never driven: every write command
    is refused with `app_read_only` before the host is asked, reads proceed without a prompt,
    read-only wins over the allowed list, apps in neither list keep the default ask, and the list
    persists (`tests/standalone-computer-use.test.ts`, `packages/services/test/settingsRecovery.test.ts`).
    In the real app, `scripts/acceptance/computer-use-real-app.mjs` has three legs
    (`ORVLET_CUA_ACCEPTANCE_LEG`): `approve` (neither list: every app-scoped call asks), `allowlist`
    (the fixture app in Allowed apps: the same ten calls run with no approval panel and AppKit
    confirms each effect) and `read-only` (the fixture app in Read-only apps and in Allowed apps:
    `find_elements` and `find_text` run without a prompt; `set_value`, `perform_action`, `hover` and
    `click` still show the per-app approval (the runtime's gate fails closed for writes), and after
    Allow once each is refused with the `app_read_only` text and the fixture's AppKit events record
    no input). The drive legs also sample the docked **Agent computer** panel in the renderer and
    require it to name the app and show real frames of its window, with no Screen Recording warning.

13. Finding controls, element actions, hover, click modifiers and action verification: strict
    contracts at the Host and tool boundaries, per-app approvals (terminal `set_value` every time,
    reviewer hard limit), read-only classification, Main routing to the resolved process with the
    safety policy, deadlines and the tool text (`tests/computer-use-elements.test.ts`); the pure
    matching, OCR box conversion, modifier parsing, action allowlist and value verification
    (`protocol-tests.swift`); the approval copy
    (`packages/ui/test/computerUseElementsPresentation.test.ts`). The real helper is qualified by
    `tests/computer-use-real-elements.test.ts` (opt-in, `ORVLET_TEST_REAL_COMPUTER_USE=1`, skips
    unless Accessibility and Screen Recording are already granted) against
    `tests/fixtures/computer-use-elements-fixture.swift`, as a model without image input: a button
    found among 24 decoys and pressed, a field set and confirmed by AppKit, a secure field refused, a
    slider incremented without pointer movement, drawn text absent from the tree read by OCR and
    cmd-clicked at its centre (AppKit sees the click inside the text with cmd held), and a hover that
    only enters the target. `scripts/acceptance/computer-use-real-app.mjs` runs the same workflow
    through the desktop app, its Local Host, the stdio agent and the approval panel, on the source
    desktop or on the installed app as its own responsible process, and writes a receipt (the script
    header lists the owner steps).
14. Web scraping (row 300, the "web scraping" part of the computer controller): one agent run in
    the source desktop app (isolated profile, one Electron process, scripted model, no dev server)
    extracts page content two ways, and `tests/fixtures/computer-controller-web-scraping.row300.mjs`
    compares what came back with known values. (a) A `node_repl` browser cell, after the normal
    approval, opens a loopback catalog page in a built-in browser agent tab and reads it with
    `domSnapshot()` and locator `allTextContents()`; the snapshot must hold every known value and
    the table rows and list items must match exactly (one value is a per-run nonce). (b) `WebFetch`,
    after its approval, fetches `https://example.com` (WebFetch refuses loopback and private
    addresses, so this leg needs a public host and the network); the page markdown sent to the
    extraction request and the tool result must both hold the page's heading and first sentence.
    The scripted model stands in for the extraction model by returning the page content it was
    given, unchanged, so the checked text is the fetched text. Neither leg needs a TCC grant.
14. Web scraping (the third leg of a "computer controller": desktop automation, screenshots, web
    scraping; ledger row 300). Pages are scraped with Orvlet's built-in browser (Browser Use,
    `specs/browser-use.md`) and `WebFetch`, not with Computer Use, so this leg needs no Accessibility
    or Screen Recording grant, no account and no key. `scripts/acceptance/computer-controller-web-scraping.mjs`
    runs one isolated source-desktop task (disposable home, `--use-mock-keychain`, voice and Computer
    Use off, one Electron process, no dev server) with a scripted OpenAI-compatible model on
    127.0.0.1 that does no inference. The agent (1) opens a deterministic page, served on an
    ephemeral 127.0.0.1 port only for that run, in a new in-app browser tab with `mcp__node_repl__js`
    and lists the tabs; (2) reads that tab back by id with `tab.playwright.domSnapshot()` and locator
    text reads: a four-column inventory table whose last row exists only after the page script
    runs, and a supplier list; (3) calls `WebFetch` on `https://example.com/`. `WebFetch` refuses
    loopback and private addresses (`webfetch-egress-guard.ts`), so this step needs a public host;
    its extraction request to the model is answered by a deterministic parser over the markdown
    `WebFetch` produced (the fetch, the egress guard, the HTML-to-markdown conversion and the
    approval are Orvlet's own code). Every call stops at the approval panel and runs after Allow
    once. It passes when the values read back from the snapshot and from the locators equal the
    page's known values, and when `WebFetch`'s markdown and the tool result the model received carry
    the same heading and first paragraph as an independent fetch of the same URL by the script. The
    receipt (`receipt.json`, `transcript.json`, `dom-snapshot.txt`, screenshots) records the tool calls,
    each comparison and pass/fail; exit code 2 means the public host was unreachable and nothing was
    launched. The comparison helpers are covered by
    `tests/computer-controller-web-scraping-extract.test.ts`, including against `WebFetch`'s real
    converter. Not covered by this leg: a real model's choice of tools, sites that need sign-in, and
    the installed signed app.

### Request phase diagnostics

The native helper emits bounded phase records to stderr through Main's existing helper logger.
Each record contains only the numeric protocol request ID, an allowlisted phase/boundary and
monotonic elapsed milliseconds. No method supplied by the caller, app identity, title, path,
image, tree value, parameters or error text is included. The observer belongs to one request;
it does not introduce shared mutable request state or parallel execution. Completed and failed
scopes emit an end record; a terminated or hung scope may retain only its begin record. An end
record establishes return from that scope, not successful capture. Diagnostic sink failure is
ignored and cannot change the public reply. Stdout envelopes, screenshot policy, approvals,
serial ownership and existing request deadlines are unchanged.

Main also emits bounded helper correlation records. The helper client owns a process-start ordinal
that increases across all Computer Use clients in this Main process, including restarts. Controller
and live-preview owners assign the immutable `agent` or `preview` role before first request; other
clients remain `unassigned`. Records contain only that role, ordinal, numeric protocol request ID,
allowlisted dispatch/settled/timeout or native phase/boundary, and Main monotonic milliseconds.
No caller method, PID, identity, parameters, result, error text or raw stderr is copied into these
additional records. A phase record joins only its emitting helper instance and numeric request.
Settlement means the client promise resolved or rejected, not that a native screenshot succeeded.
Diagnostic sink exceptions are ignored. Existing stderr logging, public replies, helper queues,
preview admission, deadlines, approvals and process termination remain unchanged.


## Hide other apps while the agent works (row 1885)

Foreground control hides the other apps' windows and restores them when it ends, unless
**Unhide apps when finished** is off. See `specs/browser-pane-refresh-2026-10.md`.

## Reading window text and choosing options (row 2620)

Two Accessibility-only tools next to `computer_use_set_value`; neither activates the app, moves the pointer or
posts a key event.

- **`computer_use_read_text`** `{ app, max_lines? }` (read-only, like `find_elements`): walks the app's front window
  once and returns its visible text, one line per item, in reading order (at most 400 lines of 300 characters): static
  text; fields, popups, sliders and steppers as `label: value`; checkboxes, radio buttons and switches as
  `[x] label` / `[ ] label`; a table row (`AXRow`) as its cells joined by ` | `. Secure and password fields
  contribute nothing. The walk becomes the app's latest snapshot, so a following element index is valid. It needs
  Accessibility only, not Screen Recording.
- **`computer_use_select_option`** `{ app, element_index, option }`: `AXPopUpButton`/`AXMenuButton` (opens the menu with
  `AXPress`, presses the menu item named `option`, case-insensitive), `AXRadioGroup`/`AXTabGroup` (presses the named
  radio button or tab), `AXRadioButton`, `AXCheckBox`/`AXSwitch` (`on`/`off`), `AXSlider`/`AXStepper` (a number) and
  `AXComboBox` (its text). It then reads the control back and reports `verified`, with the value read. A missing
  option fails with `option_not_found` after closing the menu; other roles fail with `option_unsupported`; secure
  and disabled controls are refused. A terminal app is not special-cased because no text is typed.
- Both are `ComputerUseCommand` methods (`readText`, `selectOption`); `readText` is read-only (allowed for read-only
  apps), `selectOption` is not. Main's timeout for `selectOption` is 15 s like `setValue`.
- Verified by `tests/computer-use-elements.test.ts` (schemas, read-only classification), the helper's
  `protocol-tests.swift` (line rendering of toggles, popups and table rows; option matching) and the opt-in
  `tests/computer-use-real-elements.test.ts` (step 7, real helper against the AppKit fixture: read_text lists a popup and
  a checkbox, select_option chooses "High" and turns the checkbox on, AppKit reports both).

