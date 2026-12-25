# Orvlet standalone release qualification

## Ownership and invariants

Orvlet opens a local workspace without a vendor product account. Product-account login, billing, hosted conversation publishing, vendor model gateways, cloud relay enrollment, automatic collectors and vendor updates are removed rather than redirected to placeholder endpoints. User-configured model providers, MCP authorization and user-owned SSH/WSL connections are separate capabilities and retain their authorization boundaries.

Keep local Host/Agent ownership, task leases, workspace identity, permission prompts and saved data intact. Branding does not migrate, delete or overwrite user profiles. Existing serialized identifiers and mandatory third-party notices are compatibility/provenance, not a hosted-service dependency.

## Terminal startup in the installed app

On macOS the unpacked node-pty prebuild must include a regular native module and
a regular, executable `spawn-helper` next to it. After final ASAR repacking,
set the staged helper to 0755 before signing. Reject missing files, aliases
outside the staged directory and multiply linked helpers. Check again after
signing and in the installed-app doctor without modifying the bundle. A valid
code signature alone does not establish that the helper can start a terminal.
Other target systems retain the native module check without a macOS helper.

Never repair an installed application at launch. If the packaged helper cannot
run, report the terminal error consistently on local and persistent starts.
Exercise the real terminal with disposable agents, then verify both accept and
decline after a simulated shutdown. Record an actual macOS reboot separately.

## Launch and research

Before distribution, check the exact Mac image, source and license inventory, installation
on a clean supported Mac, recovery of user work, unattended permission boundaries,
account separation and accessible operation. Distinguish a verified runtime behavior
from a recorded request for an operating-system action. A stubbed relaunch, simulated
shutdown, controlled account home or live-region inspection cannot confirm a real
operating-system reboot, two signed-in accounts or spoken VoiceOver output.

Keep experimental GPU optimizations, unqualified models, other OS targets and specialized
hardware in the research backlog. If the release advertises one of these capabilities,
require its actual acceptance run or remove the claim. A private-stage check cannot
authorize a public upload. Test public downloads and channel delivery only after the
owner authorizes publication.

## Private Apple Silicon qualification

The December 24 private release candidate is `2026.12.24.1` (short version `2026.12.24`, build `1`).
It is built from the source export, not from the canonical checkout, so the app contains exactly what the
public repository contains. The first public version is that export as a single commit with no earlier
history. It replaces `2026.12.22.1`, which was built from the canonical checkout with an ad-hoc
signature and must not be distributed.

The December 22 private release candidate is `2026.12.22.1` (short version `2026.12.22`, build `1`).
It packages consolidated `main` with the verified `0755` `node-pty` `spawn-helper` check, Wave 1
desktop fixes, pure CSS streaming reveal, external MCP `/server:skill` menu discovery, `OSC 7577`
terminal resume protocol, and a fresh clean-history public source export verified by
`pnpm launch:preflight`. Preserve the stable update verification key from build 5, keep earlier
installed apps recoverable, and keep all signed builds, staged feeds, and source snapshots private
until the owner completes notarization, clean-Mac verification, and explicit publication approval.

The December 16 private candidate is `2026.12.16.6` (short version `2026.12.16`, build `6`).
Keep the five earlier builds intact. Preserve the stable update verification key from build 5.
Sign the exact staged feed with its matching Ed25519 private key outside the checkout.
Verify the detached signature and the stapled disk image's digest through the update client.
Reject a changed feed, a different signing key and a changed disk image. Keep the private
key out of source exports, app bundles, installer metadata, logs and evidence archives.
Advance the fresh repository only from the reviewed build 5 export. Verify a clean clone
against the new export and check all reachable history. Keep the archived repository private.
Record same-host tests separately from a clean second Mac install.

