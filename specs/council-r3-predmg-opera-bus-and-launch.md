---
id: council-r3-predmg-opera-bus-and-launch
type: module-design
status: active
title: Opera Gate, Sandbox Council, TaskRealtimeBus Metrics, and Launch Packet
references:
  - standalone-desktop
  - release-distribution
  - transcript-failure-audit
  - command-sandbox
---

# Opera Gate, Sandbox Council, TaskRealtimeBus Metrics, and Launch Packet

## Goal

Define the pure-CPU contracts, single owners, failure semantics, and verification scope for Track 4 of the Round-3 5-Member Pure-CPU Engineering Council (`#3365`, `#3366`, `#3367`, and the 100 `Blocked on owner` rows):

1. **`#3365` — In-Loop `<1 ms` Opera Verification Gate & Kernel-Sandboxed Multi-CLI Council** (`packages/shared/src/wave-a3/opera-verifier-and-sandbox-council.ts`):
   - Sub-millisecond pure-CPU candidate action/diff validation (`evaluateOperaGate`) enforcing forbidden path/symlink escape rejection, secret/credential leak scanning, protected verifier/test tamper guards, hunk/file-scope invariants, and fail-closed `budget_exceeded` enforcement when measured latency exceeds `budgetMs`.
   - Kernel-sandboxed multi-CLI Council contract (`buildSeatbeltCouncilProfile`, `evaluateCouncilQuorum`) emitting deterministic macOS Seatbelt (`.sb`) profile strings (default-deny network, explicit workspace read/write allowlists, explicit denial of `~/.ssh`, `~/.aws`, `~/.gnupg`, Keychain, and credential files) and blinded multi-seat quorum aggregation with tie/dissent audit trails.
2. **`#3366` / `#3492` — `TaskRealtimeBus` Runtime Instrumentation** (`packages/desktop/src/main/taskRealtimeBusMetrics.ts` + surgical hook in `packages/desktop/src/main/taskRealtimeBus.ts`):
   - Pure-CPU in-memory tracker (`TaskRealtimeBusMetrics`) recording per-channel published, delivered, and dropped event counts, active subscriber counts, queue high-water marks, bounded-ring-buffer `p50`/`p95`/`p99` delivery latency histograms, and sliding-window broadcast-loop anomaly detection.
   - **Broadcast-loop discrimination (`#3492`):** High-throughput monotonic single-owner forward streaming (such as lease-owned `stream_mirror` token ops exceeding 50 ops/sec and authorized monotonic `relay_owner` deliveries) MUST NOT false-trigger `loopDetected`. Genuine feedback loops still trigger `loopDetected = true` when a burst reaches `loopBurstThreshold` within `loopWindowMs` across any of: (a) self-triggered echoes (`originHostId === targetHostId`, excluding monotonic `relay_owner` forward relays), (b) non-monotonic/duplicate sequence replays (`sequence <= lastSequence`), (c) repeated duplicate event/request echo drops (`duplicate_event_id` / `duplicate_request`), or (d) multi-origin ping-pong oscillation (distinct `originHostId` hosts alternating on the same channel/scope).
   - Clean integration with `TaskRealtimeBus` (preserving single ownership of leases, stream batching, replay, and message routing) plus an attachable `instrumentTaskRealtimeBus()` wrapper for external/test instrumentation.
3. **`#3367` — NEP-Lite Launch Pack, README/Download Overhaul Plan & Reproducible Systems-Paper Scaffold** (`docs/parity-workstreams/nep-lite-and-systems-paper-scaffold-2026-11-30.md`):
   - Concrete launch readiness checklist separating verified `main` readiness from owner-credential release publishing steps, reproducible systems-paper outline and artifact manifest grounded in checked-out pure-CPU modules/crates, and a two-cohort external pilot protocol with opt-in local-only export.
