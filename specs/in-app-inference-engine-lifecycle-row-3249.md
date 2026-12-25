# Bounded managed-engine removal (row 3249)

## Contract and ownership

Main's existing managed-engine manager remains the only install/process owner. The renderer
sends strict `{ engine }` through the existing IPlatformService, preload, IPC and hook path.
Remove requires an in-app confirmation naming the engine and current/previous revisions.
No network, external process signalling, background retry or catalog expansion is introduced.

Admission reserves a remove operation before entering the manager's existing serial queue;
concurrent install/remove commands fail immediately. Other queued mutations must refuse while
removal is reserved or its persisted recovery flag is present. Only Main's owned server is
stopped, and its actual exit must be observed before any deletion. An occupied engine port
without an owned server refuses removal. A broker launch also holds the manager admission
reservation described below, including before the child binds its port.

## Bounded deletion and retained data

Only compact llama.cpp installations are removable: each recorded build must match a reviewed
revision, recipe version, source URL, canonical install path and expected executable path.
An intact executable must match the recorded SHA-256. Root, engine, record, revision and bin
paths must be real non-symlink paths. Each build may contain only LICENSE and bin/llama-server;
unknown entries, linked files, model paths inside a build and damaged records refuse removal.
ComfyUI removal is explicitly refused: its source tree may mix code, models, workflows and
custom nodes. Supporting safe separation of that data is outside this bounded candidate.
Only current/previous builds are touched; stray directories, external installs, logs, model
files and engine-root user data remain. No broad engine-root recursive delete is used.

## Failure, restart and migration

All builds and the record are validated before deletion. Before deleting any file, atomically
persist `removalPending: true` in the version-1 record. Keep current/previous references as a
recovery receipt. Remove only the recognized files and empty directories, using unlink/rmdir
rather than recursive removal; revalidate before each build. On partial failure the flag and
references remain; missing recognized files are accepted only on an explicit retry. Restart
shows an incomplete-removal warning, exposes no start command, and blocks start, install,
rollback and model choice until removal completes. Startup does not replay removal.

Success atomically writes a record without build references or recovery flag, preserving
modelPath. This small preferences record deliberately remains; logs and all other data remain.
Memory-lease enrollment is retained under its existing owner; its saved command is not
rewritten or presented as usable after removal. Reinstalling requires updating that command.
Repeated removal is a no-op. Errors are broadcast and shown plainly; no success is reported
until the final record write completes. Cancel is not offered for removal.

Filesystem validation protects against pre-existing path tampering; it is not an OS sandbox
against another process concurrently replacing checked directories between filesystem calls.
Source tests do not qualify real Electron, installed builds or real model behavior.

## Broker launch admission (independent P2 repair)

The memory-lease broker retains process identity, signalling and enrollment ownership. It
must send every direct saved command through the existing managed-engine manager admission
port before spawning. Commands positively identified by a managed-root path (including a
resolved alias) never fall back to an external spawn when validation fails. The manager owns
one per-engine launch reservation, not a second process table. It checks the persisted record,
current/previous build identity, expected executable and hash, operation reservation and
removalPending. A removed build, damaged record, reserved removal or incomplete removal refuses
launch without spawning. External commands keep their existing explicit launch behavior.

The reservation precedes asynchronous validation/spawn and survives broker sampling errors,
unenrollment and broker disposal until the child's actual exit callback. Removal, install,
rollback and manager Start refuse while a broker launch is starting or running. Removal does
not signal the broker child: its existing process owner must stop it and observe exit first.
Only a failed spawn with no returned child or observed exit releases admission. Token identity
makes release idempotent and prevents a stale exit callback clearing a newer reservation.

The managed-engine view reports the active broker admission as starting or running under
memory leases, disables its own Start/Remove controls and offers no ineffective manager Stop.
Broker status derives saved-command availability from the manager on every read/publication;
it does not persist a second managed-install truth. The enrollment and command remain on disk,
but unavailable commands expose no Start action and show the manager's reason, including after
a restart with removalPending or after successful removal. Availability is advisory; each
launch repeats admission and validation. Reads and publications do not launch or retry engines.

