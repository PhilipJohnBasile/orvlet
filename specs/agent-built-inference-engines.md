# Agent-built inference engines

## Purpose

Orvlet can eventually let an authorized coding agent build, compare and deliver a
bespoke inference engine for one exact local checkpoint, one target machine and one
frozen workload. This is a product workflow around Orvlet's existing agent, native
runtime, Model Lab and provider surfaces; it is not a promise to port a comparator's
CUDA code to macOS or to replace Orvlet's general MLX/GGUF engines.

The comparator intake that motivated this specification is Crit 0.2.2 at
`1c9e0b265da8a0cf28b07a444516853091b896f8`. The bounded primary-source review is in
`docs/parity-workstreams/receipts/crit-comparator-2026-10-19/`. No Crit code,
benchmark, engine or marketplace content is adopted by this specification.

## Run contract

An engine-build run is created only from an explicit user command. Before candidate
work starts, Orvlet freezes:

- the local model path, file sizes and SHA-256 hashes, tokenizer/chat-template facts,
  model configuration and documented sampling defaults;
- the target device, operating system, toolchain, usable RAM/VRAM or unified-memory
  headroom and required context capacity;
- one or more representative workloads, including prompt/output lengths, concurrency,
  repetitions, warmups and resident or cold-start mode;
- fixed arithmetic, functional, resource, exactness and quality-drift criteria;
- the baseline engine and physical-limit estimates used for comparison;
- immutable candidate and attempt budgets, process deadlines, paid/external-download
  allowances and the workspace identity (`workspaceIdentity?.trim() || workspacePath`).

Changing any frozen input creates a new run segment or candidate. It never rewrites a
sealed candidate or silently changes the acceptance target.

## Candidate lifecycle

The Local Host owns run and candidate records for its window's local workspaces. The
agent works through the existing stdio task/tool-approval boundary; Main does not own
run state. Each candidate records its source tree, build recipe, dependencies,
licenses/notices, configuration, selected kernels or techniques, rejected high-impact
alternatives and parent candidate when reusing earlier work.

Before a build, check or benchmark process starts, the owner reserves one attempt and
a deadline. It then settles the complete process tree, logs, cancellation and cleanup,
including failures. Only one model-loading build, measurement or serving process may
hold the device at a time. Candidate source and packages live outside the user's
project and product folders, under Orvlet-owned run storage.

The lifecycle is:

1. inspect the checkpoint and target machine;
2. establish the baseline and physical ceilings;
3. search existing compatible Orvlet/native techniques and user-approved external
   kernels before writing optimized arithmetic;
4. build source-frozen candidates;
5. run correctness, repeatability, quality and resource checks before performance;
6. compare candidates on identical data, references, device state and protocol;
7. package and seal immutable candidates;
8. let the user select an eligible candidate, then stop with an explicit reason; and
9. resume only by adding a new bounded segment while preserving prior criteria and
   sealed evidence.

## Evidence gates

Performance evidence must charge model load, transfers, synchronization, cache refresh
and cleanup to the work they serve. It records prefill, decode, request latency,
time-to-first-token, long-context behavior and physical memory where applicable. One
fast sample is not a result.

Quality evidence compares against a fixed reference when arithmetic changes.
Speculative or otherwise approximate paths must satisfy the run's declared exactness
or drift budget. A candidate with failed correctness, repeatability, quality or
resource gates may be retained and inspected, but it is not qualified for selection.
Failed and disturbed measurements remain visible; they are not repaired by changing
the criterion after the fact.

## Serving and reuse

Only a sealed, eligible and user-selected candidate may be served. Serving exposes the
candidate through Orvlet's existing engine/provider boundary and an
OpenAI-compatible request surface where supported, with streaming, cancellation,
structured-output/configuration refusal, engine switching and restart behavior tested
through the public surface. Adapters must reject configuration they would drop rather
than silently accepting it.

A reusable package includes runnable source, its exact checkpoint identity, build and
toolchain record, measured workload/results, known limits, dependency notices and
license texts. Reusing a package from a registry or another workspace requires the
same license, hash, target and permission review as a newly built candidate. Orvlet
does not publish, upload or download engine packages, kernels or model weights without
an explicit user action.

## Platform and safety boundaries

- The first native target is Orvlet's supported Mac substrate. CUDA-only techniques,
  probes or profilers do not establish Mac support.
