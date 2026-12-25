# Model Lab lifecycle: drift retraining, registry, classical ML (rows 1614–1616)

Status: specified 2026-10-19 before implementation. Extends `specs/train-and-export.md`;
every rule there (local only, no telemetry, no hidden network, Python only as an
optional add-on) still applies.

## Scope of this slice

Pure, locally testable lifecycle owners in `@orvlet/shared/train-and-export`.
Nothing here fabricates a training run, dataset, metric or remote job: every
function computes only from records or rows the caller explicitly supplies.

### Train-tab UI slice (2026-10-19)

Model library → Train renders three surfaces over the pure owners below.
Registry stage records and drift decision records persist in Main (row
1614/1615 persistence slice, below); no training-process wiring is claimed
by this slice.

- **Model registry** projects Main's immutable adapter records into registry
  experiments (`modelLabLifecycleModel.buildRegistryExperiments`). Lines group
  by base model. The metric prefers an artifact-verified held-out evaluation
  report bound to the adapter (its metric name and split hash); otherwise it
  is the adapter record's validation loss, keyed to the dataset hash, and the
  surface labels which source each row uses. Missing stays missing. Stage
  records are append-only, kept in Main's lifecycle store (see Persistence)
  and exportable as JSON; they never edit Main's adapter records. Promote and rollback
  go through the pure gates below; loading the active adapter into the
  engine is a separate explicit click through the existing engine load
  owner. A **canary assessment** compares a candidate with the line's
  active artifact under an explicit tolerance and reports
  pass/fail/incomparable without changing any stage.
- **Drift and retraining** takes only numbers the user pastes (baseline and
  fresh samples, baseline and fresh held-out metrics) plus an explicit
  policy. The policy additionally records an optional data-refresh cadence
  (days) and season length; `dataRefreshDue` reports whether a refresh is
  due from the last recorded refresh time. The result is a visible,
  exportable decision record. It starts no job: an approved retraining run
  is created through the existing new-fine-tune card, and its candidate
  must still pass the registry held-out gate. There is no background
  collection, scheduling or automatic replacement path.
- **Classical ML studio** parses pasted CSV fail-closed (numeric features;
  a non-numeric target becomes class labels only), trains the audited
  algorithms in the renderer on those rows, and shows held-out metrics, the
  model card, one-row prediction from the reloaded export, and JSON export
  of the artifact. A bundled tiny dataset is labelled synthetic. Dataset-owner
  input and saved artifacts are the completion slice below; training itself
  still runs in-process with no Python and no network.

## Ownership (one owner each)

| State | Owner | Notes |
| --- | --- | --- |
| Registry stage of an artifact | `modelRegistryRow1615.ts` (pure projection) | A projection over immutable job/artifact records, never a second training truth |
| Drift measurement and retraining proposals | `driftRetrainingRow1614.ts` (pure) | Proposes only; never trains, collects data or replaces a model |
| Classical ML training/evaluation/export | `classicalMlRow1616.ts` (pure) | Trains in-process on explicit local rows; no Python, no network |

## Row 1615 — registry, comparison, promotion, rollback

- Stages: `candidate`, `approved`, `active`, `retired`. Transitions are
  explicit and append-only: promotion, demotion and rollback produce a new
  stage record and never delete a prior artifact or stage record.
- At most one `active` artifact per registry line (same `lineId`). Promoting
  a candidate to `active` retires the previous active artifact in the same
  transition; rollback re-activates a retired artifact and retires the
  current one.
- Promotion to `active` requires a held-out comparison gate: the candidate
  and incumbent must share metric name and evaluation-set hash, both metrics
  must be measured, and the candidate must not regress beyond the caller's
  explicit tolerance. Missing metrics stay missing; they are never ranked
  as zero and never pass the gate.
- Experiment comparison is side by side over exact dataset hash, base model,
  recipe, seed, metrics, cost and output samples. Two experiments are
  `comparable` only when metric name and evaluation-set hash match;
  otherwise the comparison reports `incomparable` with the reason instead of
  a winner.

## Row 1614 — drift-aware retraining lifecycle

- Inputs are versioned evaluation sets and fresh data the user explicitly
  approves and supplies. There is no background collection path in this
  owner and no silent upload.
