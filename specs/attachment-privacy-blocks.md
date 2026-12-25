# macOS privacy blocks on attached files (ledger row 1683)

When a file or folder the user attaches (drag and drop, paste, the file picker or a path added to
the chat) lives in a location macOS privacy protection guards (Desktop, Documents, Downloads,
iCloud Drive, a removable volume, another app's data) and Orvlet has not been allowed to read it,
the user is told why and where to allow it, and the agent is told the file is blocked rather than
missing. Orvlet never requests a permission by itself.

## Classification (pure, `packages/shared/src/attachment-privacy.ts`)

- macOS privacy protection refuses a read with `EPERM` ("Operation not permitted"); ordinary POSIX
  permissions refuse with `EACCES`. On macOS `EPERM` is `privacy-blocked`; elsewhere it is
  `permission-denied`. `ENOENT`/`ENOTDIR` are `missing`; anything else is `unreadable`.
- `describePrivacyProtectedLocation(path, home)` names the location for the notice: the protected
  home folder (Desktop, Documents, Downloads, Pictures, Movies, Music, iCloud Drive, a cloud
  storage folder, Mail/Messages/Safari data), `the volume “<name>”` under `/Volumes`, or the parent
  folder (with `~` for the home folder).
- `privacyBlockedReadMessage(path)` is the exact text the agent receives:
  "Blocked by macOS privacy protection: <path>. The file exists, but Orvlet is not allowed to read
  this location. Ask the user to allow access in System Settings > Privacy & Security; do not treat
  the file as missing."

## Probe (Main, `packages/desktop/src/main/attachmentAccessProbe.ts`)

- `probeAttachmentAccess(paths)` stats each absolute local path and opens it for reading (a folder
  is opened as a directory listing), then closes it. That is the same read the agent would make.
  Relative paths, paths with NUL and non-strings are ignored; at most 64 paths are probed per
  request (the rest are `unreadable`). No retry, no permission prompt, no System Settings call.
- Acceptance switch: an unpackaged build started with `ORVLET_TEST_PRIVACY_BLOCKED_PREFIX=<absolute
  folder>` refuses probe reads under that folder with `EPERM` (`resolveAttachmentAccessFs`), like the
  voice test switches; a packaged app ignores it. It changes only the probe, never the agent's reads.
- IPC: `orvlet:probe-attachment-access` (`IPlatformService.probeAttachmentAccess`).
  `orvlet:open-privacy-and-security-settings` (`IPlatformService.openPrivacyAndSecuritySettings`)
  validates its optional `PrivacySettingsPane` request (`"filesAndFolders"` when omitted or named,
  `"fullDiskAccess"` for browser cookie import guidance), rejects any unknown pane value, and opens
  the corresponding fixed macOS System Settings URL (`Privacy_FilesAndFolders` or `Privacy_AllFiles`)
  with `shell.openExternal`, only on macOS and only from a user click. The renderer cannot pass an
  arbitrary URL.

## Composer

- After local attachments are added (picked, pasted or dropped files with a local path, and added
  paths), the composer probes their paths. Remote workspaces are not probed: their files are read
  on the remote host.
- When any probe is `privacy-blocked`, a non-blocking notice appears above the composer input:
  "macOS is blocking access to <locations>", a short explanation, an **Open Privacy & Security**
  button and a dismiss button. The attachment chip stays; sending is not blocked. A readable file
  attaches exactly as before and shows no notice. A probe failure is logged and shows nothing.

## Agent

- The CLI file-system adapter (`apps/orvlet-cli/packages/adapters/src/fs/fs-errors.ts`) maps
  `EPERM` on macOS to `permission_denied` with `privacyBlockedReadMessage(path)`, so the Read tool
  result (and any other file-system tool) says the path is blocked, not missing. `EACCES` keeps its
  existing "Permission denied for path" message, and `ENOENT` keeps `not_found`.

## Verification

- `tests/attachment-privacy-blocks.row1683.test.ts`: classification on darwin and linux, location
  names, the probe over an injected file-system double that refuses one folder with `EPERM`
  (blocked, location named) while a normal file is readable, the notice shape, and the adapter
  error text for `EPERM` (blocked) versus `ENOENT` (not found) and `EACCES`.
- Real app (not automated here): a real TCC-protected folder needs a person to deny access in
  System Settings; the automated check uses the injected double so no TCC prompt is triggered.
