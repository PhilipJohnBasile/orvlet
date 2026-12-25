# Unified-memory lease broker for local engines

## Purpose

On an Apple Silicon Mac, the Orvlet Engine and any other local inference servers the
user runs (Ollama, LM Studio, llama.cpp `llama-server`, MLX LM or mlx-serve style
servers) draw on the same unified memory. Today each one admits work only against its
own view: Orvlet's `EngineGovernor` reserves memory for the Orvlet Engine process, and
Orvlet can load or unload a model in a detected external runtime only when the user asks
(rows 612, 657, 634). Nothing makes these engines take turns, so two large models can be
loaded at once and push the machine into swap or an out-of-memory failure.

This specification defines a local lease broker that time-shares unified memory between
the Orvlet Engine and the external local engines the user enrolls. It is ledger row 1628
(Missing). The comparator intake that motivated it is Berth v0.2.0, a GPU/VRAM lease
broker for NVIDIA cards on Linux and Windows; the bounded primary-source review is in
`docs/parity-workstreams/receipts/berth-comparator-2026-10-20/`. No Berth code is adopted.
Berth publishes no macOS build and its NVIDIA driver-memory model does not apply here;
this is the Mac-adapted behavior, not a port.

## Ownership

- Main owns the broker because it owns native engine processes and the broker is
  machine-wide: every window's Local Host shares the one Orvlet Engine. Lease state is
  process/memory state, not task or session state, and it is never merged into a
  workspace record.
- Local Hosts request leases for their workloads over the existing Host to Main
  protocol, validated at runtime. UI reads broker state through hooks and
  `IPlatformService`; it never talks to the broker implementation directly.
- The Orvlet Engine keeps `EngineGovernor` as the only in-process admission authority.
  The broker decides which engine may hold a large model; the governor still decides
  whether a specific reservation fits inside the Orvlet Engine.
- External engines are enrolled one by one by the user from the existing local runtime
  detection list (row 905) or as a custom endpoint. Enrollment records the engine's base
  URL, its runtime type, the unload method Orvlet may use and, only if the user supplies
  one, a start command. Nothing is enrolled automatically.

## Leases and priorities

A lease names a holder (the Orvlet Engine, or an enrolled engine), the model, a priority
and the unified-memory size it needs, taken from the model's measured or estimated
working set (rows 658, 1344). Priorities, highest first:

1. **hold** — the user takes memory for something outside the broker (for example a
   video export) with an explicit Hold command; nothing drains it; it ends on Release,
   on its timeout or when its process exits.
2. **foreground** — the model behind the user's visible chat or agent turn.
3. **interactive** — other user-started requests, such as an explicit external-engine
   chat.
4. **batch** — background work: embeddings, indexing, scheduled tasks, training and
   sidecars (the same classes row 1119 already separates inside the engine).

A request at an equal or higher priority asks the holder to drain. A lower request
waits and is shown a reason naming the holder; it never triggers a load that does not
fit. Two requests that would alternate the holder within a short window (default
15 seconds) while the holder is still busy are resolved by one ranking, user-ordered or
by recent use, so the memory does not ping-pong; an idle holder hands over at once.

## Drain and measured release

- A drain waits for the holder's request boundary. For the Orvlet Engine that is the
  existing safe turn boundary. For an external engine it is its idle state where the
  runtime exposes one (for example llama.cpp `/slots` idle), otherwise a bounded grace
  period that the UI states.
- The drain then uses the engine's own unload: Ollama `keep_alive: 0`, the LM Studio
  unload API, the llama.cpp router unload, or the Orvlet Engine's model unload. Only for
  a process Orvlet itself started from a user-supplied start command may the broker
  escalate to SIGTERM and then SIGKILL after grace periods. The broker never signals a
  process it did not start.
