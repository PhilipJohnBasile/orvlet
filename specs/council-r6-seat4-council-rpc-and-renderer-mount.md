---
id: council-r6-seat4-council-rpc-and-renderer-mount
type: feature
status: active
title: Round 6 Seat 4 Typed Council JSON-RPC Protocol, Client Adapter, and Live Renderer Shell Mount
references:
  - standalone-desktop
  - council-r5-track1-localhost-and-shell-wiring
  - council-r3-wave-c-desktop-shell-and-runtime-hub
  - council-r3-native-macos-floor-and-rust-retrieval
---

# Round 6 Seat 4 Typed Council JSON-RPC Protocol, Client Adapter, and Live Renderer Shell Mount

## Goal

Connect the Local Host `CouncilHostRuntime` (`packages/server`) to the desktop renderer `WorkspaceCouncilHeaderSlot` (`packages/ui`) over a runtime-validated Zod v4 JSON-RPC 2.0 protocol (`packages/rpc`) and a browser-safe client adapter (`packages/client`), and expose a minimal optional `councilSlot` pass-through in `WorkspaceShellLayout` (`packages/ui/src/app-shell/WorkspaceShellLayout.tsx`) into `<WorkspaceHeader>`.

Covered parity ledger rows: `#3328`, `#3329`, `#3388`, `#3391`, `#3392`, `#3394`, `#3402`, `#3403`, and `#3406`.

## Architecture, State Ownership, and Layer Boundaries

```text
Renderer (packages/ui)
  WorkspaceShellLayout (optional councilSlot?: ReactNode)
    -> WorkspaceHeader (optional councilSlot?: ReactNode)
         -> WorkspaceCouncilHeaderSlot + WorkbenchCouncilDrawer
              -> useWorkbenchCouncilController
                   -> structural WorkbenchCouncilRuntimeClient
                        ^ implemented by
Client Adapter (packages/client)
  CouncilRuntimeClient (packages/client/src/councilRuntimeClient.ts)
    -> injectable CouncilRpcTransport { request(method, params), onNotification(handler) }
         ^ validated on both sides by
Protocol Contract (packages/rpc)
  councilRuntimeProtocol (packages/rpc/src/councilRuntimeProtocol.ts, Zod v4)
         v dispatched by
Local Host Router (packages/server)
  CouncilRpcRouter (packages/server/src/councilRpcRouter.ts)
    -> single owner: ICouncilHostRuntime (CouncilHostRuntime)
         ├── CouncilRuntimeHub (@orvlet/services/council-runtime)
         └── NativeRetrievalBridgeService (@orvlet/services/retrieval/nativeRetrievalBridgeService)
```

1. **Single owner per mutable concern:**
   - `ICouncilHostRuntime` (`CouncilHostRuntime` in `packages/server`) remains the sole mutable owner of workspace power/fleet hysteresis, local model routes, terminal fidelity state, session-import audit state, subagent breakers, and Tier-1/Tier-2 retrieval handles.
   - `CouncilRpcRouter` owns only JSON-RPC validation, method dispatch, error sanitization, and per-workspace notification forwarding; it does not mirror mutable runtime state or take ownership of disposing `ICouncilHostRuntime`.
   - `CouncilRuntimeClient` owns only client-side transport wiring, per-workspace subscription fan-out, and monotonic revision deduplication; it keeps no second source of truth.
   - `WorkspaceShellLayout` forwards an optional `councilSlot?: ReactNode` prop directly to `<WorkspaceHeader>` without altering any existing props, layout panels, or DOM structure when omitted.
2. **Strict package and layer boundaries:**
   - `packages/rpc/src/councilRuntimeProtocol.ts` imports only `zod`; it has zero imports from `@orvlet/shared`, `@orvlet/services`, `@orvlet/server`, `@orvlet/client`, or `@orvlet/ui`.
   - `packages/client/src/councilRuntimeClient.ts` imports only from `@orvlet/rpc`; it MUST NOT import `@orvlet/services` or `@orvlet/server` implementations and remains browser-safe with zero synchronous I/O.
   - `packages/server/src/councilRpcRouter.ts` imports schemas and error types from `@orvlet/rpc`, logger/error contracts from `@orvlet/services` public subpaths, and `ICouncilHostRuntime` from `./councilHostRuntime.js`.
   - `packages/ui` imports runtime clients only through structural props or browser-safe `@orvlet/client` adapters, never `@orvlet/services` or `@orvlet/server` implementations. All UI elements follow `DESIGN.md` semantic tokens (`text-ui-*`, zero raw hex/rgb/hsl, zero native `<select>`, English only).
3. **Strict workspace identity isolation:**
   - Canonical workspace key is `workspaceIdentity?.trim() || workspacePath.trim()`.
   - Local and remote workspaces sharing an identical `workspacePath` never merge snapshots, notifications, local model routes, session imports, or FIM retrieval handles.
   - Retrieval RPC methods additionally propagate optional `remoteSessionId` so session-level Tier-1 handles stay isolated.
   - `CouncilRuntimeClient` verifies that every RPC response and `council.snapshotChanged` notification carries the expected `workspaceKey`, dropping or rejecting cross-workspace mismatches fail-closed.

