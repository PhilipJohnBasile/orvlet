# Apple Silicon Hardware Acceleration & Flagship M5 Max 128 GB Profile

## Goal and Ownership

Orvlet targets Apple Silicon Macs (`darwin-arm64`, `M1`–`M#` across Base, Pro, Max, and Ultra tiers from 16 GiB to 512+ GiB Unified Memory Architecture, `specs/standalone-desktop.md`). This specification defines the deterministic, pure-CPU hardware-acceleration profile and runtime tuner across Swift (`OrvletEngine`) and TypeScript (`@orvlet/shared`), with dedicated flagship co-residency and accelerator-routing rules for **Apple M5 Max 128 GB**.

- **Single authority per runtime:**
  - Native engine (`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/AppleSiliconHardwareProfile.swift`): pure value-type profile resolution (`AppleSiliconHardwareProfile.parse(...)`) paired with live read-only host detection (`AppleSiliconHardwareProfile.detectCurrent()`). No mutable state or duplicate admission ledger is created; `EngineGovernor` remains the single memory admission owner (`specs/orvlet-engine.md`).
  - File-to-GPU buffer loader (`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineMetalFastPaths.swift`): `EngineGPUBufferFileLoader` consults `AppleSiliconHardwareProfile.defaultPreferMetalIO` when `ORVLET_ENGINE_METAL_IO` is unset while preserving explicit `"0"` and `"1"` overrides.
  - Shared TypeScript mirror (`packages/shared/src/apple-silicon-hardware-profile.ts`): pure `domain`-layer deterministic parity (`resolveAppleSiliconHardwareProfile`, `buildOrvletEngineHardwareEnv`) with zero Node, filesystem, or process I/O.
  - `/doctor` hardware adapter (`packages/shared/src/doctor-hardware.ts`): enriches macOS hardware facts with `chipGeneration`, `appleSiliconTier`, `hardwareAccelerationSummary`, and `hardwareProfile` while preserving all existing exports and `DoctorHardwareFacts` fields (`specs/context-and-doctor.md`).

## Chip Generations, Tiers, and Capability Matrix (`M1`–`M#`)

Brand strings (`machdep.cpu.brand_string` / `os.cpus()[0].model`) parse deterministically without host hardware assumptions:

- **Generations (`AppleSiliconChipGeneration`):** `m1` (Apple7), `m2` (Apple8), `m3` (Apple9), `m4` (Apple9 + SME), `m5` (Apple10 + NAX + SME2), `mNext(n)` for `n >= 6` (`M6`+ forward-compatible Apple10+ path), and `unknown` (non-M-series or unparseable strings; fails closed to conservative non-accelerated defaults).
- **Tiers (`AppleSiliconChipTier`):** `base`, `pro`, `max`, `ultra`, and `unknown`.
- **macOS 15 compile compatibility:** `OrvletEngine` compiles against `.macOS(.v15)` (`Package.swift`), so macOS 26+ Metal 4 symbols (`MTLGPUFamily.metal4`, `MTL4CommandQueue`) are strictly guarded with `#available(macOS 26.0, *)`.

| Generation | GPU Family | Metal IO Default (`ORVLET_ENGINE_METAL_IO` unset) | Metal 4 + Apple10 NAX (`moe8e`/`moe4`) | CPU Matrix Unit (Accelerate) | Speculative Draft Default / Hard Cap (Max & Ultra) |
| --- | --- | --- | --- | --- | --- |
| `M1` | Apple7 | `false` (`0`) | `false` | AMX | `4` / `8` (`4` / `6` on Base/Pro) |
| `M2` | Apple8 | `false` (`0`) | `false` | AMX | `4` / `8` (`4` / `6` on Base/Pro) |
| `M3` | Apple9 | `true` (`1`) | `false` (Metal 4 without NAX) | AMX | `5` / `8` (`4` / `8` on Base/Pro, `4` / `6` on 16 GiB) |
| `M4` | Apple9 | `true` (`1`) | `false` (Metal 4 without NAX) | SME | `5` / `8` (`4` / `8` on Base/Pro, `4` / `6` on 16 GiB) |
| `M5` | Apple10 | `true` (`1`) | `true` (macOS 26+ Metal 4 + NAX) | SME2 | **`6` / `12`** (`5` / `10` on Base/Pro, `4` / `8` on 16 GiB) |
| `M6+` (`mNext`) | Apple10+ | `true` (`1`) | `true` (macOS 26+ Metal 4 + NAX) | SME2 | **`6` / `12`** (`5` / `10` on Base/Pro, `4` / `8` on 16 GiB) |

