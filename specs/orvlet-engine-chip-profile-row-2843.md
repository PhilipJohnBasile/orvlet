# Orvlet Engine: per-chip Apple silicon profile (row 2843)

Goal: the engine knows which Apple silicon family it runs on and picks the fastest path that chip supports, with a correct fallback on
every older chip. This spec covers the profile, the per-chip tuning table and the engine paths that read either; kernels are in their own
rows (2127, 2152, 2764).

## Profile

`ChipProfile.detect()` reads `machdep.cpu.brand_string`, the GPU core count, `hw.memsize`, `hw.perflevel0/1.logicalcpu`,
`hw.perflevel0/1.name` and the macOS version, and returns:

- `family`: `m1`, `m2`, `m3`, `m4`, `m5`, `m6`, `a18pro` or `unknown` (a newer or non-Apple name; never guessed).
- `tier`: `base`, `pro`, `max`, `ultra` or `unknown`.
- `gpuCores`, `memoryBytes`, `performanceCores`, `efficiencyCores`, plus `perfLevel0Name` and `perfLevel1Name`
  (on Apple M5 Max these report `"Super"` for the 6 perflevel0 cores and `"Performance"` for the 12 perflevel1
  cores — zero efficiency cores — while keeping `performanceCores` and `efficiencyCores` backwards-compatible on the wire).
- `hasGPUTensorOps`: family M5 or newer **and** macOS 26 or newer (the Metal 4 tensor API on the GPU Neural Accelerators). Never true
  on M1-M4, whatever the OS.
- `hasAMX`: M1-M3 (matrix coprocessor through Accelerate); `hasSME`: M4 and newer (Scalable Matrix Extension through Accelerate).
- `neuralEngine`: true on every Apple silicon family (reached only through Core ML or Vision, never from Metal kernels).
- `hardwareCapabilities` (live non-simulated profiles only): probed directly from `sysctlbyname`, Metal, MLX, and
  `llama.cpp` — CPU ISA flags (`sme`, `sme2`, `sme2p1`, `smeB16B16`, `smeF16F16`, `smeF64F64`, `smeI16I64`,
  `smeMaxSVLBytes`, `bf16`, `fp16`, `i8mm`, `dotProd`, `fhm`, `lse2`, `wfxt`, `mte4`, and hardware-absent CPU FP8
  flags `cpuFP8`, `smeF8F16`, `smeF8F32`, `smeLUTv2`), GPU architecture (`applegpu_g17s`), `supportsApple10`,
  `supportsMetal4`, `metal41TensorFormats`, `mlxNAXActive`, `llamaMetalTensorOps`, `tf32Enabled`,
  `maxRecommendedWorkingSetBytes`, and `maxBufferLengthBytes`. Simulated profiles leave `hardwareCapabilities` nil
  so brand-only tests never leak host silicon probes.

A name that does not parse gives `family: .unknown` and the conservative policy below. Parsing is a pure function of the brand string so
every family is tested without owning the chip.

## Per-chip tuning table (`ChipTuning`)

`ChipTuning.resolve(profile)` returns one row for `m<family>.<tier>`: the prefill chunk ceiling, the decode matvec tile, the JANGH prefill
tile, whether prefill attention forces the Metal 4 matrix-unit kernel, and where the GGUF worker count comes from. Every row carries
`source` (`measured` or `projected`) and only the measured row carries a `sample`; the table can never silently present a projected
number as measured. `orvlet-engine chip-profile` prints the profile, its row and the whole table as JSON (`ChipTuning.report`).

| Row | Source | Prefill chunk | Decode tile | JANGH prefill | Matrix-unit prefill | GGUF workers |
| --- | --- | --- | --- | --- | --- | --- |
| `m5.max` | measured (this Mac) | 2048 | 2x2 | NAX 128-row split | forced | performance cores (6) |
| `m5.ultra`/`pro`/`base` | projected | 2048 | 2x2 | NAX 128-row split | forced | performance cores |
| `m4.*` | projected | 2048 | 2x2 | Apple9 half tile | heuristic only | performance cores |
| `m3.*` | projected | 2048 | 2x2 | Apple9 half tile | heuristic only | performance cores |
| `m2.*`, `m1.*` | projected | 1024 | 2x2 | wide F32 tile | heuristic only | performance cores |
| `unknown` | fallback | 1024 | 2x2 | wide F32 tile | heuristic only | library default |

"Projected" rows are derived from the measured M5 Max row and each family's Metal capabilities; no M1-M4/M5 Pro/Ultra hardware ran here,
so their numbers are labelled, not claimed as measured.

## Consumers

The table is read by the engine, not only by the profile command:

- Prefill chunk: `NativeMLXEngine.defaultTextPrefillChunk` is the row's chunk (was the fixed 2,048 constant). Memory-priced chunk
  selection still lowers it per turn.
- Decode matvec tile: `MLXRowExactQuantizedMatvec.tile` is the row's tile unless `ORVLET_ENGINE_BATCH_ROW_KERNEL_TILE` names one. The
  per-shape autotuner (row 2764) refines it per model.
- JANGH prefill tile: `NativeJANGHPrefillKernels.automaticVariant` takes the row's tile and still refuses a neural-accelerator tile when
  the Metal 4 probe is false, so a wrong table entry cannot select a kernel the GPU lacks.
- Matrix-unit prefill: `NativeFlintRuntimeOptions.matrixUnitPrefill` defaults to the row (forced on M3 and newer, heuristic on M1/M2).
- GGUF worker count: `EngineGGUFPerformance.nativeOptions` uses `ChipTuning.defaultCPUThreads()` (the performance-core count) when the
  load names none, instead of llama.cpp's own guess.

QoS: model-load, prefetch and tuning work already runs on `.userInitiated` queues. Apple silicon does not let a process pin a thread to a
performance core, so the table's actor is the thread count above; the QoS class is the scheduler hint, not a pin.

`ChipPolicy.for` is reported with `tensorOpsVerified` only for the measured M5 Max row, consistently in both
`ChipTuning.report` and `EngineChipProfileCommand` (`orvlet-engine chip-profile`). The dense prefill path itself is carried out by
row 2127's `matrixUnitPrefill` (Flint attention, forced on M5) and by MLX's own NAX dispatch for stock MLX models; the policy names the
decision, it does not replace those kernels.

An unverified chip keeps the shared path and the load writes one line naming the chip (row 2185 rule).

## Per-chip numbers

Measured on this Mac only: **Apple M5 Max, 40-core GPU, 18 cores (6 Super / 12 Performance, 0 efficiency), 128 GB**.

| Choice | Generic / library default | M5 Max row | Result |
| --- | --- | --- | --- |
| Prefill chunk | 2,048 (inherited row 1450 default) | 2,048 | unchanged; no regression |
| Decode matvec tile | 2x2 | 2x2 | see the row 2764 A/B |
| GGUF worker threads | library default (`cpu_threads = 0`) | 6 performance cores | see the receipt |
| JANGH prefill tile | probe only | NAX 128-row split | inherited from row 2764-era probes; the 91 GB JANGH pack was not loaded in this lane |

M1-M4 numbers are **not measured** (no such hardware here); their rows stay parsed, projected and tested, and the ledger must not claim
them as measured.

## Executed

See the receipt `docs/parity-workstreams/receipts/w152-20261102/2843/README.md` and the tests named there
(`ChipTuningRow2843Tests`, `ChipProfileRow2843Tests`).

## Not run

- A real M1-M4 or M5 Pro/Ultra machine (none available); their rows are projected.
- A real JANGH pack on this chip in this lane (91 GB; the NAX tile is inherited from the row 2764/2185 probes).