## Protocol Contract (`packages/rpc/src/councilRuntimeProtocol.ts`)

All wire payloads are validated at runtime with strict Zod v4 schemas:

- **Request methods (`COUNCIL_RPC_METHODS`):**
  - `council.getWorkspaceSnapshot` — fetch enriched `CouncilWorkspaceSnapshot` for a workspace scope.
  - `council.evaluatePowerBudget` — evaluate `#3406` power telemetry (plus optional governor config patch) and return `{ workspaceKey, decision }`.
  - `council.evaluateFleetCapacity` — evaluate `#3391` fleet concurrency and SSD wear plan and return `{ workspaceKey, plan }`.
  - `council.routeEffort` — route `#3392` reasoning effort for a task (plus optional solved-task efficiency recording) and return `{ workspaceKey, route, efficiency }`, where `efficiency` is `null` when no `solvedAttempts` are supplied. Invalid effort inputs return a structured `ok: false` route result rather than an RPC error; the routed result and efficiency are recorded in the workspace snapshot as `lastEffortRoute` / `lastEfficiency`.
  - `council.evaluateTerminalFidelity` — evaluate `#3394` quantization terminal fidelity guard and return `{ workspaceKey, assessment }`.
  - `council.switchLocalModel` — execute `#3388` atomic revision-checked live local model switch and return `{ workspaceKey, route }` (headers are never returned).
  - `council.sanitizeSessionImport` — execute `#3403` external transcript sanitization and return `{ workspaceKey, result, auditEvent }`.
  - `council.assembleFimContext` — execute `#3328` Tier-1 target-blind Anchor-0 FIM context assembly with control-token neutralization.
  - `council.validateAgentLocatorPath` — execute `#3329` out-of-tree Tier-2 index path validation, refusing repo-local paths, symlink escapes, `..` traversal, stale schemas, and `fim_anchor0` slot mixing.
- **Notifications (`COUNCIL_RPC_NOTIFICATIONS`):**
  - `council.snapshotChanged` — carries `{ workspaceKey, snapshot }` whenever the workspace's runtime snapshot advances to a strictly higher revision.

## Delivery, Failure Semantics, and Anti-Loop Invariants

1. **Event ordering and stale-result defense:**
   - `CouncilRpcRouter` attaches at most one `ICouncilHostRuntime.subscribeWorkspace` listener per watched `workspaceKey` (lazily attached upon explicit `watchWorkspace(scope)` or upon any valid RPC request targeting that scope).
   - Both `CouncilRpcRouter` and `CouncilRuntimeClient` enforce monotonic per-workspace revision ordering (`snapshot.revision > lastDeliveredRevision`) and synchronous re-entrancy guards so neither side can trigger duplicate or cyclic broadcast loops.
   - Delivery on desktop is continuous over the active RPC transport; reconnecting callers issue `council.getWorkspaceSnapshot` to reconcile state after re-subscribing.
2. **Fail-closed error mapping and zero secret leakage:**
   - Unknown methods fail closed with `COUNCIL_RPC_ERROR_CODES.METHOD_NOT_FOUND` (`-32601`).
   - Invalid params fail closed with `COUNCIL_RPC_ERROR_CODES.INVALID_PARAMS` (`-32602`) and expose only structural Zod paths and messages, never raw input values.
   - Disposed router or host runtime calls fail closed with `COUNCIL_RPC_ERROR_CODES.RUNTIME_DISPOSED` (`-32001`).
   - Tier-2 retrieval refusals map `NativeRetrievalError` to `COUNCIL_RPC_ERROR_CODES.RETRIEVAL_REFUSED` (`-32002`) with `data.retrievalCode`.
   - Local model switch rejections map to `COUNCIL_RPC_ERROR_CODES.MODEL_SWITCH_REFUSED` (`-32003`).
   - Neither `CouncilRpcRouter` nor `CouncilRuntimeClient` ever logs credentials, authorization headers, raw external session transcripts, or environment values.
3. **Disposal:**
   - `CouncilRpcRouter.dispose()` idempotently detaches all `ICouncilHostRuntime` workspace subscriptions and clears notification sinks.
   - `CouncilRuntimeClient.dispose()` idempotently detaches the transport notification listener, clears all workspace subscribers, and causes subsequent requests and subscriptions to fail closed.

## Verification Boundary

- **Executed (pure CPU):**
  - `pnpm exec tsx --test packages/server/test/council-r6-seat4-rpc-e2e.test.ts packages/server/test/council-r5-seat1-host-runtime.test.ts`
  - `TSX_TSCONFIG_PATH=packages/ui/tsconfig.json pnpm exec tsx --test packages/ui/test/council-r6-seat4-shell-mount.test.tsx packages/ui/test/council-r5-seat1-header-slot.test.tsx`
  - `pnpm exec tsc -b packages/rpc packages/server packages/client packages/ui`
  - `pnpm exec oxlint` on all created and modified files
  - `node scripts/architecture/architecture-check.mjs check --changed`
  - `pnpm run spec:lint`
- **Not run in this pure-CPU pass:** Live Electron/Chromium desktop window launch, GPU/Metal/MLX/CoreML/MPS execution, `swift test`, and live hardware telemetry.
