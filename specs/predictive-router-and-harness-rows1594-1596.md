# Predictive router, capability registry and harness optimizer (rows 1594–1596)

Status: pure decision layer, 2026-10-19; live first-turn wiring added below
(row 1595). This specification implements steps 1–6 of the adaptive router in
`specs/frontier-model-support-and-routing-research.md` and the Harness²
adaptation rules in the same document. The decision functions only compute:
nothing in them calls a provider, reads credentials, or claims a benchmark
result. The task runtime keeps owning every request
(`specs/shadow-adaptive-routing-row1545.md`); the live wiring clause at the
end of this document is the only place a decision may change which model a
task runs on, and only behind the explicit user setting defined there.

## Ownership

- `packages/shared/src/predictive-routing.ts` (pure: no I/O, clock or
  randomness) owns request classification, the capability-registry entry
  shape and its admission rule, and predictive ranking.
  `packages/shared/src/predictive-receipt.ts` owns the per-decision
  receipt shape, `packages/shared/src/predictive-consensus.ts` the
  consensus rule, `packages/shared/src/frontier-snapshot.ts` the
  snapshot qualification gate, and
  `packages/shared/src/qualification-receipt.ts` the local qualification
  receipt schema and gate (runner section below).
- `packages/shared/src/harness-optimizer.ts` (pure) owns Practice/Exam split
  validation, the Parent Population Cache and the promotion gate. Evaluation
  and mutation are injected functions; the module never writes files, changes
  permissions or promotes anything by itself.
- `rankAdaptiveRoute` (`packages/shared/src/adaptive-routing.ts`) accepts an
  optional predictive bonus per model. Absent, row-1545 behavior is
  unchanged. The task runtime remains the only component that may apply a
  ranking, and only under its existing shadow/route/full arms.

## Capability registry (row 1594 gate)

A registry entry exists only for an exact qualified revision: provider and
model ids, the exact revision, an https primary source (provider docs or
model card), the qualification date, context window, modalities, tool
support, local/cloud location, the user's own price when set, measured
latency (time to first token and output tokens per second) when measured,
and per-task-class quality scores measured on Orvlet's own eval sets when
measured. Unmeasured fields stay absent; absence is never read as zero
quality or zero cost. A snapshot candidate
(`docs/model-coverage/trending-2026-10-19/snapshot.json`) without a matching
registry entry is reported unverified and is never described as supported.

## Local qualification runner (row 1594)

The runner is the only component that may turn a locally present checkpoint
into a registry entry. It is an offline developer tool, never part of a live
task: it downloads nothing, calls no provider, and writes nothing except its
receipt file.

- **Ownership.** `packages/shared/src/qualification-receipt.ts` (pure) owns
  the receipt schema, the canonical JSON form used for hashing, and the
  qualification gate that derives registry entries from probe results.
  `scripts/qualify-local-models-row1594.ts` owns discovery, hashing and
  subprocess execution; `scripts/qualify-local-models-probe-row1594.py` owns
  the in-process MLX probes. The script layer may only record what the probe
  measured; all pass/fail judgement is the pure gate's.
- **Candidates.** A candidate is a checkpoint directory already present under
  the models root (default `~/.orvlet/models`) holding `config.json`,
  `tokenizer.json` and at least one `*.safetensors` weight file, whose total
  weight bytes are within the runner's stated bound (default 8 GiB) and whose
  config names a causal-LM architecture for the mlx-lm probe lane (an
  architecture ending in `ForCausalLM`, or `gemma4` conditional generation);
  speech, vision-only, embedding, diffusion and GGUF checkpoints are other
  lanes this runner does not probe. Every other directory under the root is
  still listed in the receipt as `not-run` with the reason it was not probed
  (wrong lane, over the size bound, missing files); nothing is silently
  dropped and nothing absent is described.
- **Exact revision.** The revision of a probed candidate is
  `sha256:<hex>` over its sorted weight files (file name plus per-file
  SHA-256). It is content-addressed from the bytes on disk, so it needs no
  network lookup and any byte change makes a new revision. The primary
  source is the model-card URL recorded in the checkpoint's own local
  `README.md` when present, else `https://huggingface.co/<org>/<name>`
  derived from the directory name `<org>--<name>`; the URL is an identifier
  only and is never fetched by the runner.
- **Probes (bounded, greedy, one process per candidate, timed out).**
  `load` times `mlx_lm.load`; `stream` runs one fixed counting prompt
  through the chat template with a 64-token cap and records time to first
  token, output tokens per second (generated tokens over post-first-token
  time), token counts, finish reason and a SHA-256 of the output text (the
  text itself is never stored); `cancel` starts a 256-token stream, breaks
  after 3 responses and passes only if iteration stops promptly with fewer
  than the cap produced; `memory` records MLX peak memory after load and
  generation. `tools` and `quality` were `not-run` in the first runner
  version; the bounded tool and quality probes are defined in "Qualification
  lanes, tool and quality probes" below, and a receipt claims tool support or
  a quality score only from those probes. The counting prompt is a speed/stream
  probe only; its output correctness is never scored.
- **Gate.** A candidate is `qualified` only when `load`, `stream` and
  `cancel` all pass, the stream produced at least 8 tokens with positive
  measured TTFT and output speed, a positive context window was read from
  the checkpoint config, and the content revision was computed. Any probe
  error, timeout or missing measurement is `not-qualified` (probed) or
  `not-run` (never probed), always with reasons. Zero qualified candidates
  is a valid receipt.
- **Registry entries.** One entry per qualified candidate, built only by the
  pure gate: provider/model from the repository id, the content revision,
  the primary source, the run date, `location: "local"`, the config context
  window, modalities `["text"]`, `supportsTools` true only when the bounded
  tool probe passed (below), the measured TTFT / output speed, per-class
  `quality` only from the bounded quality probe (below), and the derived
  `catalogBindings` (Catalog binding, below). No price is set. The receipt embeds the derived entries, and tests re-derive them
  from the probe results so an edited receipt cannot smuggle an entry in.
