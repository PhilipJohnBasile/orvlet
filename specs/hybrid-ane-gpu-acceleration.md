# Hybrid ANE + GPU Accelerator Pipeline

## Goal

Provide an opt-out, contention-gated **Hybrid ANE + GPU Accelerator Pipeline** in the Orvlet Engine using **100% public Apple APIs** across Apple M1–M6 silicon (with Apple A18 Pro / MacBook Neo isolated on the pure-GPU low-memory path). The pipeline combines:

1. **Public-API zero-copy activation handoff** (`CoreVideo` `CVPixelBuffer` backed by `IOSurface`, viewed simultaneously as Core ML `MLMultiArray` and Metal `MTLBuffer`).
2. **Layer-type wavefront pipelining with paired DRAM-contention admission** (`NativeHybridANEGPUWavefront.swift`).
3. **FP8 (`e4m3fn`) Value Island inside INT8 KV Attention + Multi-Head GQA Shared KV Read** (`NativeHybridFP8Attention.swift`).
4. **16 KB On-Chip Threadgroup Scratchpad Coalesced `Q·K` Write-Back** (`NativeHybridFP8Attention.swift`).
5. **Power-Aware GPU Clock Keep-Alive for Long-Context Split Decode** (`NativeGPUClockKeepAlive.swift`).
6. **Apple M6 chip profile recognition** (`ChipProfile.swift`, `ChipTuning.swift`).
7. **Live telemetry, runtime control, CLI benchmarking, and `Models → Engine` (`Engine & lab → Engine`) advanced acceleration controls (collapsed by default so `Catalog & providers → Local models` stays focused on local server discovery and `Power mode`)**.

## Strict Public-API & Security Boundary

- Allowed frameworks: `CoreML` (`MLComputeUnits.cpuAndNeuralEngine`), `CoreVideo` (`CVPixelBuffer`), `IOSurface`, `Metal`, and `MLX`.
- Forbidden paths:
  - Never disable System Integrity Protection (SIP).
  - Never require root privileges or privileged helpers.
  - Never link, `dlopen`, or invoke private `AppleNeuralEngine.framework` symbols.
  - Never read or write `/Library/Caches/com.apple.aned` or any private daemon cache.
  - Non-public diagnostic/power hooks (`libIOReport.dylib` sampling in `EngineResourceUtilizationV153Row1289.swift` and IORegistry `AbsoluteTarget` GPU power-cap writes in `EngineGPUPowerLimit.swift`) are strictly compiled/enabled only in developer builds (`#if DEBUG`); shipped release builds use 100% public Apple APIs and report diagnostic telemetry cleanly as unavailable.
- Everything runs locally on-device with zero telemetry, zero hidden network calls, and zero modification of user model weights.

## 1. Apple M6 Recognition (`ChipProfile.swift`, `ChipTuning.swift`)

- `ChipProfile.Family` defines `.unknown = 0`, `.m1 = 1`, `.m2 = 2`, `.m3 = 3`, `.m4 = 4`, `.m5 = 5`, `.m6 = 6`, and keeps `.a18Pro = 100` strictly separate from M-series ordering checks.
- `ChipProfile.parse(brand:)` parses `Apple M1` through `Apple M6` with tiers `base`, `Pro`, `Max`, and `Ultra`, plus `Apple A18 Pro` (MacBook Neo). Unknown or future numbers (`Apple M7+`, `Apple A19+`) remain `.unknown` and are never guessed.
- Capabilities:
  - `hasGPUTensorOps`: `(family == .m5 || family == .m6) && osMajor >= 26`. Never true for `.a18Pro`.
  - `hasSME`: `family == .m4 || family == .m5 || family == .m6`. Never true for `.a18Pro`.
  - `hasAMX`: `family >= .m1 && family <= .m3`. Never true for `.a18Pro`.
  - `hasNativeFP8TensorOps`: `family == .m6 && osMajor >= 26`.
  - `hasNeuralEngine`: `family != .unknown`.
  - `supportsHybridANEGPU`: `hasNeuralEngine && !isMacBookNeo` (true for M1–M6, false for A18 Pro and unknown chips).
