---
id: council-r3-wave-c-desktop-shell-and-runtime-hub
type: feature
status: active
title: Round 3 Wave C Desktop Workbench Shell Integration, Badges, Controller Hook, and Unified CouncilRuntimeHub
references:
  - council-r2-wave-b2-ui-panels
  - council-r2-wave-b3-service-wiring
  - council-r2-wave-a1-engine-telemetry-and-differentiators
  - council-r2-wave-a2-serving-proxy-cua-and-macos
  - council-cpu-workbench-differentiators
---

# Round 3 Wave C Desktop Workbench Shell Integration, Badges, Controller Hook, and Unified CouncilRuntimeHub

## Goal

Define the pure-CPU Local Host runtime composition (`PowerFleetAndRoutingService` and `CouncilRuntimeHub`) in `packages/services/src/council-runtime/` and the mount-ready desktop workbench shell surface (`useWorkbenchCouncilController`, `TerminalFidelityBadge`, `PowerAndFleetStatusPill`, and `WorkbenchCouncilDrawer`) in `packages/ui/src/workbench-council/`.

Covered parity ledger rows: `#3388`, `#3391`, `#3392`, `#3394`, `#3402`, `#3404`, `#3406`, `#3407`, `#3408`, `#3411`, and `#3428`.

## Architecture, State Ownership, and Layer Boundaries

```text
UI input / telemetry -> single owner (CouncilRuntimeHub / child service) -> validation -> workspace state transition -> immutable snapshot / listener fanout
```

1. **One owner per mutable concern:**
   - `PowerFleetAndRoutingService` (`packages/services/src/council-runtime/powerFleetAndRoutingService.ts`) owns workspace-scoped power-budget hysteresis state (`#3406`), fleet concurrency capacity and SSD wear plans (`#3391`), task-aware reasoning-effort and LoopCD routing records (`#3392`), solved-task efficiency snapshots (`#3392`), live per-turn local-model routes (`#3388`), and terminal quantization fidelity assessments (`#3394`).
   - `CouncilRuntimeHub` (`packages/services/src/council-runtime/councilRuntimeHub.ts`) is the single-owner Local Host runtime facade composing `ISessionImportGuardService`, `ISubagentGuardService`, `IMcpSkillAndProfileService`, and `IPowerFleetAndRoutingService`. It owns per-workspace monotonic snapshot revisions, workspace-indexed subagent/episode membership, re-entrancy-safe listener delivery, and deterministic disposal (`dispose()`).
   - `useWorkbenchCouncilController` (`packages/ui/src/workbench-council/useWorkbenchCouncilController.tsx`) owns UI presentation state per workspace (active drawer tab, drawer open state, controlled trajectory selection/forking, composer reclaim/plain-text draft state, prompt cache selection, egress rate-card choice, harness preset override, interactive caution acknowledgment, and per-site web-fetch permission store) and projects live hub snapshots through a thin, structural `WorkbenchCouncilRuntimeClient` interface.
   - `WorkbenchCouncilDrawerAndBadges` (`packages/ui/src/workbench-council/WorkbenchCouncilDrawerAndBadges.tsx`) renders pure presentation surfaces (`TerminalFidelityBadge`, `PowerAndFleetStatusPill`, and `WorkbenchCouncilDrawer`) mounting the Wave B2 panels (`PromptCacheBreakInspectorPanel`, `TrajectoryTimeTravelPanel`, `ZeroEgressAndSavingsHeader`, and `ComposerReclaimAndTableCopyControls`) alongside `FleetCapacityPlannerCard` (`#3391`), `HarnessPresetSwitcherCard` (`#3428`), `AutonomousShellQuantGuardBanner` (`#3394`), and `WebFetchOriginScopePill` (`#3402`).
2. **Strict workspace identity isolation:**
   - Every workspace-scoped map in both services and UI hooks keys strictly on `resolveWorkspaceKey({ workspacePath, workspaceIdentity })` (`workspaceIdentity?.trim() || workspacePath`). Remote and local workspaces that share a filesystem path never merge state, snapshots, subscriptions, or live model routes.
