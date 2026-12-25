# Round 2 Wave B3 Council Runtime Service Wiring & English-Source Audit

## Goal

Define the Local Host runtime service adapters in `packages/services/src/council-runtime/` wiring the pure-CPU `@orvlet/shared` Round-1 hardening, guard, and CLI/ops contracts (`#3396`, `#3400`, `#3401`, `#3403`, `#3410`, `#3422`, `#3424`), alongside the `#3366` English-source audit classification.

## Ownership & Layer Boundaries

- **Single service adapters under `packages/services/src/council-runtime/`**:
  - `sessionImportGuardService.ts` (`#3403`): Local Host service adapter wrapping `@orvlet/shared/session-import-hardening`. Owns workspace-scoped `dotenv` project allowlists (keyed by `resolveWorkspaceKey({ workspacePath, workspaceIdentity })` — never merging remote workspaces by path alone), fail-closed external session payload stripping (`toolApprovals`, recipe secret values, runtime IDs), child-process `dotenv` leak scrubbing (`scrubChildSpawnEnvironment` / `filterChildSpawnEnvironment`), and bounded non-secret audit events.
  - `webSearchBridgeService.ts` (`#3384`): Local Host service adapter wrapping `@orvlet/shared/wave-a/websearch-bridge-and-live-switch` (`localWebSearchTool`, `translateWebSearchResponse`, `planPageFetch`) and `@orvlet/shared/web-search`. Owns workspace-scoped opt-in fake-IP TUN proxy policy (`Clash` / `sing-box` `198.18.0.0/15`, fail-closed by default when opt-in is `false`) and local Anthropic `WebSearch` server-tool routing to the configured local search provider with local result sealing.
  - `packages/services/src/model-provider/liveModelAliasRouter.ts` (`#3388`): Single-owner atomic local-model alias routing service keyed by `resolveWorkspaceKey` + optional `remoteSessionId`, wrapping `LiveLocalModelRoute`. Lets Codex CLI / local clients target the stable `"orvlet-local"` alias while hot-swapping the underlying local model mid-session without relaunch, preserving in-flight turn snapshot immutability, emitting typed change events without secrets, and enforcing generation + revision stale-switch guards.
  - `packages/services/src/system/macOsPowerThermalAdapter.ts` (`#3406`): Async-only macOS telemetry sampler (injected async `execCommand`, zero sync I/O) parsing `pmset -g batt` (AC vs. battery, charge %, low-power mode), `pmset -g`, and `pmset -g therm` / thermal pressure into `PowerTelemetryInput` for `@orvlet/shared/workbench/power-budget-governor`, wired into `powerFleetAndRoutingService.ts` (`sampleAndEvaluatePowerTelemetry`).
  - `powerFleetAndRoutingService.ts` (`#3406`, `#3391`, `#3392`, `#3388`, `#3394`): Local Host coordinator owning per-workspace power-budget governor hysteresis, fleet capacity / SSD wear planning, reasoning effort routing, terminal quantization fidelity gating, live local-model alias routing delegation (`LiveModelAliasRouter`), and async macOS telemetry evaluation (`MacOsPowerThermalAdapter`).
  - `subagentGuardService.ts` (`#3410`, `#3422`, `#3424`): Multi-session runtime service wrapping `@orvlet/shared/subagent-circuit-breaker` and `@orvlet/shared/agent-harness-guards`. Owns active per-subagent circuit breakers keyed by `subagentRunId` with sticky one-shot teardown callbacks (`pauseSubagent`, `abortTurn`, `terminateOwnedChildCommands`), plus per-episode harness guards: Token-0 `tools=[...]` schema immutability (`FM #78`), dispatch-time phase caps, intra-episode `reasoning_content` preservation vs. cross-turn `<think>` sanitization (`FM #76`), per-`edit_epoch` tool-argument deduplication including `run_pytest` (`FM #77`), atomic multi-file `edit_files_batch` staging/rollback, and `180 s` `Verify-Loop (K <= 3)` (`FM #71`).
  - `mcpSkillAndProfileService.ts` (`#3400`, `#3401`, `#3396`): Runtime coordinator wrapping `@orvlet/shared/cli-and-ops/mcp-skill-and-hooks`, `@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices`, `@orvlet/shared/cli-and-ops/engine-profile-router`. Owns workspace-scoped MCP `server:skill` slash-menu resolution and collision quarantine, fail-closed `PreSkillShellCommand` hook registration/dispatch, bounded 20 s async FIFO reads, save/resume notices, `OSC 7577` resume codec + `OSC7577_TOKEN` scrubbing, `models.classify()` normalization, 4-way transcript notice classification/migration, `blockedKind` dialog events, and context-aware `--profile fast` vs. `strict` routing with signed provenance receipts.
  - `index.ts`: Public barrel for the `council-runtime` service adapters.