- `ChipTuning.table` includes projected rows for `m6.ultra`, `m6.max`, `m6.pro`, and `m6.base` (`source: .projected`, `sample: nil`), preserving the invariant that only measured hardware rows carry `.measured` and a `sample`.

## 2. FP8 (`e4m3fn`) Value Island & Multi-Head GQA Shared KV Read (`NativeHybridFP8Attention.swift`)

### OCP FP8 `e4m3fn` Encoding

- Format: 1 sign bit, 4 exponent bits (bias = 7), 3 mantissa bits, finite-only (`0x7F` / `0xFF` reserved for NaN; maximum finite magnitude `448.0`, minimum normal `2^-6 = 0.015625`, subnormals down to `2^-9 = 0.001953125`).
- Both the Metal kernels and the Swift CPU reference implement exact round-to-nearest-even conversion with clean saturation to `±448.0` and zero-safe NaN handling (no Inf/NaN explosions).

### Fused Prep Pass (`orvlet_attn_prep8qv_fp8`)

- Input: FP16/BF16 `K` and `V` tensors `[B, kvHeads, T, headDim]`.
- Single GPU pass emits:
  - Affine INT8 `K` (`uint32` packed 4 codes/word) + per-group `scale` and `bias`.
  - Affine INT8 `V` (`uint32` packed 4 codes/word) + per-group `scale` and `bias`.
  - GPU-only FP8 `e4m3fn` `V` (`uint8`, `[B, kvHeads, T, headDim]`), costing 1 byte per element instead of 2 bytes for FP16 (`-50%` V DRAM bytes).

### Cache-Resume Rebuild (`orvlet_kv8_v_to_fp8`)

- On prompt-cache resume from persisted INT8 KV snapshots, reconstructs the GPU-only FP8 `e4m3fn` `V` buffer directly from cached INT8 `V` codes + per-group scales/biases without re-running prefill or storing an extra FP8 copy on disk.

### Fused GQA Shared-KV Attention (`orvlet_hybrid_int8k_fp8v_gqa_attn`)

- Solves the single-head GQA memory-amplification bottleneck: one threadgroup / simdgroup pass loads each INT8 `K` token and FP8 `e4m3fn` `V` token **once** and computes attention across **all `repeats = queryHeads / kvHeads` query heads** simultaneously (`gqaReadReductionFactor = Double(repeats)`).
- Numerics:
  - `Q·K` dot products accumulated in FP32 with folded `scale * log2(e)`.
  - Online softmax tracked in FP32 per query head.
  - Softmax probabilities `P` quantized through FP8 `e4m3fn` with an exact `2^8` exponent shift (`fp8(P * 256) / 256`, staying within `256 < 448` max finite while preserving full normal precision down to `2^-14`) before `P · fp8_decode(V)` accumulation in FP32, then cast to the query dtype (`float16` / `bfloat16` / `float32`).
  - Unsupported shapes fall back cleanly to the reference/generic path (`nil` return from the fast path, never silently corrupting output).
- Reports exact telemetry: `vBytesSaved` (`elements * (2 - 1)` vs FP16 GPU V copy) and `gqaReadReductionFactor` (`Double(repeats)`).

## 3. 16 KB Threadgroup Scratchpad Coalesced `Q·K` Write-Back (`orvlet_attn_qk8_tg_coalesced`)

- Computes INT8 `Q·K` attention scores across tiled `(query, key)` blocks and stages tile outputs into a bounded **16 KB on-chip `threadgroup` scratchpad** (`<= 16_384` bytes, e.g., `4096` floats for `64 × 64` or `16 × 256` score tiles).
- Applies fused `Q` and `K` group scales/biases inside the scratchpad reorder step and flushes contiguous row-major bursts to global memory.
- **Bit-exact invariant:** `maxAbsDiff == 0.0` and `KL == 0.0` compared against the direct non-scratchpad reference kernel across all supported head dimensions and tile shapes.

## 4. Power-Aware GPU Clock Keep-Alive (`NativeGPUClockKeepAlive.swift`)