- **Receipt.** One JSON file per run under
  `docs/parity-workstreams/receipts/`, carrying the runner bounds, the
  environment (platform, chip, RAM, Python and mlx-lm versions when
  available), every candidate with its probes and reasons, the derived
  registry entries, a summary count, and `contentHash`: `sha256:<hex>` over
  the canonical JSON of the receipt without the hash field. Receipts carry
  ids, numbers and hashes only — no generated text, no prompt beyond naming
  the fixed probe kind. The repo copy is review evidence and test input
  only: the product never reads repository docs. The runner therefore also
  writes the identical bytes to the runtime qualification directory
  (runtime receipt loading, below), unless `--no-runtime-copy` is given.

## Predictive routing (row 1595)

1. Classify locally and deterministically: task class (`coding`,
   `reasoning`, `writing`, `vision`, `tools`, `long-context`, `general`),
   complexity (`low`/`medium`/`high`/`extreme`), required modalities and
   tools, estimated context tokens, privacy boundary and latency/cost
   budgets. The classifier reads prompt signals only (intent terms, code
   fences, attachment counts the caller supplies); it sends nothing anywhere.
2. Hard constraints mask before any score: local-only work masks cloud
   entries; a missing modality, tool support or context window masks; an
   entry over the stated cost or latency budget masks (an unpriced or
   unmeasured entry is not assumed to fit a stated budget); unavailable
   entries mask. A masked entry can never win.
