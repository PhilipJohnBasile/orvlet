# Manual updates from a signed release feed

## Goal

A user can ask Orvlet whether a newer release exists and download it, verified. Orvlet also checks by
itself, in the one way described under "Automatic check" (decided 2026-10-31, row 2609), and
never downloads or installs on its own. Reference: Codex's in-app update prompt.
Orvlet keeps the rules of `specs/standalone-desktop.md`: no other update request at startup, no other
background polling, no forced update, no install without the user.

## Release feed

One JSON file published with each release, plus a detached signature next to it:

- `orvlet-release-feed.json`:
  `{ "schema": 1, "product": "orvlet", "releases": [ { "version", "publishedAt", "notes"?, "assets": [ { "kind", "platform", "url", "sha256", "size" } ] } ] }`.
  `kind` is `desktop-dmg`, `desktop-zip` or `cli`; `platform` is `darwin-arm64`, `linux-arm64` or
  `linux-x64`. Asset URLs are `https` (plain `http` only to this Mac, for a local mirror or test).
  At most 200 releases, 20 assets each, notes up to 20,000 characters, the file at most 256 KiB.
- `orvlet-release-feed.json.sig`: base64 Ed25519 signature over the exact bytes of the feed.

The feed is verified before it is parsed: a wrong or missing signature means nothing in the file is
trusted or shown. The asset checksum and size come only from the signed feed.

### Redirects

The feed, its signature and the asset are each fetched with `redirect: "manual"`
(`fetchReleaseUrl` in `packages/shared/src/release-feed-node.ts`); Orvlet follows a redirect itself
only when the target is trusted (`isTrustedReleaseRedirect` in `release-feed.ts`):

- the target is an allowed release URL (https, or plain http only to this Mac, no user name or
  password in it);
- an https request never continues over plain http (a loopback http address may move to https or to
  another loopback http address);
- at most `RELEASE_MAX_REDIRECTS` (5) redirects; a relative `Location` resolves against the current
  address; a redirect without a `Location` is an error.

