---
id: council-r3-native-macos-floor-and-rust-retrieval
type: module-design
status: active
title: Round-3 Native macOS 15/26/27 Deployment-Floor Auditor and Pure-CPU Rust Retrieval Bridge
references: [standalone-desktop, tier1-fim-rust-retrieval, council-r2-wave-a2-serving-proxy-cua-and-macos, claim-capsules-and-verifier-receipts, orvlet-engine-language-model-provider-v153-row-1412]
tags: [council-r3, macos-deployment-floor, rust-retrieval, fim, agent-locator, pure-cpu]
---

# Round-3 Native macOS 15/26/27 Deployment-Floor Auditor and Pure-CPU Rust Retrieval Bridge

## 1. Goal and Scope

This specification defines Round-3 Seat 4 (`Track 3: Pure-CPU Native Prep`) covering two disjoint pure-CPU deliverables grounded in the checked-out repository:

1. **8-Package macOS 15/26/27 Static Deployment-Floor Auditor (`#3361`)**:
   - `scripts/audit-macos-deployment-floors.mjs`: a read-only, asynchronous Node.js CLI (`--json` and `--markdown`) composing `@orvlet/shared/wave-a/cua-shield-and-macos-floor` (`auditMacOSFloor`) with macOS 26.0+ and macOS 27.0+ symbol catalogs across all eight `Package.swift` SwiftPM packages under `packages/desktop/native/` (`orvlet-engine`, `orvlet-engine-client`, `orvlet-engine-language-model`, `model-vault`, `isolated-vm-workspace`, `ssh-secure-enclave`, `shortcuts`, `widgets`).
   - `docs/parity-workstreams/macos-15-26-deployment-floor-audit-2026-11-30.md`: factual static audit report recording exact declared minimums, guarded vs. unguarded macOS 26/27 API usage sites with suggested `@available` guards, and the 8x3 pass/blocker matrix.
2. **Pure-CPU Native Rust Retrieval Bridge and Holdout Evaluator (`#3328`, `#3329`)**:
   - `packages/services/src/retrieval/nativeRetrievalBridgeService.ts` (`INativeRetrievalBridgeService` / `NativeRetrievalBridgeService`): Local Host service owning workspace-scoped Tier-1 FIM Anchor-0 context assembly + incremental handle lifecycle (`#3328`), Tier-2 out-of-tree Agent Locator containment + Anchor-0 slot isolation (`#3329`), and deterministic paired-bootstrap holdout evaluation.

## 2. Ownership, State, and Layer Boundaries

- **One owner**:
  - `scripts/audit-macos-deployment-floors.mjs` is a stateless, read-only CLI inspection tool; `@orvlet/shared/wave-a/cua-shield-and-macos-floor` remains the single pure lexical/manifest floor parser.
  - `NativeRetrievalBridgeService` in `packages/services/src/retrieval/nativeRetrievalBridgeService.ts` is the single Local Host owner of workspace-keyed Tier-1 incremental retrieval handles, per-workspace `RecentEdits` ring buffers, latency telemetry, and Tier-2 out-of-tree index path admission.
- **Workspace identity**:
  - Every stateful or filesystem-addressed operation resolves `workspaceKey = resolveWorkspaceKey({ workspacePath, workspaceIdentity })` (`workspaceIdentity?.trim() || workspacePath`), combined with `remoteSessionId ?? ""` when present. Remote workspaces and distinct remote sessions never merge state or share a Tier-1 handle or Tier-2 SQLite index merely because `workspacePath` strings match.
- **Explicit layer boundaries**:
  - `NativeRetrievalBridgeService` lives in `packages/services/src/retrieval/` and imports only public `@orvlet/shared` and `@orvlet/shared/*` subpaths (`@orvlet/shared/fim-context-packer`, `@orvlet/shared/fim-dialect-matrix`, `@orvlet/shared/claim-capsule`) plus `#src/descriptors.js`, `#src/logger/serviceLogger.js`, and asynchronous `node:fs/promises` / `node:path` / `node:crypto` / `node:perf_hooks`. Zero synchronous I/O is permitted.
