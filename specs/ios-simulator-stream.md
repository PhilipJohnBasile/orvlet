# iOS Simulator Screen Stream

## Status and relationship

This specification extends the iOS Simulator portion of specs/device-tools.md. The current device-screen pane uses simctl screenshots at less than one frame per second and is read-only for iOS. Agent IosSimulator actions remain a separate, approval-gated runtime path.

## User behavior

- From a local desktop workspace, the user opens an existing Device screen tab for a booted iOS Simulator and sees a live view of the selected Simulator app window.
- The renderer requests a stream only while the tab is the selected tab in a visible side pane and the application window is visible. It stops the stream on tab/device/region change, pane hide, document hide, renderer teardown or Main shutdown.
- The latest frame replaces the prior frame. There is no replay, recording, screenshot file, task transcript entry or new preference.
- The user may tap or drag in the visible simulated display. A tap is a pointer movement under 8 CSS pixels; otherwise the gesture is a swipe. Input is converted through the latest stream frame mapping and ignored outside the simulated display region.
- No action is sent through the agent runtime. The user's direct pane action does not require an agent tool approval and does not grant one. Agent IosSimulator actions keep their existing approvals and axe/idb requirements.
- Android screen capture and input behavior stays unchanged.

## Ownership, protocol and order

- The renderer owns selected tab/device, gesture-in-progress, displayed frame and active stream id. Existing device tab identity remains workspaceIdentity?.trim() || workspacePath plus task id and device id.
- Electron Main owns stream process resources, input ordering and routing to the initiating renderer. It does not own task/session state. The native helper owns its temporary capture and validated Simulator-window mapping.
- Start uses a new unpredictable stream id. Main validates the iOS simulator UDID and binds the stream id to the requesting webContents. Stop only accepts that same requester and id. Input also carries the active stream id; an id from another window or an expired stream is rejected.
- The helper targets one Simulator app window matching the requested booted simulator and identifies the interactive guest-screen rectangle. If there is no exact single target, or if the screen rectangle cannot be proved, the helper fails closed rather than guessing or clicking another application.

## Simulator hosts

- Xcode 26 and earlier show simulated devices in Simulator.app (`com.apple.iphonesimulator`). Xcode 27 ships no Simulator.app; DeviceHub (`com.apple.dt.Devices`, `Xcode.app/Contents/Applications/DeviceHub.app`) shows them, either inline in its device management window or in a separate device window ("Open in New Window"). Observed on Xcode 27.0: the window owner is "Device Hub", the window title is the device name ("iPhone 18 Pro"; the Accessibility title adds " – iOS 27.0"), and DeviceHub shows one of the two windows at a time.
- The helper lists windows and their owning applications through ScreenCaptureKit. It does not rely on `NSWorkspace.runningApplications`, which omits DeviceHub because DeviceHub re-executes itself from a trampoline. It raises the owner through `NSRunningApplication(processIdentifier:)` and treats an application as frontmost when either NSWorkspace or the Accessibility focused application names its process.
- A window qualifies when its owner is one of those two hosts, it is on screen at the normal window layer, at least 100×100 points, and its title names the requested device exactly: the device name alone, or followed by " – ", " — " or " - " and a suffix, compared without case. A longer device name ("iPhone 18 Pro Max" for "iPhone 18 Pro") or a substring never qualifies; an absent or empty title never qualifies. Exactly one qualifying window across both hosts is required; none is `simulator_window_missing`, more than one (for example the same device in Simulator.app and DeviceHub) is `simulator_window_ambiguous`. No host running is `simulator_app_not_running`.
- The simulated display is the Accessibility element inside the window, covering at least 8% of it, whose aspect ratio matches the device display within 0.12 and which is an image, is labeled screen/display/device, or (DeviceHub) has the subrole `iOSContentGroup`. Elements with the same bounds are one target; different bounds are ambiguous and leave the stream view-only.
- The selection rules live in `native/ios-simulator-viewer/WindowMatching.swift` and are covered by `protocol-tests.swift`, run through `tests/ios-simulator-viewer-window-matching.test.ts`. A real tap and swipe through DeviceHub remain the real acceptance gate below.
- Frame events contain the stream id and a monotonically increasing sequence. Main routes frames only to the owning webContents. The renderer discards frames for old stream ids or with a sequence no newer than its last accepted frame.
- A per-device queue preserves pointer-event order. Input carries the displayed frame sequence; the helper accepts that frame only while it is no more than two captured frames behind, and rejects future or older sequences. Coordinates are bounded integers inside the mapped guest-screen rectangle; swipe duration is clamped to 100–3000 ms. The helper rechecks the Accessibility viewport before input, raises the matching Simulator app, and posts only the requested mouse down/up events.
- Frames are resized to at most 1280 pixels on the long edge, JPEG encoded, and delivered newest-only with adaptive ProMotion/power cadence: up to 60 frames/second on >=120 Hz ProMotion displays on AC power, 30 frames/second on standard 60 Hz AC displays, and 15 frames/second on battery or Low Power Mode, honoring an explicit `--fps` CLI override. Native and Main frame buffers are bounded. A full or slow consumer drops old frames instead of accumulating latency.

