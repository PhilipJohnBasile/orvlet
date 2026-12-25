# Desktop app lock (v153, row 1025)

## Scope

Orvlet has no user accounts. Account security remains out of scope. Trusted contacts are a separate, local feature (`specs/trusted-contact.md`, row 1514): the user names one person and sends reviewed check-ins themselves from Mail or Messages; it neither uses nor changes the app lock. Parental controls and administrator-locked values use the existing managed-settings file (`specs/managed-policy.md`, row 847); this feature does not introduce another policy mechanism.

This feature is an optional, local macOS app lock. It unlocks only after the operating system authenticated the Mac's owner: Touch ID, a supported companion device such as Apple Watch, or the Mac login password. It never falls back to an approval dialog of its own.

## Owner authentication

Electron's `systemPreferences.promptTouchID` evaluates a biometrics-only policy. On its own it would leave a Mac without Touch ID (or with Touch ID unavailable, or locked out after failed attempts) unable to unlock, and it offers no password. The retained requirement names the Mac password as an alternative, so Main uses a small native helper, `orvlet-device-owner-auth` (`packages/desktop/native/device-owner-auth/main.swift`, built by `pnpm prepare:device-owner-auth`, packaged under `Resources/device-owner-auth` like the other Swift helpers). It first evaluates LocalAuthentication's `deviceOwnerAuthenticationWithBiometricsOrCompanion` policy. If that policy is unavailable or the user explicitly chooses the password fallback, macOS uses its `deviceOwnerAuthentication` sheet. A failed or cancelled prompt never grants access. The legacy helper entrypoint shares the same native policy. The helper and Main never see the password or the fingerprint; the helper reports only the outcome category (`success`, `cancelled`, `failed`, `unavailable`) through its exit status. It needs no entitlement. An earlier unlock is never reused (`touchIDAuthenticationAllowableReuseDuration = 0`).

- `status` (no prompt) answers whether the policy can be evaluated and which biometry exists. Main bounds it by five seconds.
- `authenticate <reason>` asks once. Main allows one prompt at a time and sends SIGTERM to a prompt that no longer matters (macOS screen lock, quit); the helper then reports cancelled.
- Main picks the authenticator for each attempt: the helper when its `status` is available, otherwise Electron's Touch ID when `canPromptTouchID()` is true (a build without the helper), otherwise none. With none, the lock stays engaged and Settings cannot turn it on.
- The sheet names the process asking (`orvlet-device-owner-auth`) and the reason "unlock Orvlet".

## Settings and ownership

- `appLockEnabled` is off when absent and remains off for existing profiles.
- `appLockIdleMinutes` defaults to five minutes and accepts 1–60 whole minutes.
- Settings are saved through the existing `setting.json` service. The existing managed-policy parser recognizes and locks these fields once they are part of the settings schema.
- These two settings are machine-local: they are omitted from the explicit remote-settings-sync allowlist. They are never applied to another host that may lack this Mac's Touch ID capability.
- Main owns the live lock state and the authentication calls. The persisted enabled/timeout values are configuration only; the lock state is intentionally memory-only and every enabled app launch starts locked.

## Window and event order

1. Main reads the effective settings (including managed policy) before creating or revealing the first app window.
2. If app lock is enabled on macOS, Main marks the app locked before any BrowserWindow can become visible, asks for owner authentication (Touch ID or password), and keeps every Electron window hidden until authentication succeeds. Newly created windows join the same lock state.
3. After successful authentication, Main restores only windows that were visible before locking or that requested to show while locked. Startup's normal first-painted-frame reveal continues to decide when a startup window is ready to show.
4. While enabled and unlocked, Main polls the operating-system idle duration. At the selected interval it marks the app locked, hides all Electron windows, then asks for Touch ID. A Touch ID cancellation or error leaves the app locked and hidden.
5. A macOS screen-lock event locks the app immediately, invalidates any authentication prompt already in flight and stops the helper's sheet. An availability check that completes after the screen lock does not open a prompt. Stopping the sheet is best effort: if it fails, Main logs a warning and the lock still engages (and disposal still completes). The OS unlock event may start a fresh Touch ID prompt, but does not itself unlock Orvlet.
6. A cancelled/failed prompt may be retried after Orvlet is activated again or macOS reports screen unlock. There is at most one authentication prompt in flight; if screen unlock arrives while an older prompt is finishing, Main retries after that prompt settles.
7. Turning the setting off while the app is unlocked stops idle monitoring. Lock state is not written to settings and is never sent to another process or remote workspace.

## Surfaces outside windows