Production-owner tests compose the actual manager and broker with temporary stores and a
scripted child/process probe. They cover pre-port-bind launch, running launch, failed identity
sampling with a live child, unenrollment before exit, removal-first races, restart with a pending
record and retained enrollment, removed saved commands, external commands and stale exit release.
No real engine or model is launched.

## Ollama lifecycle extension (source candidate)

This extends the existing manager; it does not narrow row3249 or qualify other engines,
accelerators, platforms or real-model inference. Main remains the single record/process owner.
The shared managed-engine catalog gains `ollama`; requests keep the strict existing engine and
catalog-revision schemas. No task-control or IPlatformService method signatures change.

### Reviewed recipe, compatibility and licensing

- Official upstream: https://github.com/ollama/ollama.git.
- v0.11.3: `4742e12c2360bd2b43aedcf6d11cefc3a048f791`.
- v0.11.4: `f2e9c9aff5f59b21a5d9a9668408732b3de01e20`.
- These historical pins are intentional, not a claim of latest release. GitHub tag refs were
  checked directly. The pinned `go.mod` requires Go >=1.24.0. The pinned
  `.github/workflows/release.yaml` darwin-build runs `go build` with CGO enabled; development
  docs state Apple Silicon Metal is built into the binary. No CMake step is needed for arm64.
- Recipe support is darwin-arm64 only. Every other host gets an explicit unsupported reason
  in status and preview; Install and Start refuse. Model/hardware compatibility is unverified
  until actual inference, even after a successful build or server version response.
- Root LICENSE is MIT, copyright Ollama. Keep the exact pinned LICENSE next to the binary.
  Engine MIT terms do not license model weights or separately downloaded components.
  UI and preview expose license and compatibility text, with primary-source links:
  https://github.com/ollama/ollama/blob/f2e9c9aff5f59b21a5d9a9668408732b3de01e20/LICENSE
  https://github.com/ollama/ollama/blob/f2e9c9aff5f59b21a5d9a9668408732b3de01e20/.github/workflows/release.yaml

### Explicit lifecycle and preservation

Preview remains local and shows pinned source, commands, required tools, disk estimate,
external ollama executables, license and compatibility. Install/Update alone fetch source and
Go modules. The reviewed Go module proxy and checksum service are named in the preview.
GOTOOLCHAIN=local prevents implicit compiler downloads; GOENV=off disables user Go config.
GOPATH, GOCACHE and GOMODCACHE are private build folders. No Homebrew/global installation,
opaque installer script, launch agent, login item, application bundle or PATH mutation occurs.
Build checks the pin, Go version and binary version, then keeps only bin/ollama and LICENSE.
The source/build/cache folders are removed before the build is committed. Before record commit,
Cancel/failure leaves current/previous pointers unchanged. A post-commit marker-deletion failure
is reported as recorded finalization pending and uses the explicit recovery below. No background fetch, update, start or retry is added.

Start runs `bin/ollama serve` with loopback-only OLLAMA_HOST, OLLAMA_MODELS at
`<engine root>/models`, HOME at `<engine root>/home`, and OLLAMA_NOPRUNE=1. These folders are
outside every revision and retained on removal. It inherits no user's OLLAMA_* settings.
The port is checked before spawn; an external listener is never stopped or adopted. Readiness
requires `/api/version` JSON naming the installed tag version while the owned process is live.
Stop/quit retain the existing watchdog/process-group owner. No model is fetched or loaded by
this lifecycle. External ~/.ollama, models, settings, keys and services remain untouched.
Ollama has no reviewed web UI here and no broker enrollment button: its environment cannot be
encoded in the broker's argv-only saved-command contract. Managed-root broker launches refuse
Ollama explicitly, rather than running it with the user's home and defaults.

Update keeps one previous build, rollback/swap validates both compact builds before switching,
and explicit Remove uses the existing recoverable removalPending protocol and bounded unlink /
rmdir validation generalized to bin/ollama. Unknown content, linked paths, changed executable,
unknown revision, damaged record, active admission or a live foreign listener fails closed.
For Ollama, update does not prune arbitrary revision folders and startup does not delete
unclaimed incomplete folders. Reinstall refuses an existing unclaimed revision folder instead
of recursively replacing it. Failed newly created builds alone may be cleaned by their installer.