## Platform boundary and permissions

- Use the public macOS ScreenCaptureKit window-scoped stream API. Never capture the whole display. Do not use private CoreSimulator interfaces.
- Use the built-in native helper's CGEvent only for pointer events to the selected Simulator window. Never install axe/idb, launch a shell from the renderer, or send input through a model tool.
- Screen Recording is required to capture. Accessibility is required to post input. Check current permission state without silently prompting. If missing, leave the pane view-only, explain the permission, and offer the existing settings route or a user-invoked open-settings action.
- A missing simulator, unavailable helper, permission denial, mismatch/ambiguous window, missing interactive rectangle, sequence violation or helper exit is an actionable stream failure. Stop that stream and do not retry invisibly.
- The helper is a child of Main and ends on stop, renderer destruction or Main exit. It has no network listener and writes no screenshot or credential to disk.

## Helper location

- The helper is `orvlet-ios-simulator-viewer` in `resources/ios-simulator-viewer`:
  - In development: `packages/desktop/resources/ios-simulator-viewer`.
  - In the packaged app: `Contents/Resources/ios-simulator-viewer`.
- `prepare:ios-simulator-viewer` builds it as part of the runtime assets. The step is skipped without
  an existing Swift toolchain. It never runs `xcrun` and never triggers the developer tools'
  first-launch setup.