3. **Strict package and layer boundaries:**
   - `packages/services/src/council-runtime/` imports shared contracts exclusively via public `@orvlet/shared` and `@orvlet/shared/...` subpaths (`@orvlet/shared/workbench/power-budget-governor`, `@orvlet/shared/wave-a/fleet-capacity-and-effort-router`, `@orvlet/shared/wave-a/websearch-bridge-and-live-switch`, `@orvlet/shared/wave-a/quant-badges-holo4-and-vault`).
   - `packages/ui/src/workbench-council/` imports ONLY React, UI primitives, and pure browser-safe `@orvlet/shared` subpaths. It MUST NOT import `@orvlet/services`, repositories, runtime implementations, or Node-only modules (`node:*`). `ICouncilRuntimeHub` satisfies `WorkbenchCouncilRuntimeClient` structurally without cross-layer implementation imports.
   - Zero synchronous I/O, zero telemetry uploads, zero hidden network retries, and zero GPU/Electron/MLX execution.

## Behavioral Contracts and Failure Semantics

### 1. `PowerFleetAndRoutingService` (`#3406`, `#3391`, `#3392`, `#3388`, `#3394`)

- **Power-Budget Governor (`#3406`):** Preserves per-workspace hysteresis (`pausedForBatteryFloor`, `pausedForThermalCritical`, `sleepAssertionActive`, `lastMode`) across calls to `evaluatePowerTelemetry`. Battery-floor pauses require recovery to `resumeAtOrAbovePercent` or AC restoration; thermal-critical pauses hold across `serious` until `fair`/`nominal`; overnight sleep assertions require explicit `overnightApproved: true` inside the configured window.
- **Fleet Capacity & SSD Wear (`#3391`):** Wraps `planFleetConcurrencyCapacity`; invalid, stale, or budget-exceeding SSD counters or negative RAM headroom fail closed with `verdict: "red"` and `maxAdditionalSessions: 0`.
- **Reasoning-Effort & LoopCD Router (`#3392`):** Wraps `routeTaskReasoningEffort` and `evaluateSolvedTaskEfficiency`; mechanical tasks reject non-`none` overrides (`mechanical_task_requires_none`), LoopCD only activates on `final_answer` or `tool_call` spans with thinking excluded, and zero-solve batches return `null` per-solve ratios.
- **Immutable Per-Turn Local-Model Switching (`#3388`):** Wraps `LiveLocalModelRoute` per workspace. `beginLocalModelTurn` returns a frozen turn binding that stays immutable even if `switchLocalModel` advances the route mid-turn. Stale `expectedRevision` or non-catalog targets throw fail-closed errors. Header values are never logged and are omitted from workspace summary snapshots.
- **Terminal Quantization Fidelity Guard (`#3394`):** Wraps `classifyTerminalQuantizationFidelity` and `evaluateTerminalQuantizationBakeOff`. Sub-3-bit checkpoints (`effectiveBitsPerWeight < 3`), invalid metadata, or observed unsafe shell outcomes classify as `unsafe_for_autonomous_shell` with `autonomousShellAllowed: false` and `admissionDecision: "block"`. Unverified or below-gate `>= 3`-bit checkpoints classify as `caution` with `autonomousShellAllowed: false` and `admissionDecision: "warn"`. Only verified `terminal_safe` checkpoints return `autonomousShellAllowed: true` and `admissionDecision: "allow"`.
- **Logging:** Uses `createServiceLogger("PowerFleetAndRoutingService")` and logs only workspace keys, mode/verdict names, model IDs, revisions, and numeric metrics — never secrets, auth headers, or credentials.

### 2. `CouncilRuntimeHub`

- Composes `SessionImportGuardService`, `SubagentGuardService`, `McpSkillAndProfileService`, and `PowerFleetAndRoutingService` behind `ICouncilRuntimeHub` (`createServiceDescriptor<ICouncilRuntimeHub>("council:runtime-hub")`).
- Exposes `getWorkspaceSnapshot(scope)`, `subscribe(scope, listener)`, `dispose()`, `isDisposed()`, and workspace-scoped actions across all four child services.
- **Broadcast-loop prevention & stale-revision defense:** Each workspace carries a monotonically increasing `revision`. Listener fanout coalesces re-entrant notifications, enforces a bounded flush cap to break cyclic listeners, isolates listener exceptions, and tracks each subscription's last delivered revision so duplicate or out-of-order snapshots are never delivered.
- **Safe disposal:** `dispose()` is idempotent, removes all subscribers, disposes tracked subagent breakers/episodes and `PowerFleetAndRoutingService` state, and makes subsequent mutating actions and `subscribe()` calls fail closed with a disposed error.