### Evidence boundary

Local-repository/loopback fixtures exercise the actual manager with scripted build tools and
servers; they are not real Ollama inference. Disposable source Electron evidence, when run,
records whether it uses the real upstream build or a local fixture. Packaged Electron,
real-model inference, every non-Apple-Silicon platform and accelerator qualification remain
separate unrun gates. The final frozen manifest and criterion mapping retain the full row.

## Original full row3249 requirement (v1269, unchanged)

From within Orvlet, users discover, preview, install, update, roll back, start, stop and remove Orvlet-managed supported inference engines; Orvlet Engine remains available as a choice. The catalog covers reviewed applicable engines in the comparator ledger, including llama.cpp, Ollama, LM Studio/llmster, oMLX, Rapid-MLX, mlx-serve, MTPLX, vLLM Metal, SGLang and other qualified engines, with explicit platform, licensing and capability states. Acceptance requires real-app install, update and removal for each supported recipe; accurate unsupported states; transactional failure/retry and rollback; and preservation of model files, user data, unrelated external installations and disconnected volumes. User explicitly initiates network operations; no background installs or updates.

This Ollama slice leaves the other named engines and their per-recipe acceptance open.

The managed Ollama recipe uses `127.0.0.1:11435`, separate from external Ollama's default
11434 and the existing external Start-with-limits owner. The status exposes this actual address.
No provider is silently added or rewritten. An occupied managed port still refuses start/removal;
the manager never probes or signals the user's default-port process during its lifecycle.

Ollama install admission additionally refuses linked/hard-linked record or log files before
opening a new build log; Start refuses linked private key files beneath its retained private
home. The validated paths are canonical: a data-root alias gets a plain refusal, not traversal
through the alias. This is a pre-existing-tampering check, not an OS sandbox against concurrent
filesystem replacement.

Before source/cache cleanup, collect LICENSE, COPYING, NOTICE and COPYRIGHT files from the
pinned source and downloaded Go module tree into a bounded, content-addressed notice bundle at
`<engine root>/licenses/<revision>-<sha256>.txt`. Skip links and Git/download-cache internals,
retain original file bytes and relative provenance, and fail before acceptance if collection
exceeds its bounds. Create the bundle exclusively (never overwrite existing data); an existing
same-name file must be a regular unlinked file with identical content. Retain these bundles on
update and removal. This preserves available source/dependency notice files, not a claim that
all third-party licensing obligations or model licenses have been legally audited.

## Recorded Ollama finalization recovery (review c8c6f97c)

The install record is committed before removing `.orvlet-incomplete`. An interrupted marker
unlink can therefore leave a fully built, hashed current/previous revision recorded with that
marker. The record remains authoritative; it is neither reset nor relabeled as unclaimed.
Startup/status may report finalization pending but never finalize, rebuild or remove a folder.

Explicit Start, Update or Roll back uses the same manager queue and admission to recover
recorded Ollama builds before proceeding. Validate ALL referenced builds before removing ANY
marker: catalog commit/tag, recipe version, canonical root/paths, expected executable/hash,
compact known contents and retained license must pass. A marker is recognized only inside a
current/previous build of this validated record, is a regular non-symlink file with exactly one hard link, and contains exactly
`<that build's commit>\n`. Unknown content, symlink/hard link, changed binary, damaged record,
unknown entries or duplicate build identity refuse without deleting markers or pointers.
Revalidate each build immediately before marker unlink. Missing marker is idempotently complete.
An unlink failure keeps accepted pointers and executable/license files and reports a retryable
finalization error; any earlier validated marker deletion remains idempotently complete. No success or unchanged-record claim is made. Start can retry after restart without any
fetch or reinstall. Remove accepts the same recognized marker under the existing removalPending
protocol and deletes it as a known compact-build file. Unclaimed folders, including folders
holding plausible markers, remain refused and untouched. There is no startup cleanup expansion.

The existing version-1 record and request schemas remain unchanged; no second recovery store,
new service or new RPC is introduced. Derived status explains the pending finalization and the
existing Start/Roll back/Remove controls are the explicit recovery actions. Tests inject failure
of only the post-commit marker deletion and assert the exact persisted state, then restart and
recover initial install and update. Real source Electron uses a path-scoped filesystem fault
in its disposable Main to exercise unlink failure, normal quit/restart and in-app recovery;
this does not claim a forced OS crash has been executed.