- During long-context split decode (`contextTokens >= splitThresholdTokens`, default `65_200`), ANE stages create brief GPU idle gaps (1–5 ms) during which Apple Silicon DVFS can downclock the GPU before the next attention step.
- `NativeGPUClockKeepAlive` owns an **isolated secondary `MTLCommandQueue`** (`keepAliveQueue`) and a lightweight 1-simdgroup compute kernel (`orvlet_gpu_clock_keepalive_v1`, ~20 µs micro-work per dispatch).
- **Strict `EnginePowerPolicy` Governance (`PolicyDecision`)**:
  Evaluated from `enabled`, `contextTokens`, `splitThresholdTokens`, `EnginePowerMode`, and `EnginePowerConditions`:
  1. `!enabled` → `allowed: false`, `suppressedReason: "disabled"`
  2. `contextTokens < splitThresholdTokens` → `allowed: false`, `suppressedReason: "below-split-threshold"`
  3. `mode == .quiet` → `allowed: false`, `suppressedReason: "power-mode-quiet"`
  4. `conditions.lowPowerMode` → `allowed: false`, `suppressedReason: "low-power-mode"`
  5. `conditions.powerSource == .battery && mode != .performance` → `allowed: false`, `suppressedReason: "on-battery"`
  6. `conditions.thermalState >= 1 && mode != .performance` → `allowed: false`, `suppressedReason: "thermal-pressure"`
  7. Otherwise → `allowed: true`, `suppressedReason: nil` (Performance on AC/battery unless Low Power Mode; Balanced on AC + nominal thermal + Low Power Mode off).
- **Zero-Watt Idle Auto-Sleep**:
  - Automatically disarms after `holdMs` (default `60 ms`, configurable via `ORVLET_ENGINE_GPU_KEEPALIVE_HOLD_MS`, clamped to `5...5000 ms`) with zero background timers or GPU dispatches while idle.
  - Supports live runtime toggling via `setEnabled(_:)` without restarting the engine.

## 5. Layer-Type Wavefront Pipelining & Contention Gate (`NativeHybridANEGPUWavefront.swift`)

### Zero-Copy `IOSurfaceActivationBuffer`

- Allocates a 16-byte-aligned `IOSurface`-backed `CVPixelBuffer` (`kCVPixelFormatType_OneComponent16Half` / `kCVPixelFormatType_OneComponent32Float`) using public `CoreVideo` + `IOSurface` APIs.
- Exposes:
  - `makeMLMultiArray(shape:)` bound directly to the `CVPixelBuffer` / `IOSurface` backing memory (`MLMultiArray(pixelBuffer:shape:)` or zero-copy pointer view).
  - `makeMetalBuffer(device:)` via `device.makeBuffer(bytesNoCopy:length:options:deallocator:)` or `MTLTexture` on the same `IOSurface` so GPU and ANE share activation pages without host copies.

### Wavefront Dependency Scheduler (`HybridWavefrontSchedule` & `HybridANEGPUWavefrontExecutor`)

- Splits prompt length `T` into blocks (`blockSize` of `64` or `128`; optional 2-block coalescing when `coalesceBlocks == 2` reduces ANE dispatch overhead).
- Enforces the exact causal layer-block dependency DAG:
  - GPU Mixer `(layer L, block k)` starts only after GPU Mixer `(layer L, block k - 1)` completes **and** ANE FFN `(layer L - 1, block k)` completes.
  - ANE FFN `(layer L, block k)` starts only after GPU Mixer `(layer L, block k)` completes, and runs on a **dedicated serialized ANE `DispatchQueue`** (`maxConcurrentOperationCount = 1`, never calling one Core ML model concurrently).
  - While ANE FFN executes `(layer L, block k)`, the GPU concurrently executes GPU Mixer `(layer L, block k + 1)` (or the next ready layer/block).
- **Split Long-Context Decode (`contextTokens >= splitThresholdTokens`)**:
  - ANE executes non-attention FFN segments while GPU executes `NativeHybridFP8Attention` over the live KV cache length (128K+ without Core ML recompilation), pulsing `NativeGPUClockKeepAlive` under `EnginePowerPolicy`.

