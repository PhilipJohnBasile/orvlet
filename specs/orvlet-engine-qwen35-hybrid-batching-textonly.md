# Qwen3.5/3.6/3.8 hybrid text-only loads, batched decode and DFlash 2 replay (rows 2014, 2133, 2143, 2298)

Status: implemented and executed on the local 4-bit/6-bit/8-bit Qwen3.5/3.6/3.8 MLX packs.
Owner-visible behaviour changes: a vision checkpoint can load through its text implementation
without batching, concurrent MLX decode batches a hybrid Gated-DeltaNet target (including a
`qwen3_5_moe` MoE) without an MTP head, a text-only target stages the text MTP drafter, and a
quantized Gated-DeltaNet target replays only its recurrence after a partially accepted DFlash 2
block.

## What changed

- **Text-only load of a vision checkpoint.**
  - `NativeLoadProfile.textOnly` (`ModelFit.swift`, parsed in `EngineControl.swift`): a `load`
    option that selects the text implementation for a checkpoint with a `vision_config`, without
    enabling batching. Image input is refused by that load; the cold prompt cache, which the batch
    driver cannot carry, stays available.
  - **Vision-tower memory admission exclusion and skipped loading (rows 2013/2616).**
    `NativeSafetensorsIndex` counts vision-only tensor payload bytes (`visual.*`, `model.visual.*`,
    `vision_tower.*`, `model.vision_tower.*`, `vision_model.*`, `model.vision_model.*`,
    `multi_modal_projector.*`, `model.multi_modal_projector.*`, `mm_projector.*`,
    `model.mm_projector.*`, `embed_vision.*`, `model.embed_vision.*`, `vision_embedder.*`,
    `model.vision_embedder.*`) from safetensors headers (both indexed and single-file checkpoints)
    into `LocalMLXModel.visionWeightsBytes`. When a multimodal MLX checkpoint loads through the
    `.language` loader (via `textOnly: true`, quantized KV, batching, DFlash 2, or missing
    processor files), `LocalMLXModel.effectiveWeightsBytes(for: .language)` subtracts
    `visionWeightsBytes` for `EngineGovernor` reservation, `EngineModelHost.unloadForMargin`,
    `weightResidency`, and `loaded.weightsBytes`. `EngineVisionLoader.load(_, loader: .language)`
    registers `OrvletSkippedWeights` (composing with any streaming-expert predicate) so vision
    tensors are dropped as each shard opens instead of remaining mapped in GPU memory.
  - A `parallel` load (`NativeLoadProfile.parallel` 2–8) now also selects the text implementation
    when the checkpoint has one (`MLXEngine.swift`, `EngineVisionLoader.effectiveLoader`). Before
    this, a `qwen3_5`/`qwen3_5_moe` pack with a `vision_config` was refused with
    "MLX decode batching requires a full-precision text cache…" because the *inspected* vision
    loader, not the effective text loader, was checked.
  - `promptCachePersistenceInertReason` and `automaticPromptCacheContext` judge the effective
    loader (`model.loader == .language || !acceptsImages`), so a text-only vision load offers the
    cold cache and no longer reports the option inert.
- **Hybrid batched decode without an MTP head** (`MLXDecodeBatchModel-v153-row-678.swift`,
  `MLXEngine.swift`): `qualifyBatched` sends a model that builds `MambaCache` layers through
  `qualifyMTP`, the hybrid row view that stacks and splits recurrent state per stream. `qualifyMTP`
  accepts `Qwen35MoEModel` (a `Qwen35Model` subclass) as a hybrid target. A `parallel` load with no
  `mtpDepth` therefore serves a Qwen3.6-35B-A3B target. See
  `specs/orvlet-engine-batched-decode-row2972.md` for canonical row ordering, sticky recurrent
  stack reuse across dynamic join/eviction, shared attention batch offsets, multi-width kernel
  warmup, and `nextTokenLogits` prefill forwarding (row 2972).
- **Text MTP drafter for a text-only target** (`NativeMTPModel.swift`): `NativeMTPStaging` takes
  `textOnly` and drops `vision_config`/`audio_config` from its private config copy, so the shared
  factory selects the text MTP drafter. A text-only 27B target with `mtpDepth` used to abort with
  `Qwen35VLMNextNDraftModel requires a Qwen35 VLM target`.