Hold build 3 because a single click on the Full access
row can grant it. In the extracted app, click Full access once, verify the approval is still
pending and the command has not run, then choose one-time approval. The next command must
ask again. Hold build 2 because reopening a task after Undo can trigger
repeated file-change notifications and unwanted model requests. On the new image, check
that the next turn after Undo and restart settles without replaying those notifications.
Verify separately that an edit during an active turn still delivers one notice.
On the new image, edit a test file outside Orvlet after opening each
file undo preview. Verify the manual change survives, both dialogs explain the conflict,
and Regenerate sends no new request. Check the successful path with a fresh preview.
Verify the exported source from a fresh Git root, reject previous sync history containing
excluded paths, and exercise task deletion and restart in a disposable profile. Keep the
source snapshot, website and signed Mac artifacts private until the owner approves publication.
Software-rendered desktop acceptance does not qualify native inference or GPU execution.

### Build path privacy

The signed app must not contain the release operator's home or checkout paths. Link the
vault and Secure Enclave executables without object file debug maps. Give the notification
add-on a relocatable install name. Map compiler-generated source paths in the Engine at
build time. Strip the Shortcuts extension's debug map after Xcode extracts the action metadata
and before signing. Preserve the source notices, native exports and runtime identity.

After embedding extensions and signing with Developer ID, check regular files and symbolic
link targets in the final bundle for the build home, project directory and per-user macOS
temporary directory identifiers. Include both
plain and URL-escaped paths, even across buffer boundaries. Keep diagnostics relative to
the bundle and never follow links into the build machine. Reject affected builds before
notarization. Verify with synthetic split paths, link targets and the full signed app.

The December 14 candidate was `2026.12.14.8` (short version `2026.12.14`, build `8`). The prior private image was `2026.12.14.5` (build `5`).
For later candidates, use the full `orvletReleaseVersion` in the checked-out root manifest.
The first three components identify the release notes and the fourth identifies the build.
Check the source revision and bundled metadata, verify the Developer ID signature and
native helpers, and test a disposable profile before replacing the installed app. Preserve
the previous app and all user data. Submit a private zip of the signed app to Apple's
notary service. After acceptance, staple and validate the app, package that copy in a
signed disk image, then submit and staple the image. Retain the submission logs privately.
Check both tickets, the app extracted from the image, and the staged checksums.
For a private candidate, pass `--private-stage` to the staging script. It must label
the provenance as held for owner approval and replace publication instructions with
local verification steps. Feed URLs are placeholders for qualification only. No
publication, public tag, upload to a distribution host or feed activation is authorized.
A valid signature does not publish the feed. Wait for separate approval
before publishing any binary, feed, download link or source.

## Local Wave 3 installation

The December 13 Mac candidate was `2026.12.13.2` (short version `2026.12.13`, build `2`).
Keep the preceding Applications bundle recoverable. Check the embedded identity, helper
signatures and local launch on disposable data before replacing it. Reuse unchanged native
payloads with their original provenance. This build neither publishes an artifact nor
establishes notarization, remote deployment or model qualification.

## Calendar release identity

Public releases use `year.month.day.dailyBuild`, with unpadded month/day and a
positive daily build ordinal. The first October 3, 2026 release is
`2026.10.3.1`; the next release that day is `2026.10.3.2`. The date and ordinal
are explicitly selected for a release, never inferred from a build clock or
incremented by a retry. The root manifest's `orvletReleaseVersion` is the
canonical public identity. Its `version` is the validated three-part date
projection required by package tooling. One pure release-identity resolver
validates the date, ordinal and matching package version for all build consumers.

About, CLI/runtime identity, build metadata, release titles and artifact names
show all four parts. Main uses this same full identity to protect the active
bundled provider cache during cleanup. Apple bundle metadata uses `CFBundleShortVersionString`
for the three-part date and `CFBundleVersion` for the daily ordinal, retaining
the full number as `OrvletReleaseVersion` and the human-readable bundle info.
Electron Builder's packaged manifest preserves both the valid package version
and `orvletReleaseVersion`. Build metadata records these projections and the
actual source commit together. This changes release identity only; it does not
migrate profiles, credentials, project/task data or protocol identifiers.

