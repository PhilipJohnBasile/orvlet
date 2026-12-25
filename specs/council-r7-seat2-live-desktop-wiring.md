---
id: council-r7-seat2-live-desktop-wiring
type: feature
status: active
title: Round 7 Seat 2 Live Desktop Local Host Council Channel Wiring and Renderer App Mount
references:
  - standalone-desktop
  - council-r6-seat4-council-rpc-and-renderer-mount
  - council-r5-track1-localhost-and-shell-wiring
  - council-r3-wave-c-desktop-shell-and-runtime-hub
---

# Round 7 Seat 2 Live Desktop Local Host Council Channel Wiring and Renderer App Mount

## Goal

Wire the live council runtime end-to-end into both real Orvlet Hosts (`packages/desktop/src/host/index.ts` and `packages/server/src/stdioServices.ts`) over the existing `ServiceCollection.exposeOnChannelServer` / `ChannelServer` / `ChannelClient` / `ProxyChannel` RPC layer, and mount `<WorkspaceCouncilHeaderSlot>` into `<WorkspaceShellLayout councilSlot={councilSlot} />` inside `packages/ui/src/App.tsx` with graceful fallback when a test harness or older Host omits the channel.

Covered parity ledger rows: `#3328`, `#3329`, `#3388`, `#3391`, `#3394`, `#3402`, `#3403`, and `#3406`.

## Architecture, State Ownership, and Layer Boundaries

```text
Renderer App Root (packages/ui/src/App.tsx)
  -> useLiveWorkbenchCouncilClient (packages/ui/src/workbench-council/useLiveWorkbenchCouncilClient.ts)
       -> resolveCouncilChannelServiceFromAccessor + createCouncilChannelClient (@orvlet/client)
  -> councilSlot = <WorkspaceCouncilHeaderSlot workspace={...} runtimeClient={...} /> (when live)
  -> <WorkspaceShellLayout councilSlot={councilSlot} ... /> -> <WorkspaceHeader councilSlot={councilSlot} />

Browser-Safe Client Adapter (packages/client/src/councilChannelClient.ts)
  -> ProxyChannel.toService<ICouncilChannelService>(channelClient.getChannel("council:runtime"))
  -> CouncilChannelClient (implements full 8-operation + subscribe + dispose surface)
       ^ typed by browser-safe contract
Browser-Safe Contract (packages/services/src/council-runtime/councilChannelContract.ts, export @orvlet/services/council-channel)
  -> ICouncilChannelService = createServiceDescriptor<ICouncilChannelService>("council:runtime")
       ^ exposed automatically by ServiceCollection.exposeOnChannelServer(server, overrides)

Single-Owner Hosts:
  1. Electron Desktop Local Host (packages/desktop/src/host/index.ts)
       -> createLocalHostCouncilChannelService (@orvlet/services/council-runtime)
            ├── CouncilRuntimeHub (@orvlet/services/council-runtime)
            └── NativeRetrievalBridgeService (@orvlet/services/retrieval/nativeRetrievalBridgeService)
  2. Stdio / Remote Server Host (packages/server/src/stdioServices.ts)
       -> createCouncilChannelService (packages/server/src/councilChannelService.ts)
            -> CouncilRpcRouter -> single owner: ICouncilHostRuntime (CouncilHostRuntime)
```

1. **Single owner per Host process:**
   - Each Electron Desktop Local Host (`packages/desktop/src/host/index.ts`) creates and owns exactly one `LocalHostCouncilChannelHandle` (composing one `CouncilRuntimeHub` and one `NativeRetrievalBridgeService`) during `init-local`, registers `ICouncilChannelService`, `ICouncilRuntimeHub`, and `INativeRetrievalBridgeService` on `activeServices`, exposes `ICouncilChannelService` automatically via `services.exposeOnChannelServer(server, overrides)`, and disposes it idempotently during re-initialization, `disposeHostResources`, and `disposeHostResourcesBestEffort`.
   - Each stdio/remote Host (`packages/server/src/stdioServices.ts`) owns one `CouncilHostRuntime` and wraps it with `createCouncilChannelService` (`packages/server/src/councilChannelService.ts`), registering `ICouncilChannelService` on the returned `ServiceCollection`.
   - Neither `CouncilChannelClient` nor `useLiveWorkbenchCouncilClient` keeps a second mutable state store; the owning Host remains the single source of truth.