## Ollama readiness listener identity

Port precheck and matching `/api/version` alone cannot attribute a response to the owned child:
a same-version foreign listener can win the bind race while that child is still alive. On the
supported macOS recipe, readiness now requires the complete listener PID set from bounded
asynchronous `lsof` to equal exactly the still-live owned PID, sampled both before and after
the version HTTP response. Missing, ambiguous, foreign or unavailable listener identity never
qualifies Running. The usual bounded readiness timeout ends by terminating only the manager's
owned process group; a foreign listener is never signalled or adopted.

These are OS observations around the request, not atomic TCP socket-to-process attestation or
protection from a hostile local process changing ownership between samples. No inference/model
claim follows from server readiness. This strengthens the ordinary concurrent-bind case while
retaining that precise race boundary. Tests put a same-version foreign listener on the port
after the precheck while a real owned child remains alive without listening: readiness must
fail and leave the foreign listener alive. Existing manager/broker admission ownership remains.

## Comparator discovery and compact-file identity hardening (2026-11-17 candidate)

The full v1269 criterion above remains authoritative. Discovery may expose a reviewed comparator
before its executable recipe exists, but must say **Managed recipe pending**, never **Unsupported**
merely because Orvlet has not implemented it. Such metadata is not install acceptance or a runnable
recipe: it supplies no revision choices or commands to mutation handlers. Main publishes static
review metadata through the existing status response; preload/platform/hook pass that response
unchanged. The existing strict executable-engine request schema remains the admission boundary.
No additional records, operation queues, accepted install state or process owners are introduced.
The renderer reads this projection and offers no install action for pending entries.

Each comparator identifies its exact official project, reviewed source commit (where public),
license review state, upstream platform/capability scope and the outstanding implementation gate.
Source availability and upstream hardware support do not imply Orvlet lifecycle qualification.
LM Studio app terms do not establish llmster redistribution rights; do not infer the daemon's
license from an SDK's MIT license. Licensing review remains pending for that distribution.
The native ddalcu/mlx-serve identity must not be replaced with a similarly named Python project.
SGLang and vLLM Metal have upstream Apple Silicon support; their recipes remain implementation
work, not a platform blocker. Other engines from the emerging-engine matrix remain in scope.
No source, dependency, model or update request occurs while reading the catalog.

Compact removal must reject hard-linked records, executables and retained LICENSE files before
writing removalPending or unlinking any build file. Existing symlink, canonical path, source,
revision, executable hash, unknown-entry, incomplete marker and pending-removal rules remain.
A hard link is not accepted simply because the file bytes match. Removal retries apply the same
file identity rule to every remaining file. No external alias is unlinked or modified.

## Revision-preview idempotency repair discovered by Rapid acceptance

Re-selecting the currently selected revision must retain its accepted preview. Clear/reload the
preview only when the selected commit changes; an equal-value native change event must not
clear the preview without re-running its effect. This is a renderer projection repair only;
Main remains the install/revision admission owner and Install repeats all production checks.

## llmster artifact lifecycle (2026-11-17 source candidate)

Main's existing manager queue, sealed inventory, current/previous record, watchdog and explicit
recovery/removal own this recipe. An artifact revision is `sha512-<128 lowercase hex digits>`;
the legacy `commit` transport field carries this opaque revision key, never a fabricated Git
commit. Distribution version, daemon package version, SDK/lms, app, Bionic and installed runtime
versions remain independent. Stable checks parse literal official installer metadata and its
SHA512 file without executing the script. Preview/nightly remain unknown without a compatible
published feed. Explicit Install revalidates the selected URL/checksum, downloads with bounds,
checks SHA512, validates every archive entry, then runs public `bootstrap` in a new private HOME.
There is no per-version app release gate. Grammar/platform/format changes fail closed.