4. **100 `Blocked on owner` Ranked Action Sheet** (`docs/parity-workstreams/owner-unblock-action-sheet-2026-11-30.md`):
   - Grounded in `node scripts/owner-unblock-preflight.mjs --json` against ledger `v1372`, ranking all 100 blocked rows from fastest local checks through medium hardware/app checks to external accounts/signing with zero secret leakage.

## Ownership & Layer Boundaries

- **Pure domain logic (`packages/shared/src/wave-a3/opera-verifier-and-sandbox-council.ts`)**: Stateless validation, Seatbelt profile generation, and quorum evaluation with zero filesystem, network, Electron, or GPU dependencies. Reuses `isSecretFilePath`, `isOrvletWriteProtectedPath`, and `SECRET_TOKEN_SHAPES`.
- **Main-process bus metrics (`packages/desktop/src/main/taskRealtimeBusMetrics.ts`)**: Self-contained bounded-memory tracker (`<= 320` lines) with zero Electron imports or synchronous I/O.
- **Main-process realtime coordinator (`packages/desktop/src/main/taskRealtimeBus.ts`)**: Retains single ownership of host registration, task run leases, stream mirror batching, and cross-window routing; records bus events into `TaskRealtimeBusMetrics` without altering routing semantics or adding broadcast loops.

## Failure & Security Semantics

- **Fail closed on Opera gate violations**: Invalid payloads, path traversals (`..`, NUL bytes, symlink escapes, workspace root escapes), secret paths or credential patterns, protected test/verifier tampering, scope-budget overruns, and `elapsedMs > budgetMs` (`budget_exceeded`) produce `passed: false` (blocking in `enforce` mode, recorded without masking in `advisory` mode).
- **Kernel sandbox defaults**: `buildSeatbeltCouncilProfile` always starts with `(version 1)` and `(deny default)`, denies outbound/inbound network unless explicitly opted in, and explicitly denies reads/writes to `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/Library/Keychains`, and secret file patterns even when a workspace read allowlist is granted.
- **Runnable profile (row 3365)**: the default profile denies even process exec, so no CLI can start under it. The opt-in `runnable` option (`orvlet council sandbox-profile --runnable`) adds only process exec/fork, metadata reads, read access to system tool and library directories (`/usr`, `/bin`, `/sbin`, `/System`, `/Library/Frameworks`, `/private/etc`, dyld cache, `/dev`) and writes to `/dev/null`. Workspace writes (none in `read-only` mode), the secret denials and the network default are unchanged and still come last in the profile, so they win. `packages/shared/test/council-seatbelt-runnable.row3365.test.ts` proves this against the real kernel with `sandbox-exec` (macOS only): workspace reads succeed, writes inside and outside the workspace fail with EPERM, `~/.ssh` and `.env` reads fail, and a loopback connection fails. Running real Claude Code / Codex / OpenCode / ACP seats under it is not covered and needs their signed-in CLIs.
- **Blinded quorum integrity**: `evaluateCouncilQuorum` rejects duplicate seat IDs, empty verdicts, unblinded cross-seat identity leaks, or quorum shortfalls (`validSeats < quorumThreshold`), and records explicit ties and minority dissents.
- **Bounded bus metrics memory**: `TaskRealtimeBusMetrics` uses fixed-capacity ring buffers for latency samples and loop-detection timestamps; high-volume traffic never causes unbounded growth or blocks the Main event loop.

## Verification Scope

- Pure-CPU TypeScript/Node tests (`packages/desktop/test/council-r3-seat5-opera-and-bus.test.ts` and `packages/desktop/test/sessionMessageRouting.test.ts`), `tsc -b packages/shared packages/desktop`, `oxlint`, `node scripts/architecture/architecture-check.mjs check --changed`, `pnpm run spec:lint`, and `node scripts/owner-unblock-preflight.mjs --json`.
- Excluded under 0% GPU policy: Electron/Chromium launches, Metal/MLX/CoreML/MPS runs, and `swift test`.