- Main passes the path to the stream manager. Before each start, Main checks that the file is
  executable. A missing helper fails the start with `viewer_unavailable` ("The iOS Simulator viewer
  helper is not installed.").

## View-only fallback

- A failed start, or a stream that ends with a failure, does not leave the pane blank. The pane
  says why: "Live view unavailable: <reason>". Where a permission is the reason, it also offers the
  permission action.
- The pane then shows the view-only screenshots of `specs/device-tools.md`:
  - It takes one `simctl io … screenshot --type=jpeg` at a time through `captureMobileDeviceScreen`.
  - The next screenshot starts 0.5 s after the previous one finished.
  - After a failed screenshot, the next attempt waits 3 s.
  - Screenshots pause while the tab or the window is hidden.
  - There is no input in this mode.
- `simctl` screenshots need no Screen Recording or Accessibility permission, so this mode works
  without any grant. Nothing asks for a permission.
- The fallback never retries the stream by itself. Showing the tab again, after it was hidden or
  replaced, makes one new stream attempt.
- Verification: `packages/ui/test/iosSimulatorScreenPane.test.tsx` covers the fallback after a
  failed start and after a stream error.

## Verification gate

1. Pure native protocol tests cover valid/invalid start, stop, input, stream id, sequence, coordinate mapping, bounds, and unknown methods.
2. Fake helper tests cover per-renderer delivery, one stream's stop not affecting another, ordered tap/swipe, stale id/sequence rejection, process exit, bounded frame input, and no input after teardown.
3. Renderer tests cover visible-tab lifecycle, newest-frame update, stale-frame drop, pointer mapping and input failure UI.
4. Focused JS/TS checks and architecture check run under the checked-out Node 26.12.0 toolchain.
5. Real acceptance uses a booted iOS Simulator with a visible test app and no axe/idb available. It records the simulator/Xcode runtime, granted Screen Recording/Accessibility permission, average frame cadence while the app animates, tap and swipe results, and before/after app screen evidence. It must prove the Orvlet pane itself receives the live stream and sends the input. A fake helper or native protocol test alone does not pass this gate.


## Viewer input lifetime

Each mounted device viewer is scoped to the exact workspace identity
(`workspaceIdentity?.trim() || workspacePath`), task, tab, platform and device. Replacing that scope
mounts a fresh projection: no old image, partially completed gesture, typed password, input error
or pending response is reused. Main remains the native stream/connection and input owner.

A pane or document that is hidden accepts no new pointer, swipe or key input. Pausing clears an
uncompleted gesture. A delayed input response may update only the still-current visible capture or
iOS stream lifetime; it cannot show an error, open a permission-settings action or wake a replacement
device. An iOS stream failure is terminal for that stream: late start acknowledgements and frames
cannot restore input. Direct user input retains the existing platform contracts and ordinary
permissions; no agent approval is granted or changed.

The VNC viewer handles a rejected connect promise as a visible connection failure with the existing
Reconnect action. When a live canvas loses focus, becomes inactive, replaces its session or unmounts,
it cancels the pending pointer animation frame and sends releases for its own held pointer buttons
and keys to that same session. This cleanup grants no new input and never targets the replacement
session. New input is ignored while inactive. Main connection ownership, rectangle acknowledgements,
password use, authentication, network access and session caps are unchanged.

Mounted delayed-response and pointer controls qualify renderer lifetime behavior only. Real iOS
Simulator/emulator/VNC host, native frame cadence, permissions and complete original row criteria
remain separate acceptance gates.

The native capture adapter converts its captured window rectangle explicitly to the protocol’s `ViewerRect` viewport and `ViewerWindowFrame` screen rectangle before mapping input. Coordinates are preserved; existing validity, stream lifetime, permission and changed-mapping checks remain authoritative. A successful native compilation is a packaging gate, separate from real Simulator acceptance.

Accessibility geometry accepts only values with the AXValue Core Foundation type identifier before conversion. Simulator window selection rejects absent or empty titles rather than interpreting them as a device match.

## Device controls and capture (row 1802)

Tap and swipe are the pointer input above. The pane adds these controls for a displayed simulator.

- **Hardware buttons and rotation.** Home, Lock, Volume up, Volume down, Rotate left and Rotate right
  are buttons in the pane. Main performs them through the injectable `SimulatorControlPort`. `simctl`
  has no command for them, so the shipped port refuses with "…not available through simctl in this
  version" and the pane shows that message. Nothing pretends the button worked. A host port that can
  press them (the native viewer helper, once it learns the keys) replaces the refusing one.
- **Device menu.** A menu lists iOS simulators from `simctl list devices -j` with the OS version
  ("iOS 18.2") and the boot state (Booted, Changing state, Shut down). Booted devices come first.
  Choosing a booted device replaces this pane's device (same tab, same session); shut-down devices
  are shown but cannot be chosen, because the pane never boots a device the agent or the user did not.
- **Capture.** Cmd+S (or the Screenshot button) saves a PNG; Cmd+R (or Record) starts a recording and
  the next press stops it, producing a `.mov`. Shortcuts act only while focus is inside a visible
  pane and are consumed there. One recording per device; a second start is refused
  (`already_recording`); stop without a recording is `not_recording`. Leaving the pane, a device change
  and quit finish a running recording.
- **Where files go.** Without a choice, inside the workspace at `.orvlet/simulator-captures/`. With
  **Choose folder** (the platform folder picker), in that folder. Both must be absolute paths without
  `..` segments; anything else is `invalid_request`. Names are
  `Simulator-<device>-<yyyy-mm-dd-hh-mm-ss>.png|mov` with the device name reduced to letters and digits;
  an existing file is never overwritten. The pane shows the saved path.
- **Detach.** The Detach button is the side pane's existing pop-out for this tab (row 1390). It is not
  offered in a window that already is a pop-out. The stream is owned by whichever renderer shows it.
- **Display settings.** Frame rate (5, 10 or 15 fps; 15 shows every frame, the stream's own cap) and
  resolution (longest edge 640, 960 or 1280 px) limit what the pane shows, not what Main captures.
  A lower frame rate keeps only the newest frame and shows it when due. They are kept in the window's
  local storage; invalid values fall back to 15 fps and 1280 px.
- **Agent badge.** While an `IosSimulator` tool call of the pane's task is running (and it names this
  device, or names none), the pane shows "Agent is driving this device". It disappears when the call ends.
- **Ownership.** Main owns simctl processes and recordings and accepts requests only from main and task
  windows on macOS. The renderer owns the chosen folder, display settings and which device the pane
  shows. Requests are validated in `@orvlet/shared/simulator-controls`. No approval is granted or
  changed: these are the user's own actions, not agent tools.
- **Acceptance scenario.** (1) Open the pane for a booted simulator; the menu shows its name, "iOS x.y"
  and Booted. (2) Press Cmd+S: a PNG appears under `.orvlet/simulator-captures/` and its path is shown.
  (3) Press Cmd+R, wait, press Cmd+R: a playable `.mov` appears. (4) Choose another folder and repeat; the
  files land there. (5) Set 5 fps and 640 px; the view updates about five times a second, smaller.
  (6) While the agent runs an `IosSimulator` action the badge shows. (7) Detach moves the pane to its own
  window. (8) Home, Lock, Volume and Rotate act on the device once a host port supports them.
- **Verification.** `tests/simulator-controls-row1802.test.ts` (validation, paths, names, menu parsing,
  settings, badge rule, Main service with a fake port) and
  `packages/ui/test/simulatorControlsPane.row1802.test.tsx` (pane with a fake platform). A real run needs
  a simulator runtime, which was not available when this was built; see the receipt.

## Tools drawer (row 3166)

The simulator pane has a **Tools** drawer for the open device (`SimulatorToolsDrawer`). It uses the same
`control` request path as the buttons (`tools-read`, `tools-appearance`, `tools-text-size`, `tools-permission`),
so Main validates every request (UDID, bundle id, closed value lists) before any `simctl` runs.

- **Appearance** (light/dark): `simctl ui <udid> appearance [value]`.
- **Text size** (twelve content sizes): `simctl ui <udid> content_size [value]`.
- **Per-app permissions** (calendar, contacts, photos, photos-add, media-library, microphone, motion,
  reminders, siri): `simctl privacy <udid> grant|revoke|reset <service> <bundle id>`. The app list is
  `simctl listapps`.
- **Read back.** After every change Main reads the value again from the device and returns it; the drawer shows
  that value, not the one that was asked for, and the drawer shows it as the control's own state (specs/clean-pro-ui.md
  phase 4b): the selected Light/Dark or Allow/Deny/Reset segment, the selected text size, app and service in the shared
  Select, and the location fields' text (the reported point is also on the row as `data-reported`); there is no separate
  "Read from the device" sentence. Appearance and text size come from `simctl ui`; a permission is read
  from the device's own permission database (`Library/TCC/TCC.db`, opened read-only with `sqlite3 -readonly`):
  allowed (2), denied (0) or ask (no row). A change whose read-back differs from the request is reported as
  `tools_not_applied`, never as success.
