# Device tools: iOS Simulator and Android Emulator

## Goal

While building a mobile app, the agent can start a simulator or emulator the user already has,
install and launch the app, look at the screen, tap, swipe and type, open deep links and read the
device log. The user can watch the device screen live in the side pane.

Orvlet uses only tools the user already installed. It never installs, updates or configures Xcode,
the Android SDK, an AVD, `idb` or `AXe`, never accepts a license, and never starts Xcode's first-launch
setup. When a platform's tools are missing, its tool is not offered and nothing else changes.

Physical phones and tablets are not supported: every action targets a simulator (iOS) or an
emulator (Android, serial `emulator-<port>`).

## Ownership

```
agent runtime process (apps/orvlet-cli)
  detection + MobileDeviceManager (adapters/src/mobile-device/) ── one per process
    short commands (simctl, adb, axe/idb) ── own process group, parent-death watchdog, bounded
    emulator -avd …            ── long-lived child of the manager, watchdog
    adb server nodaemon        ── only when no adb server is listening, watchdog
  IosSimulator / AndroidEmulator tool handlers (core/src/tool/handlers/mobile-device*.ts)
    ── use MobileDevicePort only

Electron Main
  mobileDevices/ (list running devices, capture one screen) ── IPlatformService, local only
Renderer
  "Device screen" side pane tab ── polls captures while visible
```

- Core sees only `MobileDevicePort` (`contracts/src/tools/mobile-device.ts`). Handlers never spawn
  processes. The port is created in bootstrap (`bootstrap/src/app/mobile-device-runtime.ts`) and
  passed to the runtime as `mobileDevicePort`. The tools are registered for main sessions only (not
  subagents or workflow actors).
- A remote workspace's runtime runs on the remote host, so its tools detect and control that host's
  simulators and emulators, like its shell commands. The side pane viewer is offered only for
  local workspaces.
- Main owns no device or task state. It answers two renderer requests (list running devices,
  capture one screen) with short, awaited commands.

## Detection

Detection only checks that executables exist; it runs nothing.

- **iOS (macOS only).** `simctl` is found on `PATH`, else at `<developer dir>/usr/bin/simctl`,
  where the developer directory is `DEVELOPER_DIR`, else the target of `/var/db/xcode_select_link`
  (what `xcode-select -s` sets), else `/Applications/Xcode.app/Contents/Developer`. Orvlet runs
  `simctl` directly and never `xcrun`: on a Mac without developer tools the `/usr/bin/xcrun` shim
  shows the system dialog that offers to install them. If Xcode needs its license accepted or its
  first-launch setup, `simctl` fails and its message is returned as the error; Orvlet does not
  run `xcodebuild -license` or `-runFirstLaunch`.
- **iOS input.** `simctl` has no touch or keyboard input. Tap, swipe and type use `axe`
  (github.com/cameroncooke/AXe) or `idb` (fb-idb) when one of them is on `PATH` or in
  `/opt/homebrew/bin`, `/usr/local/bin` or `~/.local/bin`; `axe` is preferred. Without either,
  those actions fail with `input_unavailable` and a message that names both tools and says the
  agent can still use deep links (`open_url`), `launch`, and, when Computer Use is on, click the
  Simulator app window with the Computer Use tools. Nothing else is emulated.
- **Android.** `adb` is looked up on `PATH`, then `<sdk>/platform-tools/adb`; `emulator` on `PATH`,
  then `<sdk>/emulator/emulator`. `<sdk>` is `ANDROID_HOME`, else `ANDROID_SDK_ROOT`, else
  `~/Library/Android/sdk` (macOS) or `~/Android/Sdk` (Linux). The tool is offered when `adb` is
  found; `boot` additionally needs `emulator`.

## Agent tools

`IosSimulator` and `AndroidEmulator` each take an `action` and the fields that action needs.