- **No direct shared internals**: All shared imports use public `@orvlet/shared` or `@orvlet/shared/...` subpath exports. No synchronous I/O is used in any service path.

### Model-turn refusal accounting (FM #79, #3430)

A producer that owns assistant turn order selects `refusalAccounting: "model-turn"`
when opening an episode. It binds a nonnegative monotonic `modelTurn` when it
resolves the unchanged tools for a model request. Every tool in that response
carries the same binding separately from its arguments. Reopening the current
binding is idempotent. The guard rejects stale bindings and opening a new one
while it still owns unsettled tool tickets. A missing, stale or future binding
cannot dispatch or change episode counters.

The guard counts at most one refusal per bound turn toward the existing
eight-refusal abort. Every admitted tool still spends an individual phase
and tool-specific dispatch slot. A successful edit resets the stall streak
and invalidates old tickets. Repeated callbacks cannot reset it, and a reset
does not let the same model turn count twice. Legacy producers retain their
per-call accounting until they can supply model-turn identity.

### Visible-only verifier anti-leakage (FM #79, #3430)

`projectVisibleVerifierInput` (`@orvlet/shared/agent-harness-guards`, exposed through
`SubagentGuardService` and `CouncilRuntimeHub`) projects model messages and tool observations
strictly to agent-visible content before learned verifiers or recorders consume them. It strips
`reasoning_content`, `thinking`, `thought`, and `scratchpad` fields, removes `<think>`,
`<scratchpad>`, `<private>`, and `<hidden_reasoning>` spans (including unterminated spans),
drops every tool observation whose `visibility !== "agent"`, and removes hidden grader or oracle
sidecars (`grade_reason`, `gold_patch`, `hidden_tests`, `verifier_verdict`, and `private_*`).

## Failure, Security & Logging Semantics

- **Fail closed by default**:
  - External session imports exceeding 20 MiB, invalid JSON, or invalid/non-inert transcripts are refused with structured audit records.
  - Child-spawn `dotenv` filtering strips startup hooks (`NODE_OPTIONS`, `BASH_ENV`, `LD_*`, `DYLD_*`, etc.), secret keys, and unapproved ambient keys; trusted base keys always retain precedence.
  - Subagent circuit breakers trip stickily on turn, token, wall-clock, repeated tool failure, or clock/event anomalies and fire teardown callbacks at most once per `subagentRunId`.
  - `PreSkillShellCommand` hooks fail closed on deny, throw, timeout, or malformed verdict; FIFO reads fail cleanly with `FifoReadTimeoutError` at `timeoutMs` (`20_000 ms` default).
  - `engine-profile-router` refuses silent `fast` drift on strict-locked workloads unless `allowStrictOverride === true` and `overrideBy` is provided.
  - `webSearchBridgeService.ts` fails closed on `198.18.0.0/15` fake-IP TUN resolutions unless the workspace has explicitly opted in (`fakeIpProxy.enabled === true`) and the host supplies a matching `FakeIpMapping` with `enforcesPublicUpstream === true`; non-public/private/loopback/IP-literal fake-IP targets always fail closed.
  - `liveModelAliasRouter.ts` rejects stale `expectedRevision` or `expectedGeneration` switches, non-catalog targets, non-loopback endpoints, and transport-owned/invalid headers without disrupting active turns.
  - `macOsPowerThermalAdapter.ts` uses asynchronous command execution only (never `*Sync`) and conservative worst-level thermal classification.
- **Zero secret logging**: Audit records, typed alias change events, and `createServiceLogger` calls emit only counts, key names, profile names, workspace keys, model/endpoint IDs, and route revisions/generations — never raw transcript payloads, ambient `dotenv` values, `OSC7577_TOKEN`, route `headers` (`Authorization`), search `apiKey`s, sealed `encrypted_content`, or HMAC `signingSecret` values.

## `#3366` English-Source Audit Scope

- Inspect all non-receipt files flagged by `node scripts/check-english-source.mjs` and classify genuine untranslated product/UI strings separately from intentional CJK/Unicode tokenizer test fixtures, model protocol token literals, security sentinel regexes, and spec references. Do not modify Swift/Rust tokenizer or model fixtures.

## Verification Scope

- **Pure-CPU checks executed**: `tsx --test packages/services/test/council-r2-seat5-services.test.ts`, `tsc -b packages/services`, `oxlint` on `packages/services/src/council-runtime` and `packages/services/test/council-r2-seat5-services.test.ts`, `node scripts/architecture/architecture-check.mjs check --changed`, `pnpm run spec:lint`, and read-only `node scripts/check-english-source.mjs`.
- **Out of scope (pure-CPU constraint)**: Live Metal/MLX/CoreML/MPS inference or training, Swift GPU tests, and live Electron/Chromium launches.