- A user-owned CUDA/WSL runner may be treated as an explicit remote target only under
  Orvlet's existing remote identity, permission and credential rules.
- External kernels are code, not data. Their source, build, architecture, numerical
  contract and license must be reviewed before execution.
- No hidden network retries, telemetry, credential logging, forced downloads or paid
  model use are introduced.
- Existing task files, model files and sealed evidence are never mutated in place.

## Acceptance

The capability is accepted only when Orvlet completes, on a real local checkpoint and
target machine, a user-visible run with at least a baseline and two source-frozen
candidates; identical frozen evaluation inputs; recorded failed and successful
attempts; cancellation and resume; one sealed selected candidate; app restart; and a
real chat through the served candidate. The receipt must prove that unsealed or failed
candidates cannot be selected, source/model hashes still match, and stopping the
server releases the model/device lock.

## Implementation (2026-10-20)

The run owner is the managed module `packages/services/src/engine-builds` (`IEngineBuildService`,
`CONTRACT.md`). It is not yet registered as a Local Host RPC service, so no window or in-app agent
tool reaches it; the receipt drives it from a script.

- **Records.** Run storage is a directory the Local Host owns (`runs/<runId>/` with
  `frozen-run.json`, `state.json`, `candidates/`, `attempts/`, `evaluations/`, `packages/`).
  `frozen-run.json`, candidates and evaluations are write-once files made read-only (0400). Every
  record is validated with a strict schema, so an unknown field or engine knob is refused.
- **Freeze.** `createRun` accepts only `requestedBy: "user"`. It hashes every checkpoint file
  (SHA-256), records tokenizer, chat-template and configuration facts, `generation_config.json`
  sampling defaults and the declared license. It records the chip, macOS version, physical memory,
  engine binary hash and version. It measures memory bandwidth with `orvlet-engine
  bandwidth-reference` and records the decode ceiling (bandwidth / weight bytes). It freezes the
  workloads (one user message, `maxTokens`, `repetitions` of at least 2, `warmups`, concurrency 1,
  resident mode), the criteria, the budgets (`allowDownloads` and `allowPaidModels` must be false)
  and the baseline profile. It digests everything (`frozenDigest`, canonical JSON) and keys the run
  with `workspaceIdentity?.trim() || workspacePath`.
- **Candidates.** A candidate is an Orvlet Engine load profile. The knobs are `contextTokens`,
  `kvBits`, `kvCacheMode`, `prefillChunk`, `compiledGraphs`, `flashAttention` and `contextShift`.
  Each candidate carries its author (`agent:<name>` or `user`), rationale, techniques, rejected
  alternatives and parent. It is source-frozen by a digest over the profile, the engine binary hash
  and the checkpoint digest. Kernel candidates (`fusedDecode`, below) were added on 2026-10-24.
  Proposals are refused over the frozen candidate budget, for a duplicate profile, and while the run
  is stopped.
