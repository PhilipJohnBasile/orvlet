# App lock second factor (TOTP), row 3238

Extends `specs/desktop-app-lock-v153-row-1025.md`. This is a local, optional second factor for unlocking Orvlet on
this Mac. It is not an account feature: there is no hosted account, server, login or recovery service, and nothing
is sent anywhere.

## Behavior

- Off by default. Settings → Privacy & network → App lock → **Second factor (authenticator app)** has **Set up**.
- **Enrollment.** Set up creates a random 160-bit secret in Main and shows it as a QR code and as a grouped base32
  key (`otpauth://totp/Orvlet:Orvlet%20app%20lock`, SHA-1, 6 digits, 30 s). Nothing is saved until the user types a
  valid first code (**Confirm**). Cancelling, or closing Settings, drops the pending secret. Confirming saves the
  secret and shows ten single-use backup codes once, with Copy.
- **Unlock.** After Touch ID or the Mac password succeeds, Main asks for the second factor in a small window it
  owns. A current code or an unused backup code unlocks; Cancel or closing the window keeps Orvlet locked. The
  window has no preload and no network; it reports the typed code to Main through its window title (no navigation), so the
  code never reaches a renderer, a log or another process. The second factor is never asked without the operating
  system's own authentication first, and never replaces it. Background acceptance mode never authenticates, so it
  never reaches this step.
- **Verification.** **Check it now** shows the same window and reports whether the code was accepted; the lock is
  unchanged. A code spent here counts as used.
- **Recovery.** A backup code works once and is removed. **New backup codes** (needs a valid code) replaces all of
  them. If both the authenticator and the codes are lost: quit Orvlet and turn the app lock off by setting
  `appLockEnabled` to `false` in the local `setting.json`, then delete `app-lock-totp.json` beside it. An
  administrator-managed lock is changed in the managed-settings file.
- **Disable.** **Turn off** needs a valid current code or backup code and deletes the stored secret.

## Rules

- A code is accepted within one 30 s step of drift and **never twice**: the newest accepted step is stored, and a
  code of an older or equal step is refused.
- Five wrong codes lock the second factor for 30 s (a right code is refused during it). Counters reset on success.
- Backup codes are 10 characters from an unambiguous alphabet, stored only as salted scrypt hashes, compared in
  constant time, spent on use.
- The secret and hashes are sealed with the OS credential store like the other local secrets
  (`{home}/.orvlet/v2/app-lock-totp.json`, `{ version: 1, sealed }`, mode 0600, atomic write). A file that cannot be
  read or opened fails closed: the second factor is not silently treated as off, and the file is never overwritten.
  **Delete All Data…** removes it with the rest of `v2`.
- Operations are serialized, so a spend is never interleaved. Settings calls are `IPlatformService` operations
  (`getAppLockTotpStatus`, `beginAppLockTotpEnrollment`, `confirmAppLockTotpEnrollment`, `disableAppLockTotp`,
  `regenerateAppLockTotpBackupCodes`, `checkAppLockTotp`); the secret leaves Main only in the enrollment answer and
  the backup codes only in the confirm and regenerate answers. Logs carry the outcome category only.
- Machine-local like the rest of the app lock: not part of settings sync, remote workspaces or the MCP bridge.

## Files

`packages/shared/src/app-lock-totp.ts` (codes), `packages/desktop/src/main/desktopAppLockTotp.ts` (sealed state,
rules), `desktopAppLockTotpMain.ts` (prompt window, IPC), `packages/ui/src/settings/AppLockTotpSettings.tsx`.

## Verification

`tests/app-lock-totp.row3238.test.ts`: RFC 6238 and RFC 4226 vectors, enrollment, replay, single-use backup codes,
lockout, restart, regenerate, disable, fail-closed file. Real app: `tests/fixtures/app-lock-totp-real-app.row3238.mjs`
(Settings enrollment with an independent code generator, the real prompt window, wrong, replayed, backup and
locked-out codes, restart, disable). A real Touch ID or password unlock followed by this prompt needs the owner at
the Mac.
