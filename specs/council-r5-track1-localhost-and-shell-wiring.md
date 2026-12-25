---
id: council-r5-track1-localhost-and-shell-wiring
type: feature
status: active
title: Round 5 Track 1 Local Host Stdio Runtime Wiring and Desktop Workspace Header Council Slot
references:
  - standalone-desktop
  - council-r3-wave-c-desktop-shell-and-runtime-hub
  - council-r3-native-macos-floor-and-rust-retrieval
  - council-r2-wave-b2-ui-panels
  - council-r2-wave-b3-service-wiring
---

# Round 5 Track 1 Local Host Stdio Runtime Wiring and Desktop Workspace Header Council Slot

## Goal

Wire the pure-CPU Wave C runtime composition (`CouncilRuntimeHub`) and native retrieval bridge (`NativeRetrievalBridgeService`) into the live Local Host stdio service container (`packages/server`), and expose an optional, mount-ready desktop workspace header slot (`WorkspaceCouncilHeaderSlot` in `packages/ui/src/workbench-council/` + `councilSlot?: ReactNode` on `WorkspaceHeader.tsx`) without breaking any existing callers or architectural boundaries.

Covered parity ledger rows: `#3328`, `#3329`, `#3388`, `#3391`, `#3392`, `#3394`, `#3402`, `#3403`, `#3404`, `#3406`, `#3407`, `#3408`, `#3410`, `#3411`, `#3422`, `#3424`, and `#3428`.

## Architecture, State Ownership, and Layer Boundaries

```text
stdio Local Host container (stdioServices.ts)
  -> single owner: CouncilHostRuntime (packages/server/src/councilHostRuntime.ts)
       ├── CouncilRuntimeHub (@orvlet/services/council-runtime)
       └── NativeRetrievalBridgeService (@orvlet/services/retrieval/nativeRetrievalBridgeService)

Desktop workspace chrome (WorkspaceHeader.tsx)
  -> optional councilSlot?: ReactNode
       -> WorkspaceCouncilHeaderSlot (packages/ui/src/workbench-council/WorkspaceCouncilHeaderSlot.tsx)
            ├── PowerAndFleetStatusPill (#3406, #3391)
            ├── TerminalFidelityBadge (#3394)
            └── toggle button -> WorkbenchCouncilDrawer (backed by useWorkbenchCouncilController)
```

1. **Single owner per mutable concern:**
   - `CouncilHostRuntime` (`ICouncilHostRuntime`, descriptor `"council:host-runtime"`) owns exactly one `CouncilRuntimeHub` and one `NativeRetrievalBridgeService` per Local Host stdio server instance created by `createStdioServices`.
   - `createStdioServices` registers `ICouncilHostRuntime`, `ICouncilRuntimeHub`, and `INativeRetrievalBridgeService` on the returned `ServiceCollection` without altering any existing service descriptors, authority-mode parsing, or remote network setup, and returns `councilHostRuntime` alongside `{ authorityModeParseResult, services }`.
   - `WorkspaceCouncilHeaderSlot` delegates UI presentation state (`activeTab`, drawer open/closed state, trajectory controls, composer reclaim state, rate-card selection, and live snapshot projection) to a single `useWorkbenchCouncilController` instance (or caller-provided `WorkbenchCouncilController`).
   - `WorkspaceHeader` remains a thin layout bar that accepts an optional `councilSlot?: ReactNode` and renders zero extra wrapper DOM nodes when omitted.
2. **Strict workspace identity isolation:**
   - Every workspace-scoped operation keys on `resolveWorkspaceKey({ workspacePath, workspaceIdentity })` (`workspaceIdentity?.trim() || workspacePath`), and retrieval operations further isolate distinct `remoteSessionId` scopes (`${workspaceKey}::session:${remoteSessionId}`).
   - Remote workspaces and local workspaces with matching filesystem paths never merge session-import allowlists, subagent circuit breakers, teardown registrations, power/fleet hysteresis, local model routes, terminal fidelity state, or Tier-1 FIM handles.
   - Subagent runs bind to their owning `workspaceKey`; cross-workspace step observations or teardown registrations targeting another workspace's `subagentRunId` fail closed.
3. **Strict package and layer boundaries:**
   - `packages/server/src/councilHostRuntime.ts` imports services exclusively via public subpaths (`@orvlet/services/council-runtime`, `@orvlet/services/retrieval/nativeRetrievalBridgeService`, `@orvlet/services/logger/serviceLogger`, `@orvlet/services`) and `@orvlet/shared` subpaths. Zero synchronous I/O, zero circular dependencies, and zero secret or credential header logging.
   - `packages/ui/src/workbench-council/WorkspaceCouncilHeaderSlot.tsx` and `packages/ui/src/WorkspaceHeader.tsx` import only React, UI primitives, icons, and pure browser-safe `@orvlet/shared` types. UI MUST NOT import `@orvlet/services` or `@orvlet/server` implementations; runtime interactions pass exclusively through the structural `WorkbenchCouncilRuntimeClient` / callback props.
   - UI strictly adheres to `DESIGN.md`: semantic tokens only, zero hardcoded hex/rgb/hsl colors, zero native `<select>` elements, `text-ui-*` typography scale, accessible WAI-ARIA roles and labels, and English-only interface strings.

## Behavioral Contracts and Failure Semantics

### 1. `CouncilHostRuntime` (`packages/server/src/councilHostRuntime.ts`)

- **Session Import & Safe Child Env (`#3403`):**
  - `sanitizeSessionImport(request)` validates active lifecycle state and delegates to `CouncilRuntimeHub.importExternalSession`, stripping forged approvals, recipes, and runtime identities while recording non-secret audit summaries.
  - `setProjectDotenvAllowlist(params)` configures workspace-scoped project `.env` allowlists.
  - `buildSafeChildEnv(request)` delegates to `CouncilRuntimeHub.filterChildSpawnEnvironment`, dropping unapproved, secret-like, invalid, and startup-hook environment variables without logging secret values.