Cached metadata from a different release identity cannot select the new
release's packaging identity. Existing historical semver receipts and native
component provenance retain their original identities. Unchanged remote
payloads may be copied into the new release's resource directory with their
original manifests; they are not relabeled as newly compiled components.
Verify the actual packaged and installed plist, embedded metadata/manifest,
About and CLI display, complete signed inventory and fresh archive extraction.
Keep prior application bundles and downloads recoverable when replacing them.

The `--desktop-agent` build selects the repository release manifest for both
`__CLI_VERSION__` and the shared runtime `__ORVLET_VERSION__`. The independently
built standalone CLI retains its own workspace manifest version. Desktop agent
selection must not depend on the current working directory or accidentally read
the nested CLI workspace manifest. Verify the actual packaged CLI command; a
helper called with an explicit repository path alone cannot qualify this route.

Both server builds (the remote single-file bundle from `packages/server/build-remote.ts` and the
HTTP server from `packages/server/tsup.config.ts`) define `__ORVLET_VERSION__` as the same release
identity (`orvletReleaseVersion` when declared). The desktop compares the remote server's reported
version with its own and redeploys on mismatch, so a bundle carrying the bare three-part package
version would be re-uploaded on every connect.

Calendar release preparation uses the canonical identity for the explicit Git
tag and the prepared release notes. The installed `release-it` version
normalizes four-part numbers to semver, so its entry configuration refuses
calendar manifests before any fetch, tag, changelog or publication effect.
Historical semver configurations retain the conventional changelog route.
Creating or publishing the prepared calendar release remains an explicit
release action.

## Native validation

Mac desktop artifacts require Apple Silicon and macOS 27.0 or later. Both production and Preview packages must contain `LSMinimumSystemVersion = 27.0`; verify the packaged plist and its installed readback against the checked-out Electron Builder configuration. Preserve the bundled native helpers' compiler provenance and verify that their deployment requirements fit the desktop minimum. A previously built package keeps its historical requirement until rebuilt. Linux desktop and remote-host payloads retain their separate platform contracts. A local ad-hoc signature and isolated composer launch remain separate from Developer ID signing, notarization and public release qualification.

The native main project includes its shared scheduler protocol, browser-injected DOM functions and all native source files. Missing exports are corrected at their owning public boundary. Runtime checks validate discriminated events and mutable asynchronous state; a cast or disabled compiler option is not a replacement for validation.

A closed browser tab must never be represented as a live tab summary. Recorded coordinate actions must narrow to click before executing. IPC file payloads are captured before awaiting dialogs, DNS results remain pinned to their validated addresses, and exported binary buffers own their transferable storage. None of these repairs relaxes sandbox or permission checks.

## English migration

Write production UI, errors, agent prompts, comments and current documentation in English. Retain original licenses and explicitly identified language-test fixtures. Translation preserves interpolation parameters, code fragments, stable identifiers, Markdown links and structured data. Automated translations need a separate review record; absence of Chinese characters alone is not semantic verification.

## Evidence

Record the exact application source commit and commands for workspace/native typecheck, lint, architecture, unit tests, production bundles, packaged first-run with networking denied, real local model streaming/tool execution, profile preservation, persistence and permission end-to-end checks. A fixture HTTP server is not a model; a launch screenshot is not a persistence test; a green continue-on-error step is not a passing native check. Unexecuted platform-specific checks remain explicit release gates.

## October 4 local integration identity

The next integrated local package uses `2026.10.4.1`, projected to package/Apple short version `2026.10.4` and Apple build `1`. This follows the user-selected year.month.day.dailyBuild scheme. Minimum macOS remains 27.0. Selecting this identity is not publication, notarization, successful installation or runtime acceptance; the new exact source and package must pass their separate gates. Historical October 3 receipts keep their recorded identities.

## October 5 selected local integration identity

The next combined local package is explicitly selected as `2026.10.5.1`, projected to package/Apple short version `2026.10.5` and Apple build `1`. It binds the committed combined source and ledger after the October 4 baseline and subsequent repairs. Minimum macOS remains 27.0. The October 4 clause and historical receipts retain their recorded identities.