Hiding windows is not enough: Main also shows task titles, commands and approval buttons outside them. While the app is locked, Main keeps all of them free of task contents and refuses every action that would act on a task. The lock state comes from the controller (`isLocked()`, `onLockStateChange`); none of these surfaces keeps its own copy.

- **Task notifications** (`desktopNotifications.ts`). A notification raised while locked shows only "Orvlet" and "A task needs your attention. Unlock Orvlet to see it." It has no Approve Once, Deny or Reply button and no reply field. Clicking it asks for Touch ID (`requestUnlock`) and selects the task in its hidden window, so the task is in front after a successful unlock. A button or reply on a notification shown before the lock, used while locked, is refused: nothing is relayed to the window, Main logs "ignored while Orvlet is locked" with ids only, and asks for Touch ID. The same refusal applies to a quick-chat reply from the companion pet overlay (`relayTaskNotificationAction`).
- **Orvlet Engine tool requests** (`orvletEngineApiToolsMain.ts`). While locked the notification says "A request is waiting in Orvlet." without the key name, tool or server.
- **Dock menu and menu bar extra** (`desktopNativeEdges.ts`). While locked they are built from an empty task summary: no task titles, no "needs you" or running entries, and no per-task items. New Task, Open Orvlet, Quick Entry and Quit stay; they open or create windows, which the lock keeps hidden, and Open Orvlet asks for Touch ID. The menus are rebuilt when the lock state changes.
- **BLE hardware buddy** (`specs/ble-hardware-buddy.md`). While locked the status sent to the device keeps the mood and counts and drops the task title (`t`). The full status is sent again after unlock.
- **Handoff** carries only an opaque task id (`desktopHandoff.ts`) and continuing it opens the task in a window the lock keeps hidden; it is unchanged.
- **Separately paired clients are out of the lock's scope.** Remote control devices (`specs/remote-control.md`), messaging channels (`specs/messaging-channels.md`) and other apps using Orvlet as an MCP server were each authorized by the user on their own terms; the app lock does not pause them. Spotlight entries exist only while the user turned that option on (`specs/shortcuts-and-spotlight.md`). The Settings description says that app lock hides Orvlet on this Mac.

## Background acceptance mode

`ORVLET_DESKTOP_BACKGROUND_ACCEPTANCE=1` (`specs/standalone-desktop.md`) never shows a native confirmation. In that mode the app lock never asks for Touch ID: it locks exactly as in a normal launch, logs "[app-lock] background acceptance mode: Touch ID is not requested; windows stay locked" once, and stays locked until the process ends. It never unlocks without Touch ID, so this is a refusal, not an authentication path. It lets an isolated acceptance run check the locked startup, new-window and relaunch paths without putting a Touch ID sheet on the owner's screen.

## Failure and recovery

