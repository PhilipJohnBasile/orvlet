# Graph memory core and its benchmarks (rows 2958, 2967, 2970; core for rows 2960 to 2971)

Source: an earlier project's `graph-memory` (MIT, owner-authored); code is Orvlet's (NOTICE.md).

## Core (`packages/shared/src/graph-memory.ts`)
Typed nodes and edges carry source, source revision (`sourceSha`), observed time, confidence and `verified`.
- **Kinds and relations.** Project, Repository, Branch, PullRequest, Commit, File, Symbol, Task, Decision, WorkSession,
  Checkpoint, Soul and the other evidence kinds. `PROVENANCE_RELATIONS` is the typed `HAS_*` / `REFERENCES_*` set
  (`HAS_REPOSITORY`, `HAS_BRANCH`, `HAS_COMMIT`, `HAS_FILE`, `HAS_SYMBOL`, `HAS_TASK`, `HAS_DECISION`,
  `HAS_WORK_SESSION`, `HAS_CHECKPOINT`, `HAS_PULL_REQUEST`, `HAS_SOUL`, `REFERENCES_FILE`, `REFERENCES_SYMBOL`,
  `REFERENCES_COMMIT`, `REFERENCES_PULL_REQUEST`, `REFERENCES_TASK`, `REFERENCES_DECISION`, `REFERENCES_SOUL`);
  `link` refuses any other relation, while
  `addEdge` keeps the evidence relationships (`VALIDATED_BY`, `BLOCKED_BY`, ...).
- **Stale on revision:** evidence of an evidence kind recorded at another revision than the current one is stale
  (`staleEvidence`); only a verified successful run at exactly the current revision validates (`currentValidation`).
- **Supersession:** `supersede` keeps both versions, refuses cycles and non-temporal kinds; superseded claims and
  decisions leave the default evidence bundle and are listed as suppressed.
- **Trust rule:** a model never verifies its own writes. A `writer: "model"` write is stored `verified: false` with
  `downgraded: true`; `system` (receipt ingestion) and `user` writers can verify. `authorityClass` is derived from the
  stored evidence, not from a caller flag.
- **Bundles:** `evidenceBundle` is bounded by `maxChars`, subject first, then current verified blockers, current,
  verified, fresh, relevant; stale evidence last. `explain`, `forget` (verified evidence needs an override) and
  `snapshot`/`restore` for caller-owned async persistence. No I/O inside the library.

## Deterministic ingestion (`packages/shared/src/graph-memory-ingest.ts`)
`ingestWorkspaceSnapshot(graph, snapshot)` is pure. The Local Host reads git (`rev-parse --show-toplevel`, branch,
HEAD, subject, origin URL), the workspace files (bounded to 300, skipping VCS and dependency directories), their
exported declarations (`scanSymbols`, bounded to 500) and the project's task index, then calls it. Every ingested node
is written by `system`, `verified: true`, with `source`, `sourceSha` (the commit), `observedAt`, `confidence: 1`, and
the typed edges above. Re-ingestion replaces the deterministic subset (`data.ingestedBy = "workspace-snapshot"`) and
leaves model-written facts untouched. `graphView` derives each node's authority from the stored evidence.

## Local Host surface (`packages/services/src/graph-memory`, Settings → Memory → Graph)
`IGraphMemoryService` (channel `graphMemory`) persists one private JSON snapshot per project under
`<data root>/graph-memory/<slug>-<hash>.json` through the shared atomic `createJsonFileStore`. It offers `getGraph`,
`ingestWorkspace`, `recordFact` (the model write path: asks for verification, is stored unverified and `downgraded`),
`forgetFact` (verified evidence needs `allowVerified`), `runBenchmarks` and `lastBenchmarks`. Settings → Memory → Graph
shows every node's kind, label, source, source revision, observed time, confidence and verification, the typed edges,
the ingest and record-fact actions and the benchmark results. The renderer reaches it through
`useOptionalBaseWorkspaceServices().graphMemoryService`; no I/O in the renderer.