- **Attempts.** `evaluate` reserves an attempt (budgeted, with the frozen deadline) and takes the
  device lock: one exclusive lock file names the holder process and is reclaimed only when that
  process is gone. It then starts a dedicated Orvlet Engine process group with prompt reuse off,
  loads the frozen checkpoint by path with exactly the profile, runs the warmups and repetitions as
  streamed `/v1/chat/completions` requests at temperature 0, and reads the peak MLX memory from
  `status`. Finally it ends and checks the process group. The attempt settles exactly once as
  `passed`, `failed` (for example an engine refusal), `cancelled` (the caller's signal) or
  `timed_out` (the deadline). Load time and warmups are charged to the attempt.
- **Gates.** These are judged against the baseline's first sample per workload on the same frozen
  workloads:
  - correctness: every sample produced output and ended with `stop` or `length`;
  - repeatability: identical outputs across repetitions;
  - quality: `exact` means identical to the reference; `drift` means 1 − shared-prefix/longer
    length is within the budget;
  - resource: peak MLX memory is within the limit;
  - performance: median decode rate is at least the frozen fraction of the baseline's.

  A candidate is eligible only when every gate passes. Failed candidates stay visible.
- **Seal.** An evaluated candidate seals into `packages/<candidateId>/`. The package holds the
  runnable engine profile with the engine and checkpoint hashes, the candidate, evaluation,
  measurement, frozen run, limits and notices. It records every file's SHA-256 and a package digest
  in `seal.json`, and the files and directory are made read-only.
- **Select and serve.** `select(…, "user")` accepts only a sealed, eligible package whose files,
  checkpoint and engine binary still hash to the sealed identity. `serveSelected` re-verifies the
  same hashes, takes the device lock and serves the package profile on the Orvlet Engine's
  OpenAI-compatible loopback API. Stopping the server ends the process group and releases the lock.
- **Stop and resume.** `stop` records a reason on the current segment. `resume` re-hashes the
  frozen record and the checkpoint and adds a new segment; criteria and sealed evidence are
  unchanged. A new service instance over the same storage continues the run.

## Local Host service, window and agent tool (2026-10-20)

The run owner is reachable from the window and from the in-app agent through one Host facade,
`IEngineBuildHostService` (`packages/services/src/engine-builds/hostContract.ts`, channel
`engineBuilds`, built by `createEngineBuildHost` in `adapters/engineBuildHost.ts` and registered
by the Local Host composition root `packages/services/src/node.ts`). Every request crosses the RPC
boundary as `unknown` and is validated with `engineBuildHostRequestSchema`
(`packages/shared/src/engine-builds-host.ts`); an unknown operation or field is refused.

- **Storage and engine.** Runs live in `<Orvlet data root>/engine-builds/v1`, outside every
  project and model folder. The engine binary is the one Main gives the Local Host's runtime
  environment (`ORVLET_VIDEO_HELPER_PATH`, the bundled `orvlet-engine`); without it the facade
  answers `unavailable` and nothing starts.
- **Operations (window).** `listRuns`, `getRun`, `createRun` (the user names a local MLX
  checkpoint folder; the window sends the default frozen workloads, criteria and budgets shown
  before creation), `proposeCandidate` (author `user`; the window shows proposals but has no proposal form yet), `evaluate` (starts one background attempt
  and returns; one at a time per Host), `cancelEvaluation`, `seal`, `select` (always `by: "user"`),
  `serve`, `chat` (one non-streamed chat completion through the served package, temperature 0),
  `stopServing`, `stop` and `resume`. `getRun` reports the running evaluation and the serving
  state (base URL and model id; the bearer token never leaves the Host).
- **Agent tool.** The agent's `EngineBuild` tool (`apps/orvlet-cli/packages/core/src/tool/handlers/engine-build.ts`)
  reaches the same facade through the stdio request `interaction/engineBuild`, answered by the
  workspace agent service for its own workspace only. It can read a run (`status`), propose a
  candidate (`propose_candidate`; the author is always `agent:<agent name>`) and evaluate one
  (`evaluate`; it waits for the attempt to settle, and cancelling the tool call cancels the
  attempt). It cannot create, select, serve, stop or resume a run: those stay user actions in the
  window. Proposing and evaluating ask for approval like other side-effecting tools. The tool is
  offered in Full and Compact sessions (local endpoints default to Compact; `EngineBuild` is in
  `COMPACT_PROFILE_TOOL_NAMES`), not in Minimal, and only where the Host serves engine builds.
- **Model provider.** While a run is served, the window offers **Use as model provider** (host op
  `useAsProvider`, a user action). The Host creates an ordinary personal OpenAI-compatible provider
  named `Engine build <first 12 characters of the run id>` whose base URL is the served loopback
  endpoint, whose stored credential is the served engine's bearer token and whose model is the served
  model id; tasks then pick it from the composer's model menu like any provider. Each later **Serve**
  of the same run updates that provider's endpoint, token and model (each serve starts a new engine
  process); serving alone never creates a provider. The run view names the provider (`provider`); it
  never carries the token. While the run is not served, the provider's requests fail like any
  unreachable local endpoint. Streaming and Stop go through the provider's normal OpenAI-compatible
  path.
- **Restart.** State is the persisted run records: after an app restart the window lists the same
  runs, candidates, attempts, seals and selection. A running evaluation or a serving engine does not
  survive the Host process; the attempt that was running is left `reserved` and is shown as
  interrupted.