3. Score the rest from measured task-class quality, measured latency,
   priced cost for the estimated token counts, and verified outcome
   reliability, weighted by strategy (`cost_saving`, `balanced`,
   `max_intelligence`; `manual` returns the user's model unchanged).
   Unmeasured quality contributes a neutral term and is named in the
   reasons; it is never invented.
4. Shadow first: the decision reports the would-have-chosen model and
   `applied: false` unless the caller passes an arm beyond shadow together
   with a confirmed promotion, mirroring row 1545. A manual choice always
   wins. When nothing is valid the decision falls back to the caller's
   static model and says why.
5. Consensus (optional, for high-stakes or low-confidence work): several
   qualified models answer through an injected generator; the winner is
   chosen by exact-agreement majority, with an injected evaluator breaking
   ties. The result keeps every candidate's text and model, names the rule
   and the evaluator, and never presents a synthesized answer as one
   model's verbatim output.
6. Every decision produces a receipt: features used, candidates considered
   with masks and scores, winner, estimates, and (when the caller supplies
   them) actual latency, cost and outcome. Receipts carry ids and numbers
   only — no prompt or answer text.

## Harness optimizer (row 1596)

- Practice and Exam task sets must be disjoint by task id; an overlapping
  split is refused. Exam results are never inputs to candidate generation.
- Trace ingestion and candidate diff (pure, in the same module):
  `harnessRunTraceSchema` / `HarnessRunTrace` is the minimal recorded-run
  record (trace id, task id, `practice`/`exam` split, `pass`/`fail`/`error`
  outcome, optional failure kind). Trace detail text is not carried: review
  evidence is ids and failure kinds only, mirroring the receipt rule.
  `buildHarnessCandidateFromTraces({ traces, currentText, sets? })` groups
  failing Practice traces by normalized failure kind, in deterministic
  order (failure kind, then trace id; input order never matters, duplicate
  trace ids collapse to one record), and returns a candidate edit list:
  one hunk per failure-kind group adding one guidance line at the end of
  the artifact text, skipped when that exact line is already present. The
  result also carries the candidate text, one unified `diff` covering all
  hunks in order (empty string and unchanged text when there is nothing to
  propose, e.g. no traces or only passing traces), and a review payload
  tying every hunk to the trace ids and task ids that motivated it. Exam
  traces are filtered out before grouping and are never cited — only their
  count is reported as excluded; when `sets` is supplied a trace whose task
  id is in the Exam set is excluded even if its split label says Practice,
  and an unusable split is refused. Proposing a candidate writes nothing
  and promotes nothing: the returned `diff` is only an input to
  `HarnessCandidate.diff`, and the promotion gate below still decides.
- One evolution round evaluates candidates on Practice only and keeps the
  best K in the Parent Population Cache (deterministic order: score, then
  candidate id). The cache is the only source of parents for the next round.
- Bounded evolution loop (pure, `packages/shared/src/harness-evolution.ts`,
  built on the gates above): `runHarnessEvolutionLoop`
  runs at most `HARNESS_EVOLUTION_MAX_ROUNDS` (8) rounds with a population of
  at most `HARNESS_EVOLUTION_MAX_POPULATION` (32) candidates per round;
  larger requests clamp, so the loop always terminates. It also stops early
  when a round yields no new candidate (`stoppedReason:
  "no-new-candidates"`). Candidate generation is mutation only:
  `mutateHarnessCandidate` derives small deterministic variations of a parent
  from the trace-cited hunks above — a seeded subset of hunks is applied
  (lines already present are skipped) and each numeric candidate parameter
  is nudged by a seeded delta. All randomness flows from the caller's seed
  through a seeded PRNG; there is no unseeded randomness, clock or I/O, so
  the same seed, parents, hunks and evaluator always produce the identical
  population and lineage. Every candidate ever generated is recorded in the
  emitted lineage (candidate id, parent id, round, seed, applied hunk ids,
  parameter deltas, Practice score when evaluated).
- Validation split: `splitHarnessPracticeValidation` carves a deterministic
  (seeded) validation subset out of Practice only. Train (generation-visible
  Practice) and validation partition Practice and are disjoint; Exam is
  never an input to the split, to mutation, or to the loop's evaluator port,
  whose split argument can only be `"practice"` or `"validation"`. The loop
  evaluates the best candidate and the incumbent on validation after the
  final round; validation results inform the report only and never feed
  back into generation.
- The loop never auto-promotes: after evolution it may call the existing
  promotion gate only with caller-supplied Exam evaluations (through a
  separate Exam evaluator port invoked once evolution is complete), the
  caller's budgets and the caller's explicit `reviewed` flag, which the
  loop never sets itself. The result carries the best candidate, the full
  lineage, per-round populations and the gate verdict when computed;
  `promoted` is true only when the gate returns `promote`.
- Rollback execution (through an injected store port; this module writes no
  files): `applyPromotedHarnessCandidate` refuses unless the verdict is
  `promote`; on apply it records the store's prior text in a receipt and
  writes the candidate text. `rollbackHarnessCandidate` writes the recorded
  prior text back and verifies the store reads back byte-identically
  (exact string equality), throwing otherwise. Receipts carry FNV-1a hashes
  of the prior and applied texts as evidence.
- Promotion requires all of: a held-out Exam evaluation of the candidate
  and the incumbent, Exam success not worse than the incumbent beyond the
  stated epsilon, no stated latency/cost budget exceeded, a non-empty diff,
  and an explicit review approval. Anything else is `reject` or
  `needs-exam` — never a silent promotion. Only versioned harness/skill
  artifact text is carried; base-model weights, production code,
  permissions and provider configuration are out of scope for the types.

## Live evolution consumer (row 1596): real task outcomes, diff review, persistence

- **The consumer.** `packages/shared/src/harness-evolution-consumer.ts` (pure)
  is the one live consumer of the bounded loop: a versioned task suite
  (`HarnessTaskCase`: task id, prompt, deterministic verifier, failure kind),
  an outcome evaluator built over an injected generator port, a per-round diff
  review model, a validation-regression rejection rule, and the evolution
  receipt schema. `scripts/run-harness-evolution-row1596.ts` is its only live
  driver: an offline developer tool that probes a local Ollama-compatible
  endpoint (`/api/tags`, `/api/generate`), refuses to run when no endpoint or
  model answers (it never substitutes synthetic outcomes), and otherwise runs
  multi-round evolution whose every outcome is a real local-model answer
  graded by the deterministic verifiers. The harness artifact under evolution
  is the system-prompt text plus numeric generation parameters; candidate text
  is the request system prompt and candidate parameters are the request
  options, so a mutation is exactly what the model sees.
- **Outcome provenance.** Every receipt names its `outcomeSource`:
  `live-local-model` (a real endpoint answered during this run),
  `recorded-trace` (replayed recorded outcomes), or `synthetic` (a scripted
  generator, used by unit tests only). A synthetic or recorded run is never
  described as live. Receipts carry model and endpoint identifiers, task ids,
  pass/fail, failure kinds, latencies and SHA-256 hashes of model outputs —
  never output or prompt text beyond the versioned suite prompts the receipt
  names by id.
- **Invariants kept from the loop.** Practice traces from the incumbent's real
  outcomes seed the hunks; the validation split is carved from Practice only
  and never influences mutation (the consumer proves this by construction:
  mutation inputs are the hunks and the seed, validation is evaluated after
  the final round); Exam reaches only the separate Exam port after evolution;
  nothing auto-promotes — the consumer passes the caller's `reviewed` flag
  through to the existing gate untouched and defaults it to false.
- **Validation-regression rejection.** After the loop, the best candidate is
  rejected as the consumer winner when its validation success is worse than
  the incumbent's beyond the stated epsilon (default none), even when it won
  on Practice. A rejected winner is never offered to the promotion gate; the
  receipt records the rejection and both validation scores.
- **Diff review (data, no new UI).** `buildHarnessDiffReviews` emits one
  reviewable record per generated candidate, grouped by round: candidate and
  parent ids, the unified diff, added lines, parameter changes, the trace ids
  behind each applied hunk, Practice score, and the candidate's disposition
  (`parent`, `dropped`, `best`, `rejected-validation-regression`). This typed
  model is the review surface; no settings or review UI is added by this row.
- **Persistence (existing receipt owner pattern).**
  `packages/shared/src/harness-evolution-store-node.ts` persists round history
  the same way qualification receipts are persisted: one content-hashed JSON
  receipt per run under `{ORVLET_DATA_BASE_DIR or home}/.orvlet/harness-evolution/`,
  loaded fail-closed (schema, content hash, and size bound are all verified;
  a tampered or malformed file contributes nothing and never throws into a
  caller that only lists history). The same module provides the file-backed
  `HarnessArtifactStore` the existing apply/rollback execution writes through,
  so an applied candidate and its rollback receipt live beside the run
  receipt; rollback restores the recorded prior text byte-identically.

- **Harness delivery.** A local model whose template is a bare prompt (for
  example a GGUF imported with `TEMPLATE {{ .Prompt }}`) silently drops a
  system prompt, which would make every text mutation invisible. The driver
  therefore sends the harness text ahead of the task prompt by default
  (`prompt-prefix`); `--delivery system` keeps the system-prompt form. The
  receipt records `harnessDelivery`; receipts without it used the system
  prompt.
- **Suites.** `--suite v1` (default) is the original 8 Practice / 4 Exam
  set. `--suite v2` (2026-10-20) is the harder split: 12 Practice and 8
  held-out Exam tasks with strict exact-format, JSON-only and required-word
  answers, written before any v2 run and never edited after one, so one
  answer is 0.125 of the Exam score. A v2 run id ends in `-suitev2`; the
  receipt's `sets` name every task id. A suite is never tuned to a model's
  answers.

## Diff review and promotion after the run (row 1596)

- **Separate step.** Review happens after a run, never inside it. The run
  receipt records the incumbent and winner artifacts (`incumbentArtifact`,
  `winnerArtifact`: harness text and numeric params — harness text, never
  model output) and, when the Exam gate ran, both held-out Exam evaluations
  (`exam`). `scripts/review-harness-evolution-row1596.ts` shows the cumulative
  unified diff of the winner against the incumbent
  (`harnessCumulativeReviewDiff`, pure, `packages/shared/src/harness-review.ts`),
  its SHA-256, every per-round diff record and the validation/Exam evidence,
  and writes nothing.
- **Decision.** A reviewer records `approve` or `reject` with the SHA-256 of
  the diff they were shown and their own name/role. The decision
  (`harnessReviewDecisionSchema`) is content-hashed and bound to the run's
  content hash and the winner's id. `harnessReviewVerdict` refuses — never
  promotes — when the decision names another run, another candidate or another
  diff, when the winner was rejected on validation, or when the artifacts are
  missing; otherwise it runs the existing promotion gate with the recorded
  Exam evaluations and `reviewed` equal to `decision === "approve"`. Only a
  `promote` verdict writes the candidate through the file-backed artifact
  store, with an apply receipt naming the decision; rollback restores the
  recorded prior text byte-identically. Tooling never fills in a reviewer or
  a decision.
- **Surface.** The review surface is `orvlet harness` (below) plus the typed
  records; no desktop review panel exists yet.

## Product surface (row 1596): `orvlet harness` and the active harness

- **One implementation.** `packages/shared/src/harness-evolution-product-node.ts`
  (Node only; suites in `harness-evolution-suites.ts`) owns the versioned
  suites, the live run against a named local
  Ollama-compatible endpoint, the review view, the decision/promotion step and
  rollback. The shipped `orvlet harness` light command
  (`apps/orvlet-cli/packages/cli/src/harness-command.ts`) and the row 1596
  developer scripts both call it; the scripts keep their flags.
- **Commands.** `list` (verified run receipts), `evolve --endpoint <url>`
  (refuses without an endpoint or when it does not answer; no synthetic
  fallback), `review <run.json>` (cumulative diff and its SHA-256; writes
  nothing), `decide <run.json> --decision approve|reject --diff-sha256 <hex>
  --reviewer "<who>"`, `active`, `rollback <apply.json>`. The folder is
  `{ORVLET_DATA_BASE_DIR or home}/.orvlet/harness-evolution` unless `--dir` is
  given. The tool never fills in a decision or reviewer.
- **Active harness pointer.** A `promote` verdict writes the candidate to
  `harness-artifact.md` in that folder (unless an artifact path is given), an
  apply receipt, and `active-harness.json`: run id, candidate id, artifact
  path, apply receipt path, decision content hash and the SHA-256 of the exact
  promoted text. The pointer is written atomically after the artifact.
- **Runtime consumption.** The agent runtime's context source adapter
  (`NodeContextSourceAdapter`, used by the CLI and by the desktop Local Host's
  agent processes) reads the pointer with `loadActiveHarness` when a task's
  context is first built (and on `/reload`). It is used only when the pointer
  is valid and the artifact file is at most 32 KiB and still hashes to the
  promoted text; anything else means no promoted harness (fail-closed, never
  throws). The core context builder adds it as a meta-user section
  "Promoted harness (<candidate>, run <id>)" after the workspace instructions,
  sanitized like workspace instructions, in every prompt profile. Safe mode
  drops it with the other custom instructions. Only the harness text is
  consumed; the candidate's numeric generation parameters stay evaluation
  settings of the evolution run and are not applied to agent requests.
- **Rollback.** `rollback` restores the recorded prior text byte-identically
  and removes the pointer when it names that apply receipt, so new tasks stop
  using the candidate (a hand-edited artifact also stops matching the hash).


## Live wiring (row 1595): first-turn routing behind an explicit user setting

- **The setting.** `PredictiveRoutingSetting`
  (`packages/shared/src/predictive-routing.ts`, strict):
  `{ enabled: boolean, strategy?: "cost_saving" | "balanced" |
"max_intelligence" | "manual", localOnly?: boolean, registry?:
CapabilityRegistryEntry[] (at most 64) }`. It is a field of the user's
  Personal provider-config document — the same document that holds the
  default model and the role defaults — so each Host keeps its own value and
  a remote workspace is routed, if at all, by its own Host's setting. Absent,
  or `enabled: false`, is **off**: no classification, no receipt, and the
  model selection is exactly today's. `enabled: true` is the explicit
  promotion the pure layer requires (`arm: "route"` with a confirmed
  promotion); there is no other way for a live decision to apply, and
  routing never happens silently.
- **The owner and the one decision point.** The session runtime that owns
  the task (the same owner as `specs/model-routing-and-review-loops.md`)
  consults the decision layer once: at admission of a **new task's first
  user turn**, inside the existing turn-admission path, after
  `CommandInbox` admission and task-routing admission and before the first
  model request. No command, queue or lease is added or reordered; the Host
  only forwards commands as today, and owner/lease routing is untouched.
  Follow-up, retry, edit-and-resend and continue turns never re-route: the
  decision runs only while the task has completed no user turn and has no
  stored predictive receipt. Execution-scoped turns and subagent or
  workflow child sessions are never routed, exactly as for task routing.
- **Candidates and registry.** Candidates are the models of the user's
  configured, enabled providers in the runtime's live model catalog — the
  router can choose nothing else. The capability registry is the setting's
  `registry` (qualified revisions only, the row-1594 gate above). An empty
  or unqualified registry masks every candidate `not-qualified`, and the
  task keeps today's model; the receipt says so.
- **Manual always wins.** When the first turn's submission explicitly
  picks a model different from the task's admitted session selection, when
  the turn is a lead turn of the task's stored routing, or when the
  strategy is `manual`, the task's model is kept unchanged. The receipt
  records the manual choice; the router never overrides it.
- **Applying and announcing.** A valid winner different from the task's
  model becomes the first turn's model through the existing routed-model
  machinery (`buildRoutedModel` / `switchLoopModel`, rule `predictive`),
  so the switch is announced with the usual `model_routed` marker. The
  task's selected model does not change: later turns return to the normal
  selection and task-routing rules. A winner that cannot be built leaves
  the turn on the task's model with the usual skipped notice; routing
  never fails a turn.
- **The receipt.** Whenever the setting is on and the first turn is
  consulted (routed, manual or fallback), the runtime persists the
  decision receipt (`predictiveReceipt`: ids and numbers only, never
  prompt or answer text) as the session entry `runtime/predictive_routing`
  **before** the first request, so a crash or retry can never consult the
  router twice for one task. With the setting off, no entry is written.
- **Resolution rule.** The shared resolver `resolvePredictiveFirstTurn`
  (`packages/shared/src/predictive-receipt.ts`) is the single pure
  implementation of the off / manual / fallback / route outcomes above;
  the runtime supplies the prompt (classified locally, never stored),
  attachment counts, catalog candidates, the task's model and the manual
  flag, and applies the result.

## Runtime receipt loading (row 1595): qualification receipts into the live registry

- **Location.** Runtime receipts live in Orvlet's data root at
  `{ORVLET_DATA_BASE_DIR or home}/.orvlet/qualification/`
  (`defaultQualificationReceiptsDir`), one
  `predictive-qualification-row1594-<date>.json` per runner run, byte-identical
  to the repo-doc copy of the same run. The runner writes both copies;
  `--runtime-dir` relocates and `--no-runtime-copy` skips the runtime copy.
  The product reads only the runtime directory, never repository docs.
- **When.** Receipts load where each Host already reads the
  `predictiveRouting` setting for a new app (the protocol and ACP
  entrypoints, next to `readPredictiveRouting`), via
  `withRuntimeQualificationRegistry`
  (`packages/shared/src/qualification-receipt-node.ts`). With the setting
  absent or `enabled: false` nothing is read from disk and model selection
  is exactly today's. Loading is not a command and adds no queue or lease:
  `CommandInbox` admission ordering, owner/lease routing and the
  manual-pick-always-wins rule are untouched — the loaded entries only fill
  the setting's registry before the existing first-turn decision runs.
- **Validation (fail-closed, per file then per candidate).** A receipt file
  contributes entries only when it parses against
  `qualificationReceiptSchema`, its `contentHash` re-computes over the
  canonical JSON, and its embedded entries are exactly what the pure gate
  re-derives from its candidates (`qualificationReceiptEntriesMatch`) — an
  edited receipt, even one with a recomputed hash, contributes nothing.
  Each qualified candidate then still must match the checkpoint on disk:
  under the receipt's recorded models root and the candidate's directory,
  the recorded weight files are exactly the `*.safetensors` present, each
  with its recorded size and SHA-256, and the content revision recomputes
  from those bytes (`qualificationRevisionInput`, the one form both the
  runner and the loader hash). A moved, edited or partial checkpoint is
  stale: that candidate does not qualify. An absent or unreadable
  directory is an empty registry; nothing here throws into startup. Files
  apply oldest run first, so a later run replaces an earlier run's entry
  for the same model, mirroring `buildCapabilityRegistry`.
- **Merge.** The setting's own inline `registry` wins per model (an
  explicit user entry is never replaced by a receipt); receipt entries fill
  models the setting does not name, capped at the setting's registry bound
  (`mergePredictiveRegistryEntries`). When no entry loads, the setting
  passes through unchanged, so an enabled setting with an empty inline
  registry and no fresh receipts falls back to the task's model exactly as
  before.