## Metal 4, Apple10 Neural Accelerators (NAX), and FM #101 `moe8e` Guard

On `M5` and `M6+` (`supportsApple10 && supportsMetal4`), MLX and `OrvletEngine` dispatch dense and quantized matrix operations, Flash/Steel Attention, and fused MoE routing through Metal 4 and the Apple10 GPU Neural Accelerators (`specs/m5-neural-accelerators.md`).

- **FM #101 frozen-Q4 `shared_expert` invariant:** Under the `bf16_attn_gdn_frozen_shared` LayerFit mixed-precision recipe (`Qwen38ServingGuards`), routed experts (`Q4`) and `shared_expert.{gate,up,down}` must remain uniform `Q4`. Promoting `shared_expert` to `Q8` or `BF16` alongside `Q4` routed experts forces all 40 MoE layers off the Apple10 `moe8e` / `moe4` kernel fast path (`-20%` decode tok/s). Every `Apple10`+ profile sets `supportsApple10NAX = true`, `supportsMoE8EFastPath = true`, and `requiresFrozenQ4SharedExpertForMoE8E = true`, and exposes `isMoE8EFastPathPreserved(routedBits:sharedExpertBits:)` to reject mixed `Q4 x Q8`/`BF16` shared-expert promotions.
- **Load-time enforcement:** On Apple10+ hardware, `AppleSiliconHardwareProfile.validateMoE8ELoadCompatibility(routedBits:sharedExpertBits:allowOverride:)` is invoked on the resolved MoE quantization manifest before admission. Mixed `Q4` routed + non-`Q4` (`Q8`/`BF16`) `shared_expert` manifests are refused with an `invalid_input` failure naming FM #101 and the `-20%` `moe8e` penalty unless an explicit override (`ORVLET_ENGINE_ALLOW_FM101_MIXED_SHARED_EXPERT=1`) is recorded.

## `MTLIOCommandQueue` Direct NVMe-to-GPU DMA (`ORVLET_ENGINE_METAL_IO`)

`EngineGPUBufferFileLoader` (`EngineMetalFastPaths.swift`) loads bounded (up to 64 MiB), validated regular-file slices into shared `MTLBuffer` allocations via `MTLIOCommandQueue` with POSIX `pread` fallback (`specs/metal-memory-bandwidth.md`):

- **Concurrent I/O queue:** `EngineGPUBufferFileLoader` constructs a `.concurrent` `MTLIOCommandQueue` with bounded depth (`maxCommandBufferCount = 8`, clamped within `4...16`) instead of serializing every file load behind a global `NSLock` and `maxCommandBufferCount = 1`. File open, `fstat`, `MTLIOCommandBuffer` wait, `dev`/`ino` TOCTOU recheck, and the POSIX `pread` fallback all execute without holding a global loader lock.
- **Unset (`nil` or blank):** Automatically enabled (`true`) on Apple9+ and Apple10+ Macs (`M3`, `M4`, `M5`, `M#`) where fast-path NVMe-to-UMA DMA eliminates intermediate page-cache bounce copies; disabled (`false`) on `M1`, `M2`, and `unknown` profiles.
- **Explicit `"1"`:** Forces `preferMetalIO = true` on any Metal-capable Mac (including `M1`/`M2`).
- **Explicit `"0"` (or malformed non-`"1"` override):** Forces `preferMetalIO = false` on all Macs (including `M3`–`M#`), falling back cleanly to `pread`.

## Unified Memory (UMA) Tiers and M5 Max 128 GB Flagship Co-Residency Budget

Safe Metal working-set ceilings default to `75%` of physical UMA (clamped down if `MTLDevice.recommendedMaxWorkingSetSize` reports a positive lower ceiling), reserving `25%` for macOS kernel wired structures, WindowServer, native SwiftUI / Electron `WKWebView` / Chromium compositors, and the filesystem page cache so IOGPU wired-memory collection never thrashes or swaps.

### Apple M5 Max 128 GB Flagship Preset (`isM5Max128GBFlagship == true`)

Matched when `generation == .m5`, `tier == .max`, and `memoryTier == .gb128` (`128 GiB` UMA):