The normal local ad-hoc directory recipe retains Preview identity (`dev.orvlet.app.preview`, `Orvlet Preview`); it does not become stock `dev.orvlet.app` through a filename change. The installed stock app remains recoverable until an independently authorized replacement preserves its complete bundle. Selecting October 5 does not qualify source checks, native/model or real-app acceptance, offline/reopen and profile preservation, signing, notarization, installation or publication. Record each gate against the actual new source, executable and packaged asset identities.

## Declared local runtime dependency materialization

The packaging hook resolves every required runtime seed and its declared dependency graph from the local installed manifests. Missing required packages fail before rewriting the archive; absent optional dependencies are recorded explicitly. Resolve relative to each parent, preserving different versions under that parent's nested node_modules placement. Cycles may reuse an ancestor package already visible through Node's resolution.

Resolved package roots are canonical local input directories. Copy package content as real files/directories, preserving modes and LICENSE/NOTICE files; exclude inherited node_modules links and materialize declared dependency placements separately. Reject content symlinks escaping the declared package root. Replace dangling packaged root links with actual declared package content, then verify manifests/version placement and that output links remain within staging before repacking. Sourcemap cleanup must never hide missing runtime dependencies or skip broken links as success.

Controls require the actual failed asn1 link reproduction, missing-required refusal, optional-absent receipt, parent-specific multiple versions, content-link escape refusal, preserved licenses and tiny ASAR round-trip dependency resolution. These static controls do not qualify a product package or application runtime.

## October 6 Applications build

The requested fresh Applications build is selected as `2026.10.6.1`, projected to package and Apple short version `2026.10.6` and Apple build `1`. Root release metadata remains the sole version owner. Build the stock Orvlet identity from consolidated main, preserve the complete previous installed bundle before replacement, and retain all user profiles. Minimum macOS remains 27.0. Record local ad-hoc signing and actual packaged launch separately from Developer ID signing, notarization and feature acceptance; packaging does not promote ledger assessments.

## October 7 advanced options and first encoder batch

The next local Applications replacement is `2026.10.7.2` (Apple short version
`2026.10.7`, build `2`). It contains the preset editor's presence/frequency controls,
preserves those values through edit/save/reopen, and includes the first explicit native
BERT relevance adapter with full-float32 startup policy. Preserve the previous complete
bundle outside Applications and all profiles. Keep the stock identity, arm64, macOS 27
minimum and the single `/Applications/Orvlet.app`; create no Desktop export. Record the
actual source commit, native helper hashes, package identity and local signature separately
from model acceptance. This batch does not qualify universal Hugging Face or Qwen support,
all provider options, Developer ID signing, notarization or a public release.

The packaged startup smoke checks the current manual-update contract: the four validated, user-invoked check/download/reveal/open methods are present; legacy updater state, quit-and-install and updater-window controls are absent. Merely exposing an explicit download method is not an automatic update request.

## Canonical local Applications replacement

The October 7 dense sentence encoder replacement is `2026.10.7.5` (Apple short
version `2026.10.7`, build `5`). It retains the existing embedding selection and
complete-window/L2 contract while repairing valid lowercase preprocessing and
the generic Unigram tokenizer. Verify each exact checkpoint against independent
CPU results and through the packaged Library/API path. Preserve the complete
2026.10.7.4 bundle outside Applications, profiles and the single stock app.
Model acceptance and public signing/release gates remain separate.

The next October 7 local replacement is `2026.10.7.6` (Apple short version
`2026.10.7`, build `6`). It adds the bounded native MPNet encoder and repairs
the original sentence tokenizers through the existing Library selection path.
The four unrestricted frozen checkpoints require independent numerical checks,
offline lifecycle checks and packaged Library selection/restart evidence.
BioLORD remains pending its UMLS/SNOMED CT licensing prerequisite and receives
no execution or acceptance promotion. Preserve the complete 2026.10.7.5 bundle
outside Applications and all profiles before the single canonical replacement.