Anything else is refused before the target is contacted, with the reason "the server redirected to
an address that is not trusted (<scheme>://<host>)", "the server redirected too many times" or
"answered HTTP <status> without an address" (only the origin is shown, never a path or query).
Release hosts such as GitHub redirect a download to their https file servers, which this allows;
the downloaded bytes are still accepted only when they match the signed checksum and size.

No credentials are ever sent: the requests carry no `Authorization` header, no cookie and no user
name or password in the URL (refused by `isAllowedReleaseUrl`), so there is nothing to strip when a
redirect crosses hosts. Main passes Node's global `fetch` (undici), never Electron's `net.fetch` or a
session fetch, so the browser session's cookies and proxy credentials are never attached and
`redirect: "manual"` returns the real 3xx status and `Location` (a source check in the row 829 test
guards this).

Which feed: `OFFICIAL_RELEASE_FEED` in `packages/shared/src/release-feed.ts` (the project's GitHub
release download URL and the release public key). Only in development runs (unpackaged desktop) and
tests may `ORVLET_UPDATE_FEED_URL` plus `ORVLET_UPDATE_PUBLIC_KEY` replace it; a packaged app and a
standalone CLI binary ignore them, so the environment can never replace the trust root there
(`resolveReleaseFeedConfig(env, official, allowOverrides)`). For packaged-app acceptance only, a
test build may embed a feed at bundle time (`ORVLET_TEST_BUILD_RELEASE_FEED_URL` and
`ORVLET_TEST_BUILD_RELEASE_FEED_KEY` read by `tsup.config.ts` into `__ORVLET_TEST_RELEASE_FEED__`,
`null` in every other build); Main accepts it only as plain `http` to this Mac with a valid key
(`acceptTestBuildReleaseFeed`, `packages/desktop/src/main/updates/testBuildReleaseFeed.ts`), so the
seam can never point a build at a remote feed and is never a distribution trust root. The
standalone CLI has the same seam for its own acceptance (`apps/orvlet-cli/packages/cli/scripts/build.mjs`,
`specs/cli-self-update.md`, "Test builds"). Official builds starting with `2026.12.16.5` embed the stable Ed25519 public key.
A separate distribution that maintains its own feed sets its own URL and public key in
`OFFICIAL_RELEASE_FEED`. A build missing a valid key refuses the check before any request.
An embedded key alone gives no assurance that a release has been published. The client
must verify the signature over the exact feed bytes before it uses any release information.

Release owner tooling (`scripts/release-feed.mjs`, local only): `keygen <dir>` writes the private
key (0600) and prints the public key for `OFFICIAL_RELEASE_FEED.publicKey`; `asset <file>` prints the
SHA-256 and size of a release file; `sign <feed.json> <private.pem>` writes the `.sig` file.

Which release is offered: the newest release strictly newer than the running version that
has an asset for this kind and platform. Calendar releases use the validated
`year.month.day.dailyBuild` identity from `specs/orvlet-release-qualification.md`;
compare all four numeric components, so build 10 follows build 2 and a new day
follows every build of the previous day. Historical semantic versions retain
their existing ordering and prerelease rules. Invalid dates, zero ordinals and
leading-zero calendar components are refused. Pre-releases are offered only to a
pre-release installation.

## Desktop (Settings → What's new)

Ownership: Main owns the check, the last verified result and the download (`packages/desktop/src/main/updates/desktopUpdates.ts`);
the renderer only calls `platform.checkForUpdates()`, `platform.downloadUpdate()` and shows the result.

- **Release channel** is a persisted app setting: **Stable** is the existing signed release feed;
  **Preview** is disabled and explicitly marked not configured because the release configuration has
  no Preview feed URL and signing key. Preview checks and installs are refused; no URL is constructed
  and no environment value is trusted as a packaged build's trust root. A future Preview feed must be
  separately configured with its own public key and pass the same detached-signature verification as
  Stable before any release or asset is used. Automatic checks use the saved channel (and make no
  release-feed request when Preview is unavailable).
- **Check for updates** sends the selected channel to Main. Main verifies that channel's signed feed
  before parsing it and keeps a verified result scoped to that channel. An unsigned feed, a feed
  signed by a different key, or a signature that does not match the exact feed bytes is refused
  before release data is trusted. The existing managed signed-feed mirror applies to Stable only;
  it does not create a Preview feed. Changing channels clears the downloaded UI state, and results
  from an in-flight check or download for a previously selected channel are ignored.
- Before **Install & Restart**, the downloaded state shows the connected SSH hosts and live tasks
  known to that window. A host is connected only while its remote session is present in the live
  remote-session store; persisted tab metadata alone does not count. A task is live while running,
  prewarming, holding background work or awaiting an interaction. The list is a read-only projection
  of these live connections and the live sessions-index; it does not copy task or connection
  ownership into Main, probe a host, or start work. Each window's Local Host remains the owner of its
  workspace tasks.
- **Install & Restart** appears after this impact summary and opens a confirmation that shows the
  same current impact before Main is asked to install. Canceling the confirmation does not install.
- **Check for updates** (button in the Updates row) fetches the feed and its signature once, with a
  30-second timeout, and shows: up to date; version N available (published date, size, notes as plain
  text, at most 2,000 characters); not available in this build (why); or failed (why).
  Nothing is retried. Work offline (`specs/offline-mode.md`) blocks the request like every other
  Orvlet network request and the failure says so.
- **Download** (only after a check found a release) streams the `desktop-dmg` asset for
  `darwin-arm64` into a new, uniquely named `.part` file in `~/Downloads` (opened with `O_EXCL` and
  `O_NOFOLLOW`, mode 0600), hashing as it goes. Only when size and SHA-256 match the signed feed is it
  linked to `<file name from the URL>`, or to "<name> (2).dmg"… when that name exists (an existing
  file is never replaced); the saved file is then hashed again from disk before it is handed over.
  Any mismatch deletes what was written and the reason is shown. Download uses the release from the last check in this Main process; there is no
  way for the renderer to name a URL.
- After a verified download: **Show in Finder** and **Open disk image**. Installing is the user's
  step (drag Orvlet to Applications). Orvlet never replaces its own bundle, never relaunches for an
  update and never installs on quit.
- **Saved download**: Main remembers the last verified file with its signed asset. Before it reuses
  that file for another **Download** click, and before **Show in Finder** or **Open disk image**, it
  checks the file again (`verifySavedReleaseAsset`: still a regular file, not a link, with the signed
  size and SHA-256). **Open disk image** never opens the user's file by path: Main copies it into an
  app-private folder (`<userData>/update-open`, emptied on each open, mode 0700; the copy 0600,
  `O_EXCL`) while hashing the bytes read through one `O_NOFOLLOW` descriptor, and opens the copy only
  when those bytes match the signed size and SHA-256 (`copyVerifiedReleaseAsset`), so no
  check-then-open window exists on the user's file. A file that is missing or changed is forgotten
  and never shown or opened:
  Download fetches a new copy on that click (the changed file is left where it is, and the new copy
  gets a numbered name), and Show in Finder / Open disk image answer `{ ok: false, problem: "The
  downloaded update is missing or was changed after it was verified. Download it again." }`, which
  the Updates row shows with **Download** offered again.

## Automatic check (row 2609)

Settings -> What's new has **Check for updates automatically**, on by default (`automaticUpdateCheckEnabled`;
a missing value means on). Main owns the schedule (`packages/desktop/src/main/updates/automaticUpdateCheck.ts`):