- **Quantized GDN capture for DFlash 2** (`NativeGDNRecurrentReplay.swift`,
  `NativeDFlashGeneration.swift`): the recurrence-only rollback now wraps a quantized
  `in_proj_a`/`in_proj_b` (`NativeGDNCaptureQuantizedLinear`, a `QuantizedLinear` subclass built from
  the source layer's packed weight, scales and biases) and installs for any hybrid target, not only
  a Prism Hadamard pack. A 4-bit 27B target therefore rolls a partially accepted block back by
  replaying its Gated DeltaNet recurrence instead of re-running the whole model. The whole-model
  replay remains the fallback, and `ORVLET_DFLASH_RECURRENT_REPLAY=0` keeps it for A/B.
- **DFlash 2 gate override for measurement** (`MLXEngine.swift`): `ORVLET_DFLASH_GATE_FORCE=1`
  enables the measured draft path and reports "forced by ORVLET_DFLASH_GATE_FORCE for measurement"
  in the gate. Production still requires the startup benchmark to win; the override never changes
  what a normal load serves.

## Executed (2026-10-30, Apple M5 Max, 128 GB, macOS 27.2, release engine)

Build: `pnpm --filter @orvlet/desktop prepare:orvlet-engine` (llama.cpp b12015
`a34de861…`, MLX 0.32.4, mlx-swift-lm `3b339ad6…`), engine binary
`packages/desktop/resources/orvlet-engine/orvlet-engine`.

| Run | Command (lane.sh) | Result |
| --- | --- | --- |
| 8 concurrent Qwen3.6-35B-A3B-4bit streams | `run w25 -- node scripts/orvlet-engine-concurrent-referee.mjs --model …/mlx-community--Qwen3.6-35B-A3B-4bit --streams 8 --mtp-depth 0 --max-tokens 64 --prompt-tokens 120` | 135.94 tok/s aggregate, 94.998 sequential (1.431×), 8 streams equal their one-at-a-time runs, worst first token 1.536 s |
| 4 concurrent Qwen3.8-27B-4bit MTP chats | `run w25 -- … --model …/mlx-community--Qwen3.8-27B-4bit --streams 4 --mtp-depth 2 --max-tokens 48 --prompt-tokens 120` | 51.46 tok/s aggregate, 26.51 sequential (1.941×), worst first token 1.301 s, all four equal their one-at-a-time runs; status `parallel 4`, `mtpDepth 2`, acceptance 1.0, 51 shared verify steps, peak 4 verify rows |
| 16K Qwen3.6-35B-A3B after a restart | `run w25 -- node /tmp/w25-restart-16384.mjs … 12500 64` (textOnly profile, state directory, two engine processes) | 15,895-token prompt; follow-up text identical after restart; restored first token 4,578 ms vs 4,745 ms uninterrupted; `cached_tokens 0` |
| 27B DFlash 2, startup gate | `run w25 -- node scripts/n2-family-receipt.mjs --draft …/z-lab--Qwen3.8-27B-DFlash2 --draft-tokens 7` | gate disabled: drafted 0.70× plain; plain decode 33.06/33.03 tok/s |
| 27B DFlash 2, forced measurement | same with `ORVLET_DFLASH_GATE_FORCE=1` | acceptance 61 accepted / 159 rejected (0.277), 23.84/23.99 tok/s; 512-token prompt text identical to plain, 1,025-token prompt first differs at "Strategy"/"Approach" |

## Not run

- No real run of a `qwen3_5_moe` MTP head: neither the 3.6-35B-A3B pack nor any other local file
  carries `mtp.*` tensors, and there is no MoE MTP sidecar on disk.
- No cold-tier write for a `qwen3_5_moe` hybrid: the automatic cache still needs a keepable hybrid
  entry plus a recurrent checkpoint path for a stock (non-Prism) pack, which this change does not
  add. The 16K restart run above is therefore a cold prefill (identical output, 4.58 s first token).
- No DFlash 2 drafter ring persistence: no DFlash 2 draft exists for a 3.6-35B-A3B target (the
  local z-lab 3.6 drafter is DFlash 1 and is refused by the draft contract), so the ring has no
  compatible pair to persist.
- The 3.6-35B-A3B MTP arm and the cold-tier write are described above; no other row-named target
  was downloaded for this change.

## Tests (executed)

```
node packages/desktop/scripts/run-orvlet-engine-swift.mjs build --build-tests   # Build complete
node … test --skip-build --filter MTPRuntimeModelTests                          # 4 tests passed
node … test --skip-build --filter NativeHybridColdCacheRow2143Tests             # 2 tests passed
```

`textOnlyStagingDropsTheVisionSubConfigForTheTextDrafter` is the new test: with
`textOnly: true` the staged config has no `vision_config`/`audio_config`, and with `false` it keeps
both. The 2143 deterministic suite still passes unchanged.