- The next lease is granted only after release is measured: the holder's physical
  footprint (same-user `proc_pid_rusage` phys_footprint, or the engine's own reported
  resident size where that is all that is available, labelled as the engine's claim)
  has dropped and system available memory has recovered to the size the new lease
  needs plus the configured headroom. Exiting or answering an unload call is not proof
  of release.
- A release that never frees memory turns the lease **stuck**: it keeps blocking, with a
  reason naming the process and the memory still held. Nothing is granted on top of it.
- Process identity is PID plus process start time, so a reused PID never inherits a
  lease.

## Unleased memory holders

A process from the enrolled-engine list, or any same-user process whose physical
footprint exceeds a configurable threshold, that holds memory without a lease is
reported as an **unleased holder** with its PID, name, footprint and first-seen time.
It is report-only: the broker counts its memory against what can be granted, and a
grant made while such holders exist is marked contested. It is never stopped.
Apple Silicon has no per-process VRAM counter and other processes' Metal allocations
are not visible; the UI says that footprints are physical-footprint measurements, not
GPU-only memory.

## Restart, failure and visibility

- If the broker is unavailable, Orvlet's own engine still runs under `EngineGovernor`,
  and the UI shows the run as unprotected; it never pretends a lease was granted.
- After a Main restart, engines still running re-attach by PID plus start time. For a
  short settle window the broker grants nothing new while such engines are still due
  back.
- Every request, wait, drain, release, stuck lease, unleased holder and refusal is
  written to a local event log with gap-free sequence numbers, stored under Orvlet's
  local state, redacted of prompts, credentials and model content. A Resources view
  shows current holder, waiters with reasons, unleased holders and counts of handoffs.
  Nothing is uploaded; there is no telemetry and no hidden network retry.
- The broker talks only to loopback endpoints the user enrolled and never downloads,
  starts or installs an engine without an explicit user action.

## Implementation

- **Owner and files.** `packages/desktop/src/main/memoryLease/` in Main: `memoryLeaseBroker.ts`
  (the single owner of lease state; decisions run one at a time on one promise chain),
  `memoryLeasePolicy.ts` (pure decision rules), `memoryLeaseDrain.ts` (boundary, unload,
  measured release, escalation), `memoryLeaseUpkeep.ts` (re-attach, holds, size measurement,
  stuck re-checks, unleased report), `memoryLeaseEngines.ts` (engine adapters),
  `memoryLeaseProbe.ts` (measurement), `memoryLeaseStore.ts` (state and event log) and
  `memoryLeaseIpc.ts` (wiring). The contract is `@orvlet/shared/memory-lease-broker`.
- **When it engages.** With no enrolled engine and no Hold the broker answers every request
  `not-enrolled` at once, takes no lease and never samples, so the Orvlet Engine behaves exactly as
  before under `EngineGovernor`. Enrolling the first engine (or a Hold) engages it.
- **Host path.** Before a model request the Host's provider authentication
  (`providerRequestAuth.ts`) asks Main over the engine bridge (operation `memoryLease`, validated
  on both sides): the Orvlet Engine at `foreground` for a chat or agent turn and `batch` for a BERT
  task checkpoint; an enrolled loopback provider endpoint at `interactive`. A cloud endpoint never
  asks. Settings → Local models → Load takes an `interactive` lease. `refused` (the request waited
  longer than 150 s) stops the request with the waiting reason; `unprotected` (no broker, or the
  broker failed) lets it run; `not-enrolled` runs it as before. The Host bridge waits at most 175 s.
  A Host whose engine bridge answers leases starts its agents with `ORVLET_HOST_MEMORY_LEASES=1`;
  such an agent asks the Host before every request to a provider whose base URL is on loopback
  (`requiresProviderRequestAuth`), keyless or not. The first real-app run (row 1628, 2026-10-20)
  found that keyless local providers never asked, so their enrolled engine never took a lease. A
  keyless loopback provider gets `headersApplied` with no credential after its lease. An agent
  started without the variable (another Host, a test harness, the CLI) behaves as before.
- **One lease per engine.** A request for the model an engine already holds under a lease renews
  that lease (no decision, no sampling). A request for another model replaces it: the Orvlet
  Engine replaces its loaded model, so the old lease's memory counts as freed; another engine may
  keep both, so their sizes add. A granted lease whose model has not been seen resident yet
  reserves its size against later grants.
- **Sizes.** Before load: the engine's own report for a loaded model (Ollama `/api/ps` `size`,
  labelled the engine's claim), otherwise the model file size × 1.2 (Ollama `/api/tags`, LM Studio
  `size_bytes`, the Orvlet Engine catalog), otherwise 4 GiB. After load, the measured growth of the
  engine's process-tree footprint since the grant replaces the estimate (labelled measured),
  unless the engine's own resident report for that model is larger: phys_footprint does not count
  weights an engine memory-maps from the model file (llama.cpp and Ollama map the GGUF for Metal),
  so the larger engine report is used, labelled the engine's claim. Release is still measured.
- **Busy and boundary.** The Orvlet Engine is busy while it generates, loads or reports `busy`, and
  for 10 s after a grant or renewal (the request has not started yet). llama.cpp is busy while
  `/slots` reports a slot processing. Ollama, LM Studio and other servers expose no idle signal: they
  count as busy for the drain grace (default 15 s) after their last request through Orvlet, and a
  drain waits for that grace before it unloads. A drain waits at most 10 minutes for a boundary.