- Owner authentication availability (the helper's `status`, or `canPromptTouchID()` without the helper) is checked before the setting can be enabled. If it later becomes unavailable while app lock is enabled, Main fails closed: windows stay hidden and no approval dialog or synthetic authentication is offered. A Mac whose Touch ID is unavailable or locked out still unlocks with the login password through the helper.
- A failed, cancelled, or rejected Touch ID or password prompt leaves all windows hidden.
- Unreadable settings. Main creates the controller from the effective settings before the first window can show. A `setting.json` that cannot be read or parsed yields the defaults plus the administrator's managed policy (the settings service behaviour in `packages/services/src/setting/settingService.ts`; managed policy per `specs/config-inheritance.md`), so a managed `appLockEnabled: true` still locks while a lock the user turned on in that unreadable file does not apply until the file is repaired. If reading the startup settings fails outright, Main reads the managed policy on its own and builds the controller from its `appLockEnabled`/`appLockIdleMinutes` only (`appLockSettingsFromManagedPolicy`, logged "[app-lock] startup settings are unavailable; …"); with no managed lock it starts unlocked. A deployment that needs a lock that survives a damaged `setting.json` sets `appLockEnabled` in the managed policy file. Locking every profile whose settings are unreadable is deliberately not done: it would put an unexpected macOS sheet in front of people who never enabled the lock.
- If an enabled profile cannot authenticate after a hardware or OS change, recovery is to quit Orvlet and set `appLockEnabled` to `false` in the local `setting.json`, then restart. An administrator-managed `appLockEnabled` value must be changed in the managed-settings file by its administrator.
- Logs contain only state transitions and safe error categories; they do not include credentials, workspace names, or private window contents.

## Acceptance

- Disabled defaults do not prompt and do not change window reveal behavior.
- With app lock enabled, startup content stays hidden until Touch ID or the Mac password succeeds; cancel/failure (including a wrong password) stays locked.
- The configured idle interval and macOS screen-lock event lock all current and newly created Electron windows. Success restores only windows that should be visible; cancelling never reveals content.
- The UI cannot enable the setting unless Touch ID or the password can be asked for, exposes the bounded idle interval, and reports save errors.
- A managed settings file can force either setting and the UI treats forced values as administrator-controlled through the existing settings behavior.
- Validation proves invalid stored values are ignored field-by-field without discarding unrelated settings. These are source-level/unit gates; packaged Electron and real Touch ID acceptance remain separate owner checks.
- While locked, notifications carry no task title, command or action button; actions and replies arriving while locked are refused and relay nothing; the Dock menu, the menu bar extra and the BLE buddy status carry no task title; all of them return after unlock.
- Background acceptance mode locks without asking for Touch ID and never unlocks.

## Verification

- `tests/desktop-app-lock-v153-row-1025.test.ts`: the controller (startup lock, new windows, cancel, idle, screen lock, unavailable Touch ID, unsupported platforms, lock state listeners, `requestUnlock`, background acceptance never prompting or unlocking).
- `tests/desktop-app-lock-surfaces-row-1025.test.ts`: the pure decisions for locked notifications, refused notification actions, the locked Dock and menu bar summary and the locked BLE buddy status.
- `tests/app-lock-settings-v153-row-1025.test.ts` and `tests/app-lock-platform-bridge-v153-row-1025.test.ts`: settings validation and the platform bridge.
- `tests/desktop-device-owner-auth-row-1025.test.ts`: the helper client (status parsing and its time bound, a missing helper, exit-code categories, one prompt at a time, cancellation).
- Real app (`tests/fixtures/desktop-app-lock-row-1025.mjs`, isolated home, mock keychain, background acceptance): a default profile is not locked; an enabled profile starts locked with every window hidden and transparent, a direct `show()` is concealed again, a window opened with File → New Window stays hidden, and a relaunch of the same profile is locked again; no Touch ID sheet is shown. A real Touch ID success, password success, cancellation and a wrong password need the owner at the Mac: `tests/fixtures/desktop-app-lock-owner-present-row-1025.mjs` (see the row receipt).

## Native macOS shell (`OrvletMac`) owner authentication and Keychain honesty (MAC-17)

- **Owner authentication (`verifyAppLock`).** `packages/web/src/nativeMacBridge.ts` and `packages/web/src/nativeMacBridgeProtocol.ts` expose Swift's `verifyAppLock` (`{ reason }` -> `{ authenticated, method?, cancelled?, error? }`) alongside `confirmHighRiskApproval`. Empty or control-character reasons fail closed before invoking Swift. `authenticated` is reported as `true` only when Swift returns `authenticated: true` with no `cancelled` flag, no `error`, and a real owner-auth method (`touch-id`, `biometrics-or-companion`, or `device-owner`). Touch ID cancellation, locked Mac, biometric/TCC refusal, and bridge rejections always return `authenticated: false` with honest `method`, `cancelled`, and `error` fields and never fabricate authentication.
- **Settings availability honesty.** Because `OrvletMac` does not run Electron Main's background idle-lock controller and does not yet expose a non-prompting native lock availability query, `nativeMacBridge.ts` does not fabricate `getAppLockAvailability` (`true` would misrepresent availability and calling `verifyAppLock` on Settings mount would trigger an unsolicited LocalAuthentication prompt).
- **Protected Keychain status (`keychainStatus`).** `nativeMacBridge.ts` exposes Swift's `keychainStatus` (`{}` -> `{ available, backend }`). Responses are normalized fail-closed: `available` is `true` only when Swift confirms a protected macOS Keychain backend; `"plaintext"`, `"none"`, `"memory"`, `"unavailable"`, empty backends, and bridge errors always resolve to `{ available: false, backend: "unavailable" }`, never faking entitlements or falling back to plaintext secrets.
- **Locked notifications.** `showTaskNotification` sets `redactWhenLocked: true` on `OrvletMac`, and `onTaskNotificationAction` / `NotificationActionHost` drop locked or cancelled notification actions fail-closed so locked Macs cannot approve or reply to tasks.
- **Verification.** `packages/web/test/nativeMacBridge.test.ts` covers `verifyAppLock` (authenticated, cancelled, locked Mac, biometric/TCC refusal, and rejected bridge calls), `keychainStatus` (real Keychain available, unavailable/locked, plaintext refusal, and bridge error), and lock-redacted notification metadata. Real Touch ID sheets, macOS screen-lock transitions, and Keychain entitlements require live macOS verification.
