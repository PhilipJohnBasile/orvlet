# Managed MLX LM increment for original row3249

The full original v1269 criterion and remaining-recipes map in
`in-app-inference-engine-lifecycle-row-3249.md` remain unchanged. This increment admits
MLX LM only; it does not close row3249 or qualify other engines.

Main's existing managedEngines manager owns the sole queue, records, current/previous,
rollback, removalPending and process lifecycle. Shared runtime schemas admit `mlx-lm`;
the existing IPC, preload, IPlatformService, hook and settings projection carry it.
No startup/index, nativeEngine, general memory, task, agent or transport changes.

Explicit resolution reads official PyPI mlx-lm metadata using the existing Stable default,
Preview/RC and Nightly policy. Choose one non-yanked universal wheel with its official
SHA-256. Resolve the corresponding official GitHub `v<version>` release and immutable
commit for source/notices. Confirmation re-fetches that exact release and package file
identity; changed version, channel, commit, URL or digest refuses before stopping a
working engine. Historical 0.32.1 and 0.32.2 pins are qualification inputs, not a
per-release admission gate. New releases continue through the dynamic resolver.

Private copied Python 3.12 environment only. Fetch source at the exact commit, install
the official wheel via its SHA-256 URL fragment and dependencies from PyPI, retain pip's
resolved dependency report, verify the installed exact package version/server import,
and retain source/Python/dependency licenses before sealing with the existing tree
inventory. No PATH installation, interpreter download, global pip or external update.
License is MIT (Apple copyright); dependency/model terms remain separate.

Existing native directory picker returns an existing checkpoint below configured local
Model library roots. Revalidate canonical metadata/tokenizer/shards/weights before each
Start; refuse remote code. Models are read in place, never downloaded/copied/mutated.
Run the official `mlx_lm.server` module with canonical model and loopback port 8028,
no speculative/draft model or remote-code flag. Reuse private HOME/HF/cache/tmp,
offline flags, no telemetry, outbound sandbox and explicit model-write denial.
HF_HUB_CACHE points to the already validated private HF directory so upstream cache
listing works without creating or inspecting a user cache.
Use the existing watchdog, listener PID sampling, retained log and observed exit.
Readiness checks upstream `/health` status=ok and `/v1/models` canonical path with owned
listener samples before and after. Health and listing can succeed while loading is pending.
Start therefore remains starting until one non-streaming, one-token local completion for
the canonical selected model succeeds with validated model/usage fields. The probe runs
once under the existing startup deadline; failure, quitting, owned exit or lost listener
ownership follows the manager's existing failed-start termination path. It is never retried.
The successful completion is followed by a fresh health and listener check. Version remains
install-verified and sealed. Start performs this minimal local inference; no model download
or external request is added. Never fabricate an upstream readiness endpoint.

All referenced builds validate before pointer transitions; stale results, damaged records,
unknown files, symlinks/hardlinks, unclaimed trees and interrupted finalization retain the
existing fail-closed rules. Remove while running waits for the owned exit, deletes only
sealed inventoried build files, and preserves model selection, model files, settings,
runtime data, logs, notices, external packages and disconnected volumes.

Qualification uses two actual compatible official releases in disposable source Electron,
production confirmation, actual OS picker (no substituted path), Start/Stop each,
rollback/Start, Remove while running and OS-observed owned exit. Freeze failed receipts,
executed application bytes, release/dependency pins and source pre/postimages. Checks
and real runtime/install work run serially through the unchanged lane controls. Physical
disconnect/power loss, packaged/cross-platform, other recipes and full-row acceptance
remain separate unrun gates unless actual evidence is recorded.