- One check about 45 seconds after launch, then at most one every 24 hours while the app runs. A relaunch is a
  new launch and checks again after its delay. The check is the same signed-feed request as the manual one
  (same feed, signature, verification, 30-second timeout); it carries no identifier beyond what the manual
  check sends (the app version selects the answer locally; no query string, cookie or header with an identifier).
- Nothing is sent while the switch is off (read again at each scheduled time, so turning it off takes effect
  at once) or while Work offline is on (`specs/offline-mode.md`). A skipped time is not retried: the next
  attempt is the next scheduled time.
- The check fails closed when the switch cannot be read: if `setting.json` exists but cannot be read or parsed
  (`ISettingService.getSettingsFileStatus()` reports `unreadable`), or reading the switch throws, nothing is sent,
  the time is logged and recorded as `skipped-unreadable`, and it is not retried before the next scheduled time.
  The defaults that an unreadable file falls back to never turn the check on by themselves.
  Main reads the settings file status once per scheduled time, before the switch (`automaticUpdateSwitchDeps`).
- A failed check (network, timeout, bad signature, no key in this build) is logged and not retried before the
  next scheduled time; nothing is shown for it. Only a verified newer release produces a notice.
- The notice ("Orvlet <version> is available", published date and plain-text notes up to 600 characters) is
  dismissible; a dismissed version is not shown again until the next launch. It offers **Download (verified)**,
  which is the manual download of that release (verified against the signed size and SHA-256, saved in
  Downloads), then Show in Finder / Open disk image. Installing stays the user's step.
- Automatic checks never download, install, relaunch or write a file.

Verification: `tests/automatic-update-check.row2609.test.ts` (schedule, switch, offline, no retry, dismissal, no
identifier, fail closed on an unreadable settings file or a thrown read), `packages/ui/test/updateAvailableNotice.row2609.test.tsx`, and
`tests/fixtures/automatic-update-check-real-app.row2609.mjs` (real app, local signed feed on loopback).

## Installation and recovery

Orvlet does not install itself; this is deliberate (`specs/standalone-desktop.md`: no forced or
self-installed updates). Installation and recovery are the user's explicit steps:

- Install: open the verified disk image and drag Orvlet to Applications. Nothing happens on quit,
  at startup or on a timer; Main calls the update owner only from the four update IPC handlers.
- User data is never part of the app bundle: settings, tasks and keys live in `~/.orvlet` and the
  app's data folder (Electron `userData`, under `~/Library/Application Support`), which replacing the app does not touch,
  so an installed update and a return to an older version keep all user data.
- Keeping the previous version: the Updates row says to rename Orvlet in Applications before
  dragging the new one in, so the previous app stays usable next to it. Going back is dragging the
  kept copy (or the disk image of the earlier version, which a later download never overwrites)
  into Applications.
- The CLI's own update keeps the previous binary and can roll back (`specs/cli-self-update.md`).

Channels: `orvlet:updates-check`, `orvlet:updates-download`, `orvlet:updates-reveal` and
`orvlet:updates-open` (invoke). The production preload exposes them only through
`createUpdateIpcBridge` (`packages/desktop/src/preload/updateIpcResponseValidation.ts`), which
validates every reply with `updateCheckResultSchema`, `updateDownloadResultSchema` or
`updateFileActionResultSchema` before the platform service sees it; all answer only Orvlet's own
main frame (the centralized IPC sender gate). A malformed response rejects with a local error
instead of reaching the settings UI.

## CLI (`orvlet update`)

See `specs/cli-self-update.md`.

## Failure semantics

- Signature invalid or missing → "The release feed signature is not valid. Nothing was trusted."
- HTTP error, timeout, oversized feed → the reason; no partial result is kept.
- Checksum or size mismatch → the `.part` file is deleted; the previous file with that name is untouched.
- No key in the build and no override → "not available in this build"; no request is made.

## Verification

- `tests/release-feed.test.ts`: version order, release selection (newer only, platform and kind,
  pre-release rule), config resolution (official without key refused, both env values required,
  URL rules), signature verification (valid, tampered byte, wrong key), a signed feed served by a
  local HTTP server on 127.0.0.1 (verified, tampered, unsigned), verified download (match kept,
  checksum mismatch deleted, oversize refused, an existing file kept and the download numbered, no
  `.part` left, overrides refused when locked), Stable/Preview selection (unavailable Preview makes
  no request), and the desktop controller against that server.