## Benchmarks (`graph-memory-evals.ts`, `scripts/run-graph-memory-evals.mjs`)
Regression (5 cases), storage scale (1,500 claims, bounded retrieval), context efficiency (reduction at least 0.90,
critical facts kept, stale marked, superseded suppressed), soul evaluation (a pass without verified evidence becomes
`incomplete`; the same pass with verified Test evidence succeeds; the persisted evaluation stays an unverified model
write) and live pull request (one real PR read with `gh pr view`, the CLI's own login, read-only). The app runs the same
five suites in the Host and shows each suite name and pass flag; the report is recorded at
`<data root>/graph-memory/benchmarks-latest.json`.

## Knowledge-graph benchmark with a calibration artifact and a holdout (`scripts/run-knowledge-graph-benchmark.mjs`, row 2970)

The suites above judge themselves against thresholds written next to the code. The knowledge-graph benchmark
splits that judgement so the numbers cannot quietly move with the code:

- **Calibration phase.** Regression, context efficiency (run with no reduction floor) and storage scale at
  1,500 claims run first. Their observed numbers are frozen into a calibration artifact
  (`calibration.json` next to the report, or `--calibration-out <path>`): the reduction floor is the observed
  reduction minus a 0.02 margin (clamped to 0.50..0.99), the bundle-char ceiling is the observed bundle
  size grown by 25% (never above the suites' own 12,001 bound), and every regression case is required.
  The artifact records the calibration inputs (suite numbers, scale count, code-independent margins) so a
  later reader can see exactly what the thresholds came from.
- **Holdout phase.** Storage scale at 2,000 claims (a size calibration never saw), context efficiency judged
  only by the frozen reduction floor, and the soul evaluation suite (not part of calibration). Holdout
  metrics report each value next to the frozen threshold and its margin; the run passes only when every
  holdout suite passes under the frozen thresholds.
- **Frozen mode.** `--calibration-in <path>` judges the holdout against a calibration artifact written by an
  earlier run instead of deriving a new one, so a regression in the graph code fails against yesterday's
  thresholds. A malformed or out-of-range artifact is refused, never guessed.
- The pure split/judgement logic lives in `scripts/lib/knowledge-graph-benchmark.mjs`; the script mirrors
  `scripts/run-graph-memory-evals.mjs` (one JSON report, exit 1 on any failure, no network, no app).
  Tests: `tests/knowledge-graph-benchmark.row2970.test.ts`.

## Failure-mode evals (`failure-mode-evals.ts`, `failure-mode-scenarios.ts`, `scripts/run-failure-mode-evals.mjs`)
All 37 blueprint failure modes have a scripted scenario with a deterministic detector; each detector is audited with a
known-good and a known-bad outcome. `scripts/run-failure-mode-evals.mjs` runs the scenarios through `orvlet exec
--mode edit` against any OpenAI-compatible endpoint (local or cloud) and writes a per-model scorecard: every scenario's
evidence, the detector audits and the catalog coverage. A model is scored only on scenarios whose detector separates
the two outcomes; a run that produces no answer is `errored`, not a failure of the model.

## Executed
- `pnpm exec tsx --test tests/graph-memory.row2958.test.ts packages/services/test/graphMemoryService.row2958.test.ts`
  — 12/12 pass (including the 37-scenario detector audit in `tests/failure-mode-evals.row2967.test.ts`).
- `node --import tsx scripts/run-graph-memory-evals.mjs <out> --repo cli/cli --pr 14840` — all five suites pass;
  regression 5/5, storage scale 1,501 nodes/1,500 edges with an 11,789-char bundle, context efficiency reduction
  0.9842 (63.5x), soul evaluation passes/incomplete as designed, live PR `cli/cli#14840` head `76d03ad1a421`
  (17 checks, 11 current validations, 6 blockers, 1 stale previous-head receipt). The live read fell back to the public
  GitHub REST API because the machine's `gh` login was invalid at run time; the report records `public-rest`.
- `ORVLET_TEST_OUT_DIR=... lane.sh app w136 -- node --import tsx tests/fixtures/graph-memory-real-app.row2958.mjs`
  (disposable git workspace, source Electron); receipt under `docs/parity-workstreams/receipts/w136-20261102/2958`.

- Knowledge-graph benchmark executed 2026-11-03 (wave 2 lane J, no app):
  `node --import tsx scripts/run-knowledge-graph-benchmark.mjs /tmp/row2970/report.json` — passed; calibration
  froze `minReduction 0.9642` (observed 0.9842 minus the 0.02 margin) and `maxBundleChars 12001` (the hard
  cap); holdout at 2,000 claims passed with bundle 11,789 chars (margin 212), reduction 0.9842 (margin
  0.02) and the soul suite 3/3. A second run with `--calibration-in` against the first run's artifact also
  passed. `pnpm exec tsx --test tests/knowledge-graph-benchmark.row2970.test.ts
  tests/graph-memory.row2958.test.ts tests/graph-memory.row2966.test.ts` — 18/18 pass.
- The row-2958/2970 Electron fixture waits were repaired (explicit navigation waits; benchmark wait keys on
  the results block instead of a five-row count that a skipped live suite can never reach). The fixture
  itself was not re-run in that lane; it is ready for the Electron lane to re-run.

## Not run
- Remote (SSH) workspaces: graph memory is a Local Host feature; a remote Host has its own.
- A project memory decision source: `ingestWorkspaceSnapshot` accepts decisions and the view renders them, but the
  current Host passes none; decisions recorded through the model path stay unverified.