- Drift is measured, not asserted: population stability index (PSI) over
  binned numeric distributions and held-out metric regression against the
  recorded baseline. Empty or degenerate samples report `insufficient-data`,
  never a fabricated score.
- A retraining proposal is produced only when an explicit user policy
  (thresholds, data scope, compute budget) is present and a measured signal
  crosses it. Without a policy the result is `no-policy`. A proposal is a
  decision record, not a job: an explicitly approved run is created by the
  existing training owners, and its candidate must pass the row 1615
  held-out gate before it can replace the prior version. Failed or
  regressed candidates stay unpromoted; rollback stays available through
  the registry.

## Row 1616 — classical ML studio core

- Tasks: binary/multiclass-via-one-vs-rest classification (logistic
  regression), regression (ridge), forecasting (seasonal-naive baseline and
  ridge on lag features). Algorithms are implemented in-process with no
  new dependency; anything outside this audited set reports unsupported.
- Leakage guards run before training: the target column may not also be a
  feature, exact duplicate rows may not straddle the split, preprocessing
  statistics are fit on the training split only, and forecasting splits are
  time-ordered (never shuffled).
- Every run emits a reproducible export artifact (feature order,
  preprocessing, weights, seed, split hashes) and a model card (task,
  algorithm, metrics, data summary, limitations). Prediction reloads the
  export artifact; the reloaded artifact is what metrics are reported for.
- Non-numeric features, missing values and unsupported task/algorithm pairs
  fail closed with named reasons instead of silent coercion.

## Persistence (rows 1614–1615, Main-owned)

- Registry stage records (`registryStageRecordSchema`) and drift decision
  records (`driftDecisionRecordSchema`: the explicit policy, the pure
  `assessRetraining` result and the data-refresh status, under a generated
  id) are owned by Main. They live in one validated JSON index under
  `training/model-lab-lifecycle/v1/`, written atomically (temp file +
  rename) with async IO only, serialized mutations, and bounded counts.
- The renderer reaches them only through the existing runtime-validated
  `trainingRequestSchema` channel (`appendRegistryStageRecords`,
  `recordDriftDecision`); reads ride the Train state view
  (`state.lifecycle`). The UI never imports a repository or touches the
  filesystem. Pure decision logic (PSI, promotion/canary/rollback gates)
  is unchanged and still runs over supplied records.
- Records are append-only: appends never rewrite or delete a prior record,
  a duplicate drift-decision id is refused, and an unreadable or invalid
  index fails closed (never silently overwritten); Train state then
  reports empty lifecycle lists while mutations still refuse.
- Stage records previously kept in renderer local storage can be imported
  once, explicitly, through the same append request; the local copy is
  cleared only after Main accepts them. Pasted samples/metrics themselves
  are not persisted — only the decision record is.

## Monitoring and retrain-replace chain (row 1614 completion slice)

- **Versioned-eval monitoring owner.** A model evaluation record
  (`modelEvaluationRecordSchema`, `retrainReplaceChainRow1614.ts`) stores one
  measured result per model version (artifact) against one versioned
  evaluation set: evaluation-set SHA-256 and version label, metric name,
  direction and measured/missing value, the bounded numeric sample observed
  during evaluation, and the evaluation time. Records persist in the same
  Main lifecycle store (bounded, append-only, duplicate ids refused; indexes
  written before this slice load with an empty evaluation list) and reach
  the renderer only through the Train channel (`recordModelEvaluation`;
  reads ride `state.lifecycle.evaluationRecords`).
- **Drift decisions read monitoring.** `assessRetrainingFromMonitoring`
  takes the earliest and latest evaluation records of one artifact as its
  baseline and current measurements and feeds their metrics and numeric
  samples into the unchanged `assessRetraining`. Fewer than two records, a
  missing metric, or mismatched metric name, direction or evaluation-set
  hash reports `insufficient-data`; metrics from different evaluation sets
  are never subtracted.
