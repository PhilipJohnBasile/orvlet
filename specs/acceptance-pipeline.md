# Acceptance pipeline

Repository acceptance tooling schedules already authorized checks. It does not own product processes,
model requests, tool permissions or acceptance rules. The existing fixture/supervisor remains the
sole authority for command bounds, pending acquisition, abort, process identity and final cleanup.
No application is launched merely by importing these modules or describing a plan.

## Build reuse

`fingerprint.mjs` reads a caller-pinned accepted build receipt and independent review, then their
exact source snapshot, dependency namespace and native inventories. It verifies explicit file lists
and namespace links; it never discovers an inventory from directory contents. Source bytes in the
physical candidate and the admitted current-source scope, dependencies/lockfiles/compiler owners, native
sources/resources and every recorded built asset must match. The sole existing historical ledger
HTML exception is retained exactly from the accepted snapshot. Missing, malformed or changed input
refuses reuse. A hash computed from caller arrays alone is not evidence of an accepted build.

The default comparison is whole-current and refuses any relevant later source. For narrow reuse,
a separate caller-pinned root-approved scope must bind this receipt/snapshot, exact compiled and
fixture dependency paths, original qualification provenance, and explicit later-source exclusions
with current hashes/reasons. Those current paths and fixture pins are checked; all candidate,
dependency/link, native and built-asset closures remain checked. Unrelated current docs/workflow
changes outside that explicit scope do not force a rebuild. The result is labelled narrow historical
build reuse; it cannot be described as whole-current source or reused for a different scope.

An unchanged fingerprint permits reusing that exact immutable candidate. It does not qualify a
feature, classify a runtime test or make historical source current. New source requires the original
stock build in a new isolated candidate and a new accepted receipt. There is no hidden rebuild,
install, download, fallback run or mtime cache. Component rebuild selection is not implemented.

## Scheduling and isolation

The runner owns scheduling leases and task receipts only. All readers and writers of a candidate
must acquire the same candidate lease; an entire batch holds it, including parallel headless checks.
A stock builder can use the exported candidate lease around its existing command owner. Existing
commands that bypass this cooperative protocol cannot be made safe by a lock they never acquire.
Desktop and local-model work also share one Mac resource lease across candidate paths. Atomic
lease-directory creation admits one owner; an existing, incomplete or orphaned lease is busy.
The lease directory leaf must be a physical directory outside the source/candidate; a symlink is
rejected before any metadata is written. There is no PID probe, expiry, lease theft, census or signal. Unknown settlement retains leases
for the original owner and explicit operator recovery; a runner cannot declare them free.

- `headless`: only an exact root-approved, pinned read-only suite descriptor permits concurrent
  execution. It names the full executable/arguments/cwd/environment and pinned suite inputs,
  isolated profile policy and either no ports or ephemeral loopback ports. `--test`, a filename,
  mocked model or self-declared resource class alone is insufficient evidence. Distinct tasks
  receive distinct output/profile/temp directories. No task may write the immutable candidate.
- `desktop`: actual Electron/Main/Host/window/restart assertions retain the exclusive Mac slot.
  A scripted loopback provider or disabled Chromium GPU does not prove desktop isolation.
- `model`: actual Engine/Metal/model assertions retain that same exclusive Mac slot and native
  pins. Pure metrics/schema/Settings tests cannot substitute for genuine generation.

The caller supplies registered existing command owners. Their `execute` receives the original
command, isolated output and AbortSignal; their `abortAndSettle` retains all pending acquisitions
and waits for the same owned process tree to settle. Both return normalized exit/closed/forced
facts plus the pinned original receipt, without changing its assertions. Missing or unknown cleanup
blocks reuse of the resource. A forced but known closed result is a failed check; closure alone
never confers feature acceptance. The scheduler does not create a parallel process/cleanup owner.

