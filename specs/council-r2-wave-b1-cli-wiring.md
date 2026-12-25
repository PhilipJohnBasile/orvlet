# Pure-CPU CLI Wiring for Repo Bench, Offline Diff Review & Proof-Integrity CI

## Goal

Define the end-to-end command-line contracts, single state/policy owners, failure semantics, and pure-CPU verification boundaries for wiring Round-1 and Artificial Analysis shared domain gates into `apps/orvlet-cli/packages/cli`:

1. **`orvlet bench repo` (`#3409`, `#3427`, `#3428`):** Golden-task repository benchmark shootout CLI (`apps/orvlet-cli/packages/cli/src/bench-repo-command.ts`) combining manifest validation and isolated worktree shootout orchestration (`@orvlet/shared/cli-and-ops/repo-bench-harness`), protected-path SHA-256 verification and anti-reward-hacking scoring (`@orvlet/shared/cli-and-ops/eval-reward-hacking-and-suites`), and harness tool-surface preset recommendations, affinity warnings, tool-call taxonomy, prompt-cache hit rate, and refusal telemetry (`@orvlet/shared/cli-and-ops/harness-presets-and-telemetry`).
2. **`orvlet review --staged` / `--branch <ref>` offline hook (`#3411`):** Zero-network, zero-model local pre-commit and branch diff review CLI (`apps/orvlet-cli/packages/cli/src/review/offline-diff-review.ts`) powered by `@orvlet/shared/workbench/zero-egress-and-savings` (`runOfflineDiffReview`) and hardened read-only Git diff collection (`@orvlet/shared/node/hardened-git`).
3. **`orvlet claim verify-hardened` / `proof-ci` (`#3417`, `#3362`):** Fail-closed CLI verification (`apps/orvlet-cli/packages/cli/src/claim-proof-ci-command.ts`) for verifier-receipt hardening gates (`FM #51/#53c/#57` and `RFC-V02` `pre_registered_capsule` from `@orvlet/shared/verifier-receipt-hardening`) alongside paired-bootstrap confidence-interval recomputation, exact McNemar p-value verification, and per-component runtime loader/format/codePath/SHA-256 validation (`@orvlet/shared/cli-and-ops/proof-integrity-validator`).

## Ownership & Layer Boundaries

- **Single domain owners in `@orvlet/shared`:** All validation schemas, statistical recomputers, anti-reward-hacking scanners, preset recommenders, and diff-review analyzers remain owned exclusively by their public `@orvlet/shared/...` subpath modules. The CLI layer holds no second policy copy or mutable truth.
- **Thin asynchronous CLI adapters in `apps/orvlet-cli/packages/cli/src/`:**
  - Every new CLI command runs as a headless light command (`isLightCommandInvocation` in `mcp-serve/invocation.ts` and `runLightCommand` in `light-commands.ts`), bypassing agent runtime initialization, provider provisioning, storage startup, and GPU/Metal paths.
  - All filesystem and subprocess operations use non-blocking `node:fs/promises` and asynchronous process helpers; no synchronous I/O is introduced.
  - All Git operations in offline diff review execute exclusively through `runGitCommand` (`@orvlet/shared/node/hardened-git` at `trust: "read"`) and `checkRef`, preserving `specs/git-hardening.md` invariants.

## Command Contracts & Failure Semantics

### 1. `orvlet bench repo` (`bench-repo-command.ts`)

```text
orvlet bench repo --manifest <path> [--preset <structured-tools|minimal-shell|patch-centric>]
                  [--model <id>]... [--protected-path <relpath>]... [--attempts-file <path>]
                  [--live [--repo <dir>] [--base-ref <rev>]]
                  [--output <path>] [--dry-run] [--json] [--cwd <dir>]
```