- **Approved-run → candidate → gate → replace chain.**
  `runApprovedRetraining` is the only path from a drift decision to a
  replacement, and it trains only against the existing in-process classical
  slice (row 1616). It refuses before any training unless the caller passes
  the explicit approval flag (`approved: true`) and a
  `propose-retraining` assessment; there is no automatic training path. On
  approval it trains a candidate on caller-supplied refreshed rows,
  evaluates candidate and incumbent on the same caller-supplied versioned
  held-out set through their reloaded export artifacts
  (`evaluateClassicalOnSet`), records both evaluations as monitoring
  records, and runs the unchanged row 1615 promotion gate. A gate pass
  returns the stage records that replace the incumbent (the caller appends
  them to Main's store); a trainer refusal or gate failure returns
  `candidate-refused` / `incumbent-kept` with no stage records, so the
  incumbent stays active. Rollback is the unchanged registry rollback over
  the appended records (`rollbackReplacement` delegates to it).
- **Seasonality detector (decision-support only).** The policy records an
  optional `seasonLength`; the bounded detector below tests only that
  recorded length. It informs a drift decision record and never proposes,
  approves or starts anything.

### Seasonality detector contract (row 1614)

Owner: `seasonalityRow1614.ts` (pure; no IO, no clock, no randomness, no
new dependency, no `node:` imports). It answers one explainable question:
"does this measured series repeat at the policy's recorded season
length?" The season length is **never searched or inferred** — testing a
single caller-named lag avoids lag-fishing and keeps the result auditable.

- **Inputs.** Core form: timestamped points `{at, value}` plus a
  `seasonLength` in samples. Monitoring form
  (`detectSeasonalityFromMonitoring`): the held-out metric values of one
  artifact's `ModelEvaluationRecord`s (already recordable in the Main
  lifecycle store), in `evaluatedAt` order, with the `seasonLength` taken
  from the explicit retraining policy. All records in the series must
  share evaluation-set SHA-256, metric name and direction, and every
  metric must be measured. A record's `numericSamples` are an unordered
  PSI sample, not a time series, and are never used here.
- **Bounds (all refusals are `insufficient-data` with a reason).**
  At most 5,000 points (`SEASONALITY_MAX_POINTS`, the lifecycle store's
  evaluation-record cap); `seasonLength` an integer in
  2..1,000 (`SEASONALITY_MAX_SEASON_LENGTH` — the policy schema records
  up to 10,000, and the detector refuses lengths above its own bound
  instead of guessing); at least 3 complete cycles
  (`SEASONALITY_MIN_CYCLES`, i.e. `points >= 3 * seasonLength`). Cost is
  one sort plus linear passes; nothing scales with the season length
  beyond the point count.
- **Regularity.** Points are sorted by `at`. Non-finite timestamps or
  values refuse (never filtered out — filtering would fabricate
  regularity). The nominal gap is the lower median of consecutive gaps;
  every gap must lie within ±25% of it (`SEASONALITY_MAX_GAP_DEVIATION`),
  so duplicate timestamps and a missing evaluation (≈2× gap) refuse,
  while small scheduling jitter does not.
- **Statistic.** Linear-detrended lag-`seasonLength` autocorrelation:
  fit a least-squares line over the point index and subtract it (a raw
  trending series correlates at every lag, so trend alone must not read
  as seasonal), then take the Pearson correlation between the residual
  segments `x[t]` and `x[t - seasonLength]`. The series is `seasonal`
  exactly when that correlation is at least the named threshold
  `SEASONALITY_AUTOCORRELATION_THRESHOLD` (0.6; a caller may override it
  within `(0, 1]`, and the result records the threshold used). A series
  with no residual variation after detrending (constant, or a straight
  line) is degenerate and reports `insufficient-data`, never a claim.
- **Result.** `seasonal` / `not-seasonal` carry the autocorrelation,
  threshold, season length, point count, complete cycles and nominal
  gap, so a reader can re-check the claim; `seasonalityAssessmentSchema`
  validates the same shape for storage. Identical inputs in any order
  produce identical results (the sort is the only reordering).
- **How it feeds the drift decision.** `driftDecisionSupportFromMonitoring`
  returns the unchanged `assessRetrainingFromMonitoring` assessment next
  to the seasonality result. Seasonality is not a retraining trigger: it
  never changes the assessment status, never appears in `triggers`, and
  `runApprovedRetraining` still requires a `propose-retraining`
  assessment plus `approved: true`. `driftDecisionRecordSchema` gains an
  optional `seasonality` field so the result can be stored and exported
  with the decision through the existing `recordDriftDecision` request;
  records written before this slice (without the field) still parse.
  The human use is interpretation only — e.g. comparing like-phase
  evaluations before calling a metric change regression.