Each command has a bounded deadline approved by the existing owner, plus a bounded settlement
wait. Deadline or caller abort delegates settlement to that owner; it does not kill a PID. Failed
commands and receipts are retained. No retries occur. By default, on a batch failure, already started peers
settle, then later tasks are skipped. A late completion cannot overwrite a failed task receipt or
release a retained lease. Receipt/output paths are single-use and outside source/candidate trees.

A plan may explicitly set `continueAfterFeatureFailure: true` only when every task declares
`independent: true`. This permits later independent checks after an ordinary command exit from 1 to 255
with known, normal closure and a verified original receipt. All started peers must first settle.
Before admitting the next group, the runner rechecks the failed group's original receipts, the
complete accepted-build fingerprint and every pending task's exact approval and suite inputs.
Changed bytes, rejected execution, signal or out-of-range exit, timeout, caller abort, forced cleanup, unknown settlement or
lease-release failure stop the batch. Continuation never retries a failed task, relaxes assertions
or converts its result to a pass. The report records the failed task IDs and verified fingerprint
at each continuation; a batch containing any failed task remains failed even when all tasks run.
Dependent checks must retain the default policy or remain within one existing coherent fixture.

## Timing and verification

The runner records wall timestamps and monotonic durations separately for fingerprint verification,
command execution, settlement and the batch. File mtimes and checkpoint intervals are not task
execution timing. Optional pinned existing receipts preserve queue/preparation/review/build/load/run/cleanup/retry
timestamps; absent fields stay null. These references neither create review queues nor hold native leases
while waiting for review. A reused build saves only an actually avoided build, not a claimed benchmark.

`tests/acceptance-pipeline.test.mjs` exercises real temporary fingerprint inputs and atomic leases
with scripted existing-owner ports: drift in source/dependency/native/assets and link ownership,
approved isolation, candidate-reader/writer exclusion, cross-candidate Mac exclusion, bounded
abort/failure/unknown settlement, no retry, receipt preservation and truthful timing fields.
They also verify independent continuation after normal failure, waiting for already started peers,
and refusal to continue after input drift or an unsafe settlement.
The scheduler port has no built-in process adapter. Its tests are source qualification only. Root
may supply a temporary bridge to the unchanged existing Python `run_step` supervisor, with a fresh
module/output per command. Actual serial/parallel owner-port demonstration, scheduler speedup,
whole desktop and model acceptance remain root-owned, separately run.

## Stock packaged desktop fixtures

The existing desktop launch helper may receive an explicit absolute executable pin from the
registered owner and requires its `onApp` acquisition callback before launching. That owner first
verifies the complete accepted package closure and ties it to
the same accepted build and source snapshot as every combined feature group. The helper verifies
the executable bytes and physical app-bundle path before launch, uses the packaged executable
without mock-keychain or GPU-disabling arguments, and confirms Electron reports `isPackaged`.
Its existing isolated home, profile and session paths remain explicit. It hands the launched app
to the existing owner before further assertions, so failed startup remains owned until ordinary
settlement. Background renderer fixtures still exclude native focus and clipboard acceptance.
The default unpackaged fixture route retains its original scope. Scripted loopback model results
remain fixture evidence; model, external-app and native claims still require their original real
criteria. This adapter introduces no process owner, signal fallback or acceptance assertion change.

## Idle-sleep assertion for long runs (row 2251)

On macOS, a long local test or acceptance run is wrapped by `scripts/run-awake.mjs`
(`node scripts/run-awake.mjs -- <command> …`). The wrapper holds exactly one `caffeinate -i`
idle-sleep assertion (the display may still sleep) bound to the wrapper's own pid with `-w`,
so the assertion ends when the run does. It sets `ORVLET_RUN_AWAKE=1` for the child; a nested
invocation that sees the marker reuses the outer assertion instead of taking a second one. If
the assertion cannot start on macOS (no `caffeinate`, or it exits immediately), the wrapper
fails before running the command — a long run never starts unprotected and then sleeps through
its own timeouts. Off macOS the wrapper runs the command unchanged. The child's exit code (or
signal) is the wrapper's; terminating signals are forwarded to the child.