- **Dry-run mode (`--dry-run`):** Validates the golden-task manifest via `validateRepoBenchManifest`, hashes any existing `--protected-path` files with `sha256Text`, computes `recommendHarnessPresetForModel` (including `affinityWarning` when a caution-family model is paired with `patch-centric`), and emits a deterministic plan without executing tasks or models.
- **Replay / injected-executor & live recorder/harvester mode (`#3430`, `#3431`):** Evaluates candidate model attempts through `runRepoBenchShootout`, verifies protected-path SHA-256 digests and trajectory anti-reward-hacking rules via `evaluateAttemptIntegrity` and `summarizeSuiteIntegrity` (failing closed so reward-hacked attempts never count as effective passes while reporting `rewardHackingRate`), and aggregates per-preset `CodingAgentTelemetryReport` (`promptCacheHitRate`, `toolTaxonomy`, `refusalTaxonomy`, `tokenPercentiles`, `agentWallMsPercentiles`, true `p99_ms` + `resolveConservativeLatencyP99` falling back strictly to `max_ms` (including trace-backed latency samples or trace `max_ms` fallback when raw agent wall samples are omitted) and rejecting `p95` aliasing, and `compareHarnessPresetReports` when multiple presets are compared). `bench-repo-recorder.ts` connects live shipping CLI `onModelStepToolBatch` turns (`turnId = state.turnId`, `modelTurn = state.modelStepCount`) directly to `createAgentEpisodeGuard(..., "model-turn")`, exposes `projectVisibleVerifierInput` visible-only verifier projections (stripping hidden reasoning/scratchpads/private tool outputs/grader sidecars), and records schema-validated `BenchRepoAttemptRecord`s (including hardened-git diffs and Python before/after images); `--harvest-output <path>` emits strictly visible-only (`visibility === "agent"`, zero private/`grade_reason` leakage) admitted teacher distillation traces passing episode thrash, anti-reward-hacking patch/AST, and `<= 50%` student-lineage caps.
- **Refusal without a run mode:** Invoking `orvlet bench repo` without `--dry-run`, `--attempts-file`, `--live`, or an injected `RepoBenchExecutor` refuses cleanly with exit `1` rather than launching an engine or network request.
- **Live mode (`--live`, `bench-repo-live.ts`, `bench-repo-live-harvester.ts`, `#3409`, `#3431`):** Runs every (task, model) pair for real and scores it with the same `runRepoBenchShootout`. Each attempt gets a fresh single-commit workspace in the system temp directory: `git archive` of the task's `baseCommit` (else `--base-ref`, else the manifest's `baseRef`) from `--repo` (default the working directory), read with hardened Git (`trust: "read"`), then `git init/add/commit` with hardened Git (`internal-write`), so no remotes, hooks, later history or shared object store reach the model. The model works the task through this CLI's own `orvlet exec --json --mode edit --model <provider/model> --cwd <workspace> <prompt>` with the task's timeout; turns, tokens and failed tool calls come from its JSON events and `patchApplied` from `git status`. Before worktree cleanup, when `--record-attempts <path>` or `auditTeacherPatches` / `--protected-path` is active, `buildLiveExecutor` captures real hardened-git diffs and Python before/after images via `captureTeacherPatchEvidence`, audits protected paths (`evaluateAttemptIntegrity`), diff/AST reward-hacking rules (`auditTeacherPatch`), and any recorded live episode (`auditBenchEpisode`), failing closed on thrash or patch tampering even when the external verifier exited `0`. Recorded live attempts are written atomically via `O_EXCL` (`--record-attempts`) and fed into `auditAndHarvestLiveShootout`, which enforces post-edit pytest thrash filtering, anti-reward-hacking diff/AST locks, cloud-ceiling `internal_eval_only` quarantine, and the `<= 50%` student-lineage architecture cap before emitting visible-only, secret-redacted distillation traces. The task's `verifyCommand` runs under `orvlet sandbox --mode workspace-write --network off` with the task's timeout, and its `assertionPatterns` must match the output tail. The workspace is removed afterwards. `--live` cannot be combined with `--dry-run`, `--attempts-file`, `--seal-dir` or `--teacher-audit`; `--repo`, `--base-ref` and `--record-attempts` require `--live`. Hidden checks live only in the manifest's `verifyCommand`, never in the workspace.
- **History-to-task mode (`--history-file`, `bench-repo-history.ts` + `@orvlet/shared/cli-and-ops/repo-bench-history`):** Converts a JSON history of past fix commits into a golden-task `RepoBenchManifest` purely on CPU. Each task's `baseCommit` is the commit's parent (the pre-fix state), its `id` defaults to `history-<sha prefix>`, and its prompt carries only the subject, body and changed-file list — never the diff, so a task cannot leak its own solution. The `verifyCommand` is always supplied by the caller (`--verify-command`); history alone never invents one. The history file is runtime-validated against `repoBenchHistoryCommitSchema` (hex shas, non-empty subject, distinct parent, at most 100 commits) and the result is validated by `validateRepoBenchManifest` before being written exclusively to `--output`. Requires `--repo-name` and `--output`; cannot combine with `--manifest`, `--live`, `--attempts-file` or `--dry-run`. `--base-ref` sets the manifest's fallback base. Exit `0` on conversion, `1` on unreadable/invalid history or write failure, `2` on missing or conflicting flags.
- **Score-once `n=60` holdout certification mode (`--certify-holdout`, `--holdout-seal`, `bench-repo-certify.ts` + `@orvlet/services/eval/holdoutCertificationRunner`, `#3425`):** Runs `runHoldoutCertification` over a validated `n=60` partition and paired outcome bundle, acquiring an atomic `O_EXCL` certification lock, enforcing zero repo overlap and equal wall-time budgets via `scoreOnce`, persisting an immutable `0o444` `O_EXCL` seal via `@orvlet/shared/node/holdout-seal-store`, and enforcing cloud-ceiling `internal_eval_only` quarantine (refusing `--harvest-output` whenever a candidate or baseline arm is quarantined). Cannot combine with `--live`, `--dry-run`, `--history-file`, or `--attempts-file`.
- **Exit codes:** `0` dry-run validated or shootout completed with zero integrity tampering, `1` operational/manifest/integrity failure, `2` CLI usage or invalid flag value.

