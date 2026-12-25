---
id: council-r6-seat5-proof-ci-integration-and-r7-discovery
title: Round 6 Seat 5 Proof-CI Integration Wiring and Round 7 Pure-CPU Discovery Sweep
type: verification-plan
status: active
references:
  - council-r5-track4-proof-ci-and-partial-closure-audit
  - council-r5-track5-production-build-and-regression-sweep
  - code-quality-gates
tags:
  - council-r6
  - proof-integrity
  - pure-cpu
  - integration-ci
  - discovery
---

# Round 6 Seat 5: Proof-CI Integration Wiring and Round 7 Pure-CPU Discovery Sweep

## 1. Goal and Scope

This specification defines Round 6 Seat 5 (`#3362` release integration wiring and Round 7 pure-CPU discovery) on base commit `e5bd3def2`.

### Part A: Proof-CI Integration Gate (`#3362`)

1. **`--mutants-only` mode in `scripts/check-proof-integrity-ci.mjs`:**
   - Adds an explicit `--mutants-only` boolean flag via `parseArgs` while leaving default (full-corpus) and `--receipts-dir` / `--strict-legacy` behavior 100% unchanged so `packages/shared/test/council-r5-seat4-proof-ci.test.ts` continues to pass untouched.
   - When `--mutants-only` is passed, the script executes Gate 2 (`mutantBattery()`): all 12 clean controls and all 12 known-dirty mutants (loader/format mismatch, loader/codePath contradiction, `#3285` GGUF-only mixed Inkling substitution, stale paired-bootstrap `ciLow`/`ciHigh`/`mcnemarPValue`, swapped manifest SHA-256, zero/failed/missing assertions with fabricated `passed: true`, duplicate probe body hash, and RFC-v02 capsule history rewrite).
   - Skips Gate 1 historical corpus enumeration (`docs/parity-workstreams/receipts/`) when `--mutants-only` is active, reporting `corpus: null` (or omitted/zeroed corpus scan metadata without reading git blobs) and setting `ok = rejected === mutants.length && mutants.length === 12` (every mutant has `controlPassed === true && rejected === true`). Exits `0` iff `12/12` controls pass and `12/12` mutants are rejected; exits `1` otherwise.
   - Keeps `scripts/check-proof-integrity-ci.mjs` at `<= 385` lines.

2. **Release Integration Wiring (`scripts/validate-integration.sh`):**
   - Adds an independent, offline, non-GPU `proof-integrity` check running `node scripts/check-proof-integrity-ci.mjs --mutants-only --json` through the existing `check` harness (which captures command, exit code, and stdout/stderr logs and sets `failed=1` on non-zero exit).
   - Ensures release integration CI independently enforces 100% rejection of `#3285`-style GGUF-for-MLX substitutions and synthetic dirty proof capsules without blocking on the 126 pre-existing broken historical JSON blobs in `docs/parity-workstreams/receipts/`.

3. **Workflow Verification (`tests/council-r6-seat5-proof-workflow.test.mjs`):**
   - Verifies `node scripts/check-proof-integrity-ci.mjs --mutants-only --json` exits `0` with `ok: true`, `rejected: 12`, `mutants.length === 12`, and `12/12` `controlPassed && rejected`.
   - Verifies `scripts/validate-integration.sh` parses cleanly (`bash -n`) and invokes `scripts/check-proof-integrity-ci.mjs --mutants-only --json` through its `check` helper.

### Part B: Deep Monorepo Pure-CPU Discovery Sweep

Executes read-only pure-CPU diagnostic sweeps (`0% GPU`: no Electron/Chromium launch, no Metal/MLX/CoreML/MPS execution, no `swift test`) across formatting (`pnpm run fmt:check`), unused code/exports (`pnpm run knip`), pure-CPU unit test suites across `packages/` and `apps/orvlet-cli/` and `tests/`, `scripts/audit-macos-deployment-floors.mjs --json` (`#3361` syntax-review and unguarded sites), the 126 historical broken JSON blobs reported by `check-proof-integrity-ci.mjs` (`#3362`), and any remaining pure-CPU wiring gaps. Findings and exact command outputs are recorded in `docs/parity-workstreams/round7-cpu-discovery-backlog-2026-11-30.md`, partitioned into 5 strictly disjoint Round 7 seats (or `ZERO_REMAINING_CPU_WORK` if everything is green).

## 2. Disjoint Ownership and Invariants

- **Owned files only:** `specs/council-r6-seat5-proof-ci-integration-and-r7-discovery.md`, `scripts/check-proof-integrity-ci.mjs`, `scripts/validate-integration.sh`, `docs/parity-workstreams/round7-cpu-discovery-backlog-2026-11-30.md`, and `tests/council-r6-seat5-proof-workflow.test.mjs`.
- **Single source of truth:** All component admissibility, statistical recomputation, capsule hashing, and mutant battery logic stays in `scripts/check-proof-integrity-ci.mjs` and `@orvlet/shared`; `scripts/validate-integration.sh` only invokes the CLI with `--mutants-only --json`.
- **Failure semantics:** Any missing/failing control or surviving mutant in `--mutants-only` exits `1` and sets `failed=1` in `scripts/validate-integration.sh`.

## 3. Verification Boundary

- **Executed (pure CPU):** `bash -n scripts/validate-integration.sh`, `node scripts/check-proof-integrity-ci.mjs --mutants-only --json`, `node --test tests/council-r6-seat5-proof-workflow.test.mjs`, `pnpm exec tsx --test packages/shared/test/council-r5-seat4-proof-ci.test.ts`, `pnpm exec oxlint`, `node scripts/architecture/architecture-check.mjs check --changed`, `pnpm run spec:lint`, plus read-only Round 7 discovery sweeps.
- **Unrun (0% GPU / host boundary):** Electron/Chromium runtime, Metal/MLX/CoreML/MPS GPU kernels, `swift test`, and full macOS release integration execution.

The packaged-offline qualification workflow runs the same proof-integrity mutant battery as
its own step after dependency installation and before preparing any release assets. A failed
control or surviving mutant prevents the package build. The hosted workflow stays manually
dispatched. The local integration check keeps its `--mutants-only --json` gate, while the
full committed corpus audit (`node scripts/check-proof-integrity-ci.mjs --json`) adjudicates
pre-existing historical non-JSON blobs strictly by exact path and raw-blob SHA-256 via
`scripts/proof-integrity-archived-non-json.json` (reporting them separately in
`corpus.archivedInvalidFiles` with `--strict-archived` available to fail closed on any
archived non-JSON entry). Any new or byte-modified invalid `.json` receipt, stale or
orphaned manifest entry, or schema/statistical/mutant failure still exits `1`.