Each install attempt has an exclusive retained data directory outside revision trees, holding
the entire original distribution and private HOME. Bootstrap's generated public install-location
record identifies the installed executable, which must be inside that HOME and match the expected
versioned layout. Generated daemon code is moved into the existing sealed revision tree; bootstrap
model data, extension/runtime assets, private settings and original distribution/notices remain
retained. The full package includes Nomic model weights; installation is not model-free. Removal
never traverses retained data, even after cancellation or failed installation. Rollback swaps code
and its associated private HOME together. Unknown code/model files in a sealed tree refuse removal.

Start uses direct foreground llmster with a unique public start timestamp and private HOME,
never owner lms, ambient ports or auto discovery. The private server-info PID must equal the
live owned PID; exact loopback ownership is checked before and after daemon status and SDK
operations. The public SDK uses explicit baseUrl to load the selected existing library model
in place and configure the loopback REST server. Running requires exact daemon package identity,
loaded model path/instance identity and REST model identity with ownership rechecks. No inference
probe is used. Failed readiness terminates only the manager-owned process. Existing local model
picker supplies selection; no provider configuration is silently rewritten. No broker argv-only
launch is admitted because it cannot carry the private HOME/SDK admission contract.

Parent private-bootstrap/direct-daemon evidence supersedes the earlier unverified prerequisite
text. This source cycle executes no installer/daemon/model/Electron/GPU work. Real app install,
update, rollback, interruption/retry, data preservation, model load, REST requests and offline
behavior remain parent-owned acceptance gates under the full unchanged row3249 criterion.

A failed, newly created llmster build is renamed wholesale into the retained data area before
releasing admission. Retry of the same artifact gets a fresh revision directory without deleting
partially generated or unexpected files. Recorded current/previous code is never moved by this
failure handler. Retained attempt directories are not automatically pruned. Upstream publication
time is optional metadata; the settings view says when the feed does not publish it.


### llmster interrupted-attempt retry correction

Each explicit install creates an exclusive private code directory named with the exact artifact
revision plus a fresh UUID. A process interruption before record commit leaves that attempt intact;
the next confirmed Install uses another directory and never adopts, renames or removes the orphan.
The manager remains the sole queue and record owner. Current/previous references bind the exact
attempt path to its artifact identity; finalization and sealed removal validate that relationship.
Legacy deterministic recorded paths remain admitted for compatibility. Unknown paths, linked
ancestors and malformed attempt names remain refused. Preview identifies the parent directory
and explains the fresh private child allocation. No startup cleanup or hidden retry is added.
The update surface labels each published digest by its actual algorithm, and the GGUF picker
identifies LM Studio/llmster accurately.

The official archive request identifies itself as `Orvlet/managed-engine-installer`. This is
an explicit application User-Agent; no browser impersonation or automatic retry is used.


### llmster first-run initialization correction

The real installer established that public bootstrap alone leaves bundled Nomic data in the
versioned tree. Before sealing, the recipe starts the generated daemon once in its fresh private
HOME so upstream performs its own data migration. This is not model selection or inference.
The existing owned-process helper and parent-death watchdog own this temporary child; outbound
network, model data reads, child spawning and foreign signals are denied. Only loopback listening
is admitted. Initialization waits at most 60 seconds for a bounded regular private server-info
record naming that exact live PID, then awaits owned exit before sealing. Cancellation/failure
also awaits termination and preserves all attempt data. No custom model move is introduced.
The subsequent guard refuses model files left in removable code. The exact known setuptools
`distutils-precedence.pth` text is a Python path hook, not a weight file; other .pth files remain
refused. All original distribution bytes and migrated model data stay retained outside sealed code.

Sandbox network rules use macOS-supported `localhost:*` address syntax; listener admission
still requires the exact owned `127.0.0.1` port, rejecting wildcard or LAN listeners.

## Active-engine routing, health/version inspection, and UI controls (2026-11-20)

Main's existing `managedEngineManager` remains the single owner of engine install records,
channel preferences, active-engine routing, and health inspection. No second store, background
poll, or hidden network request is added.

- **Active-engine routing**: Persisted atomically in `<data>/engines/.active-engine.json` using
  `O_NOFOLLOW`, single-hardlink validation, and strict Zod validation (`version: 1`,
  `activeEngine: "orvlet-engine" | ManagedEngineId`). Defaults to `"orvlet-engine"`. Setting an
  external managed engine requires that engine to have a valid `current` build and no
  `removalPending` flag. Removing the active managed engine resets routing back to
  `"orvlet-engine"` atomically. Damaged or linked preference files fail closed with plain recovery
  guidance.