- **Structured output and engine switching through the provider (2026-10-24).** The provider's model
  is registered with its context window only; it does not declare JSON-schema output. A request with a
  response JSON schema through that provider is therefore refused by the model adapter ("Model does not
  support structured output") before any request reaches the served engine; the schema is never
  silently dropped. Switching engines is a user action: stop serving, select another sealed eligible
  candidate and serve it. The same provider then names the new engine's endpoint, token and model,
  requests through it are answered by the new candidate, and the previous engine's endpoint no longer
  answers (its process group has ended). Both are tested through the provider's model adapter against
  the real served engine (`tests/engine-build-provider-serving-row1627.test.ts`).

## Specialized kernel candidates (2026-10-24)

A candidate may specialize the engine's arithmetic with an Orvlet technique whose source is generated
for the frozen checkpoint: the fused one-token decode of row 1582
(`specs/orvlet-engine-megakernel-decode-row-1582.md`). The profile knob `fusedDecode` is an object with
the threadgroup tuning (`headSimdgroups`, `projectionSimdgroups`, `projectionRows`, `ffnSimdgroups`,
`ffnRows`; `{}` is the default tuning). The engine generates the Metal Shading Language of four kernels
from the loaded checkpoint's geometry and that tuning, so two tunings are two different kernel sources
for the same model. The agent chooses the tuning (its rationale and rejected alternatives are part of
the candidate); it does not write Metal by hand. Reviewed external kernels and agent-written source
patches are not supported: no kernel source enters a candidate other than what the pinned engine
generates.

- **Load.** The candidate's profile is sent with the load; an explicit `fusedDecode` that the engine
  cannot install fails the load (the attempt settles `failed` with the engine's reason), never an
  unfused run under a kernel candidate's name.
- **Source freeze.** After the load the runtime reads the generated sources (`fusedDecodeSources`) and
  records each kernel's name, SHA-256 and size in the measurement, with the full source text kept in
  the attempt's evaluation record. The candidate digest already binds the profile, the engine binary
  hash and the checkpoint digest, which determine the source; the recorded digests make that binding
  checkable.
- **Gates.** A `fusedDecode` candidate passes correctness only when the engine reported its kernels
  and the fused path served decode steps (`fusedForwards > 0`) during the measured requests. The
  quality gate is unchanged: fused decode can change greedy text at near ties (row 1582), so under
  `exact` criteria such a candidate fails quality and stays visible but not eligible; under `drift`
  it is judged against the budget.
- **Seal.** The package holds `kernels/<name>.metal` for every generated kernel; each file's SHA-256
  is in `seal.json` like every other file.
- **Serve.** Serving a kernel candidate loads it and reads the sources again; when any kernel's name
  or SHA-256 differs from the sealed package, the engine process group is ended, the device lock is
  released and serving is refused.


## Current qualification

Run on this Mac (receipt `docs/parity-workstreams/receipts/1627-engine-build-20261020/`): a real
run on Qwen3-0.6B with the real Orvlet Engine. It had a baseline and agent-authored candidates, a
cancelled attempt, an engine-refused (failed) attempt, a stop, an owner restart and a resume, seals,
refused selections of an unsealed and an ineligible candidate, the selected candidate served, a real
chat through `/v1/chat/completions`, and the device lock released after stop.
`tests/engine-builds-row1627.test.ts` covers the owner's invariants.

Not done, so this row is not Have:

- (Done 2026-10-20, receipt `docs/parity-workstreams/receipts/1627-engine-build-app-20261020/`.) The Local
  Host service, the Engine builds window and the in-app EngineBuild tool exist; a real-app run created a run,
  evaluated the baseline, had the agent propose and evaluate a candidate through the tool with approvals,
  sealed, selected, served and chatted from the window, and listed the same run after an Electron restart.
- (Done 2026-10-25.) Kernel candidates: receipt `docs/parity-workstreams/receipts/1627-kernel-candidates-20261025/`,
  a real run on Qwen3-0.6B-4bit with a baseline and two `fusedDecode` tunings authored by the agent; the default tuning failed
  the drift and speed gates and stays visible, the second tuning was eligible (1.30 x baseline decode), sealed with its four
  generated kernel sources, selected, served after the digest check, and answered a chat. Swift: `EngineFusedDecodeLoadRow1627Tests`.
- (Done 2026-10-25.) Structured-output refusal and engine switching through the provider: receipt
  `docs/parity-workstreams/receipts/1627-provider-serving-20261025/`.
- Not supported by design: reviewed external kernels and agent-written Metal source.