| Action | iOS command | Android command | Approval |
| --- | --- | --- | --- |
| `list` | `simctl list devices available -j` | `adb devices -l`, `emulator -list-avds`, `adb -s <serial> emu avd name` | none (read) |
| `boot` | `simctl bootstatus <udid> -b` (boots and waits) | `emulator -avd <avd> -port <free port> [-no-window]`, then waits for `sys.boot_completed` | ask |
| `shutdown` | `simctl shutdown <udid>` | `adb -s <serial> emu kill` | ask |
| `install` | `simctl install <udid> <path.app>` | `adb -s <serial> install -r <path.apk>` | ask |
| `launch` | `simctl launch --terminate-running-process <udid> <bundle_id>` | `am start -n <package>/<activity>`, or `monkey -p <package> -c android.intent.category.LAUNCHER 1` | ask |
| `terminate` | `simctl terminate <udid> <bundle_id>` | `am force-stop <package>` | ask |
| `open_url` | `simctl openurl <udid> <url>` | `am start -a android.intent.action.VIEW -d <url>` | ask |
| `screenshot` | `simctl io <udid> screenshot --type=png <temporary file>` | `adb -s <serial> exec-out screencap -p` | none (read) |
| `tap` / `swipe` / `type` | `axe` or `idb` (see Detection) | `adb shell input tap`, `swipe`, `text` | ask |
| `key` | – | `adb shell input keyevent <key>` (home, back, enter, …) | ask |
| `logs` | `simctl spawn <udid> log stream --style compact [--predicate]` for `seconds` (1–15, default 5) | `adb -s <serial> logcat -d -t <lines> [filter specs]` | none (read) |

- `device` is the simulator UDID (iOS) or the emulator serial (Android) from `list`. `booted`, a
  device name or a physical device serial is rejected; `list` says which devices are running.
  Android `boot` takes `avd` (the AVD name from `list`) instead of `device` and returns the serial.
- Input is validated before any command runs: UDIDs are UUIDs, serials match
  `emulator-<4–5 digits>`, bundle ids and package/activity names use their platform's characters,
  URLs need a scheme, `app_path` must be an existing `.app` directory (iOS) or `.apk` file
  (Android). Every command is an argument vector; no local shell is involved. Android `input text`,
  `am start -d` and the other `adb shell` arguments are quoted for the device shell, and text
  spaces are sent as `%s`, so typed text cannot run device shell commands.
- **Coordinates** are the pixels of the latest screenshot of that device taken by the tool in this
  task. iOS screenshots are scaled to the device's points (the scale comes from the device type's
  `profile.plist`, `mainScreenScale`), which is the unit `axe`/`idb` use. Android screenshots are
  scaled to at most 1280 px on the long edge and taps are mapped back to device pixels. Before any
  screenshot, coordinates are device points (iOS) or pixels (Android).
- Screenshots are returned to the model only when the selected model declares image input;
  otherwise `screenshot` fails with `images_unsupported` and the other actions work.
- Results are short text: the device list is one device per line
  (`- iPhone SE (3rd generation) [booted] udid=… iOS 18.2`), actions confirm what ran, and failures
  carry the command's exit status and the last 2 KiB of its error output.

## Approvals

- `list`, `screenshot` and `logs` are read-only: no prompt, allowed in plan mode.
- Every other action asks. The prompt says which platform ("Allow Orvlet to control an iOS
  simulator?"), the action ("Install an app", "Tap at 120, 540") and its subject: the device (UDID,
  serial or AVD, which is what the rule stores; the prompt runs before any device lookup), the
  `.app`/`.apk` path, the bundle id or package, the URL or the text to type. It offers
  **Always allow controlling <device> in this project**. That stores
  `{ "toolName": "IosSimulator", "ruleContent": "<udid>" }` (or `AndroidEmulator` with the serial,
  or `avd:<name>` for an Android boot) and covers every control action on exactly that device.
  Deny and ask rules for the tool name apply as usual.
- **Full access does not skip these prompts.** Control actions declare `fullAccessAsks`: in Full
  access (yolo) they are evaluated like Build mode, so only a project rule for the device (or for
  the whole tool) lets them run without a prompt. Reason: installing and launching an app, and tapping
  through it, acts on a device outside the workspace and outside the command sandbox.
- Plan mode denies control actions. The approval reviewer may answer these prompts like other
  high-risk prompts.

## Processes and bounds

- Every command runs in its own process group behind the parent-death watchdog
  (`specs/process-lifecycle.md`). A timeout or cancelled tool call sends SIGTERM to the group and
  SIGKILL 2 s later. Timeouts: `boot` and `install` 180 s, `logs` its duration + 10 s, other
  actions 30 s.
- Output is bounded while it is read: 24 MiB for screenshots, 256 KiB for other commands, and the
  model receives at most 64 KiB (logs: the last 400 lines).
- `emulator` processes Orvlet starts are children of the manager in their own process group behind
  the watchdog: they end when `shutdown` is called or when the agent runtime process ends.
- adb talks to a server. When none is listening on `ANDROID_ADB_SERVER_PORT` (default 5037), the
  manager starts `adb -P <port> server nodaemon` behind the watchdog before the first adb command,
  so no daemonized adb server outlives Orvlet. A server that was already running (Android Studio's,
  for example) is used as it is and never stopped.