- `packages/ui/test/whatsNewUpdates.test.ts`: the Updates row states.
- `packages/ui/test/updateInstallImpact.test.ts`: SSH host and running-task impact projection.
- `packages/ui/test/whatsNewUpdatesChannels.row3154.test.tsx`: channel persistence, disabled
  unconfigured Preview behavior, stale check/download suppression, downloaded-state impact and
  confirmation ordering, and the settings save path.
- `tests/release-feed-redirects-and-saved-files.row829.test.ts`: the redirect rule; an https
  redirect down to http refused before the target is contacted; https to https followed; feed,
  signature and asset through relative loopback redirects; a redirect loop stopped after five, a
  redirect to plain http elsewhere and one without an address refused, leaving no file; a changed or
  deleted saved download fetched again rather than reused; a missing file or a link in its place
  never shown or opened.
- `tests/release-feed-script-loopback.test.ts`: the owner tooling itself (`scripts/release-feed.mjs`
  `keygen` into a temp dir — 0600, never overwritten — `asset`, `sign`) produces a throwaway-key
  signed feed served on 127.0.0.1 that the desktop controller checks and downloads from, and that
  `orvlet update` upgrades from; a feed tampered after signing is refused by both. This exercises
  the local fixture path only; it never creates or sets the project's release key.
- `tests/update-preload-validation.row979.test.ts`: the bridge validates all four replies, and the
  production preload exposes the bridge with no direct update `invoke`.
- `packages/ui/test/whatsNewUpdatesFileActions.row829.test.tsx`: the mounted rows show Main's
  refusal and offer Download again; an accepted action keeps the downloaded state; a rejected
  (malformed) reply shows a local error.
- Verify the signed feed and installer in private staging. After publication approval, check
  the public feed and download in a packaged build. Retain the signing key for later updates.

## Install and restart journey (row 2096)

Settings -> What's new shows **Install & Restart** (macOS) beside **Open disk image** once a download is verified.

- **Main** (`updates/installUpdate.ts`, `runInstall`): takes the private verified copy of the disk image
  (`openableDownload`), then four steps, each `pending`, `running`, `done` or `failed`: **verify** (the copy exists),
  **prepare** (`hdiutil attach -nobrowse -readonly -mountpoint <private folder>`; the image must hold exactly one `.app`),
  **replace** (the install folder must be writable; `ditto` the new app next to the installed one as
  `<app>.orvlet-new`, rename the installed app to `<app>.orvlet-old`, rename the new one into place; if the second rename
  fails the old app is put back) and **relaunch** (the result is stored, then `app.relaunch()` and `app.exit(0)` after a
  800 ms pause so the last step shows). The image is always detached and the private folder removed. The old bundle is
  set aside, not deleted, because the running process may still load from it; the new process removes it at its next
  start (`removeSupersededApp`, with `/bin/rm -rf` because Electron's fs cannot delete `app.asar`, retried a few times). Before
  `app.relaunch()` the process leaves its working directory (`process.chdir(userData)`): the new process inherits it, and one
  inside the removed bundle would make `process.cwd()` fail.
- A packaged app replaces its own bundle (`…/Orvlet.app` from `process.execPath`). An unpackaged run replaces only the
  bundle named by `ORVLET_UPDATE_INSTALL_TARGET_APP` (for acceptance tests); otherwise the click answers "available in
  the installed app". One install runs at a time.
- **Journey state** (`installJourney.ts`, shared types in `packages/shared/src/update-install.ts`): steps, a log of at most
  200 lines (500 characters each) and `dismissable`, false while running and true after a failure. Main pushes each state
  to the window (`UpdatesInstallProgress`).
- **Installer window** (`UpdateInstallDialog`, mounted once in Root as `UpdateInstallHost`): cannot be closed while running
  (Escape and outside clicks are ignored, no close button); shows the steps and the log; after a failure it shows the
  cause with **Try again** and **Close**.
- **Durable result** (`createInstallResultStore`, `<userData>/update-install-result.json`, atomic, mode 0600): success is
  stored before the restart; a failure is stored only when the restart itself failed (an earlier failure is shown live and
  the app is still running). The new process reads it once with `consumeUpdateInstallResult`: success is a toast
  ("Orvlet was updated from X to Y.") and a failed restart opens the installer with the cause and Try again; the file is
  deleted when read, so it is reported once.

Verification: `tests/install-update-row2096.test.ts` (real `hdiutil` images and real files: success with detach and
set-aside, no app in the image, unwritable folder, failed restart stored, missing download), `tests/install-journey-row2096.test.ts`
and the real Electron run `tests/fixtures/install-restart-real-app.row2096.mjs`.