- **Subagent Circuit Breaker & One-Shot Teardown (`#3410`, `#3422`, `#3424`):**
  - `registerSubagentTeardown(params)` binds one or more teardown callbacks to `(workspaceKey, subagentRunId)` and returns an idempotent unregister handle. Cross-workspace registration for an already-owned `subagentRunId` fails closed.
  - `recordSubagentStep(params)` lazily initializes the workspace's subagent circuit breaker on first observation (using provided limits or safe defaults, anchored at `startMs ?? event.nowMs`) and observes the step event via `CouncilRuntimeHub`. When the circuit trips, registered teardowns execute at most once with per-callback error isolation so one failing callback never blocks sibling cleanup.
- **Power/Fleet, Effort Routing, Live Model Switching & Terminal Fidelity (`#3406`, `#3391`, `#3392`, `#3388`, `#3394`):**
  - `evaluatePowerAndFleet(request)` applies optional power-governor config patches, evaluates power telemetry with per-workspace hysteresis, and plans fleet concurrency/SSD wear capacity.
  - `routeEffort(request)` evaluates task-aware reasoning effort & LoopCD gating (`#3392`) and optionally records solved-task efficiency ratios.
  - `configureLocalModelRoute(scope, params)`, `beginLocalModelTurn(scope, alias?)`, and `switchLocalModel(scope, target, expectedRevision, traceId?)` manage immutable per-turn local model bindings (`#3388`) with fail-closed stale-revision and non-catalog rejection and zero header-secret logging.
  - `evaluateTerminalFidelity(scope, params)` classifies quantization checkpoints (`#3394`) and blocks autonomous shell execution for sub-3-bit or unsafe models.
- **Native Retrieval Bridge (`#3328`, `#3329`):**
  - `recordFimRecentEdit(scope, hunk)` and `assembleFimContext(request)` manage target-blind Anchor-0 FIM context assembly, control-token neutralization, and per-workspace/session handle tracking for clean disposal.
  - `validateAgentLocatorPath(params)` enforces asynchronous `lstat`/`realpath` out-of-tree containment, rejects repo-local index poisoning, symlink escapes, `..` traversal, stale schema versions, and `destinationSlot: "fim_anchor0"` slot mixing.
- **Snapshots, Subscriptions, and Idempotent Disposal:**
  - `getWorkspaceSnapshot(scope)` returns a frozen workspace snapshot combining `CouncilRuntimeHub` state with retrieval telemetry metadata (never raw file contents or secrets).
  - `subscribeWorkspace(scope, listener)` streams workspace-scoped enriched snapshots with monotonic revisions and broadcast-loop protection inherited from `CouncilRuntimeHub`.
  - `dispose()` is idempotent, clears teardown registries and tracked retrieval handles across every touched workspace/session, disposes `CouncilRuntimeHub`, and causes subsequent mutating calls and `subscribeWorkspace` calls to fail closed with a disposed error.

### 2. `WorkspaceCouncilHeaderSlot` & `WorkspaceHeader` (`packages/ui`)

- **`WorkspaceCouncilHeaderSlot`:**
  - Renders a compact workspace-header strip (`data-testid="workspace-council-header-slot"`) with `PowerAndFleetStatusPill`, `TerminalFidelityBadge`, and an accessible disclosure button (`data-testid="workspace-council-drawer-toggle"`, `aria-expanded`, `aria-controls`) that defaults to closed (`initialOpen = false`) unless explicitly opened.
  - Opening the toggle mounts `WorkbenchCouncilDrawer` inside a `bg-popover border-popover-border rounded-xl shadow-md` panel (`data-testid="workspace-council-drawer-panel"`), exposing all four Wave B2/C tabs (`Cache inspector`, `Trajectory`, `Egress & savings`, `Composer controls`) backed by `useWorkbenchCouncilController`.
  - A crowded bar can hide the Council toggle only while a visible More menu contains an enabled Workbench council action. Wide headers and simplified remote controls keep the toggle when that route is unavailable.
  - Selecting Council waits for More to release its focus trap, then opens the drawer and focuses its active tab. Closing returns focus to the visible toggle or, while it is collapsed, to More in that same window bar.
  - Pressing `Escape` inside the drawer closes it, except when an inner control (such as `#3402` Esc-to-reclaim in `ComposerReclaimAndTableCopyControls`) already handled the event (`event.defaultPrevented`).
- **`WorkspaceHeader`:**
  - Adds an optional `councilSlot?: ReactNode` prop rendered in the header actions area inside a `[app-region:no-drag]` container (`data-testid="workspace-header-council-slot"`) only when provided. Omitting `councilSlot` preserves 100% existing DOM structure and caller compatibility.

## Verification Boundary

- **Executed (pure CPU):**
  - `pnpm exec tsx --test packages/server/test/council-r5-seat1-host-runtime.test.ts`
  - `TSX_TSCONFIG_PATH=packages/ui/tsconfig.json pnpm exec tsx --test packages/ui/test/council-r5-seat1-header-slot.test.tsx packages/ui/test/council-r3-seat3-wave-c.test.tsx`
  - `pnpm exec tsc -b packages/server packages/ui`
  - `pnpm exec oxlint` on all created and edited files
  - `node scripts/architecture/architecture-check.mjs check --changed`
  - `pnpm run spec:lint`
- **Not run in this pure-CPU pass:** Live Electron/Chromium desktop window launch, GPU/Metal/MLX/CoreML/MPS execution, `swift test`, and real hardware power/SSD SMART telemetry.