## Outcome-history prediction and policy surface (row 1595)

- **What history is.** `PredictiveOutcomeHistory` (pure, in
  `packages/shared/src/predictive-history.ts`, re-exported from
  `predictive-routing.ts`) is a bounded aggregate per
  exact qualified revision: model ref, revision, `ok`/`failed` counts,
  latency sample count and total milliseconds, and the last-recorded
  timestamp. At most `PREDICTIVE_OUTCOME_HISTORY_MAX_ENTRIES` (64) entries
  are kept; recording a 65th distinct revision evicts the entry with the
  oldest last-recorded timestamp (ties break by model key, then revision,
  so eviction is deterministic). History carries ids and numbers only —
  never prompt or answer text — and is never telemetry: it stays in the
  user's own config document (below) and is sent nowhere.
- **Owner and persistence.** History is router state, so it lives with the
  router's existing owner: a sibling field `predictiveOutcomeHistory` of
  `predictiveRouting` in the user's Personal provider-config document,
  through the same codec, repository update and file lock
  (`provider-config-file-codec.ts`, `personal-provider-config-repository.ts`,
  `NodeModelSelectionConfigRepository.readPredictiveOutcomeHistory` /
  `recordPredictiveOutcome`). No new file or store is added. Absent history
  is empty history. Each Host keeps its own document, so a remote workspace
  is predicted, if at all, from its own Host's history.