### Paired DRAM-Contention Admission Gate (`HybridANEGPUContentionGate`)

- Addresses the memory-bandwidth contention finding recorded in `specs/gpu-ane-concurrent-prefill-measurement-row2158.md`.
- Measures paired `(ANE FFN + GPU Mixer)` end-to-end throughput (`pairedTokensPerSecond`) against the pure-GPU baseline (`gpuOnlyTokensPerSecond`) on the current Mac using real compute workloads only.
- **No synthetic sleep theater:** `orvlet-engine hybrid-ane-bench` must never use `usleep`/`sleep` closures to feed `HybridANEGPUContentionGate`. Any synthetic wavefront schedule validation (used to verify DAG dependency ordering and `maxObservedANEConcurrency == 1` without a live real-model paired A/B run) sets `synthetic: true` and `admitted: false` so it can never admit hybrid token-path execution.
- Admits hybrid execution in `"auto"` mode **only** when `synthetic == false` and `speedupRatio = pairedTokensPerSecond / gpuOnlyTokensPerSecond >= minSpeedupRatio` (default `1.10` for real release token-path changes; existing unit tests explicitly supplying a custom `minSpeedupRatio` continue to work); otherwise automatically falls back to pure-GPU execution and records an auditable `ContentionMeasurement` receipt explaining the rejection. On Tier-1 Macs, ANE remains strictly off the token-critical path and serves orthogonal low-duty sidecars (embeddings, Silero VAD, OCR, rerankers, speech) only.

## 6. Ownership, Protocol, CLI, and UI Contract

### Single State Owners

- **Native runtime state**: `NativeHybridANEGPUAccelerator.shared` owns live preferences (`mode`, `fp8ValueIsland`, `qkScratchpadCoalescing`, `splitDecodeGpuKeepAlive`), the latest `ContentionMeasurement`, cumulative FP8 V byte savings, GQA read reduction factor, and coordinates `NativeGPUClockKeepAlive.shared`.
- **Engine control & status**:
  - `EngineOptions.hybridAcceleration` (`hello` and `configure`) applies saved preferences to `NativeHybridANEGPUAccelerator.shared`.
  - Control method `setHybridAcceleration` updates preferences live on a running engine and returns the updated `HybridAccelerationStatus`.
  - `EngineStatus.hybridAcceleration` reports chip family (`m1`..`m6`, `a18pro`, `unknown`), `hasNativeFP8TensorOps`, `aneAvailable`, `mode`, `fp8ValueIsland`, `qkScratchpadCoalescing`, `splitDecodeGpuKeepAlive`, `active`, `fp8VBytesSaved`, `gqaReadReduction`, `keepAliveActive`, `keepAliveSuppressedReason`, and `pairedSpeedupRatio`.
  - CLI command `orvlet-engine hybrid-ane-bench [--layers N] [--blocks N] [--block-size N] [--head-dim N] [--repeats N]` runs a reproducible synthetic A/B wavefront + FP8/Q·K kernel benchmark and emits a JSON receipt to stdout.
- **Persisted user preferences** (`packages/shared/src/validationAppSettings.ts`, `protocol.ts`, `orvlet-engine.ts`, `orvlet-engine-options.ts`):
  - `orvletEngineHybridAcceleration`:
    - `mode`: `"auto" | "off"` (default `"auto"`, contention-gated so it never regresses).
    - `fp8ValueIsland`: `boolean` (default `true`).
    - `qkScratchpadCoalescing`: `boolean` (default `true`).
    - `splitDecodeGpuKeepAlive`: `boolean` (default `true`, governed by `EnginePowerPolicy`).
  - Updating `orvletEngineHybridAcceleration` in desktop Main calls `orvletEngine?.reconfigure()` when an engine is running and never starts a stopped engine.
