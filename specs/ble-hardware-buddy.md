# Hardware buddy (Bluetooth LE maker devices)

## Goal

A small Bluetooth LE device the user builds or buys (ESP32, M5Stack, micro:bit, Pico W, any board
that can run a GATT peripheral) shows Orvlet's agent status and has buttons to open the task that
needs attention or show Orvlet. It cannot approve or deny: a Bluetooth peer is not authenticated, so
an approval stays in Orvlet (or the hardware keypad, which is a local keyboard). Reference: Claude's Hardware Buddy. Local only: the
device talks to this Mac; there is no vendor service, cloud or firmware download.

## Orvlet Buddy GATT profile (version 1)

| Item | UUID | Properties | Content |
| --- | --- | --- | --- |
| Service | `4F52564C-0001-4B55-4444-590000000001` | advertised | — |
| Status | `4F52564C-0002-4B55-4444-590000000001` | write (with or without response) | UTF-8 JSON, at most 180 bytes: `{"mood":"waiting","need":1,"run":2,"t":"Deploy","v":1}`; `mood` is `idle`, `working`, `waiting` or `error`; `t` is the title of the task that needs the user (or runs), shortened to fit |
| Button | `4F52564C-0003-4B55-4444-590000000001` | notify | one byte: 3 open the task needing attention, 4 show Orvlet (1 and 2 are reserved and ignored) |

A device shows the mood (for example an LED color) and the title, and notifies a byte when a
button is pressed. Unknown bytes and longer payloads are ignored.

## Behavior

- **Settings → General → Hardware buddy** (macOS desktop): a switch (off by default,
  `bleBuddyEnabled`), **Scan** (10 seconds, only for devices advertising the Orvlet Buddy service),
  the devices found with **Connect**, and **Disconnect**. The chosen device id is saved
  (`bleBuddyDeviceId`) and reconnected at the next start while the switch is on.
- **Permission:** the helper creates its CoreBluetooth central manager only when it starts, which is
  only after the switch is on and the user presses Scan (or a device was chosen before). That first
  start is when macOS asks for Bluetooth (`NSBluetoothAlwaysUsageDescription`). If access is refused,
  Settings names System Settings → Privacy & Security → Bluetooth.
- **Status:** Main sends the combined state of every main window (the same summary as the companion
  pet, `specs/companion-pet-overlay.md`; windows report it while the pet or the buddy is on) to the
  connected device whenever it changes, and once on connect.
- **Connection readiness:** a device is reported as connected only after the Orvlet Buddy service
  exposes a writable Status characteristic (`write` or `write without response`) and a Button
  characteristic supporting notifications or indications, and CoreBluetooth confirms that button
  notifications are active. If a characteristic is missing or unsupported, or enabling button
  notifications fails, Main receives an error and the helper disconnects; Settings must not claim a
  usable connection. Writes with response are preferred when the device supports them. For writes
  without response, the helper retains the newest status while CoreBluetooth is not ready to send.
- **Connection changes:** CoreBluetooth callbacks from a device that was cancelled or replaced are
  ignored. If Bluetooth is off, unauthorized or unsupported, an outstanding scan ends so Settings
  can show the problem and the user can retry after fixing it. A pending connection to a saved
  device may wait for Bluetooth to become available.
- **Buttons** only do non-privileged things: open runs "next task needing attention", show brings
  Orvlet forward (the same Main actions as those hardware keypad keys). Open can bring a task that
  waits for approval to the front, like a notification click; the approval panel may then have
  keyboard focus, but its keyboard answers are ignored for the arming delay and need a fresh
  key-down (`specs/tool-approvals.md`, "Keyboard arming after focus changes"), so a key the user was
  already typing elsewhere cannot answer it; the buddy itself never can. No button approves, denies,
  chooses Full access or changes the mode; any other value (including an old firmware's approve or
  deny) is ignored and logged. A button press while no device is connected is ignored.
- Turning the switch off stops the helper (it disconnects). The helper exits when its stdin closes,
  so it never outlives Main.

## Processes and ownership

- `packages/desktop/native/ble-buddy/` (`BuddyProtocol.swift` pure commands, events, payloads;
  `main.swift` CoreBluetooth; `buddy-tests.swift`), built by `scripts/build-ble-buddy-helper.mjs`
  (`prepare:ble-buddy`, part of `prepare:runtime-assets`) into `resources/ble-buddy/orvlet-ble-buddy`
  and packaged with `extraResources`. Without a Swift toolchain it is not built and Settings says so.
- Main (`desktopBleBuddy.ts`) owns the helper and the device state; it ignores output lines from any
  helper that is no longer the active child. Commands are JSON lines on stdin
  (`scan`, `connect`, `disconnect`, `status`, `quit`), events JSON lines on stdout (`state`, `device`,
  `scan-done`, `connected`, `disconnected`, `button`, `error`).
- IPC: `orvlet:ble-buddy-get-state`, `-scan`, `-connect`, `-disconnect` (main frame only).

## Verification

- `buddy-tests.swift` (compiled and run by `tests/ble-buddy.test.ts`): command parsing and limits,
  the status payload (fits 180 bytes with long titles), button decoding, event lines, UUIDs.
- `tests/ble-buddy.test.ts` and `tests/ble-buddy-v153-row-780.test.ts`: the Main controller with a scripted helper process (nothing starts
  while off; scan, found devices, connect saves the id, status sent on connect and on change, only open and
  show passed on (approve, deny and unknown actions ignored) and only while connected, Bluetooth refused,
  a stopped helper's late output ignored after restart, turning off stops the helper, a missing helper,
  the settings defaults and the Settings text. `buddy-tests.swift` covers protocol parsing and which
  GATT characteristic capabilities satisfy the profile.
- Real app without the radio: `scripts/verify-ble-buddy-real-app.mjs` (fixture
  `tests/fixtures/ble-buddy-real-app.mjs`) runs the source desktop on a disposable home and puts
  a scripted stand-in at the development helper path (`resources/ble-buddy/orvlet-ble-buddy`, only
  when no built helper is there; removed afterwards), so Main's own `spawnBuddyProcess`, the
  Settings rows, the companion summary and the keypad actions are real. It checks off by default,
  no helper until Scan, Scan/Connect/Disconnect in Settings, the saved device id, the waiting
  status written for a task that needs approval, the open button bringing that task forward, an
  approve/deny press ignored while the approval stays pending, the status after the Mac approves,
  reconnection of the saved device after a restart without a scan, and turning the buddy off
  stopping the helper. CoreBluetooth and the Bluetooth permission are never used.
- Not verified here (owner): the real CoreBluetooth path and a device. Owner check: flash a board with
  the profile above (for example an ESP32 NimBLE sketch), turn the buddy on, Scan, allow Bluetooth,
  Connect, start a task and press the buttons.
