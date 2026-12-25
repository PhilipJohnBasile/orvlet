# CLI self-update (`orvlet update`)

## Goal

`orvlet update` replaces a standalone `orvlet` binary with a newer release from the signed release
feed (`specs/manual-in-app-updates.md`) after the user confirms, and can put the previous binary
back. Reference: `codex update`. It runs only when the user types it; no other command checks for
updates.

## Command

```
orvlet update [--check] [--yes] [--rollback]
```

- `--check`: look up and print the plan; change nothing.
- `--yes`: install without the confirmation prompt (needed when stdin is not a terminal).
- `--rollback`: put back the binary saved by the last update (`<binary>.previous`).

It is a light command: no agent runtime, provider setup or storage is loaded. Work offline blocks
the feed request like any other request.

## Install sources

Detected from the running process (pure `detectCliInstallSource`):

| Source | How it is recognized | What `orvlet update` does |
| --- | --- | --- |
| `standalone` | a Node single-executable binary (`node:sea` `isSea()`) | checks, downloads, verifies and replaces the binary |
| `app-bundle` | the executable or script is inside an `.app` bundle | says the CLI updates with the Orvlet app (Settings → What's new) and changes nothing |
| `source` | the script is inside a checkout (`apps/orvlet-cli` with a `.git` above it) | says to update the checkout (`git pull`, then build) and changes nothing |
| `script` | any other Node script | says it cannot update this installation and changes nothing |

## Standalone update

1. Resolve the feed: the official feed only (a standalone binary ignores `ORVLET_UPDATE_*`, so the
   environment cannot replace its trust root); without a key: "Update checks are not available in
   this build because it has no release signing key." The one exception is a test build (below):
   it uses the loopback test feed embedded at bundle time and says so on stderr.
2. Fetch and verify the signed feed; select the newest newer `cli` asset for this platform
   (`darwin-arm64`, `linux-arm64`, `linux-x64`).
3. Print the plan: current and new version, the binary path, the download URL, size and SHA-256.
4. Confirm: `Install Orvlet CLI <version> over <path>? [y/N]` on a terminal; without a terminal
   `--yes` is required, otherwise it stops with exit code 1 and changes nothing.
5. Download next to the binary into `.orvlet-update-<version>` with streaming SHA-256 and size
   checks (mismatch → deleted, exit 1).
6. Make it executable and run it with `--version` (20 s timeout); one whitespace-separated token of
   its output must equal the new version exactly (an optional leading `v` allowed), otherwise it is
   deleted and nothing changes.
7. Rename the current binary to `<binary>.previous`, then the new file to `<binary>`. If the second
   rename fails the previous binary is renamed back.

### Test builds (standalone acceptance only)

A real standalone binary cannot be pointed at a local feed through the environment, so standalone
acceptance uses the same bundle-time seam as the desktop app (`specs/manual-in-app-updates.md`,
"Which feed"): `ORVLET_TEST_BUILD_RELEASE_FEED_URL` and `ORVLET_TEST_BUILD_RELEASE_FEED_KEY`, read by
`apps/orvlet-cli/packages/cli/scripts/build.mjs` into `__ORVLET_TEST_RELEASE_FEED__` (`null` in
every other build; the build prints a warning when it embeds one). `orvlet update` accepts it only
through `acceptTestBuildReleaseFeed`: plain `http` to this Mac with a valid key. Anything else is
ignored and the official feed applies, so the seam can never point a build at a remote feed and is
never a distribution trust root. When it is used, `orvlet update` first prints
`This is a test build: it uses the local test release feed <url>.` to stderr.

A test binary differs from a release binary only in the embedded test feed and the version, so it
is built the way a release is:

- **Pinned Node.** The SEA base and the SEA blob come from the CLI's pinned SEA runtime,
  `apps/orvlet-cli/package.json` `orvlet.seaNodeVersion` (26.12.0), the version whose license provenance is
  recorded in `third-party/runtime/sources.json`. The row-995 helper
  (`build-test-binaries.mjs` in the receipt) fetches that official Node through the SEA builder's
  own checksum-verified downloader (`scripts/sea-node-download.mjs`) and re-runs itself under it.
  It never edits `sources.json`.
- **Workspace prebuild.** Before bundling, the helper builds every workspace dependency of
  `@orvlet/cli` (`pnpm --filter "@orvlet/cli^..." build`, which includes root packages such as
  `@orvlet/model-option-map`) and the embedded official-plugin runtimes `@orvlet/node-repl-host`
  and `@orvlet/browser-use-plugin`, then emits `@orvlet/shared` (which has no build script; the root
  `tsc -b` project build emits its `dist`) with `pnpm exec tsc -b packages/shared`.
- **Fail fast.** `build-sea.mjs` checks, before it stages any asset, that the running Node has
  license provenance. Without it, it stops and names the pinned version, instead of failing after
  minutes of staging. A missing compiled workspace `dist` names the command that emits it:
  `pnpm --filter <package> build`, or `pnpm exec tsc -b <dir>` for a package without a build script.
  The in-repository compatibility packages `boolbase`, `semaphore`, and `unsafe-pointer` ship
  root JavaScript entry points. The SEA TUI packager stages those entries directly and requires
  the requested target's existing `unsafe-pointer` prebuild. A missing prebuild fails packaging
  before injection.

`--rollback` swaps `<binary>.previous` back in after the same confirmation. Without a saved binary it
says so and exits 1.

### Building a multi-platform terminal archive on an Apple Silicon Mac

The archive includes the macOS arm64 and Linux arm64 and x64 terminal helpers.
The regular archive command compiles the CLI dependency tree and runs
`pnpm exec tsc -b packages/shared`. That workspace has no package build
script. A clean export must be able to package without a previous typecheck.
Only `--skip-build` relies on existing compiled output.
A local install normally prepares at most one architecture. When packaging
from source, run `node scripts/build-orvlet.mjs --compile-tui-addon --base-url <your-release-url>`
with the matching Node headers under the Node installation, Apple Clang and
LLVM's `ld.lld` on PATH. This flag compiles the repository's Node-API source
into private staging once per target. It ignores cached helper binaries and
never updates the checkout, installed modules, or earlier prebuilds. Build
tools run only on this explicit packaging path. An absent compiler, mismatched
headers or unsuccessful target stops the archive. The default package and
single-executable paths retain their existing prebuild requirement.

Check the archive checksum, extract it outside the checkout and compare all
three native targets with their inputs. Exercise the extracted Mac module and
the screen-reader CLI in a pseudoterminal. Cross-compilation and ELF inspection
alone do not establish a successful Linux launch.

The archive stages the standalone HTTP server's declared non-workspace
dependencies. Platform PTY assets use their separate target list. The built-in
WebSocket upgrade handler uses `ws`. A removed adapter must not be required at
packaging time.

Exclude local node-gyp output, Electron rebuilds and foreign platform
prebuilds. A local build can take precedence over a shipped binary in
`node-pty`. Copy only the declared PTY module for each supported target and
the executable Mac spawn helper. Reject missing files, links in place of PTY
binaries and mismatched CPU or file types. Check the native pointer module's
header for each target whether compiled now or supplied as a prebuild.
Use the portable SSH library code without optional host-specific build
products. Keep licenses and notices. Scan the staged tree for the build home,
workspace and user-specific temporary paths before creating the archive.
Use neutral tar ownership and omit host metadata, including ACLs and extended
attributes. Preserve the executable bits on the launcher and PTY helper.

Use `node scripts/orvlet-distribution-smoke.mjs <archive.tar.gz>` to check
the interactive terminal and the extracted server on loopback in a temporary
home. Check invalid credentials, the login cookie, the selected workspace,
a web asset, a WebSocket session and clean shutdown. Keep generated
credentials out of logs and evidence.

### Installing the script distribution

The generated `install.sh` reads `latest.json` from the configured distribution
directory. Use HTTPS for remote downloads. Local testing can use loopback
or a local file URL.
Only accept a calendar release with its exact archive name and SHA-256.
Verify the download before extracting files. The checksum detects corruption
and mismatched files. It comes from the same host as the archive and does
not establish independent publisher identity. The signed standalone update
feed and its key remain separate.

Install into a private staging directory. Reject links, special files and
paths outside the single archive root. Check the runtime identity and
launcher before switching the active link. Keep the previous release on
disk and leave existing releases unchanged. Refuse to replace unrelated
commands, directories or links. A bad manifest, damaged download or
incomplete extraction must leave the working command and its data intact.

Exit codes: 0 updated, up to date, or `--check` finished; 1 refused, failed or not confirmed; 2 usage.

## Verification

- `apps/orvlet-cli/packages/cli/test/update-command.test.ts`: install-source detection; `--check`
  against a signed feed served on 127.0.0.1; a full update of a temporary executable (downloaded,
  verified, health-checked, swapped, `.previous` kept); refused without confirmation; tampered feed
  and checksum mismatch leave the binary untouched; rollback; app-bundle and source installs refuse.
- `apps/orvlet-cli/packages/cli/test/update-command-test-build-feed.row995.test.ts`: the build reads
  the test feed only when both variables are set; `orvlet update` uses an embedded loopback feed and
  says so, and ignores an embedded remote, https or keyless feed (falling back to the official feed).
- `apps/orvlet-cli/packages/cli/test/sea-build-preflight.row995.test.ts`: a Node version without
  license provenance is refused before any staging, with the pinned version named; the pinned
  version itself passes; a workspace package without `dist` names its `pnpm --filter` build, or
  `tsc -b` when it has no build script.
- Real standalone path (row 995 receipt,
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row995/`): two real SEA binaries
  built from this checkout with the test feed embedded; the old one updates itself from a signed
  feed served on 127.0.0.1 (confirmed on a pseudo-terminal and with `--yes`), the new one reports
  its version, `--rollback` restores the old one, and a tampered feed or checksum leaves it intact.
- `apps/orvlet-cli/packages/cli/test/update-command-entry-v153.test.ts`: the production light-command
  dispatcher routes `orvlet update --check` to the updater and refuses the source checkout before
  contacting a release feed.
- `tests/release-feed-script-loopback.test.ts`: `orvlet update --yes` upgrades a temporary binary
  from a loopback feed signed by `scripts/release-feed.mjs` with a throwaway temp-dir key (the
  previous binary is kept), and a feed tampered after signing is refused with the installed binary
  byte-identical.
