# Orvlet Engine: MacBook Neo profile (row 3010)

Goal: the engine detects the MacBook Neo's Apple A18 Pro chip and its 8 GB of unified memory and
applies tuned defaults — quant choice, key/value cache size, batch and prefill chunking and a
thermal-aware decode policy — while every M1–M5 Mac keeps its existing per-chip policy and its
table's prefill chunk. The MacBook Neo is a fanless 13-inch laptop with a 6-core CPU (2 performance, 4 efficiency
cores), a 5-core GPU, a 16-core Neural Engine and 60 GB/s of memory bandwidth (Apple's MacBook Neo
technical specifications, https://www.apple.com/macbook-neo/specs/).

The owner has no MacBook Neo, so the row's acceptance explicitly allows its chip identifier in a
**simulated profile**. A simulated profile is labelled `simulated` in the engine status, the
`chip-profile` command and the Engine resource HUD; it is never presented as a measured Mac.

## Detection

`ChipProfile.parse` recognises exactly `Apple A18 Pro` (the MacBook Neo's chip) as family `a18Pro`,
tier `pro`. `Apple A18` alone and newer A-series names stay `unknown`, so a typo or a future chip
cannot silently select the Neo defaults. The A-series profile has no Metal 4 tensor-op path, no AMX
and no SME; the Neural Engine remains reachable through Core ML or Vision only.

`ORVLET_SIMULATED_CHIP` (plus optional `ORVLET_SIMULATED_MEMORY_BYTES`, `ORVLET_SIMULATED_GPU_CORES`,
`ORVLET_SIMULATED_PERFORMANCE_CORES`, `ORVLET_SIMULATED_EFFICIENCY_CORES`, `ORVLET_SIMULATED_OS_MAJOR`)
supplies a simulated profile. `ORVLET_CHIP_TUNING=off` restores the generic pre-row defaults for the
benchmark's control arm or for a user who wants the old behaviour.

## Tuned defaults (`ChipTuning`)

| Choice | MacBook Neo (A18 Pro, 8 GB) | M1–M5 |
| --- | --- | --- |
| Quant choice | 4-bit load-time quantization for a full-precision MLX checkpoint | checkpoint precision |
| Key/value cache | 8K token ceiling, 16-bit values | engine default (16-bit) |
| Context ceiling | 8192 tokens | memory-fit choice |
| Batching | one request at a time | engine default |
| Prefill chunk | 256 tokens | the chip's table value (1,024 M1/M2, 2,048 M3–M5) on MLX text and GGUF loads |
| Thermal-aware decode | starts at fair: 0.85 duty; serious 0.6 and one slot; critical 0.35 and one slot | starts at serious: 0.75 / 0.5, slots 2 / 1 |

The quant choice is applied by the loader only to a full-precision MLX checkpoint. An already
quantized checkpoint (or a GGUF model) keeps its own format, so tuning cannot turn a valid load into
a refusal. `ORVLET_CHIP_TUNING=off` or an explicit `weightBits` overrides it.

The thermal policy keeps the existing mode semantics: Performance never throttles, Balanced and
Quiet use the tuned table. Every M-series profile resolves to exactly the old table.

## Measured model gate

The Neo's tuned defaults are applied only to a model whose measured tuned-vs-Generic comparison won,
like row 1726's keep/reject gate. `ChipTuning.measuredWin(for:)` matches the load model id against
the measured-win table; `ChipTuning.apply(to:model:)` applies the Neo knobs (4-bit quant choice, 8K
context, one request at a time, 256-token prefill, fanless thermal table) only when it is true. An
unknown model, or a model whose measured comparison lost, keeps the generic profile (no Neo prefill
chunk either). M-series chips keep their table prefill chunk on every model.

Measured on this M5 Max with the simulated `Apple A18 Pro` profile: 8,192 context, 512 prompt / 128
output tokens, 3 runs, both arms without the quiet-GPU wait. Receipts are in
`docs/parity-workstreams/receipts/row3010-20261109-q-owner2/`:

| Model | Tuned decode | Generic decode | Tuned peak Metal | Generic peak Metal | Applied? |
| --- | --- | --- | --- | --- | --- |
| `microsoft--Phi-4-mini-instruct` | 151.2 tok/s | 46.7 tok/s | 2.39 GB | 7.90 GB | yes |
| `Qwen--Qwen3.5-0.8B` (VLM `Qwen3_5ForConditionalGeneration`) | 227.0 tok/s | 235.9 tok/s | 1.62 GB | 1.60 GB | no |

The Qwen 0.8B checkpoint is a vision-language model: its 4-bit load-time quant choice is not
qualified (the loader is not the language loader), so the tuned arm is not smaller or faster. The
gate therefore keeps that model on the generic profile; `ChipTuningRow3010Tests` checks the win,
loss and unknown-model cases.

## Surfaces

- Engine status: `chip` (name, family, tier, GPU cores, memory, `simulated`, `isMacBookNeo`, and the
  resolved `tuning`).
- `orvlet-engine chip-profile [--brand "Apple A18 Pro" ...]` prints the profile, policy, tuning and
  the Balanced power policy at thermal states 0–3 as JSON.
- Engine resource HUD: a "Chip profile" line, naming a simulated profile as simulated.

## Executed

(commands and results are recorded in the row receipt
`docs/parity-workstreams/receipts/w137-20261103/3010/README.md`)

## Not run

- A physical MacBook Neo: the owner does not have one. Every Neo number here comes from the simulated
  chip identifier on this M5 Max; that limitation is stated in the receipt.