- **What is recorded.** Only the live first-turn decision records an
  outcome: after that turn finishes, the session runtime records one
  outcome for the model the stored receipt says actually ran — turn
  completion is `ok`, a turn that ends by throwing is `failed` — with the
  turn's wall-clock latency, keyed by that model's registry revision. A
  chosen model with no registry entry records nothing (history exists only
  for qualified revisions). Recording goes through an injected recorder
  port wired by the entrypoints to the Personal document; with the setting
  off, no receipt exists and nothing is recorded. Recording never fails a
  turn and adds no command, queue or lease: `CommandInbox` admission
  ordering, owner/lease routing and manual-pick-always-wins are untouched.
- **How prediction uses it (deterministic, bounded, explainable).**
  `predictRoute` accepts the history plus the policy below. For a candidate
  whose registry revision exactly matches a history entry, the reliability
  term is the Laplace-smoothed success rate mapped to [-1, 1], shrunk
  toward neutral by `samples / minHistorySamples` while samples are below
  that floor, and scaled by `historyWeight`. The observed mean latency
  replaces the qualification TTFT in the latency term once the sample floor
  is met; below it, the measured TTFT stands. A history entry recorded
  under a different revision never applies: a re-qualified checkpoint starts
  neutral, exactly as a stale-revision receipt never enters the registry.
  History only ever re-ranks candidates that already pass every hard
  constraint; it can never unmask a candidate, substitute a model outside
  the admitted candidates, or override a manual pick. Every history effect
  is named in the candidate's decision reasons (counts, mean latency,
  shrinkage, exploration), and the stored receipt now carries those reasons
  per candidate. With no history supplied, scoring is exactly as before
  (the legacy per-task `stats` input is unchanged).
- **Policy surface.** The setting gains three optional fields, all absent
  by default: `historyWeight` (0–2, default 1; 0 disables history's effect
  on ranking while recording continues), `minHistorySamples` (integer
  1–20, default 3; the shrinkage/latency floor above), and
  `explorationBound` (0–0.5, default 0). Exploration is a deterministic,
  bounded bonus — never randomness: an unmasked qualified candidate with
  fewer than `minHistorySamples` samples gains
  `explorationBound * (1 - samples / minHistorySamples)`, so under-sampled
  qualified models can earn history without ever beating a hard constraint
  or a manual pick. The tuning fields have no UI; the user-facing part of the
  setting has one (next section).