- **UI** (`packages/ui/src/settings/local-models/EngineHybridAcceleratorRow.tsx`, mounted in `OrvletEngineRuntimeDefaults.tsx`):
  - Flat, `DESIGN.md`-compliant rows inside `Settings → Local models → Orvlet Engine` (`Runtime defaults`):
    - Mode selector (`Auto (contention-gated)` / `Off`) using `SettingsRow` + `Select`.
    - Compact switches (`SwitchRow`) for **FP8 Value Island**, **16 KB Q·K Scratchpad**, and **Power-aware split-decode GPU keep-alive**.
    - Live hardware capability & telemetry summary (chip family, FP8/ANE capabilities, active state, FP8 V bytes saved, GQA read reduction, paired speedup ratio, keep-alive active or explicit suppressed reason).

## 7. Failure Semantics

- Any unavailable Metal device, unsupported head/tile shape, IOSurface allocation failure, or Core ML error fails closed to the standard pure-GPU MLX path without crashing or corrupting KV cache state.
- If the contention gate detects `pairedSpeedupRatio < minSpeedupRatio`, hybrid execution stays disabled (`active: false`) and pure-GPU execution proceeds transparently.
- Invalid stored settings fields normalize back to safe defaults (`mode: "auto"`, booleans `true`) without resetting any other user settings.

## 8. Verification Plan

- **Swift unit & synthetic Metal tests (`HybridANEGPUAccelerationTests.swift`)**:
  - `ChipProfile` M6 family/tier parsing, `hasGPUTensorOps`, `hasNativeFP8TensorOps`, `hasSME`, `supportsHybridANEGPU`, and `A18 Pro` isolation.
  - FP8 `e4m3fn` pack/unpack round-trip accuracy and clamping, `prepInt8KVAndFP8V` 50% byte savings vs FP16, `rebuildFP8VFromInt8` cache-resume parity, `gqaHybridAttention` multi-head GQA (`repeats = 6` and `8`) accuracy (`meanKL < 2e-3`, `top1 agreement >= 98%`) vs FP32 reference.
  - `qkInt8ThreadgroupCoalesced` strict bit-exactness (`maxAbsDiff == 0.0`, `KL == 0.0`) across multiple tile/head shapes.
  - `NativeGPUClockKeepAlive` 7-condition policy matrix + real secondary `MTLCommandQueue` dispatch and auto-sleep timing.
  - `HybridANEGPUWavefrontExecutor` DAG ordering, overlap concurrency proof, serialized ANE queue concurrency invariant (`maxObservedANEConcurrency == 1`), `IOSurfaceActivationBuffer` zero-copy Metal↔MLMultiArray round-trip, and `HybridANEGPUContentionGate` admit/reject receipts.
- **TypeScript & UI tests**:
  - `packages/shared` schema/options normalization and defaults tests.
  - `packages/ui` `EngineHybridAcceleratorRow` rendering, toggle persistence, and live telemetry/suppression display tests.
- **Not run in unit/implementation lanes**:
  - Full 27B/30B real-model M5 Max / M6 hardware benchmarks (executed separately in serialized GPU benchmark lanes).

## Concurrent Core ML utility predictions

On M5 Max, the model host can admit one utility request beside an existing exclusive MLX chat
turn. This applies to an already resident Core ML embedding encoder and individual Silero
prediction windows. Model loading, replacement, and unverified placement use their standard
paths. The Core ML configuration excludes GPU execution. A plan must report at least one
ANE-preferred operation, with no GPU-preferred or unclassified operation to qualify for overlap.
The plan describes anticipated placement. Runtime device traces are needed to confirm overlap.

The model host owns the permit. It requires normal memory pressure, a governor reservation, an
active MLX chat turn, and an empty normal wait queue at admission. Embeddings keep their existing
resident and per-input reservations, model signature and freshness checks, and keep-alive rules.
Silero reserves prediction working memory in either path and keeps recurrent state inside each
realtime session. When eligibility or the overlap reservation fails, the request takes the normal
exclusive gate. If chat completes first, the host defers handoff of that gate until the admitted
utility finishes. Cancellation or errors release the permit and resume normal turn arbitration.
Pressure warnings close overlap admission to new work. They do not interrupt native calls already
admitted. Governor refusals still apply on the exclusive path.