## The runner owns its process tree (row 2203)

The same wrapper owns the run's whole process tree on POSIX. The child runs as leader of its
own process group, and the wrapper polls the process table while the run lasts, recording
every descendant pid and process group it sees. When the wrapper receives SIGINT or SIGTERM —
and likewise when the child simply exits — it signals each recorded group once with SIGTERM,
waits a bounded grace period (default 3 s, `ORVLET_RUN_AWAKE_GRACE_MS`), then SIGKILLs the
same targets. The recorded groups are the targets, so reaping still happens when the root
child already exited and its descendants were reparented. A second terminating signal skips
the grace and kills immediately. A terminating signal owns the wrapper's exit: the child's
own SIGTERM death is the reap, not a normal child outcome, so the wrapper exits with the
conventional `128 + signo` of the signal it received. A descendant spawned and orphaned
entirely inside one poll interval (default 250 ms, `ORVLET_RUN_AWAKE_POLL_MS`) may escape
recording; that is the stated limit of polling. Windows is not a shipped desktop target
(`specs/standalone-desktop.md`), so the POSIX tree ownership covers every supported host.

## Offline rehearsal at a closed port (row 2193)

`scripts/offline-rehearsal.mjs` (`node scripts/offline-rehearsal.mjs -- <command> …`) runs a
command with the network endpoints a verification run might reach pointed at a verified-closed
loopback port: the model hub (`HF_ENDPOINT`), provider SDKs (`OPENAI_BASE_URL`,
`ANTHROPIC_BASE_URL`), Ollama (`OLLAMA_HOST`), and the proxy variables (`HTTP_PROXY`,
`HTTPS_PROXY` and lowercase forms) with `NO_PROXY=127.0.0.1,localhost` so genuine loopback
services (the local engine) stay reachable. The wrapper prints the endpoint map before
running, so a command that reaches for the network fails against `127.0.0.1:<port>` with the
map naming which endpoint that was, while offline commands pass unchanged. The port is
chosen by binding port 0 and then verifying that a connection to the released port is
refused. Orvlet has no update endpoint to rehearse (no forced updates), so none is set.
`ORVLET_OFFLINE_REHEARSAL=1` marks the child environment; a nested wrapper reuses the outer
map. The child's exit code is the wrapper's.

**Executed** (row 2193, 2026-10-30): the repository's full verification suite ran
inside the rehearsal with the map exported for verified-closed port 53946 —
`pnpm typecheck` exit 0, `pnpm lint` 0 warnings/0 errors (14199 files), `pnpm architecture:check`
violations 0 / new 0, `pnpm check:english` findings `[]`; wrapper exit 0
(`docs/parity-workstreams/receipts/w5-20261030/2193/`). The closed-port loud failure with the
endpoint named is covered by `tests/offline-rehearsal.row2193.test.mjs` (6/6); a real engine
benchmark (Qwen3-0.6B-4bit, 128/32 tokens, headline 458.2 tok/s, loopRuns 0) also passed under the
same map.

## Per-worktree port blocks (row 2224)

Concurrent test or dev runs in different worktrees claim distinct port blocks from
`scripts/port-block.mjs` (`claim` prints `ORVLET_PORT_BASE=<base>`; the block spans
`base .. base+size-1`, default size 16 from 41000). Claims live in a registry file
(`~/.orvlet/port-blocks.json`, override `ORVLET_PORT_REGISTRY`) guarded by an exclusive
lockfile carrying the owner pid. The lock is published with a hard link, so a contender can
never observe a half-written lock; a dead-owner lock is broken, an unreadable lock only once
it is clearly abandoned, and a live owner's lock is never broken. Release removes the lock
only when this process still owns it, so a slow releaser cannot delete a successor's lock. A
claim is sticky: the same worktree re-claiming gets its existing block back with the holder
pid refreshed (the pid defaults to the caller's parent — the shell or runner that will use
the ports; long-lived runners pass `--pid`). On every claim, entries whose worktree path no
longer exists or whose holder pid is dead are reclaimed; a live holder's block is never
handed to another worktree. `release` removes a worktree's claim; `list` shows claims with
holder liveness.