2. **Browser-safe contract and strict package boundaries:**
   - `packages/services/src/council-runtime/councilChannelContract.ts` is strictly browser-safe (zero `node:*` builtins, zero runtime implementations, zero edits to `packages/services/src/index.ts`) and is exported as `@orvlet/services/council-channel`.
   - `packages/desktop/src/host/index.ts` imports council modules exclusively through package subpaths (`@orvlet/services/council-channel`, `@orvlet/services/council-runtime`, `@orvlet/services/retrieval/nativeRetrievalBridgeService`), obeying `architecture-policy.yaml` restrictions against root barrel imports in `packages/desktop/src/host/**`.
   - `packages/client/src/councilChannelClient.ts` imports only `@orvlet/rpc`, `@orvlet/services/council-channel`, and `./councilRuntimeClient.js`.
   - `packages/ui/src/workbench-council/useLiveWorkbenchCouncilClient.ts` imports only `react`, `@orvlet/client`, and `./useWorkbenchCouncilController.js` — zero `@orvlet/services`, zero `@orvlet/server`, zero Node builtins, and zero repositories.
3. **Strict workspace identity isolation:**
   - Canonical workspace key is `workspaceIdentity?.trim() || workspacePath.trim()`.
   - Local and remote workspaces with identical filesystem paths never merge snapshots, dynamic snapshot streams, power/fleet hysteresis, local model routes, session imports, or Tier-1/Tier-2 retrieval handles.
   - Retrieval operations additionally propagate optional `remoteSessionId`.
   - In `App.tsx`, remote workspace targets (`Boolean(workspaceIdentity?.trim() || resolvedWorkspaceRemoteSessionId || workspaceRpcTarget.remoteTarget)`) resolve `ICouncilChannelService` strictly from `workspaceServices` when `workspaceRpcReady` is true and never fall back to the Local Host `services` accessor.

   - Renderer accessor (Dec 11 live-probe finding): `RemoteServiceAccess` in `packages/client/src/remoteServiceAccess.ts` exposes a `councilChannelService` proxy (`ProxyChannel.toService<ICouncilChannelService>(channelClient.getChannel("council:runtime"))`) so `resolveCouncilChannelServiceFromAccessor(workspaceServices)` resolves in the real app and `councilSlot` mounts. Before this the accessor had no such member, the hook returned null and the header slot never rendered.

   - Live power feed: when `LocalHostCouncilChannelOptions.powerSampler` is set (the desktop Local Host sets it on macOS: 30 s, balanced profile), each watched workspace is sampled on first watch and every interval through `MacOsPowerThermalAdapter` (local `pmset`, no network), evaluated by `CouncilRuntimeHub.evaluatePowerTelemetry`, and the latest real sample is attached to every snapshot as optional `powerSample` (`powerSource`, `batteryPercent`, `lowPowerMode`, `thermalState`, `sampledAt`). The timer is unref'd, cleared on dispose, never throws, and is off by default so tests stay deterministic. The renderer controller maps `powerSample` onto the power pill.

   - Live egress feed: `useCouncilEgressFeed` (`packages/ui/src/workbench-council/useCouncilEgressFeed.ts`) reads the Host's real outbound-connection audit log (`ISystemService.getNetworkAudit`, 500 entries, every 10 s while mounted) and the real `offlineMode` / `networkAuditLog` settings and passes `egressInput` to the header slot, so the Zero-Egress badge on the Egress and savings tab reflects this window's real connections (session = since this window opened; the loopback hosts never count as egress).

   - Live prompt-cache & harness telemetry feed (`#3407`, `#3428`): `useCouncilSessionTelemetryFeed` (`packages/ui/src/workbench-council/useCouncilSessionTelemetryFeed.ts`), mounted inside `WorkspaceCouncilHeaderSlot`, resolves the workspace-scoped `orvletAgentService` (strictly honoring `workspaceIdentity` isolation for remote workspaces without falling back to the Local Host), reads `readSessionDebug` and `readSessionMessages` for `activeSessionId`, refreshes on non-streaming `orvletAgentService.onDynamicConversationFrame` updates for `conversation/<activeSessionId>`, and feeds `promptCacheSummary` into `PromptCacheBreakInspectorPanel` and `telemetryTurns` into `HarnessPresetSwitcherCard` and `ZeroEgressAndSavingsHeader` whenever caller props do not override them. Selected harness tool-surface presets persist per canonical workspace key in `harnessPresetStorage.ts` across reloads.

