# Dynamic On-Demand Vision Encoder Residency

Status: Implemented (policy, residency controller, MLX vision skip/mount/evict wiring, GGUF `mmproj` on-demand attach + `lab_gguf_model_detach_vision`, EngineStatus telemetry, and automated tests; live real-checkpoint VLM wall-clock reload measurements pending real VLM weights).

## Scope

Multimodal models typically attach a vision encoder (an MLX vision tower or a GGUF `mmproj*.gguf` projector) for the entire lifetime of the loaded chat model, holding hundreds of megabytes to several gigabytes of unified GPU memory even across long stretches of text-only turns.

This specification defines **Dynamic On-Demand Vision Encoder Residency**:
- Keeps MLX vision towers and GGUF `mmproj` projectors at **0 resident GPU/unified bytes** during text-only turns when active.
- Loads/attaches the vision encoder on first image arrival.
- Evicts the vision encoder back to **0 resident bytes** after an idle TTL expires or under macOS memory pressure, **without corrupting, clearing, or trimming active text KV caches**.
- Cleanly reloads the vision encoder on subsequent image turns and exposes residency and reclaimed-byte telemetry in `EngineStatus`.

Primary implementation files:
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineOnDemandVisionResidency.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineVisionLoader.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/MLXEngine.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineModelHost.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/GGUFEngine.swift`
- `packages/desktop/native/orvlet-engine/Sources/CLabGGUF/include/lab_gguf.h`
- `packages/desktop/native/orvlet-engine/Sources/CLabGGUF/lab_gguf.cpp`
- `packages/shared/src/orvlet-engine-vision-residency.ts`
- `packages/shared/src/orvlet-engine.ts`

## Policy (`OnDemandVisionResidencyPolicy`)

Configured via `EngineOptions.visionResidencyPolicy` (default: `.autoTightFit` with `idleEvictSeconds = 60`):

| Mode | Behavior |
| --- | --- |
| `alwaysResident` | Disables on-demand eviction; MLX vision tower / GGUF `mmproj` loads eagerly at model load and stays resident until unload. |
| `onDemand` | Always starts with 0 resident vision bytes (`unloaded`), mounts on first image arrival, and evicts after `idleEvictSeconds` idle or memory pressure. |
| `autoTightFit` (default) | Activates on-demand residency automatically when a multimodal model is a tight fit in the active memory budget, and keeps the vision encoder resident when abundant headroom exists. |

### Tight-Fit Decision Rule (`autoTightFit`)

Given `totalModelBytes`, `visionWeightsBytes`, and `budgetBytes` (plus optional `availableBytes`):
- If `visionWeightsBytes == 0`, on-demand residency does not apply.
- Otherwise, `autoTightFit` enables on-demand residency when either:
  - Remaining headroom after loading the full multimodal model (`budgetBytes - totalModelBytes`) is below `tightFitHeadroomRatio` (default `0.25` of `budgetBytes`) or below `minimumHeadroomBytes` (default `4 GiB`), **or**
  - `availableBytes` is reported and `totalModelBytes + minimumHeadroomBytes > availableBytes`.
- `idleEvictSeconds` is bounded to `0.05...86_400` seconds (default `60.0` seconds).

## State Machine & Ownership

`NativeMLXEngine` is the single owner of `EngineOnDemandVisionResidencyController` for the loaded multimodal model slot. The controller is destroyed and all timers are cancelled on `unloadOwned()`.

### States

```text
unloaded  --(first image arrival)-->  loading  --(mount succeeds)-->  resident
resident  --(idle TTL / pressure)-->  evicted
evicted   --(next image arrival)--->  loading  --(mount succeeds)-->  resident
loading   --(mount fails)---------->  previous state (unloaded or evicted, residentBytes == 0)
```

### Invariants

1. **Zero bytes during text-only turns**:
   - When `effectiveOnDemand == true`, initial model load leaves the controller in `.unloaded` with `residentBytes == 0`.
   - MLX loads the text trunk via `.language` with `OrvletSkippedWeights` skipping all `NativeSafetensorsIndex.isVisionTensor(_:)` tensors so vision tensors are never materialized in GPU/unified memory.
   - GGUF loads the base model with `attachVisionOnDemand: true`, skipping eager `lab_gguf_model_attach_vision(...)` so `mtmd_context` holds 0 bytes until an image arrives.
   - Capability reporting (`acceptsImages == true`, `/v1/models` `"vision"`) remains enabled so image requests are admitted and trigger on-demand loading rather than being rejected as text-only.
2. **Load on first image arrival**:
   - `beginImageTurn()` checks residency. If `.unloaded` or `.evicted`, it transitions to `.loading`, invokes the backend mount closure (MLX vision container load or GGUF `attachVision`), measures `lastReloadLatencyMs`, increments `loadCount`, sets `residentBytes = visionWeightsBytes`, updates `peakResidentBytes`, updates `lastUsedAt`, and transitions to `.resident`.
   - Active image turns increment an active pin counter (`activeImageTurns`) and cancel any pending idle-eviction timer.
3. **Evict to 0 bytes on idle TTL or memory pressure**:
   - When `endImageTurn()` brings `activeImageTurns` back to `0`, if a memory-pressure eviction was deferred during the turn it runs immediately; otherwise an idle timer is scheduled for `idleEvictSeconds`.
   - On idle TTL expiration or `handleMemoryPressure(level: .warning | .critical)` while `activeImageTurns == 0` and state is `.resident`:
     - Invokes the backend unmount closure (dropping the MLX on-demand vision container + `Stream.gpu.synchronize()` + `Memory.clearCache()`, or calling `lab_gguf_model_detach_vision(pointer)` on GGUF).
     - Sets `residentBytes = 0`.
     - Increments `evictionCount` by `1`.
     - Adds the freed `visionWeightsBytes` to cumulative `reclaimedBytes`.
     - Records `lastEvictionReason` (`"idle_ttl"`, `"memory_pressure_warning"`, `"memory_pressure_critical"`, or `"manual"`).
     - Transitions to `.evicted`.
4. **Active-turn safety**:
   - Memory pressure arriving while `activeImageTurns > 0` never tears down the in-use vision encoder; it records a deferred eviction reason and executes the eviction immediately upon `endImageTurn()`.
5. **Text KV cache preservation**:
   - MLX: the primary text `container` and `NativePromptReuse` entries (tokens, KV arrays, boundaries, and leases) are never cleared, trimmed, or modified by mounting or evicting the on-demand vision encoder.
   - GGUF: `lab_gguf_model_detach_vision(lab_gguf_model *)` acquires `media_mutex`, resets `vision_encoder` (`mtmd_free`), and **does not touch** `kept`, `kept_tokens`, `kept_epoch`, or `warm_slots`. Active text KV caches remain intact across both attach and detach.
6. **Warm reload cycle**:
   - After eviction (`state == .evicted`, `residentBytes == 0`), the next image arrival calls `beginImageTurn()`, reloads the vision encoder (`loadCount` increments), restores `residentBytes == visionWeightsBytes`, and completes without reloading the text trunk or dropping text KV caches.

## Status Telemetry

`OnDemandVisionResidencyTelemetry` is reported on `NativeMLXStatus.visionResidency` and surfaced in `EngineStatus.LoadedModel.visionResidency` (and validated in `packages/shared/src/orvlet-engine-vision-residency.ts` + `orvlet-engine.ts`):

- `policy`: `"alwaysResident" | "onDemand" | "autoTightFit"`
- `effectiveOnDemand`: `Bool`
- `backend`: `"mlx" | "gguf"`
- `state`: `"unloaded" | "loading" | "resident" | "evicted"`
- `idleEvictSeconds`: `Double`
- `visionWeightsBytes`: `UInt64`
- `residentBytes`: `UInt64` (`0` when `unloaded` or `evicted`)
- `peakResidentBytes`: `UInt64`
- `reclaimedBytes`: `UInt64`
- `loadCount`: `Int`
- `evictionCount`: `Int`
- `lastUsedAt`: `Double?` (Unix epoch seconds)
- `lastReloadLatencyMs`: `Double?`
- `lastEvictionReason`: `String?` (`"idle_ttl" | "memory_pressure_warning" | "memory_pressure_critical" | "manual"`)

## Verification Scope & Unrun Boundaries

- **Verified offline in automated tests (`EngineOnDemandVisionResidencyTests.swift`)**:
  - Policy resolution across `alwaysResident`, `onDemand`, and `autoTightFit` (tight-fit vs. ample-headroom budgets).
  - Text-only turns holding `0` resident vision bytes (`state == .unloaded`, `loadCount == 0`).
  - First image arrival loading vision (`unloaded -> loading -> resident`, `residentBytes == visionWeightsBytes`, `lastReloadLatencyMs >= 0`).
  - Idle TTL eviction returning `residentBytes == 0`, incrementing `evictionCount`, accumulating `reclaimedBytes`, and transitioning to `evicted`.
  - Memory-pressure eviction (`.warning` and `.critical`) when idle and deferred eviction when pressure arrives during an active image turn.
  - Preservation of active text KV caches (`NativePromptReuse` retained entries/tokens on MLX, and `lab_gguf_warm_slot_stats_for_testing` slot count, byte count, and `kept_epoch` across `lab_gguf_model_detach_vision` on GGUF).
  - Subsequent warm reload cycle (`evicted -> loading -> resident`, `loadCount == 2`).
  - `EngineStatus` JSON round-trip with `visionResidency` telemetry.
- **Unrun (requires real local VLM checkpoint weights & images)**:
  - Live multimodal image inference and sub-500ms warm page-cache reload wall-clock latency measurements on a real multi-GB MLX VLM or GGUF+`mmproj` checkpoint.