## Hermetic credential environment for real-model tests (row 2257)

A real-model test run must not inherit the developer's ambient cloud or provider
credentials: `scripts/hermetic-env.mjs` (`node scripts/hermetic-env.mjs -- <command> …`)
runs the command with every credential-shaped environment variable removed first. Removal
classifies by meaning, case-insensitively — a name is credential-shaped when one of its
segments is KEY, TOKEN, SECRET, PASSWORD/PASSWD, CREDENTIAL(S), PRIVATE or DSN, when it is
an exact known channel (SSH_AUTH_SOCK, SSH_AGENT_PID, KUBECONFIG, DOCKER_AUTH_CONFIG), or
when its value is a URL embedding a password (`scheme://user:pass@host`). Unrecognized
credential-shaped names fail closed (removed); run necessities (PATH, HOME, USER, LOGNAME,
SHELL, TERM, TMPDIR, PWD, HOSTNAME) are never removed. The wrapper prints the removed
variable *names* (never values) to stderr. The canary test
(`tests/hermetic-env.row2257.test.mjs`) carries a curated corpus of real provider-SDK
credential variable names plus synthetic unlisted variants in mixed case; every one must be
removed, so a newly released SDK naming its variable in a credential-shaped way the
classifier misses fails the canary instead of leaking into a run. The corpus is curated by
hand; no live SDK scan is performed.

## Machine-wide GPU lock for benchmark runs (row 2190)

Two benchmark or GPU-verification runs on one machine never overlap:
`scripts/gpu-lock.mjs` (`node scripts/gpu-lock.mjs [--wait-ms N] [--label text] -- <command>`)
takes an O_EXCL lock file (`~/.orvlet/gpu.lock`, override `ORVLET_GPU_LOCK`) holding a JSON
owner record (pid, label, token, start time) before starting the command, and holds it for
the command's whole life. A second run waits, reporting the holder (label and pid) while it
waits, and gives up — exit 1, command never started — once its wait budget (default
10 minutes) is spent. A lock whose owner pid is proven dead is broken immediately; a live
holder is never preempted, however long it runs. Release removes the lock only when the
record still carries the holder's own random token, so a stale-broken successor's lock is
never deleted by the previous owner. `status` prints the current holder or that the GPU
lock is free.

## Change-aware selector of required checks (row 2196)

`scripts/required-checks.mjs` reads the diff against a base ref (default `main`;
`--files a,b` overrides for tests) and prints what the change must run before it can land:

- **Tier 0** — docs/specs only: no test tier.
- **Tier 1** — app/package code: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`,
  `pnpm check:english`, plus targeted behavior tests.
- **Tier 2** — engine host code (`packages/desktop/native/orvlet-engine` non-kernel):
  tier 1 plus the engine Swift tests.
- **Tier 3** — kernel change (a patch, or a source file whose name marks it as kernel,
  matvec/matmul, megakernel, decode or prefill work): tier 2 plus the real-weights output
  gate — the per-model logit noise-floor comparison (row 2154) and a qualification receipt.

For engine tiers the selector names the models in scope (from the model family named in the
changed paths — Flint, Qwen, DeepSeek, GLM, Nemotron, LFM, GGUF; a family-less engine change
means every on-disk qualification model) and each model's noise-floor file
(`bench/noise-floor/<family>.json` under the engine package). For a tier-3 change the script
exits non-zero unless the diff itself updates a required noise-floor file or
`--gate-evidence <path>` names an existing gate receipt: a kernel change without its output
gate does not pass planning. The classification is a stated heuristic over paths; when in
doubt it must over- rather than under-select.
