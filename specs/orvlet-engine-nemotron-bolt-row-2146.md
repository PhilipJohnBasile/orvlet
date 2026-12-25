# Nemotron 3.5 Bolt 74B-A9B admission (row 2146)

## Problem

Nemotron 3.5 Bolt is a `nemotron_h_omni` hybrid: Mamba-2 layers (`M`), full-attention layers
without positional encoding (`A`, head dimension 128), LatentMoE layers (`E`) and dense relu^2 MLP
layers (`D`). The published mix is deliberately heterogeneous: IQ2_XXS routed experts, NVFP4 Mamba
projections, Q8_0 embeddings/attention and BF16 norms. The pinned MLX runtime has no such model, and
the engine had no admission path: a Bolt pack was not registered, no IQ2_XXS expert path existed and
nothing checked the layer pattern against the layer count.

## Behaviour

`NativeNemotronBoltAdmission` reads only `config.json` and the pack's tensor index:

- `Configuration.parse` requires `model_type == nemotron_h_omni`, a `NemotronH*ForCausalLM`
  architecture, `head_dim == 128`, a hybrid pattern whose roles (after normalising Hugging Face `*`
  to `A` and `-` to `D`) name exactly `num_hidden_layers` layers, at least one Mamba and one
  attention layer, and at least one LatentMoE layer when routed experts are declared.
- `admit` classifies every tensor by name and refuses a foreign format before a weight byte is
  read: routed experts must be IQ2_XXS, Mamba projections NVFP4 (Q8_0 accepted for a repack), norms
  BF16/F32, and dense/attention/embedding Q8_0, FP8 or BF16. Any other mix fails `invalid_model`
  with the tensor name and its format.
- The plan prices the pack honestly: resident bytes (Mamba + dense + KV, because routed experts are
  streamed), per-token active-expert bytes from the expert inventory, 16-bit KV for the configured
  context, and an estimated decode rate at the supplied memory bandwidth.
- `meetsDecodeGate` states the row's 100 tok/s gate as `bandwidth / activeExpertBytesPerToken`.

## Layout pricing and loader adapter

The block-level arithmetic and the loader-facing join live in `NativeNemotronBoltLayout` and
`NativeNemotronBoltLoaderAdapter` (both Foundation-only):

- `NativeNemotronBoltLayout.IQ2XXS` states the GGUF IQ2_XXS super-block (256 weights per 66-byte
  block: 64 bytes of 2-bit codes plus a 2-byte fp16 block scale, 2.0625 bits per weight) and
  `NVFP4` states the MLX NVFP4 projection group (16 weights per 9-byte group: 8 bytes of E2M1
  codes plus an E4M3 scale, 4.5 bits per weight). Each refuses a stored byte count that does not
  match the tensor's declared weight count.
- `NativeNemotronBoltLoaderAdapter.loadPlan` runs the admission, then checks every IQ2_XXS
  routed-expert tensor and every NVFP4 Mamba projection against its block layout, so a tensor whose
  bytes disagree with its declared shape at the quantized width is refused before any weight byte is
  read. `NativeNemotronBoltLoaderAdapter.configuration(in:)` reads a folder's `config.json`.
- `NativeModelFitVerdict` registers `nemotronBolt74BA9BVariants` (BF16 / 8-bit / IQ2_XXS 22.0 GB /
  4-bit) and `assessCheckpoint` selects them for a Bolt architecture instead of the Super-VL table.

## Admission test (synthetic)

`NativeNemotronBoltRow2146Tests` builds a six-layer `MMAEDM` fixture and a 22 GB-class inventory
(two LatentMoE layers, three Mamba layers, Q8_0 embeddings and BF16 norms). It proves:

- the fixture is admitted and the byte/KV arithmetic matches hand-computed values;
- IQ2_XXS/NVFP4/Q8_0 bits-per-weight are 2.0625 / 4.5 / 8.5;
- a 4-bit routed expert, a BF16 Mamba projection, a short/unknown pattern, a non-Bolt model type,
  a non-128 head dimension, an over-budget resident set and a pack without experts are refused;
- the decode gate is true exactly when `activeBytes × 100 <= bandwidth`.

`NativeNemotronBoltLoaderAdapterTests` proves the layout and adapter on shaped synthetic tensors:

- IQ2_XXS prices 2.0625 bits/weight (256 weights → 66 bytes) and NVFP4 4.5 bits/weight (16 weights
  → 9 bytes); partial blocks round up;
- an IQ2_XXS expert and an NVFP4 Mamba projection whose bytes disagree with their declared shape are
  refused by name;
- `loadPlan` joins the admission plan with the expert block count and Mamba group count.

## Limits (not run)

- No real Bolt checkpoint (`unsloth/NVIDIA-Nemotron-3.5-Bolt-74B-A9B-GGUF` IQ2_XXS, 22.0 GB) is on
  this Mac, so no MLX forward, no real token rate and no coherence run.
- The MLX model class for `nemotron_h_omni` (mixed Mamba-2/attention/LatentMoE) is not built here;
  this row delivers the admission and loader adapter that a future loader calls before weights.
- The 100 tok/s claim is an arithmetic consequence of active bytes and bandwidth, not a measurement.

## Verification (Round 15, 2026-11-23)

The loader adapter and block layouts are Foundation-only and checked by a standalone `swiftc`
harness (`CoreFailure.swift`, `NativeNemotronBoltAdmission.swift`, `NativeNemotronBoltLayout.swift`,
`NativeNemotronBoltLoaderAdapter.swift`) plus the package test `NativeNemotronBoltLoaderAdapterTests`.
The full engine package is not rebuilt here (no `.build`, and the disk floor is not met). Still
absent, and owner-blocked: the Bolt IQ2_XXS checkpoint and the MLX `nemotron_h_omni` forward, so the
100 tok/s gate remains an arithmetic statement, not a measurement.

## Executed

`swiftc -typecheck` over `CoreFailure.swift` and the module, plus a standalone harness of the same
assertions (exact command and result in
`docs/parity-workstreams/receipts/w10-20261030/2146/README.md`). The package test target was not
built: the engine `.build` is absent and the disk floor (15 GB) was not met during this lane.

## Verification (2026-10-30)

The merged tree builds and `NativeNemotronBoltRow2146Tests` runs to **12/12 passing** under
`swift test --skip-build`, so the admission harness is now a package test, not only a standalone
compile. Gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm check:english`,
runtime identity — pass. Still absent: the Bolt checkpoint, the MLX `nemotron_h_omni` class and a
measured tok/s.