Every requested local app build replaces `/Applications/Orvlet.app` in place.
Local Applications builds do not create ZIPs or app copies on the Desktop.
A Desktop export needs a new explicit request; the Applications app remains the
single local installation target.
The application name stays `Orvlet.app`; calendar versions belong in bundle
metadata and distribution artifact names. Do not install versioned app siblings
or extra Preview/test apps in either Applications directory unless the user
explicitly requests a separate product. A temporary staging bundle must be
consumed by the swap or removed/restored on failure, leaving one canonical app.

Preserve an intact previous bundle outside Applications when recovery is needed.
Replace only the application bundle; preserve profiles, credentials, model files,
projects and task data. Verify the new app before swapping and restore the
previous app if the swap fails. This installation policy does not automate
updates or change tool approvals.

The October 6 Qwen build is `2026.10.6.2`, projected to Apple short version
`2026.10.6` and build `2`, with macOS 27 minimum and stock identity. Its receipts
record the actual installed engine and isolated packaged/installed checks,
including any failed checkpoint gate. Local signing and a successful startup
remain separate from complete model task acceptance and public notarization.

## October 7 composer repair build

The local Applications update for the composer layout and pointer-access repair is
`2026.10.7.1`, projected to package/Apple short version `2026.10.7` and Apple build
`1`. Preserve the stock identity, macOS 27 minimum, user profiles and the one-app
replacement policy above. The native engine source is unchanged from the qualified
October 6 Qwen build; reused helper and resource identities require actual hash
comparison. Layout acceptance uses the actual packaged and installed renderer,
including narrow panes and supported interface font sizes. No Desktop export is
produced. Native checkpoint, offline and public release qualifications remain
separate gates.

## Release metrics and behavior-neutral trimming (row 1618)

Release size, startup time and memory are measured on a real packaged app, never estimated.
`node scripts/measure-release-size.mjs <app> [dmg] [zip] --json <file>` records the apparent
size of the app (`du -A`), Electron Framework, `app.asar` (also in bytes), its unpacked native
modules, every `Resources` entry (remote-assets, Orvlet Engine, agent bundle, helpers) and the
artifact byte lengths. `ORVLET_PACKAGED_EXECUTABLE=<app>/Contents/MacOS/<name>
node scripts/measure-release-startup.mjs` launches the app one instance at a time with a fresh
temporary profile (isolated HOME, userData, ORVLET_HOME, `--use-mock-keychain`, no accounts),
then once more on the same profile, `ORVLET_MEASURE_RUNS` times. The only click is the
welcome screen's "Start Orvlet" (and "Don't trust" on the folder-trust prompt) when a first
launch shows them; the composer is never touched. It records time to the first window, to a
rendered renderer (`window.orvlet` plus visible text) and to the first interactive screen
(welcome or the workspace Settings control), and the resident memory of the process tree
after `ORVLET_MEASURE_SETTLE_MS` (default 10 s), split into main, renderer, Local Host (the
`orvlet-host` utility process), the cron scheduler, the bundled agent (`orvlet-cli`), GPU and
other children. `ORVLET_MEASURE_TRACE=1` adds one launch that records an Electron
`contentTracing` trace from the moment Playwright attaches to Main and a renderer CPU profile,
and summarizes the busiest events, scripts and functions. The OS file cache is not purged, so a
"first launch" is a fresh profile, not a cold disk cache. Both scripts run real Electron only
through the machine lane.

Trimming rules: packaging excludes TypeScript declarations (`*.d.ts`, `*.d.mts`, `*.d.cts`)
and package `docs/` folders from `app.asar`, since nothing loads them at run time (packages
force-included by name, such as undici, keep their files). The renderer
loads the Settings page on first open (`LazySettingsPage`) instead of in the chunk every window
parses at launch; the panel shows an empty busy placeholder for the moment the chunk loads.
Larger savings that change behavior (compressing or deduplicating the four-platform
`remote-assets` release, removing `app.asar` packages that no main-process bundle names) need
their own specification change and remote-workspace deploy proof first.