- **Fit.** A request is granted when available memory, less reservations, is at least its size plus
  the headroom (default 8 GiB). Otherwise the broker drains the fewest holders it may drain (idle
  first, then lowest priority, least recently used), or waits with the first blocker's reason.
  When nothing the broker controls is in the way, a `foreground` request is granted over budget and
  marked contested (the Orvlet Engine's own governor still decides); lower requests wait.
- **Measurement.** Physical footprint is top's MEM column (`top -l 1 -stats pid,mem,command -U
  <user>`), which on macOS is each process's phys_footprint; an engine's footprint is its listening
  process (`lsof -sTCP:LISTEN` on its port, or the Orvlet Engine's pid) plus every descendant from
  `ps -axo pid,ppid,uid,lstart,comm`, so Ollama's runners count. Available memory is `vm_stat`
  free + inactive + speculative pages. Every reading is an asynchronous child process with a 5 s
  timeout, taken for a decision, a drain poll (every 0.5 s), the open Resources view, or upkeep
  every 1 s while a request waits or a drain runs and every 30 s while leases exist.
- **Released** means the engine no longer lists the model (where it reports residency) and its
  tree footprint dropped by at least the larger of 256 MiB and half of the smaller of the lease size
  and the footprint before the unload; the grant then still needs the available memory. A drain
  that is not released within the release timeout (default 60 s) is stuck; upkeep re-measures it
  and frees it when the footprint drops or the process exits. A lease granted but never loaded is
  released without an unload.
- **Escalation.** Only when the engine's listening process is the very process the broker spawned
  from the user's start command (same PID and start time) may it receive SIGTERM, then SIGKILL,
  each after the unload failed to free memory; each signal is logged. Start runs the command
  without a shell, its output discarded, in its own process group behind the parent-death
  watchdog (`specs/process-lifecycle.md`), so the engine ends when Main dies; the watchdog `exec`s
  the command, so the engine keeps the spawned PID. Signals go to that process group.
- **Restart.** Leases persist in `<data>/memory-leases/state.json`. After a Main restart each comes
  back due: it re-attaches when the engine's listening process has the same PID and start time and
  still lists the model; a different start time drops it at once; one not back by the settle window
  (default 10 s) is dropped. Nothing new is granted while any lease is due. Holds persist with their
  end time. Quitting persists leases and ends waits as unprotected; it unloads nothing.
- **Event log.** `<data>/memory-leases/events.jsonl` (rotated once at 4 MiB to `events.1.jsonl`),
  mode 0600, one validated JSON line per event with a sequence number continuing across restarts.
  Model names and plain reasons only; credential-like text and URL queries are redacted.
- **Resources view.** Settings → Local models → Memory leases: engines in user order (with unload
  method, boundary rule, resident models and Start for a start command), Enroll for each detected
  runtime and a custom loopback address, holders with size source, state, busy, contested and
  footprint, waiters with reasons, Hold and Release, unleased holders, counts and recent events,
  and the broker settings with the measurement note.
  The desktop renderer reaches it through `IPlatformService.memoryLeases`, which
  `desktopPlatform.ts` maps from the preload bridge (row 1631 found it exposed by preload but
  not mapped, so the view did not appear in the desktop app). A managed engine install
  (`specs/managed-engine-installs-row-1631.md`) offers enrolment with its own start command.

## Managed build launch admission

Direct saved commands identifying Orvlet-managed builds go through the existing managed-engine
manager before spawn (`specs/in-app-inference-engine-lifecycle-row-3249.md`). That manager owns
installation admission; the broker retains process identity and signal ownership. A launch
reservation lasts through pre-bind startup and running until observed child exit. Removal,
update and rollback cannot unlink a reserved build. Pending/deleted builds keep their enrollment
and preferences, but their saved commands are unavailable, with an explicit status/UI reason.

## Out of scope

- NVIDIA, CUDA or per-card scheduling, game launch detection and ComfyUI suite
  management from the comparator.
- Multi-Mac fleet scheduling (covered by existing remote and distributed rows).
- Killing, throttling or reprioritizing processes Orvlet did not start.

## Acceptance

Accepted only by a real-Mac receipt with the Orvlet Engine and at least one real
enrolled external engine (Ollama or LM Studio) each holding a model large enough that
both cannot stay resident within the configured headroom:

1. a foreground Orvlet chat drains the external engine at its idle boundary through its
   own unload API, waits for measured release, loads its model and answers;
2. a batch request for the external model waits with a reason naming the holder and is
   served after the foreground work ends;
3. alternating requests inside the window do not ping-pong the holder;
4. an external model loaded outside the broker is reported as an unleased holder, left
   running and counted against the grant;
5. a Hold blocks drains until released;
6. a Main restart re-attaches the running holder without a double load; and
7. the event log shows every step in order, with footprints taken from measurement.

The receipt must also show that no process Orvlet did not start received a signal.