- iOS simulators are run by macOS's CoreSimulator service, not by Orvlet. A simulator the user
  booted (from Xcode, or one the agent's `boot` found already running) keeps running after Orvlet
  quits and is never shut down by Orvlet. A simulator the agent's `boot` started is owned by the
  session that booted it, and Orvlet shuts it down when the app quits, when that session is
  archived or deleted, and 10 minutes after its device pane was closed (detached) without being
  shown again (row 1808, `specs/browser-pane-refresh-2026-10.md`). A crash leaves it running.

## Device screen pane

- A side pane tab of kind `device-screen` (`specs/side-pane-layout.md`) shows one running device's
  screen. It belongs to the task and the workspace (`workspaceIdentity?.trim() || workspacePath`)
  and is identified by platform and device id. It is placed by the stored region preference like
  any other kind.
- The tab asks Main for one capture at a time (`IPlatformService.captureMobileDeviceScreen`): a JPEG
  from `simctl io … screenshot --type=jpeg` (iOS) or a PNG from `adb exec-out screencap -p`
  (Android). The next capture starts 0.5 s (iOS) or 0.3 s (Android) after the previous one finished,
  so the rate is modest and bounded by the capture itself (about 1.3 s per iOS capture measured on
  a 2026 Mac with Xcode 27, so under one frame per second).
  Capturing stops while the tab is not the selected tab of its region, the side pane is hidden, or
  the window is hidden or minimized, and resumes when that changes. A failed capture (the device
  is not running) shows the reason and is retried every 3 seconds while the tab is shown.
- Main never starts an adb server for the viewer. When none is running, Android devices are listed
  as unavailable.
- **Offer.** When a device tool call of the open task finishes successfully with `boot`, `launch`
  or `install`, and there is no device screen tab for that device in the task, the window offers
  it once ("iPhone SE is running. Show its screen?" with **Show screen**). Nothing opens without the
  click. The offer is not repeated for that device in that task while the window is open, and
  history loaded later (a call that ended more than a minute ago) is never offered.
- The side pane's add menu has **Device screen**, which opens a tab listing the running devices;
  choosing one shows it.
- **Input (Android emulators).** The viewer of an Android emulator accepts the user's own input:
  a click on the screen image is a tap, a drag of at least 8 CSS pixels is a swipe (its duration is
  the drag's duration, clamped to 100–3 000 ms), and **Back**, **Home** and **Recent apps** buttons
  send those keys. The image position is mapped to device pixels through the rendered image box
  (`object-contain` letterboxing removed; `mapDeviceScreenPoint` in `@orvlet/shared/mobile-devices`),
  and points outside the image are ignored. Main runs `adb -P <port> -s <serial> shell input tap
  <x> <y>`, `input swipe <x1> <y1> <x2> <y2> <ms>` or `input keyevent <KEYCODE>` through
  `IPlatformService.sendMobileDeviceScreenInput` (channel `orvlet:mobile-device-screen-input`), one
  bounded command at a time per device, after validating the serial (`emulator-<port>`), integer
  coordinates within 0–10 000, and a key from the fixed list. Main never starts an adb server for
  it. A new capture is requested right after the input finishes, so the result shows without
  waiting for the next interval.
- This input is the user's own action on a device they chose to view, like a click in an emulator
  window: it is not an agent tool call, needs no approval, and is not recorded in the task. The
  agent's device tools keep their approvals unchanged.
- **iOS simulators: live view with permissions, otherwise view-only.**
  - With Screen Recording and Accessibility granted and the Simulator window on screen, the pane
    streams that window and sends the user's taps and swipes. This uses Orvlet's own helper
    (`specs/ios-simulator-stream.md`).
  - Otherwise, the pane says why and shows the view-only `simctl` screenshots described above.
    `simctl` has no input. Orvlet does not use private CoreSimulator interfaces.
  - The agent's `IosSimulator` tool still taps through `axe`/`idb` when the user installed one.

## Privacy

Screenshots and logs leave the Mac only inside the model request to the provider the user chose,
like other tool results. `simctl` writes each iOS screenshot into a private temporary directory
(`orvlet-simshot-*` in the system temporary folder) that is removed as soon as the image is read;
`simctl`'s `-` (stdout) target is not used because some versions write a file named `-` into the
working directory instead. The viewer's captures stay in memory in the renderer. No telemetry.

## Verification

- `apps/orvlet-cli/packages/adapters/test/mobile-device.test.ts`: detection with fake `simctl`,
  `adb`, `emulator` and `axe` executables on `PATH` (and that detection runs nothing), argument
  vectors, device shell quoting, the temporary screenshot file, `input_unavailable` without
  `axe`/`idb`, the adb server rule (a watched `server nodaemon` only when none listens, stopped on
  close; an existing server is neither started nor stopped), output caps and a timeout that ends
  the whole process group.
- `tests/standalone-device-tools.test.ts`: `simctl`/`adb`/`emulator` parsing, quoting, the offer
  detection, no tool without detected tools, read actions do not ask (also in plan mode), control
  actions ask in Build and Full access and are denied in plan mode, a device rule covers exactly
  that device, input validation before approval, screenshot scaling and tap mapping.
- `packages/ui/test/deviceScreenSidePane.test.ts`: the device screen tab (open, dedupe, list
  replacement, task scope, region kind) and the prompts.
- `tests/device-screen-input.test.ts`: point mapping through a letterboxed image, the tap/swipe
  decision, and Main's input handler with a fake `adb` (argument vectors, serial/coordinate/key
  validation, iOS input without an active stream refused, no adb server started). With
  `ORVLET_TEST_REAL_EMULATOR=<avd>` it boots that AVD read-only and headless (`-read-only
  -no-snapshot -no-window -no-audio -no-metrics -dns-server 127.0.0.1`, airplane mode on; the shared
  session is `tests/fixtures/android-emulator-session.mjs`), waits until the launcher's workspace is
  on screen, sends Home, a swipe, a tap on an app icon, Back and Recent apps through Main's module,
  checks each effect on the device itself (the focused window from `dumpsys window` and the UI
  Automator tree: home workspace, app drawer, the tapped app focused, launcher again, overview), and
  shuts the emulator down. The earlier version only compared two captures; on 2026-10-06 its first
  capture was the "Pixel is starting…" screen and its swipe did not open the drawer, so a changed
  image alone did not prove that input had any effect.
- `scripts/verify-device-screen-emulator-ui.mjs` (opt-in, `ORVLET_TEST_REAL_EMULATOR=<avd>`): the
  source desktop in a disposable profile with `--use-mock-keychain`; Side pane → **Device screen**
  lists the running emulator, choosing it shows the live screen, and real pointer input on the
  rendered image (a drag, a click on an app icon at its device position mapped through the
  letterboxed image) and the **Home**, **Back** and **Recent apps** buttons reach the device through
  `IPlatformService` → Main → adb, each effect checked on the device as above; a click in the
  letterbox beside the image sends nothing.
- Real run (2026-09-26, Xcode 27, isolated scripts): `list`, `boot` (iPhone 17e, 23 s),
  `screenshot` (1170x2532 PNG, scale 3 from `profile.plist`), `launch`, `logs`, `tap` reporting
  `input_unavailable` (no axe/idb installed), `terminate`, `shutdown`; Android `list` with the SDK
  in `~/Library/Android/sdk` started and stopped its own `adb server nodaemon`. In an isolated
  Electron instance the renderer listed the booted simulator and captured its screen through
  `IPlatformService`.
- Real run (2026-09-29, Android emulator 35 arm64 AVD, `ORVLET_TEST_REAL_EMULATOR`): the AVD
  booted headless and read-only, Main's module listed `emulator-5580` as available, Home and a
  swipe from 85 % to 20 % of the 1080x2400 screen were sent through `sendInput`, and the capture
  after the swipe showed the app drawer opening (airplane mode on) instead of the home screen.
- Owner run (2026-09-30, independent local reproduction): `PATH=~/.local/node-v24.14.0/bin:$PATH
  ORVLET_TEST_REAL_EMULATOR=encore_api_smoke pnpm exec tsx --test
  tests/device-screen-input.test.ts` passed all 4 tests (0 failed, 0 skipped). The Android 35
  arm64 `encore_api_smoke` AVD ran headless, read-only and without snapshots as `emulator-5580`
  (1080x2400); the existing Main-module test captured the screen, sent Home, sent a swipe, and
  observed a changed frame. The test-owned emulator and ADB server were shut down. This exercises
  the production Main module against a real AVD; Electron renderer pointer-to-IPC acceptance was
  not run.
- Agent run (2026-10-06, same AVD, strengthened test): `ORVLET_TEST_REAL_EMULATOR=encore_api_smoke
  pnpm exec tsx --test tests/device-screen-input.test.ts` 4/4 (Home, swipe → app drawer, tap on
  Clock → `com.google.android.deskclock` focused, Back, Recent apps → overview). Then
  `ORVLET_TEST_REAL_EMULATOR=encore_api_smoke node --import tsx
  scripts/verify-device-screen-emulator-ui.mjs` passed 7/7 in the source desktop: the pane listed
  `emulator-5582`, a mouse drag on the image opened the drawer, a click on the Clock icon's mapped
  position opened Clock, and the Back, Home (from inside Clock) and Recent apps buttons had their
  effects on the device. In that disposable profile the list showed the serial, not the AVD name
  (`adb emu avd name` returned no name there); not investigated further.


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

## Local Device Panel MCP toolkit (WS-2F)

External agents and MCP clients connected through `orvlet mcp serve` (`specs/mcp-server-mode.md`)
may inspect and control local macOS simulators and emulators through four dedicated MCP tools:
`device_list`, `device_open`, `device_screenshot`, and `device_close`.

### Scope and ownership

- **Local macOS host only.** Only the local macOS device host (`hostId: "local"`) is supported for
  MCP tools (`iOS Simulator` and `Android Emulator` on this Mac). Any remote/SSH `hostId` is
  explicitly refused (remote SSH simulator hosts remain outside MCP scope). Existing built-in
  `IosSimulator` and `AndroidEmulator` tools (`mobile-device.ts`, row 2598) remain unchanged.
- **Main owns native process bindings, CLI handoff, and confirmation sheets.**
  `packages/desktop/src/main/mcpBridge/mcpBridgeDevice.ts` integrates with `mobileDevices/` to
  discover available local simulators/emulators, boot or shut down devices, capture PNG screens,
  format pinned `agent-device` CLI commands, and present explicit Main confirmation sheets before
  opening/booting or shutting down a device.
- **Renderer owns the visible Device panel.** `packages/ui/src/mcp-bridge/McpBridgeDeviceRequest.tsx`
  reports open `device-screen` side-pane tabs in the window, opens a device tab visibly for the
  target task/workspace on `device_open`, and closes/detaches it on `device_close`.
- **MCP server (`apps/orvlet-cli/packages/cli/src/mcp-serve/device-tools.ts`).** Validates tool
  arguments against `@orvlet/shared/mcp-bridge-device`, relays calls over the local Unix bridge,
  and formats structured JSON results (plus an MCP `image` content block for `device_screenshot`).

### Tools and approval gates

| Tool | Bridge method | Behavior | Main confirmation |
| --- | --- | --- | --- |
| `device_list` | `device.list` | Lists local iOS Simulators & Android Emulators, host capabilities (`ios`, `android`, `agentDeviceAvailable`), and currently open Device-panel bindings. | None (read-only) |
| `device_open` | `device.open` | Boots/opens the target local simulator or emulator, binds it visibly in the task's Device panel, and returns `{ hostId, deviceId, platform, name, state, openedInPanel, agentDeviceCommand, agentDeviceAvailable }`. | Always asks before opening/booting for external MCP |
| `device_screenshot` | `device.screenshot` | Captures a PNG of an open local device's screen and returns a bounded payload (`dataBase64` when within inline bridge budget, plus optional private `0600` temp `filePath` and PNG dimensions). | None (read-only on open device) |
| `device_close` | `device.close` | Detaches the device from the Device panel; when `shutdown: true`, also shuts down the simulator (`simctl shutdown`) or emulator (`adb emu kill` / watched process stop). | Asks when `shutdown: true` |

### Pinned `agent-device` CLI handoff (`AgentDeviceCommandBuilder`)

- `packages/desktop/src/main/mobileDevices/agentDeviceShim.ts` detects a locally installed
  `agent-device` executable (on `PATH`, `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, or an
  explicit `orvlet-agent-device` shim). Orvlet never downloads or auto-installs third-party CLI
  binaries.
- Every target is validated strictly before formatting (`isIosSimulatorUdid` for iOS;
  `isAndroidEmulatorSerial` for Android), rejecting shell metacharacters, whitespace, control
  characters, and invalid identifiers.
- Output arguments are POSIX single-quoted and pinned to that exact device (`--platform ios --udid
  '<UDID>'` or `--platform android --serial '<emulator-port>'`), with `agentDeviceAvailable`
  reporting honestly whether the executable exists locally.

### Failure semantics and verification

- Declining or letting a Main confirmation sheet time out returns `refused` without booting,
  opening, or shutting down any device.
- Calling `device_screenshot` on a device that is not open fails clearly, instructing the caller to
  call `device_open` first.
- Verification: `packages/desktop/test/mcpBridgeDevice.test.ts` (Main bridge handlers, confirmation
  gates, local-only host refusal, `AgentDeviceCommandBuilder` shell-injection safety) and
  `apps/orvlet-cli/packages/cli/test/mcp-serve-device.test.ts` (end-to-end `orvlet mcp serve`
  tooling for all four tools). Real Xcode/Android emulator execution remains a separate local host
  acceptance gate.