- **Layout.** Each setting is an inspector row (label on the left, control on the right). Home, Lock, Volume, Rotate,
  Screenshot, Record and Choose folder are icon buttons whose tooltips and accessible names are the verbs; the same
  eight device actions are command palette entries ("Device: Press Home", ...) while a Device screen pane shows a
  simulator.
- **Hidden controls.** A value the device does not report (a shut-down device, an unsupported runtime) leaves its
  control out. **Location** (row 3166): the drawer has latitude and longitude fields with **Set** and
  **Read from device**. `simctl location <udid> set <lat>,<lon>` sets the point; nothing in simctl reports it, so the
  read-back comes from the device itself: Main compiles a small probe app once with the user's Xcode toolchain
  (`xcrun -sdk iphonesimulator swiftc`, ad-hoc signed, kept in a temporary folder), installs it on the open
  device, grants it location (`simctl privacy`), launches it, reads the CoreLocation fix it writes to its own
  data folder (`simctl get_app_container ... data`), then terminates and uninstalls it, so the device is left as it
  was. **Set** reports `tools_not_applied` unless the device's reported point is within about 10 m of the one set;
  a device that reports no fix in 10 s reads as no location. Latitude is limited to ±90 and longitude to ±180.
  Without Xcode's simulator SDK the read fails with a plain message and the rest of the drawer is unaffected.
- Nothing is downloaded or sent anywhere; the probe is built from source shipped in Orvlet. A change affects the simulated device only.


## Capture cadence

The displayed live frame carries the native viewer’s optional target FPS and cadence reason. The viewer labels the rate Target FPS. Older helpers and snapshot fallback may omit both fields.

## Desktop polish controls

The simulator control protocol admits home_double for the app-switcher gesture. This contract change preserves existing button values. Actual gesture delivery depends on simulator adapter support.