- **Settings control (row 1595, 2026-10-31).** Settings → Model providers → Default models shows a
  **Predictive router** group (`PredictiveRoutingSettings.tsx`): a switch *Route new tasks
  automatically* (`enabled`), a *Routing policy* select, and a switch *Privacy: models on this Mac
  only* (`localOnly`). The policy labels map to the existing strategies: Quality first =
  `max_intelligence`, Balanced = `balanced`, Lowest cost = `cost_saving`, Manual = `manual`. There
  is no separate speed strategy: measured latency already feeds Balanced, and a speed-only policy
  would be a new ranking rule, not a setting. The control reads and writes through
  `IModelSelectionService.getPredictiveRouting` / `setPredictiveRouting`
  (`providerFacadeServices.ts`), which validate the three fields at runtime and save through
  `NodeModelSelectionConfigRepository.savePredictiveRouting` into the Personal provider-config
  document, keeping any stored `registry` and tuning fields. Absent setting reads as off/Balanced/
  cloud allowed. Tests: `packages/ui/test/predictiveRoutingSettings.test.tsx` and
  `tests/fixtures/predictive-router-settings-real-app.row1595.mjs`.
  **Entry route (2026-11-02).** The default six-page Settings layout no longer lists Model
  providers in the sidebar. The control is reached from the composer model picker's **Manage
  models** action, which sets the `modelProvider` pending intent and opens Settings on that
  section. The app fixture uses exactly that route and passes 5/5 in a disposable home (receipt
  `docs/parity-workstreams/receipts/w102-20261030/1595/`).
- **Setting-off path.** Absent or `enabled: false` stays exactly today's
  behavior: no history is read, no outcome is recorded, no receipt is
  written, and model selection is unchanged.

## Receipt in the task timeline (row 1595, 2026-10-20)

- When a predictive decision routes the first turn, the `model_routed`
  event (rule `predictive`) carries an optional `explanation`: at most nine
  plain-English lines, each at most 300 characters, built only from the
  stored receipt — one header line (strategy, task class, complexity,
  local-only) and one line per candidate in ranked order (model, score,
  masked reason if any, and the receipt's own reasons, including every
  history effect). It holds ids, numbers and reason strings only — never
  prompt or answer text — and adds no request, command or store.
- The projection copies it to the `modelRouted` timeline marker's optional
  `explanation`, and the task timeline shows the marker "Predictive route:
  <model>" with a "Why" disclosure listing those lines. Other rules and
  markers without an explanation render exactly as before.
- The receipt itself stays the source of truth (`runtime/predictive_routing`
  session entry); the explanation is a display copy written once with the
  decision and never edited.

## Qualification lanes, tool and quality probes (rows 1594/1595, 2026-10-20)

- **Files.** `scripts/qualify-local-models-row1594.ts` (entry and receipt),
  `scripts/qualify-local-models-mlx-lane-row1594.ts` and
  `scripts/qualify-local-models-lib-row1594.ts` with
  `scripts/qualify-local-models-ollama-store-row1594.ts` (probe helpers and the Ollama
  lane); probe result schemas live in
  `packages/shared/src/qualification-probe-schemas.ts`.
- **Lanes.** A candidate records the `lane` that probed it: `mlx-lm` (a
  checkpoint directory under the models root, as above) or `ollama` (a model
  already pulled into the user's local Ollama store, probed through an Ollama
  endpoint the operator names with `--ollama-endpoint`; the runner never
  pulls). Receipts from before lanes existed have no `lane` and keep exactly
  their recorded meaning (mlx-lm, no tool or quality claim).
- **Ollama exact revision.** The revision of an Ollama candidate is
  `sha256:<hex>` of its stored manifest file bytes, which content-address every
  layer. The digest the endpoint reports in `/api/tags` is recorded beside it
  as `reportedDigest`: the two agree for locally created models and can differ
  for registry pulls, whose stored manifest is a re-serialization. When the
  tag resolves to a manifest list (newer stores keep one entry per runner and
  format), the measured image is the list entry whose digest the endpoint
  reports; its manifest is the content-addressed blob of that digest, and that
  blob is the recorded `manifestPath`. The receipt
  records the manifest path relative to the Ollama models directory, the
  total bytes and count of its weight layers (one `image.model` GGUF layer, or
  the per-tensor `image.tensor` layers newer stores use) and, for a single GGUF
  layer, that layer's digest. At runtime the candidate is fresh only when the
  manifest still hashes to the revision and every weight layer it lists exists
  as a blob with its listed size, totalling the recorded bytes (a blob's file
  name is its own digest). Context
  window and parameter details come from Ollama's `/api/show`; the primary
  source is `https://ollama.com/library/<name>` for library models, or the
  parent model card the manifest names when present.
- **Upstream revision.** For an mlx-lm candidate downloaded with
  `hf download --local-dir`, the runner also records the upstream Hugging
  Face repository and 40-hex commit from the checkpoint's own
  `.cache/huggingface/download/*.metadata` files, only when every weight
  file's metadata names the same commit. This is what lets a dated snapshot
  candidate (which names an upstream commit) be matched to a local receipt.
  The content revision stays the authority for freshness.
- **Freshness fast path.** Each recorded weight file also carries its
  `mtimeMs`. The runtime loader trusts a recorded SHA-256 without re-reading
  the file only when the file's size and modification time both still equal
  the recorded values; any difference forces a full re-hash. This keeps
  startup bounded for multi-gigabyte checkpoints. Entries without `mtimeMs`
  are always fully re-hashed, exactly as before.
- **Tool probe (bounded).** One fixed request offers exactly one function
  (`get_weather(city: string)`) and asks for the weather in Paris. Ollama
  lane: through `/api/chat` with `tools`; the probe passes only when the
  response carries a structured `tool_calls` entry naming `get_weather` with
  `city` equal to `Paris` (case-insensitive). mlx-lm lane: the request goes
  through the checkpoint's own chat template with `tools`; the probe passes
  only when the greedy output contains a JSON object with that name and
  argument, or a pythonic `get_weather(city="Paris")` call; the receipt
  records which format was seen. A template that cannot render tools, a
  malformed call, a wrong name or argument, or no call is `fail` with the
  reason. `supportsTools` in a derived entry is `true` only when this probe
  passed; otherwise `false`.