- **Known limits.** One fixed period only: multiple periods, a drifting
  period, phase shifts and calendar effects are not detected. Only a
  linear trend is removed. Irregularly spaced evaluations refuse by
  design, so sparse real monitoring will often report
  `insufficient-data`. The threshold is a stated convention, not a
  significance test; no p-value is claimed. Evidence so far is
  synthetic series only — no real evaluation series has validated the
  threshold.

## External training-process handoff (row 1614, beyond the classical slice)

Owner: `externalRetrainHandoffRow1614.ts` (pure; no IO, no process control).
The classical retrain-replace chain above trains in-process; this slice is
the trainer-agnostic bridge for runs executed by the existing training
owners — local fine-tuning (`startTraining`), an external fine-tuning
provider (`submitExternalTrainingJob`, row 1562), or an SSH runner
(row 1562). The owner never starts, polls or cancels a job and never picks
a trainer: the caller names one, runs it through that owner's own review
and approval flow, and returns here with measured facts.

- **Plan.** `planExternalRetrainingRun` mints a validated
  `externalRetrainPlanSchema` record binding one stored drift decision to
  one future run: decision id, trainer kind, incumbent artifact and line,
  candidate artifact/job ids, refreshed-dataset SHA-256, the versioned
  evaluation set (SHA-256, version, metric name and direction) the
  candidate will be gated on, the planned compute budget and the gate
  tolerance. It refuses before any record exists unless the caller passes
  `approved: true`, the decision's assessment is `propose-retraining`, the
  incumbent is the line's active artifact, the candidate ids are unused,
  and the planned compute budget does not exceed the proposal's
  `maxComputeSeconds`. A plan is a record, not a job.
- **Completion.** `completeExternalRetraining` is the only path back from a
  finished external/local run to a replacement. The caller supplies the
  candidate's `RegistryExperiment` (minted from the real run by its owner)
  and fresh monitoring records scoring candidate and incumbent on the
  plan's versioned evaluation set. Completion refuses unless every bound
  identity matches the plan (artifact/job/line, dataset hash, evaluation
  set, metric name and direction), both evaluations are measured on that
  set, and the candidate experiment's metric equals its monitoring
  record's value. It then runs the unchanged row 1615 promotion gate with
  the incumbent entering on its freshly monitored metric: a pass returns
  the stage records that replace the incumbent, a failure returns
  `incumbent-kept` with no stage records. Rollback is the unchanged
  registry rollback.
- **Persistence.** Plans persist in the same Main lifecycle store
  (bounded, append-only, duplicate plan id or candidate artifact id
  refused; indexes written before this slice load with an empty plan list)
  and reach the renderer only through the Train channel
  (`recordExternalRetrainPlan`; reads ride `state.lifecycle.retrainPlans`).