- **Explicit time and handle ordering**:
  - Tier-1 incremental handles are keyed by `(workspaceKey, remoteSessionId, canonicalTargetPath, importAnchorDigest)`. Changing workspace identity, remote session, active target file, or import anchor releases any superseded handle and creates a fresh handle. Bounded LRU eviction deterministically calls `adapter.releaseHandle(handleId)` once.

```text
editor / agent caller
  -> NativeRetrievalBridgeService (resolveWorkspaceKey + session scope)
     ├── Tier-1 FIM (#3328): target-blind handle update/query -> packContext (1.2K..3.4K, <=2 MiB, <=420 lines)
     │     + neutralizeControls -> Anchor-0 prompt + p95 <= 5 ms telemetry (zero Tier-2 access)
     └── Tier-2 Locator (#3329): async lstat/realpath out-of-tree guard + schema check
           -> hybrid_graph / bm25_symbol_baseline localization (forbidden from Anchor-0 FIM slot)
```

## 3. 8-Package macOS 15/26/27 Static Deployment-Floor Auditor (`#3361`)

- **Scanned packages**: `orvlet-engine`, `orvlet-engine-client`, `orvlet-engine-language-model`, `model-vault`, `isolated-vm-workspace`, `ssh-secure-enclave`, `shortcuts`, `widgets`.
- **Two-tier availability analysis**:
  - **Manifest boundary**: Extracts the Swift tools version and reads both the displayed platform clause and normalized floor from the parsed `platforms: [.macOS(...)]` declaration. Comments and strings in neighboring declarations cannot supply the displayed clause. Any target OS strictly below the declared manifest floor is `blocked` (`below_manifest_floor`).
  - **macOS 27.0+ symbol pass**: Uses `auditMacOSFloor` with the macOS 27 symbol catalog (`variant.displayName`, `LanguageModelExecutor`, `LanguageModelExecutorGenerationRequest`, `LanguageModelExecutorGenerationChannel`, `LanguageModelCapabilities`) requiring `@available(macOS 27.0, *)` or `#available(macOS 27.0, *)` when targeting macOS 15 or macOS 26.
  - **macOS 26.0+ symbol pass**: Scans macOS 26 symbols (`FoundationModels`, `SystemLanguageModel`, `LanguageModelSession`, `SpeechAnalyzer`, `SpeechModule`, `SpeechTranscriber`, `DictationTranscriber`, `AttributeScopes.SpeechAttributes.TimeRangeAttribute`, `MTL4CommandQueue`, `MTL4CommandAllocator`, `MTL4CommandBuffer`, `MTL4ArgumentTable`, `MTL4ArgumentTableDescriptor`, `MTL4CommitOptions`). The pass uses the same lexical availability scopes as the macOS 27 pass with a threshold of 26 and an explicit catalog, and treats `#if canImport(<Module>)` as guarding only the corresponding `import <Module>` statement (runtime API references inside that block still require `@available` or `#available`).
  - **Swift literals and interpolation**: Scan executable interpolation expressions inside regular, raw, and multiline strings at their source lines. Ignore literal text, including nested literals and extended regex literals. Unclosed lexical scopes remain unresolved, without clearing review entries based on adjacent lines. Markdown reports package floors and findings from the current scan.
- **Non-equivalence boundary**: Static source and manifest passes never substitute for `otool -l` `minos` binary inspection, Developer ID signing/notarization, or real runtime launches and inference on macOS 15, macOS 26, and macOS 27 hardware.

## 4. Pure-CPU Native Rust Retrieval Bridge and Holdout Evaluator (`#3328`, `#3329`)

### 4.1 Tier-1 Inline FIM Route (`#3328`)