- **Health and version inspection**: Explicit `inspectHealth({ engine })` runs on user demand (no
  background timer). It checks the persisted install record and re-hashes the recorded executable
  on disk to detect corruption (`healthy`, `degraded`, `stopped`, `not-installed`, `corrupted`,
  `removal-pending`, `ownership-mismatch`, `unreachable`). When the manager's owned server is
  running, it verifies exclusive loopback listener ownership (`127.0.0.1:<port>` or `[::1]:<port>`
  only, rejecting wildcard/LAN binds, with every listening PID equal to the owned PID or its
  verified descendants) before and after one bounded loopback GET against the recipe's
  readiness/version endpoint (`release-llmster` probes `/v1/models`; `redirect: "error"`,
  `credentials: "omit"`, no retries) to report live reachability, observed version, and latency.
  Listener ownership loss or mismatch is surfaced explicitly as `ownership-mismatch` rather than
  being swallowed into generic `unreachable`.
- **Readiness listener ownership & launch admission**: Every managed engine recipe — including
  `llama.cpp` (`cmake-llama-server`) and `comfyui` (`python-venv`) — verifies exclusive loopback
  listener ownership via `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fpn` during startup readiness so a
  foreign listener cannot be adopted. Direct enrolled broker launch refuses `python-venv`
  (`comfyui`) consistently with other isolated build kinds, enforces canonical executable symlink
  rejection (`canonical !== executable`), and validates the ComfyUI tree (`validateComfyTree`) when
  admitting ComfyUI. Removal and finalization check `.orvlet-incomplete` byte size before reading
  for every recipe including `release-llmster`.
- **UI controls (`DESIGN.md`)**: Release-channel selection in `ManagedEngineUpdates` uses
  `SegmentedControl` rather than a native `<select>`. `ManagedEnginesGroup` exposes an active
  inference engine `Select` row (`SettingsRow`) and per-engine health inspection controls using
  `text-ui-*` tokens and semantic colors only. `ManagedEngineRemoveButton` distinguishes sealed
  ComfyUI builds (where managed code can be removed while retaining user data) from legacy
  unsealed ComfyUI builds.


### Shared transaction admission and verification

All managed recipes, including llama.cpp, verify canonical ownership and the recorded executable
hash before launch, activation, rollback or a retained-build switch. Sealed recipes also verify
their recorded file inventories. A read-only Verify uses the same ownership checks. A running
probe is bound to the current owned server and can report an observed version only from that
server. Integrity results are observations and are cleared when the build or process changes.
Legacy unsealed ComfyUI is explicitly identified as unverifiable by the sealed check.

Start and startup recognize a recorded incomplete marker for every recipe. Only explicit
maintenance can finalize it. An unclaimed revision directory is preserved, even if its name
resembles a release or it contains a marker. A confirmed fresh build can reserve a separate
private attempt directory when a canonical revision directory is occupied. Recorded legacy
directory paths remain valid. Current/previous pointers are written atomically by Main after the
new build completes and any owned process exits. Failed attempts are handled only by the
install invocation that created them. Startup never replays or cleans up a transaction.

A packaged offline control fixture uses canonical disposable install records and inert files
to test verify, rollback, removal, tamper refusal and preservation. Its receipt explicitly
leaves download/build, production model inference and physical disconnect qualification open.

Run the packaged offline control fixture against the signed build that contains this commit:

```sh
pnpm exec tsx tests/fixtures/engine-accelerator-offline-packaged.mjs /Applications/Orvlet.app /tmp/orvlet-rows-3249-3250-receipt
```

Use a new receipt directory. The fixture pins the signed application executable and ASAR,
uses a disposable app and data profile, and records the tested controls and network audit.
llmster uses two inert artifact-shaped records to exercise local retained-build controls, with
a separate explicit assertion that release resolution is refused in Work offline. Actual
upstream llmster acquisition and the unimplemented comparator recipes remain separate.