## Channel Contract and Delivery Invariants

1. **Channel name and RPC surface (`ICouncilChannelService`, channel `"council:runtime"`):**
   - Exposes all 8 runtime-validated Zod v4 operations:
     - `getWorkspaceSnapshot`
     - `evaluatePowerBudget`
     - `evaluateFleetCapacity`
     - `evaluateTerminalFidelity`
     - `switchLocalModel`
     - `sanitizeSessionImport`
     - `assembleFimContext`
     - `validateAgentLocatorPath`
   - Exposes two `ProxyChannel`-compatible events:
     - `onSnapshotChanged: Event<CouncilSnapshotChangedNotification>` (global stream for watched workspaces)
     - `onDynamicSnapshotChanged(scope: CouncilWorkspaceScope): Event<CouncilSnapshotChangedNotification>` (workspace-scoped dynamic stream that subscribes lazily on first listener and detaches immediately on last listener or Host disposal)
   - Host lifecycle `dispose()` is retained on the Host-owned handle and is never exposed as an RPC method on `ICouncilChannelService`.
2. **Event ordering, anti-loop defense, and fail-closed security:**
   - Both Host channel services and `CouncilChannelClient` validate wire payloads with `@orvlet/rpc` Zod v4 schemas, enforce strictly monotonic per-workspace revisions (`snapshot.revision > lastDeliveredRevision`), guard against synchronous re-entrant broadcast loops, and drop or reject cross-workspace mismatches fail-closed.
   - Error messages are sanitized to redact bearer tokens, API keys, secrets, and passwords before crossing the RPC boundary or reaching logs.
   - Deserialized `ChannelClient` errors reconstruct `CouncilRpcError` preserving structured `code` and `data` (`INVALID_PARAMS`, `RETRIEVAL_REFUSED`, `MODEL_SWITCH_REFUSED`, `RUNTIME_DISPOSED`).
   - Disposing the Host channel service detaches all dynamic workspace subscriptions, disposes tracked retrieval handles and `CouncilRuntimeHub`, and causes subsequent RPC requests and subscriptions to fail closed with `COUNCIL_RPC_ERROR_CODES.RUNTIME_DISPOSED`.
3. **Graceful renderer fallback and React 19 StrictMode safety:**
   - `resolveCouncilChannelServiceFromAccessor` safely inspects `IServiceAccessor` / `ServiceCollection` / `IChannelClient` inputs, explicitly rejecting catch-all disconnected remote placeholder proxies and returning `null` when the channel is unavailable.
   - When `useLiveWorkbenchCouncilClient` returns `null`, `App.tsx` passes `councilSlot={undefined}` to `<WorkspaceShellLayout />`, preserving 100% compatibility with minimal unit test mocks and older Hosts.
   - `useLiveWorkbenchCouncilClient` recreates its client cleanly across React 19 StrictMode effect double-invocation and disposes active subscriptions on unmount or workspace channel change.

## Verification Boundary

- **Executed (pure CPU, 0% GPU):**
  - `pnpm exec tsx --test packages/desktop/test/council-r7-seat2-host-channel.test.ts packages/server/test/council-r6-seat4-rpc-e2e.test.ts packages/server/test/council-r5-seat1-host-runtime.test.ts`
  - `TSX_TSCONFIG_PATH=packages/ui/tsconfig.json pnpm exec tsx --test packages/ui/test/council-r7-seat2-app-wiring.test.tsx packages/ui/test/council-r6-seat4-shell-mount.test.tsx packages/ui/test/council-r5-seat1-header-slot.test.tsx`
  - `node scripts/verify-pure-cpu-bundles-and-suites.mjs --check-exports --json`
  - `pnpm exec tsc -b packages/rpc packages/services packages/client packages/server packages/ui packages/desktop`
  - `pnpm exec oxlint` on all created and modified files
  - `node scripts/architecture/architecture-check.mjs check --changed`
  - `pnpm run spec:lint`
- **Not run in this pure-CPU pass:** Live Electron/Chromium window launch, real `utilityProcess.fork()` IPC, Metal/MLX/CoreML/MPS, `swift test`, and live model inference.