- **Target-blindness & canonical sibling admission**: Canonicalizes relative repository paths, rejects NUL/control characters or `..` traversal, and strips `targetPath` from sibling updates before indexing so target buffer mutations never leak into Anchor-0 sibling selection.
- **Anchor-0 packing & control neutralization**: Composes `@orvlet/shared/fim-context-packer` (`packContext`, `RecentEdits`) with `@orvlet/shared/fim-dialect-matrix` (`neutralizeControls`, `formatFim`). Enforces the `1,200`–`3,400` token budget, `<= 2 MiB` per-file byte limit, `<= 420`-line full-source vs. focused excerpt clipping, `<|file_sep|>` framing, and multi-pass stripping of FIM/Qwen/DeepSeek/Mellum/`<think>`/`<tool_call>`/NUL sentinels.
- **Latency budget**: Records pure-CPU assembly duration per workspace and evaluates sliding `p50Ms` / `p95Ms` against the `#3328` `<= 5 ms` p95 budget.

### 4.2 Tier-2 Out-of-Tree Agent Locator Route (`#3329`)

- **Fail-closed `repo_local_index_poisoning_refused`**: Asynchronously inspects `workspacePath` and `indexPath` via `lstat` and `realpath` (walking every prefix component to detect leaf or intermediate symlinks and resolving non-existent leaf paths through their deepest existing ancestor). Refuses with `repo_local_index_poisoning_refused` whenever:
  1. `workspacePath` or `indexPath` is relative or contains `..` traversal,
  2. any existing component of `indexPath` is a symbolic link, or
  3. the resolved `indexPath` equals or resides inside the resolved `workspacePath`.
- **Schema & slot isolation**: Refuses mismatched/stale `schemaVersion` (`stale_index_schema_refused`) and refuses any request attempting `destinationSlot: "fim_anchor0"` (`tier2_anchor0_slot_forbidden`).

### 4.3 Pure-CPU Paired Holdout Evaluators (`#3328`, `#3329`)

- **Tier-2 (`#3329`)**: Computes paired `MRR`, `precision@5` (`|top5 ∩ relevant| / min(5, |relevant|)` plus raw `/ 5`), and deterministic 2,000-resample paired-bootstrap 95% CIs comparing `hybrid_graph` against `bm25_symbol_baseline`, plus optional `@orvlet/shared/claim-capsule` ranker lookup scanning (`scanRankerSourceForBenchmarkLookup`) and unseen-repo/post-cutoff partition minimums (`>= 5` repos, `>= 50` cases). Promotion requires `mrrLiftPoints >= 5.0`, `candidatePrecisionAt5 >= 0.60`, `mrrCi95Lower > 0`, and zero anti-Goodhart findings.
- **Tier-1 (`#3328`)**: Computes paired mean lift and deterministic 2,000-resample paired-bootstrap 95% CIs over baseline completion scores, requiring `liftPoints >= 2.0`, `ci95Lower > 0`, and (when supplied) `p95LatencyMs <= 5.0` and `kvPrefixHitRate >= 0.75`.

## 5. Failure, Security, and Logging Semantics

- All service diagnostics log exclusively through `createServiceLogger("NativeRetrievalBridgeService")` using non-secret metadata (workspace key, handle ID, counts, latencies, and refusal codes) — never raw source code, prompt text, or credentials.
- All invalid budgets, oversized files, symlinked or in-tree Tier-2 index paths, stale schemas, and cross-slot violations fail closed with typed errors.

## 6. Verification Boundary

- **Executed pure-CPU checks**: `cargo test` on `orvlet-fim-retriever` and `orvlet-agent-locator`, `node scripts/audit-macos-deployment-floors.mjs --json`, `pnpm exec tsx --test packages/services/test/council-r3-seat4-retrieval-and-macos.test.ts`, `pnpm exec tsc -b packages/services`, `pnpm exec oxlint` on changed `.mjs`/`.ts` files, `node scripts/architecture/architecture-check.mjs check --changed`, and `pnpm run spec:lint`.
- **Unrun checks (0% GPU / host boundary)**: Metal/MLX/CoreML/MPS execution, `swift test`, `otool -l` inspection of packaged `.dmg` artifacts, and live Electron or signed macOS 15/26/27 launches.