### 3. `useWorkbenchCouncilController`, `WorkbenchCouncilDrawerAndBadges`, and Companion Panels

- **`useWorkbenchCouncilController`:** Maintains workspace-keyed workbench slices (`cache-inspector` | `trajectory` | `egress-savings` | `capacity` | `presets` | `composer-controls`), immutable trajectory branch switching/scrubbing/forking, Esc-to-reclaim handling, plain-text mode toggle, table copy dispatch, harness preset selection (`#3428`), fleet capacity planning state (`#3391`), interactive caution confirmation (`#3394`), per-site web-fetch origin allowlist (`#3402`), and live hub subscription with stale-workspace and stale-revision guards. Exports an optional `WorkbenchCouncilControllerProvider` / `useWorkbenchCouncilContext` pair.
- **`FleetCapacityPlannerCard` (`#3391`):** Pure-CPU presentation card backed directly by `planFleetConcurrencyCapacity` (`@orvlet/shared/wave-a/fleet-capacity-and-effort-router`) displaying resident model weights, `N × context × KiB/tok` KV cache budgets, reserved/sidecar UMA budget, fit/overcommit status badge, lane selector (`SegmentedControl`, zero `<select>`), and live `GiB/hr` SSD write-amplification gauge with an accessible `role="alert"` warning whenever UMA headroom or SSD wear breaches budget (or input fails validation).
- **`TerminalFidelityBadge` & `AutonomousShellQuantGuardBanner` (`#3394`):** Semantic fidelity badge (`Terminal safe`, `Caution (unverified)`, `Unsafe for autonomous shell`) plus interactive guard banner that hard-blocks autonomous shell execution for `unsafe_for_autonomous_shell` (<3 bpw, invalid metadata, or observed unsafe outcomes) with no bypass, and requires explicit interactive confirmation before enabling autonomous shell execution for `caution` checkpoints (resetting confirmation whenever checkpoint identity/verdict changes).
- **`WebFetchOriginScopePill` (`#3402`):** Compact per-site Always-Allow web-fetch scoping pill backed by `@orvlet/shared/workbench/composer-reclaim-and-scoping` (`grantAlwaysAllowWebFetch`, `revokeWebFetchOrigin`) that normalizes exact `http`/`https` origins, lets users grant and revoke per-origin rules, and rejects wildcards, non-http(s) schemes, embedded credentials, and malformed URLs fail-closed with an accessible `role="alert"` message.
- **`PowerAndFleetStatusPill` (`#3406`, `#3391`):** Compact rounded pill displaying AC/Battery/Thermal governor mode and model tier, active vs. safe concurrency lanes, and SSD wear-budget verdict/rate.
- **`WorkbenchCouncilDrawer`:** Accessible tabbed workbench drawer using `DESIGN.md` semantic color tokens and `text-ui-*` typography, sentence-case English labels, zero native `<select>` elements, zero raw hex/rgb colors, WAI-ARIA `tablist`/`tab`/`tabpanel` keyboard navigation (`ArrowLeft`, `ArrowRight`, `Home`, `End`, keeping `cache-inspector` -> `trajectory` first and `composer-controls` last), header status badges, and live mounting of `PromptCacheBreakInspectorPanel`, `TrajectoryTimeTravelPanel`, `ZeroEgressAndSavingsHeader`, `FleetCapacityPlannerCard`, `HarnessPresetSwitcherCard`, `ComposerReclaimAndTableCopyControls`, `WebFetchOriginScopePill`, and `AutonomousShellQuantGuardBanner`.

## Verification Boundary

- **Executed (pure CPU):**
  - `pnpm exec tsx --test packages/services/test/council-r3-seat3-runtime-hub.test.ts packages/services/test/council-r2-seat5-services.test.ts`
  - `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/council-r12-seat5-ui-wiring.test.tsx packages/ui/test/harness-preset-switcher.row3428.test.tsx packages/ui/test/council-r2-seat4-ui.test.tsx packages/ui/test/council-r3-seat3-wave-c.test.tsx packages/ui/test/council-r5-seat1-header-slot.test.tsx`
  - `pnpm exec tsc -b packages/ui`
  - `pnpm run lint && pnpm run architecture:check && pnpm run spec:lint`
- **Not run in this pure-CPU pass:** Live Electron/Chromium window mounting, Metal/MLX/CoreML/MPS GPU execution, `swift test`, and real macOS IOPMAssertion/SSD SMART hardware probes.
