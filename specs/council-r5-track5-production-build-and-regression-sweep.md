---
id: council-r5-track5-production-build-and-regression-sweep
type: verification-plan
status: active
title: Round 5 Track 5 Pure-CPU Production Bundle Build and Monorepo Regression Sweep
references:
  - standalone-desktop
  - council-r3-native-macos-floor-and-rust-retrieval
  - council-r3-wave-c-desktop-shell-and-runtime-hub
  - council-r4-wave-a4-frontier-models-steering-and-long-context
tags:
  - council-r5
  - pure-cpu
  - build-verification
  - regression-sweep
  - package-exports
---

# Round 5 Track 5: Pure-CPU Production Bundle Build and Monorepo Regression Sweep

## 1. Goal and Scope

This specification defines Round 5 Seat 5 (`Track 5: Full Production Bundle & Monorepo Pure-CPU Regression Sweep`) on base commit `5ab48e701`.

The deliverable establishes an asynchronous, deterministic, 0%-GPU verification harness (`scripts/verify-pure-cpu-bundles-and-suites.mjs`) and executes a repeatable production-build and regression sweep across:

1. **Package subpath export resolution audit:** Verifies that every subpath export declared in `packages/shared/package.json`, `packages/services/package.json`, and `packages/ui/package.json` resolves to an existing regular file inside its package directory without wildcards or path traversal, failing closed on any dangling export.
2. **Round 1–4 pure-CPU council suites:** Manifests and executes all 20 Round 1–4 TypeScript/TSX council suites (`tsx --test`) across `packages/shared`, `packages/services`, `packages/ui`, `packages/desktop`, and `apps/orvlet-cli`, plus tracks the two pure-CPU Rust retrieval crates (`orvlet-fim-retriever`, `orvlet-agent-locator`) under `packages/desktop/native/orvlet-engine/rust/`.
3. **Pure-CPU production bundle builds:** Executes `pnpm run build:bootstrap`, `pnpm --dir apps/orvlet-cli/packages/cli run build`, and `pnpm --dir extensions/vscode run build`, recording exact exit codes, durations, and emitted artifact sizes without launching Electron or running DMG/signing steps.
4. **Core governance and security pure-CPU suites:** Executes `pnpm run test:vendor-removal`, `pnpm run test:vendor-removal:cli`, `pnpm run test:english`, `pnpm run test:public-export`, and `pnpm run test:release`.

## 2. Non-Negotiable 0% GPU & Disjoint Ownership Boundaries

- **0% GPU policy:** No Electron or Chromium launch, no Metal/MLX/CoreML/MPS execution, no `swift test`, and no `bundle:desktop` DMG or code-signing runs.
- **Disjoint ownership:** Only the four Track 5 files (`specs/council-r5-track5-production-build-and-regression-sweep.md`, `scripts/verify-pure-cpu-bundles-and-suites.mjs`, `docs/parity-workstreams/pure-cpu-build-and-regression-report-2026-11-30.md`, and `tests/council-r5-seat5-bundle-verify.test.mjs`) are created; `package.json`, `packages/`, `apps/`, and `docs/parity-data/` remain untouched.
- **Async-only I/O:** `scripts/verify-pure-cpu-bundles-and-suites.mjs` uses only `node:fs/promises` and asynchronous `node:child_process` (`execFile`) with zero synchronous filesystem or process calls, and stays `<= 320` lines.
- **Honest fail-closed reporting:** Every export check, test suite, and build command reports its real exit code, duration, and pass/fail/skip counts without masking pre-existing failures.

## 3. CLI Interface (`scripts/verify-pure-cpu-bundles-and-suites.mjs`)

- `--list --json`: Prints the structured manifest of all 20 Round 1–4 JS/TS council suites, both pure-CPU Rust crates, the three audited `package.json` export manifests, production bundle commands, and governance suites, verifying whether each listed path exists on disk.
- `--check-exports --json`: Audits 100% of `exports` entries in `packages/shared/package.json`, `packages/services/package.json`, and `packages/ui/package.json`. Resolves string and conditional object targets against each package root, flags missing files, non-files, wildcards, and escaping paths, and exits `1` whenever `totalDangling > 0`.
- `--run-council-tests --json`: Executes all 20 Round 1–4 `tsx --test` suites sequentially with `--test-reporter=tap` (using `TSX_TSCONFIG_PATH=packages/ui/tsconfig.json` for `packages/ui/test/*.test.tsx`), parses per-suite pass/fail/skip test counts and durations, and exits `1` if any suite fails or is missing.
- Optional `--root <dir>`: Overrides the repository root for isolated fixture testing (defaults to the repository root relative to the script).

## 4. Verification Boundary

- **Executed (pure CPU):** `node --test tests/council-r5-seat5-bundle-verify.test.mjs`, `pnpm exec oxlint`, `node scripts/architecture/architecture-check.mjs check --changed`, `pnpm run spec:lint`, `--check-exports --json`, `--run-council-tests --json`, `cargo test` on the two Rust retrieval crates, production pure-CPU builds, and all five governance suites.
- **Unrun (0% GPU / host boundary):** Electron/Chromium window launches, Metal/MLX/CoreML/MPS GPU execution, `swift test`, and `bundle:desktop` DMG packaging or notarization.