- **Known limits.** Launching the named trainer, polling it, scoring its
  output on the versioned set and minting its registry experiment remain
  the existing owners' work, driven by the user in their own cards; this
  slice claims no live-run evidence. The plan's compute budget is recorded
  in seconds for every trainer kind (an external provider's USD budget
  stays in that owner's own review).

## Local fine-tune wiring (rows 1614/1615, 2026-10-20)

Specified before implementation. Closes the handoff's "known limits" for the
`local-fine-tune` trainer: Main itself scores adapters on a versioned set,
binds the candidate run to the plan, and completes the plan from its own
records. Pure pieces live in `localRetrainWiringRow1614.ts`; IO lives in
Main (`adapterSetEvaluationRow1614.ts`, the Train supervisor) and the
worker (`orvlet_set_evaluation_row1614.py`).

- **Main-measured set evaluation.** `evaluateAdapterOnSet {adapterId,
  lineId, evaluationSetPath, evaluationSetVersion}` reads the user-chosen
  JSONL set (bounded: 8 MiB, at most 500 JSON-object rows; larger sets are
  refused, never truncated), hashes the exact bytes, and runs the worker's
  `evaluate-set` command on the adapter's base model plus the adapter with
  the adapter's own `maxSequenceLength` and `maskPrompt`. The worker
  re-reads the file and refuses if its SHA-256 differs from Main's, scores
  every tokenized row once (batch size 1, mlx-lm's `default_loss`), and
  reports the token-weighted mean loss (exactly what mlx-lm's `evaluate`
  reports) and each row's mean token loss. Main stores a monitoring record
  with metric `heldout-mean-token-loss` (lower is better), the per-row
  losses as its numeric sample (the PSI input), and `provenance:
  "main-measured"`. The line must be the adapter's base model. It refuses
  while a training job, synthetic run or another evaluation is active, and
  training refuses while an evaluation runs. Cancellation and a 15-minute
  timeout stop the worker's process group.
- **Provenance.** `modelEvaluationRecordSchema` gains optional
  `provenance` (`caller-supplied` | `main-measured`; absent means
  caller-supplied, so older records still parse). `recordModelEvaluation`
  refuses a record that claims `main-measured`.
- **Bound candidate run.** `startTraining` takes an optional
  `retrainPlanId`. The plan must exist, name `local-fine-tune`, have
  `candidateArtifactId === candidateJobId` (a local adapter's id is its job
  id) and a valid adapter id, name the chosen base model as its line, and
  name the SHA-256 of the exact dataset being trained; the candidate id
  must be unused by any job or adapter. The job then takes the plan's
  candidate id. Without `retrainPlanId` training is unchanged.
- **Completion from Main's records.** `completeExternalRetrainPlan
  {planId}` completes a `local-fine-tune` plan only from what Main holds:
  the candidate's finished adapter record (its training time must be
  recorded and within the plan's `maxComputeSeconds`), and the newest
  `main-measured` evaluations of candidate and incumbent on the plan's set
  (same SHA-256, version, metric and direction) taken at or after the plan
  was recorded. Caller-supplied evaluations never complete a plan.
  Registry experiments are minted from the adapter records (line = base
  model, job = adapter id; the candidate's metric is its monitoring value;
  other adapters use the record's validation loss keyed to the dataset hash,
  as the Train registry card does), and the unchanged
  `completeExternalRetraining` + row 1615 gate decide. On `replaced` Main
  appends the stage records (candidate active, incumbent retired, never
  deleted); `incumbent-kept` and `refused` change nothing. Plans naming
  other trainers are refused here (their artifacts are admitted through
  their own owners and are not yet bound to a plan id).
- **Engine load and rollback** stay the registry card's explicit clicks:
  "Load active in engine" loads the active adapter through the existing
  engine load owner, and rollback is the unchanged registry rollback.
- **Known limits.** One metric (mean token loss) and SFT-style rows only.
  The evaluation scores the set as given; whether the set represents fresh
  user-approved data is the user's choice of file. A build from before this
  slice reads an index holding `provenance` as invalid and fails closed
  (empty lifecycle lists, mutations refused), as the persistence rules
  require; it never overwrites the index.

- **Desktop evaluation.** In Train → Model registry, **Evaluate on a held-out set…**
  opens a form on the selected adapter. The user picks a JSONL file and names its version
  before starting the evaluation. The renderer sends the exact adapter ID and base-model
  line to the existing Main request. Main remains the only owner of measurement and
  persistence. The registry shows the latest Main-measured loss, version, and set hash
  from the committed lifecycle projection. Evaluation neither trains nor changes a
  registry stage.

- **Desktop local retraining.** In Train → Model registry → **Local retraining plans**, select a
  saved drift proposal, an active incumbent with a Main-measured held-out evaluation, and a
  refreshed supervised dataset. Main validates the dataset and returns the hash. The plan
  inherits the incumbent's latest measured set identity and names the proposal's data scope,
  the approved compute budget, and the gate tolerance. Confirmation records the plan without
  starting a job. In **New fine-tune**, bind the plan explicitly after selecting the exact base
  model and dataset hash. A stale selection blocks Start until it is cleared or made valid again.
  After the candidate finishes, measure the candidate and incumbent on the same versioned set
  after the plan's timestamp. **Complete plan…** confirms that a passing result can replace
  the incumbent. Main evaluates the gate and refuses to append stage records if the registry
  changed since it read the inputs. A refusal or failed gate preserves the active adapter.
  External-provider and SSH plans use their own training flows and are not completable as local
  fine-tunes.

## Dataset-owner input and saved artifacts (row 1616 completion slice)

- **Dataset-owner file input.** The studio may also train from a CSV file
  registered in the existing dataset owner: a completed dataset-catalog
  download (`DatasetCatalogServiceV153Row1418`, row 1418). The renderer
  names the download by its registered id only (`loadClassicalDatasetCsv`);
  it never pastes or receives a raw filesystem path for the read. Main asks
  the catalog service to read the file: the record must be `completed`, the
  stored file must still match its registered size and SHA-256
  (`validCompletedFile`), the registered file must be a `.csv`, and the read
  is bounded. The returned text then goes through the unchanged fail-closed
  `parseClassicalCsv` and the unchanged leakage guards in
  `trainClassicalModel`; the pasted-CSV path keeps working unchanged.
- **Saved artifacts via Main.** A trained classical model may be saved as a
  `savedClassicalArtifactRecordSchema` record (generated id, user-chosen
  name, the validated `ClassicalExport`, its held-out metrics, its model
  card, and its source: pasted CSV, or the dataset-catalog download id plus
  the file SHA-256 it was trained from). Records persist in the same
  Main-owned lifecycle store as rows 1614/1615 (one validated JSON index,
  atomic writes, serialized mutations, bounded count, duplicate ids
  refused, indexes written before this slice load with an empty artifact
  list). The renderer reaches them only through `trainingRequestSchema`
  (`saveClassicalArtifact`, `removeClassicalArtifact`); reads ride
  `state.lifecycle.classicalArtifacts`. After a restart (a new store
  instance over the same directory) the reloaded artifact predicts
  identically through `predictClassical`; the training rows themselves are
  never persisted, only the export artifact.
## Lineage and demotion (row 1615 completion slice)
- **Real lineage, persisted and queryable.** A lineage record
  (`registryLineageRecordSchema`, `registryLineageRow1615.ts`) is minted
  only from an actual training-run record, never hand-authored: the
  classical producer (`lineageFromClassicalRun`) takes the row 1616
  trainer's own result — its export artifact (train/test split hashes,
  seed, features) and held-out metrics — plus the exact dataset rows it
  trained on (whose hash is recomputed here), and refuses a trainer
  refusal or an export that does not describe the supplied dataset. It links
  `jobId -> datasetSHA256 (dataset version, with row count) -> artifactId
  -> evaluationSetSHA256` and embeds the `RegistryExperiment` the run
  produced, so a registry entry exists only because a run happened.
  `runApprovedRetraining` (row 1614) mints the candidate's lineage record
  from its real run and names the monitoring records it produced.
  Records persist in the same Main lifecycle store (bounded, append-only,
  a duplicate artifact id refused; pre-lineage indexes load empty) and
  reach the renderer only through the Train channel
  (`recordRegistryLineage`; reads ride `state.lifecycle.lineageRecords`).
  Queries are pure over the stored records and the row 1614 monitoring
  records: `lineageForArtifact`, `lineageForJob`, `lineageForDataset`,
  and `lineageChainForArtifact` joining run -> dataset version ->
  artifact -> its monitoring evaluations (oldest first; an artifact with
  no lineage record reports `missing`, never a fabricated chain).
- **Demotion on regression, distinct from refusal and rollback.**
  `demoteActiveOnRegression` (registry owner) is the evidence-gated path:
  it takes the line's active artifact's recorded held-out metric and a
  fresh measured metric for the same artifact (the newest row 1614
  monitoring record) and demotes only when metric name, evaluation-set
  hash and direction all match, both values are measured, and the fresh
  value regresses beyond the caller's explicit `maxRegression`. On
  demotion the champion is retired (never deleted) and the most recently
  active retired artifact on the line — the prior champion — is
  re-activated in the same transition; with no prior champion the line is
  left with no active artifact rather than keeping a regressed champion.
  No regression, missing/incomparable evidence, a non-finite bound, or a
  non-active target refuses and changes nothing. This differs from
  candidate refusal (a challenger never displaces, the champion is
  untouched) and from rollback (an ungated explicit choice of target);
  a demoted champion stays restorable through that same rollback.
- **Engine load remains a separate explicit click** through the existing
  engine load owner; this slice claims no engine-load evidence (see "Local
  fine-tune wiring" for the acceptance run that exercises it).

## Failure semantics

All three owners are pure and total over validated input: invalid records
fail schema validation, unmeasurable quantities return explicit
`missing`/`insufficient-data` states, and no function performs IO, network
access or process control.