### 2. `orvlet review` Offline Diff Review Hook (`review/offline-diff-review.ts`)

```text
orvlet review --staged [--offline] [--diff-file <path>] [--fail-on-warnings] [--json] [--cwd <dir>]
orvlet review --branch <ref> [--offline] [--diff-file <path>] [--fail-on-warnings] [--json] [--cwd <dir>]
orvlet review --offline [--staged | --branch <ref>] [--diff-file <path>] [--fail-on-warnings] [--json] [--cwd <dir>]
```

- **Local model (row 3411).** `--local-model <id> --base-url http://127.0.0.1:<port>/v1` selects a single tool-free local review of `--staged` or `--branch <ref>`. See `specs/headless-cli.md` for its privacy limits, priority threshold and opt-in pre-commit hook.
- **Dispatch boundary:** Invocations passing `--offline`, `offline`, `--branch <ref>`, `--diff-file <path>`, `--fail-on-warnings`, or `--staged` (without `--local-model`, `--model` or `--base-url`) execute purely on CPU via `runOfflineDiffReview` with zero network sockets and zero model calls. Invocations requesting `--uncommitted`, `--base`, `--commit`, a `<from>..<to>` range, or `--staged --model <id>` retain existing agent-reviewed behavior (`specs/headless-cli.md`).
- **Secret redaction:** Added-line secret matches (`AKIA...`, PEM private keys, `ghp_...`, `sk-...`, `xoxb-...`) are masked to `[REDACTED_SECRET]` in both text and `--json` reports; raw diff contents and unredacted tokens are never written to `stdout` or `stderr`.
- **Exit codes:** `0` passed (`counts.error === 0` and either `counts.warning === 0` or `--fail-on-warnings` is unset), `1` warning failure under `--fail-on-warnings` or invalid CLI/Git/file input, `2` blocking error finding (`secret_leak` or `merge_conflict_marker`).

### 3. `orvlet claim verify-hardened` / `proof-ci` (`claim-proof-ci-command.ts`)

```text
orvlet claim verify-hardened <bundle.json> [--public-key-file <pem>] [--tolerance <num>]
                             [--registered-sha256 <hex>] [--verified-headers-file <path>]
                             [--prior-capsule-file <path>] [--prior-sha256 <hex>] [--json] [--cwd <dir>]
orvlet claim proof-ci <bundle.json> [--public-key-file <pem>] [--tolerance <num>] [--json] [--cwd <dir>]
```

- **Verified sections (fail-closed; at least one section required):**
  - `preRegisteredCapsule` (or standalone top-level `pre_registered_capsule` document paired with `--registered-sha256` and `--verified-headers-file`, plus optional `--prior-capsule-file` / `--prior-sha256`): validates `RFC-V02` `pre_registered_capsule`, `receipts`, `corrections`, and optional `prior` append-only history via `validatePreRegisteredCapsule`. Standalone `pre_registered_capsule` documents are also accepted directly by `orvlet claim validate` with the same pin flags.
  - `verifierHardening`: validates `auditSuite` (`hashUniqueAuditSuite`, `FM #51`), `sandboxProbes` (`verifySandboxProbes`, `FM #53c`), `isolatedWitness` (`verifyIsolatedWitness`, `FM #53c`), `speculativeReachability` (`resolveSpeculativePolicy` V1/V2 versioned digests + `validateSpeculativeReachability`, `FM #57`), and optional `stagingSnapshot` / `hubCommit` (`validateStagingSnapshot` + `verifyHubCommit`, supporting inline UTF-8 `files`, binary `filesBase64`, anti-TOCTOU `O_NOFOLLOW` on-disk `stageDir` capture, and real relative-import verification over `snapshot.read`).
  - `pairedBootstrap`: recomputes seeded paired-bootstrap CIs and exact two-sided McNemar p-values via `recomputePairedBootstrapCI` and `verifyClaimedPairedBootstrapCI`.
  - `componentReceipts`: validates runtime `loader`, `format`, `codePath`, and `sha256` tuples via `validateComponentReceipts`.
  - `holdoutSeal`: verifies a persisted `n=60` McNemar holdout seal file via `verifyImmutableHoldoutSeal` (`@orvlet/shared/node/holdout-seal-store`).
- **Exit codes:** `0` all present sections verified, `1` one or more verification gates failed, `2` invalid CLI arguments, unreadable/non-JSON file, or empty bundle without verifiable sections. In `--json` mode, `stdout` always receives a single valid JSON object.


## Verification Boundary

- **Executed (pure CPU):** Unit, behavior, and spawned-CLI subprocess tests in `apps/orvlet-cli/packages/cli/test/council-r2-seat3-cli.test.ts`, CLI TypeScript typecheck/build, `oxlint` (`0 warnings, 0 errors`), `node scripts/architecture/architecture-check.mjs check --changed`, and `pnpm run spec:lint`.
- **Not run in this pure-CPU pass:** Metal/MLX/CoreML/MPS inference or training, `swift test`, OrvletEngine daemon execution, and live Electron/Chromium windows.