- **Quality probe (bounded, versioned).** Suite
  `orvlet-quality-probe-v2` (`packages/shared/src/qualification-quality-suite.ts`,
  pure) holds a fixed list of 22 short prompts per task class (`coding`,
  `reasoning`, `writing`, `general`; 6/6/5/5) with deterministic verifiers: a
  normalized exact answer (trimmed, surrounding quotes/backticks and one
  trailing period removed, case-folded) or required/forbidden word rules.
  Every prompt runs greedy with a bounded output cap. The receipt records,
  per class, `passed` and `total` and one SHA-256 per output — never the
  output text. A derived entry's `quality[class]` is `passed / total` for
  each class whose cases all ran; a class with any case not run is absent.
  Receipts written under the earlier 14-prompt `orvlet-quality-probe-v1`
  still parse and are never rescored as v2.
  The `tools` class score is the tool probe (1 when passed, 0 when failed).
  Scores measure only this suite; they are never described as a general
  benchmark. A candidate qualifies or not exactly as before: tool and quality
  results never block and never qualify a candidate.
- **Quality mode (row 2367).** The runner takes `--quality-mode as_quantized`
  (default) or `--quality-mode preserve --quality-reference <receipt.json>`
  (plus `--quality-reference-candidate <id>` when the reference receipt has
  more than one passing candidate). Every passing quality probe then records
  `mode`; preserve also records `referenceCandidateId` and the overall
  `retained` fraction (checkpoint fraction / reference fraction, capped at 1),
  and refuses a reference with another suite. as_quantized refuses a
  reference so a number is never silently compared. The receipt's
  `runner.qualityMode` names the run's mode.
- **Runtime receipt file name.** A run may carry `--label <slug>` so several
  runs on one day (for example one per lane) do not overwrite each other:
  `predictive-qualification-row1594-<date>-<label>.json`. The loader reads
  every receipt file in the directory as before.

## Catalog binding (row 1595)

- **The gap it closes.** A receipt names a model by its artifact (`org/name`
  for a checkpoint, `ollama/<name:tag>` for Ollama), while the live candidates
  are the user's catalog refs — for example provider `orvlet-engine` with model
  id `orvlet/<folder>`, or provider `ollama` with model id `<name:tag>`. Without
  binding, a loaded receipt entry never matches a live candidate.
- **Bindings are derived, not configured.** A derived entry from a lane-aware
  receipt carries `catalogBindings`: a short list of `{ providerFamily,
  modelId }` naming the catalog forms that serve the exact measured artifact.
  mlx-lm: `{ orvlet-engine, orvlet/<localDirName> }`, only when the receipt's
  models root is the Orvlet Engine models folder (`{data root}/.orvlet/models`)
  — a Hugging Face cache copy of the same repository is a different file set
  and is never bound. Ollama: `{ ollama, <name:tag> }` and
  `{ orvlet-engine, ollama/<name:tag> }`.
- **The binding rule (pure, `bindRegistryToCandidates` in
  `predictive-registry-binding.ts`, re-exported by `predictive-routing.ts`).** For each entry, a candidate binds when its model
  id equals a binding's `modelId` and its provider id equals the binding's
  `providerFamily` or that family plus a numeric suffix (`ollama-2`), which is
  how a second provider made from the same template is named. The bound entry
  is the same entry with `model` set to the candidate's ref; an entry whose own
  ref is already a candidate is kept as is, and an inline entry for a
  candidate always wins over a bound receipt entry. Binding never adds a
  candidate: it only lets a qualified revision describe a model the user has
  already configured. The first-turn resolver binds before ranking, and
  outcome recording binds against the receipt's chosen model, so history is
  keyed by the catalog ref that actually ran plus the qualified revision.

## Dated snapshot refresh and coverage (row 1594, 2026-10-20)

- **Refresh.** `scripts/refresh-frontier-snapshot-row1594.ts` (offline
  developer tool, run by an operator; never part of the product) writes
  `docs/model-coverage/trending-<date>/snapshot.json` from dated primary
  sources only: the Hugging Face Hub API trending lists and, for each
  open-weight candidate, the model API at its current commit (exact 40-hex
  revision, license, pipeline tag, gated flag, parameter count, weight file
  formats and bytes) plus `config.json` at that commit (model type,
  architectures, context window) and whether the chat template at that commit
  mentions tools (`chatTemplateDeclaresTools` — a declaration, never a tool
  support claim). Hosted candidates are the providers' own model
  documentation pages fetched on the date, recorded with HTTP status, page
  SHA-256 and the model-id tokens the page mentions; access is never claimed.
  Candidates are the previous snapshot's ids plus the current trending heads,
  excluding derivatives whose card names a different base model.
- **Coverage.** `snapshotCoverageReport` (pure, `frontier-snapshot.ts`)
  classifies every candidate against the qualification receipts, the local
  runtime's supported architectures, the machine's memory and the user's
  configured providers (ids, template ids and enabled flags only — never
  credentials): `qualified-local` (a receipt candidate with the same upstream
  repository and commit qualified), `measured-not-qualified`,
  `present-not-run`, `downloadable-not-present` (fits memory, a local lane
  supports its architecture, not on disk), `runtime-unsupported` (no local
  lane loads its architecture), `exceeds-local-memory` (weights larger than
  the stated fraction of unified memory), `embedding-lane` (not a chat
  model; no chat lane probes it), and for hosted candidates
  `hosted-no-configured-provider` or `hosted-configured-unverified`. The
  report is written next to the snapshot as `coverage.json` by
  `scripts/snapshot-coverage-row1594.ts`. Nothing in it is a support claim
  beyond `qualified-local`.

## Failure semantics

- Classification, ranking and the promotion gate never throw on ordinary
  bad input; schema validation refuses malformed registry entries,
  receipts and splits with a named problem.
- No function retries, falls back to a network call, or substitutes a
  model the caller did not admit.

## Verification

- `tests/predictive-routing.row1595.test.ts`: classification, registry
  admission (including the real snapshot file staying unverified without
  receipts), hard-constraint masking, strategy scoring with fake providers,
  manual override, shadow/promotion behavior, fallback, consensus
  attribution with a fake generator, receipt shape, and the adaptive-routing
  bonus leaving row-1545 ranking unchanged when absent.