- **`totalMemoryBytes`:** `128 GiB` (`137,438,953,472` bytes).
- **`safeWorkingSetCeilingBytes`:** `96 GiB` (`103,079,215,104` bytes, `75%` of UMA — FM #70 ceiling, reserving `32 GiB` for macOS, UI, and page cache).
- **`primaryModelSlotBytes`:** `72 GiB` (`77,309,411,328` bytes) for frontier coding models (e.g., 122B Q4 MoE or 35B–70B dense with 128K–256K KV context).
- **`pinnedSidecarSlotBytes`:** `4 GiB` (`4,294,967,296` bytes) for zero-swap co-resident Reflex/FIM (`Wisp-2.1-1.5B-Pro` or `DFlash2` drafter).
- **`warmPrefixCacheBytes`:** `16 GiB` (`17,179,869,184` bytes) in-RAM prefix KV cache (`keepCacheInRAM = true`), eliminating SSD write-amplification across multi-turn coding loops.
- **`metalScratchReserveBytes`:** `4 GiB` (`4,294,967,296` bytes) transient prefill/attention workspace (`72 + 4 + 16 + 4 = 96 GiB`).
- **Speculative decoding & prefill:** FM #56 `T=1..16` Apple10 QMV cliff tuning sets `speculativeDraftDefaultTokens = 6` and `speculativeDraftMaxTokens = 12` (1 root + 12 draft = 13 verify rows `<= 16`), `prefillChunkSize = 1024`, and `residencyRefreshIntervalMs = 1000` (`MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS=1000`).

### UMA Budget Table Across All Apple Silicon Memory Tiers

| Memory Tier | Physical UMA | Safe Metal Ceiling (`75%`) | Reserved OS/UI Headroom | Primary Model Slot | Pinned FIM Sidecar | Warm RAM Prefix Cache | Metal Scratch | `keepCacheInRAM` | `prefillChunkSize` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `gb16` | `16 GiB` | `12 GiB` | `4 GiB` | `11 GiB` | `0 GiB` (single-slot) | `0 GiB` | `1 GiB` | `false` | `512` |
| `gb24` | `24 GiB` | `18 GiB` | `6 GiB` | `13 GiB` | `2 GiB` | `2 GiB` | `1 GiB` | `true` | `512` |
| `gb32_36` | `32` / `36 GiB` | `24` / `27 GiB` | `8` / `9 GiB` | `16` / `18 GiB` | `3 GiB` | `3` / `4 GiB` | `2 GiB` | `true` | `1024` |
| `gb48_64` | `48` / `64 GiB` | `36` / `48 GiB` | `12` / `16 GiB` | `26` / `34 GiB` | `4 GiB` | `4` / `8 GiB` | `2 GiB` | `true` | `1024` |
| `gb96` | `96 GiB` | `72 GiB` | `24 GiB` | `52 GiB` | `4 GiB` | `12 GiB` | `4 GiB` | `true` | `1024` |
| **`gb128`** | **`128 GiB`** | **`96 GiB`** | **`32 GiB`** | **`72 GiB`** | **`4 GiB`** | **`16 GiB`** | **`4 GiB`** | **`true`** | **`1024`** |
| `gb192Plus` | `192` / `256` / `512 GiB` | `144` / `192` / `384 GiB` | `48` / `64` / `128 GiB` | `112` / `148` / `340 GiB` | `4 GiB` | `24` / `32` / `32 GiB` | `4` / `8` / `8 GiB` | `true` | `1024` |

If an explicit `recommendedWorkingSetBytes` smaller than the tier's nominal commitments is supplied, optional `pinnedSidecarSlotBytes` and `warmPrefixCacheBytes` drop to `0` first so `primaryModelSlotBytes + pinnedSidecarSlotBytes + warmPrefixCacheBytes + metalScratchReserveBytes == safeWorkingSetCeilingBytes` holds without unsigned underflow.

## Heterogeneous Accelerator Routing (Uncontended GPU Decode)

To keep the Metal GPU command queue uncontended during primary LLM/VLM/MoE prefill, decode, and speculative verification, auxiliary workloads route to dedicated silicon blocks:

1. **GPU / Metal 4 + NAX (`metal4-nax` / `metal4` / `metal3`):** Primary LLM/VLM/MoE prefill, autoregressive decode, speculative verification (`DFlash2`, `DSpark`, `MTP`), and Flash/Steel Attention.
2. **ANE (`CoreML` `cpuAndNeuralEngine`):** Continuous background/sidecar embeddings, Apple Speech/ASR, Vision OCR, and lightweight rerankers (`ORVLET_ENGINE_ANE_OFFLOAD=1` on `M1`–`M#`), incurring zero GPU command-buffer contention.
3. **Accelerate / AMX & SME (`vDSP` / `BLAS` / `vImage`):** CPU vector cosine top-k retrieval (`amx` on `M1`–`M3`, `sme` on `M4`, `sme2` on `M5`+), ViT 32px grid-aligned image resize/compression, and audio resampling.
4. **VideoToolbox Media Engine:** Hardware-fixed-function H.264, HEVC, and ProRes (`M1 Pro/Max/Ultra` and `M2`–`M#`) frame extraction and decode for screen/media attachments.
5. **QoS CPU Cluster Pinning:** Active token streaming and inline FIM run at `.userInteractive` (`userInteractive`, P-cores / M5 Super+Performance clusters); workspace indexing, Spotlight metadata, Quick Look thumbnails, and cold cache sweeps run at `.utility` / `.background` (`utility`, E-cores / background queues).

## Recommended Engine Environment Contract

Both `AppleSiliconHardwareProfile.recommendedEngineEnvironment(preserving:)` (Swift) and `buildOrvletEngineHardwareEnv(profile, existingEnv)` (TypeScript) emit the same seven keys while respecting non-empty caller overrides:

- `ORVLET_ENGINE_METAL_IO`: `"1"` on `M3`–`M#`, `"0"` on `M1`/`M2`/`unknown`.
- `MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS`: `"1000"`.
- `ORVLET_ENGINE_PREFILL_CHUNK_SIZE`: `"1024"` (`>= 32 GiB`) or `"512"` (`<= 24 GiB`).
- `ORVLET_ENGINE_SPEC_MAX_DRAFT_TOKENS`: `"12"` (`M5`/`M6+` Max/Ultra `>= 48 GiB`), `"10"` (`M5`/`M6+` Base/Pro `>= 24 GiB`), `"8"` (`M3`/`M4` `>= 24 GiB`, `M1`/`M2` Max/Ultra `>= 32 GiB`, `M5`/`M6+` `16 GiB`), or `"6"` (`M1`/`M2` Base/Pro & `M3`/`M4` `16 GiB`).
- `ORVLET_ENGINE_KEEP_CACHE_IN_RAM`: `"1"` when `warmPrefixCacheBytes > 0`, else `"0"`.
- `ORVLET_ENGINE_ANE_OFFLOAD`: `"1"` on `M1`–`M#`, `"0"` on `unknown`.
- `ORVLET_ENGINE_WIRED_LIMIT_BYTES`: decimal byte string of `safeWorkingSetCeilingBytes` (`"103079215104"` on `128 GiB` Macs).

### Live Startup Consumption, Unified Ceiling & Effective-Flags Echo

- **Process startup wiring:** On startup (`OrvletEngineMain.start`), the engine resolves `AppleSiliconHardwareProfile.detectCurrent()`, applies any unset recommended keys via `recommendedEngineEnvironment(preserving:)`, populates omitted `EngineOptions.wiredLimitBytes` from `ORVLET_ENGINE_WIRED_LIMIT_BYTES` / `profile.safeWorkingSetCeilingBytes`, and configures `EngineGovernor.configureWiredLimit(bytes:)` so one 75% UMA ceiling (`96 GiB` on 128 GiB Macs) governs admission instead of competing 112 GiB / 96 GiB / 80% constants.
- **Swap-growth tripwire:** `EngineGovernor` samples macOS `vm.swapusage` (`xsu_used`) and treats positive swap growth during active serving as elevated/critical pressure — evicting the FIM sidecar first, then warm prefix caches, and refusing new reservations until swap pressure clears.
- **Effective-flags echo:** `EngineEffectiveHardwareFlags` captures the resolved profile values (all 7 keys, wired limit ceiling, FM #101 guard status, and swap baseline) for startup/status inspection so configuration can never silently drift from runtime behavior.

## Verification

- Pure-CPU Swift unit tests (`AppleSiliconHardwareProfileTests.swift`, zero GPU buffer allocations or shader dispatches): `M1 16 GB`, `M2 Pro 32 GB`, `M3 Max 64 GB`, `M4 Max 128 GB`, **flagship `M5 Max 128 GB`**, `M5 Ultra 256 GB`, `M6 Max 192 GB` (`mNext(6)`), `ORVLET_ENGINE_METAL_IO` unset/`0`/`1` semantics, FM #56 QMV draft caps, FM #101 frozen-Q4 `shared_expert` guard, and `detectCurrent()`.
- Pure-CPU TypeScript parity tests (`packages/shared/test/appleSiliconHardwareProfile.test.ts` and `tests/doctor-runtime-hardware.test.ts`): cross-language parity on every tier, environment synthesis, and `/doctor` macOS hardware enrichment.