- `tests/predictive-qualification.row1594.test.ts`: the qualification gate
  with fabricated probe results (every refusal: failed/missing load, stream
  or cancel, too few tokens, missing context window or revision; tools and
  quality `not-run` never blocking and never claimed), plus the committed
  runner receipt — schema-valid, content hash re-computed, embedded registry
  entries re-derived from the probe results, qualified entries routable for
  a text-only request, and every snapshot candidate absent from the receipt
  staying unverified.
- `tests/predictive-live-routing.row1595.test.ts`: the first-turn resolver
  with fake providers — setting off or absent keeps the model and writes no
  receipt; on, the router's pick is returned with a receipt that carries no
  prompt text; a manual pick always wins; an empty or unqualified registry
  falls back to the task's model.
- `tests/predictive-qualification-runtime.row1595.test.ts`: runtime receipt
  loading against temp directories with tiny fake checkpoints — a valid
  receipt's entries load and route through the first-turn resolver; a
  tampered content hash, a smuggled entry under a recomputed hash, a stale
  on-disk revision and a missing checkpoint each load nothing; an absent
  directory loads nothing without crashing; a garbage file does not block a
  valid receipt beside it; the setting off reads nothing and an inline
  entry beats a receipt entry for the same model.
- `apps/orvlet-cli/packages/core/test/predictive-routing.test.ts`: the
  runtime admission with a fake catalog, model builder and session store —
  off writes nothing, on routes the first turn and persists the receipt
  before the turn runs, and a stored receipt (or a later turn) never
  re-routes; plus outcome recording for the chosen qualified revision
  (once, on the first turn only; nothing when off) and stored history
  re-ranking an otherwise tied admission with the reason in the receipt.
- `apps/orvlet-cli/packages/bootstrap/test/v4-predictive-routing.test.ts`:
  the real agent over stdio with a scripted provider and the setting in the
  Personal config file — off keeps the default model and stores no receipt;
  on runs the first turn on the router's pick (announced with rule
  `predictive`), stores the receipt durably, and keeps the normal model from
  the second turn on.
- `tests/predictive-outcome-history.row1595.test.ts`: outcome-history
  prediction with fake providers — recording aggregates counts and latency
  per exact revision and stays within the entry bound; history re-ranks
  only qualified, unmasked candidates (a masked model with perfect history
  still loses, a manual pick still wins); history recorded under a stale
  revision never applies to a re-qualified entry; the policy fields bound
  the effect (`historyWeight: 0` is neutral, exploration is capped and
  deterministic); the Personal provider-config codec and
  `NodeModelSelectionConfigRepository` round-trip recorded history; and
  the setting-off path resolves with no receipt and records nothing.
- `tests/harness-optimizer.row1596.test.ts`: split disjointness, Practice-
  only evolution, Parent Population Cache order and bounds, and every
  promotion-gate refusal (missing Exam, regression, budget, empty diff,
  missing review) plus the one passing path, all with a fake evaluator;
  plus trace ingestion (identical candidates for the same traces in any
  order, a failing Practice trace cited by its hunk, empty traces giving an
  empty candidate, and Exam traces never cited or proposed from).
- `tests/harness-evolution-loop.row1596.test.ts`: the bounded evolution
  loop with a fake evaluator and an in-memory store — seeded determinism
  (same seed, identical lineage and best candidate), Exam isolation (the
  loop evaluator only ever receives Practice/validation task ids; Exam ids
  reach only the separate Exam evaluator after evolution), validation split
  partitioning Practice disjointly, round/population bounds, gate refusal
  stopping promotion and application, and rollback restoring the prior
  artifact text byte-identically.
- `apps/orvlet-cli/packages/cli/test/harness-command.row1596.test.ts`: `orvlet
  harness` dispatch, review → decide (approve) on a recorded live receipt
  promotes and writes the active pointer, the context source adapter and the
  core context builder then carry the "Promoted harness" section, a wrong diff
  hash is refused without promotion, a hand-edited artifact disables it, and
  rollback restores the prior text byte-identically and removes the section.
- `tests/harness-evolution-consumer.row1596.test.ts`: the live consumer with
  a scripted generator whose outcomes are labeled `synthetic` in the receipt —
  deterministic verifiers and trace building, multi-round progression (parent
  Practice scores do not regress round over round), validation never
  influencing mutation (identical lineage when validation outcomes change),
  validation-regression rejection of a Practice winner, per-round diff review
  records, receipt persistence round-trip with tamper rejection through temp
  directories, and apply-then-rollback after multiple rounds restoring the
  artifact file byte-identically. The live Ollama run itself is evidenced by
  the committed run receipt, not by this suite.

## Escalation classifier (row 1717)

While the setting is on, each consulted first turn is also logged (numbers only) for the user's own
escalation classifier, which is trained, evaluated in the shadow arm and promoted only through a
pre-registered gate: `specs/escalation-classifier.md`.

### Tool-probe format and VL checkpoints (row 1594, 2026-11-10)

The receipt schema's tool-probe `format` admits `xml` alongside
`structured`, `json` and `pythonic`: the grader has recognised the Qwen
3.5+ `<function=…><parameter=…>` form since the probe grew it, and a
receipt must never reject a passing probe the grader produced. A
checkpoint whose architecture is a conditional-generation (vision)
family is not an `mlx-lm` candidate; its load failure there is recorded
as data and its local route is qualified on a vision lane or in the
Orvlet Engine, never by forcing the text lane.

### Hosted-family routes (row 1594, 2026-11-10)

Orvlet ships no hosted catalog and no credentials. A hosted snapshot
family's "explicitly configured remote route" is a user-created provider
whose API type is one the product speaks, pointed at the family's own
endpoint with the user's own key: Anthropic maps to `anthropic-messages`;
OpenAI, Google Gemini, Mistral, DeepSeek, xAI, Moonshot Kimi and Alibaba
Qwen (Model Studio) map to `openai-chat-completions` (each publishes an
OpenAI-compatible chat endpoint). `tests/frontier-hosted-routes.row1594.test.ts`
proves the machinery per family against a loopback stub speaking the
mapped dialect — it proves the route, never access to the real service,
which only the user's configured provider can show. Coverage keeps
calling such rows `hosted-configured-unverified` until a real provider
exists in the user's config.
