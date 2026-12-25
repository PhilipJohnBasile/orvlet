# Gemma 4 26B-A4B expert streaming and the 8 GB budget (parity row 1975)

## Goal

Run a 26B-A4B MoE on an 8 GB Mac by keeping a small shared core plus the FP16 key/value cache
resident and streaming only the routed 4-bit experts from SSD. With no weights on disk, the bounded
mechanism this lane can build and prove is the **pack admission and the budget arithmetic**: what the
core costs at a declared width, what the cache costs at a context, how much one token reads, and
whether the result fits the machine. The streaming engine itself is the follow-up.

## The published checkpoint

`google/gemma-4-26B-A4B-it` (config and both shard headers read 2026-10-30; 51,611,872,412 bytes,
26,544,131,376 parameters in the index metadata):

| Part | Parameters | BF16 bytes |
|---|---|---|
| Text core (embedding, attention, shared MLP, norms; no experts) | 2,395,153,694 | 4,790,307,388 |
| Experts (30 layers × 128 × `gate_up_proj`/`down_proj`) | 22,837,985,280 | 45,675,970,560 |

Per layer the experts are stacked: `model.language_model.layers.<i>.experts.gate_up_proj`
`[128, 1408, 2816]` and `.experts.down_proj` `[128, 2816, 704]`; the shared feed-forward is
`layers.<i>.mlp.{gate,up,down}_proj`. `layer_types` is 25 × `sliding_attention` (window 1024) and
5 × `full_attention`; `tie_word_embeddings` is true, so there is no separate output head;
`num_key_value_heads` 8 with `head_dim` 256, and the full layers use `num_global_key_value_heads` 2
with `global_head_dim` 512.

## Design

`NativeGemma4ExpertBudget` (Foundation only) prices a pack from its headers:

- **Core** = every text tensor outside `.experts.`, at a declared `Storage(bits:groupSize:)`
  whose bytes per parameter are `bits/8 + 2/groupSize` (the group scale). At 4 bits with group 64 the
  published core is **1,272,425,399 bytes (1.27 GB)** — inside the row's 1.35 GB budget, which leaves
  about 78 MB for a wider attention or norm tier.
- **Cache** = sliding layers capped at the window plus full layers growing to the context, key and
  value, two bytes per element: 377,487,360 bytes at 8,192 tokens and 880,803,840 at 32,768.
- **Resident** = core + cache + a declared workspace (default 256 MB): 1,918,348,215 bytes at 8k,
  leaving 6.08 GB of an 8 GB budget.
- **Streaming** = one routed expert's parameters × `top_k_experts` × layers, at the pack width:
  758,292,480 bytes (723 MiB) per token at 4 bits. That is the honest constraint on this row: the
  budget fits, but the SSD must deliver ~0.72 GB per token, so throughput is disk-bound.
- **Admission** = every layer must carry both stacked expert tensors with the configured expert axis;
  a pack declared 4-bit must store them as `U32` with `scales` beside them; a BF16 source checkpoint
  is admitted only when priced at 16 bits. A pack that does not fit the budget is refused with the
  core, cache and workspace numbers in the message.

`orvlet-engine gemma4-ssd-budget --model <folder> --context <tokens> [--budget-gb <n>]` prints the
plan as one `orvlet.gemma4-ssd-budget` receipt.

## Acceptance, as this lane could run it

Executed with a standalone `swiftc` harness:

- Synthetic 4-bit pack (2 layers, 4 experts): admitted, core 2,064 parameters / 1,096 bytes, cache
  512 bytes at 8 tokens, 192 bytes of experts per token, 204-byte expert pack.
- A BF16 expert pack declared 4-bit is refused `unsupported_format`; the same folder priced at 16
  bits is admitted.
- A 4,096-token context against a 1 MiB budget is refused `invalid_model` with the computed numbers.
- Published header-only replica (sparse, 136 KB allocated of 51.6 GB logical): core
  2,395,153,694 parameters, experts 22,837,985,280, and the projections above.

## Not run

- No weights downloaded and no generation: the 51.6 GB pack is the owner artifact.
- No expert pack builder, no per-token prefetch/eviction, no Metal path for a streamed expert, no
  measured tokens/s. The row's "runs on an 8 GB Mac by streaming" is therefore not demonstrated.
- `swift test`, `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check` — disk 13 GiB against a
  15 GiB floor, GPU held by another lane.

## Verification (2026-10-30)

The merged tree builds (engine plus test target) and `Gemma4ExpertBudgetRow1975Tests` runs to
**4/4 passing** under `swift test --skip-build` — the admission, pricing, refusal and synthetic
4-bit-pack cases above, previously "written, not run". Gates on the same tree: `pnpm typecheck`,
`pnpm lint`, `pnpm architecture:check`, `pnpm check:english`, engine runtime identity — all pass.
Still absent: the 51.6 GB pack, the pack builder, the prefetch/eviction path and any tokens/s.


## Streaming loader and store (2026-10-31)

The 4-bit MLX checkpoint `mlx-community/gemma-4-26b-a4b-it-4bit` (15.4 GB, Apache-2.0, group 64
affine; router projections 8-bit) stores each layer's experts as three pre-split banks
`language_model.model.layers.<i>.experts.switch_glu.{gate,up,down}_proj.{weight,scales,biases}`,
each `[128, ...]`. One expert across the three projections is 3.35 MB; one token routes 8 experts in
each of 30 layers, so a cold token reads about 0.80 GB.

`NativeGemma4ExpertStore` (`NativeGemma4ExpertStoreRow1975.swift`) is the loader:

- **Admission** (`supports`): `config.json` declares `gemma4`/`gemma4_text`, affine quantization and
  experts; the index names all nine tensors for every layer. Anything else stays on the resident
  path or is refused as before.
- **Load**: `registerSkippedBanks` makes the patched loader (`OrvletSkippedWeights`) drop the nine
  expert tensors of every layer as each shard opens, so the 13 GB of experts are never mapped.
  `NativeExpertStreaming.isRoutedExpertTensor` recognises the layout, so `streamableExpertBytes` is
  counted. After the load, `install` replaces each `QuantizedSwitchLinear` bank (found by module
  path) with `NativeGemma4StreamedSwitchLinear`, and refuses a model on which it did not replace
  all 90 banks.
- **Store**: private APFS clones of the shards opened `F_NOCACHE`; one slot pool per projection
  (an MLX array per row, `[slots] + row shape`) shared by all layers; least-recently-used slots,
  never evicting an expert the current call still needs; reads are `pread` straight into the slot,
  in parallel. Slots are written only while no GPU command reads them (the call's expert ids are
  read on the host, and every later layer's ids depend on this layer's output).
- **Chunking**: a prefill call can route to all 128 experts. If a call names more experts than
  there are slots, the experts are served in chunks; the projection runs on the whole call with ids
  outside the chunk mapped to a neighbouring slot, and only rows whose expert is in the chunk are
  kept (`where`). The sorted prefill path stages each chunk in ascending slot order so
  `sortedIndices` stays valid; decode (unsorted, at most 8 ids) uses the cache.
- **Budget**: `resident` weight reservation is the shared core (all non-expert tensors, vision tower
  included, memory-mapped) plus `minimumSlots` (16) expert slots; after the context is fixed the
  same sizing code as the JANGH store (`NativeExpertStoreSizing`) gives the pool what is free beyond
  the context's key/value cache, the turn's working memory and a margin, under its own lease.
  The key/value cache is FP16 unless the load profile asks otherwise.
- `orvlet-engine gemma4-ssd-budget --model <mlx folder> --context <n> [--budget-gb <g>]
  [--pool-slots <n>]` prices this layout from the real tensor sizes.

## Acceptance for this machine (no 8 GB Mac here)

1. The synthetic suite `NativeGemma4ExpertStreamingRow1975Tests` proves the streamed bank equals
   the resident bank bit for bit on the decode, sorted-prefill (chunked) and unsorted-chunked paths.
2. A real-weight run of the 4-bit pack on this Mac under a 2.5 GiB admission budget:
   `weightResidency == streaming-routed-experts`, greedy output (a short prompt and a ~1.4k-token
   prompt) identical to a fully resident run of the same pack, and the process stays inside 2 GiB
   of resident core + KV + expert pool as measured by MLX active memory.
3. The 8 GB measurement itself needs an 8 GB machine; the result is PARTIAL for that reason only.

## Expert pack (alignment)

The mlx-community checkpoint is not mappable in place: one odd-sized tensor shifts later tensors off their
element boundary, and the patched memory-mapped reader then copies each misaligned tensor *before* the skip
predicate runs. Loading the converter's files for streaming read and copied 5.3 GB per shard (70 s, a
shard-sized transient). `orvlet-engine gemma4-pack --model <folder> --out <new folder>`
(`NativeGemma4ExpertPack`) rewrites the checkpoint as `model-core.safetensors` and
`model-experts.safetensors` with every tensor on a 64-byte boundary, copies the bytes unchanged, hashes each
tensor (SHA-256) while reading the source and again when reading the written pack back, and refuses on any
difference. `NativeGemma4ExpertStore.streams` admits a folder only when the layout is supported and every expert
tensor is aligned; otherwise `NativeExpertStreaming.refusalAdvice` names the pack command. Loading the pack maps
12,846,366,720 expert bytes and 2,494,614,684 core bytes with zero copied bytes (12 s versus 70 s).

## Executed (2026-10-31, this Mac: Apple M5 Max, 128 GB; `lane.sh build` / `lane.sh gpu`, timeouts inside)

- `node packages/desktop/scripts/run-orvlet-engine-swift.mjs build --build-tests` (engine plus tests): Build complete.
- `... test --skip-build --filter NativeGemma4ExpertStreamingRow1975Tests`: 4/4 pass. The streamed bank equals the
  resident `QuantizedSwitchLinear` bit for bit (decode with 8 ids, sorted prefill of 160 rows over 40 experts with
  16 slots, unsorted multi-chunk, repeated call with 8 hits and no reads, 18-tensor pack built and re-read).
- Pack of the real checkpoint (`gemma4-pack`, 1,427 core and 270 expert tensors, `verified: true`).
- `... --filter NativeGemma4RealStreamingRow1975Tests` with the real pack, `contextTokens` 4096, greedy, two chats
  (34-token and 1,942-token prompts): resident run versus streaming runs with a 16-slot pool (6,144 MB admission)
  and a 303-slot pool (8,192 MB admission). All three produce identical text and identical token counts (55 and
  75). Numbers are in the receipt.
- `orvlet-engine gemma4-ssd-budget` on the real pack: core 1,353,689,148 B, FP16 KV at 4,096 tokens 293,601,280 B,
  16 expert slots 53,526,528 B, workspace 268,435,456 B: 1,969,252,412 B resident, inside 2 GiB with 178 MB spare.
- `pnpm architecture:check` (0 violations), `pnpm check:english`, `node packages/desktop/scripts/orvlet-engine-runtime-identity.mjs`
  (reviewed-unchanged; no MLX or llama.cpp patch was added) pass.

## Not run

- No 8 GB Mac is available: the row's headline measurement (the 26B-A4B decoding on a real 8 GB machine with its
  OS and apps resident) was not taken. A 2 GiB budget was proven by pricing and by MLX-active accounting on this
  Mac, not by an 8 GB run.
- The engine's turn admission still reserves a fixed 2 GiB of scratch plus 512 MiB of overhead for every model
  (`NativeTurnAdmissionPlan`), so the engine admits this pack only above about 5 GiB of budget. An 8 GB Mac's usable
  budget is 4 GiB, so the product would refuse it until the working-memory price is made model-specific (the
  resident run's MLX peak was 0.87 GB above its loaded weights for a 1,942-token prompt).
- Streaming decode is SSD-bound: 3.9 tokens/s with the 16-slot pool and 5.4 tokens/s with 303 slots here, versus
  40 tokens/s resident. Speed on a smaller Mac's SSD was not measured.
- Images with a streaming load: the vision tower stays memory-mapped but was not exercised.
- `pnpm typecheck` (no TypeScript changed), `pnpm lint` (2 existing errors in `tests/fixtures/credentialHelperToken-real-app.row1773.mjs`
  and `nextUnreadAcrossProjects-real-app.row2331.mjs`, files this change does not touch).

## Row 2828: images on a streamed model
Executed: `NativeStreamedImageRow2828Tests` — real 448 px and 1344 px images answered correctly on the streamed pack; the vision encoder runs as its own evaluated pass (`NativeVLMFeatureCache` evals pixels and features before prefill), 0.12 s per image, repeat served from the cache. Not run: much larger or multiple images, other model families; image-bearing prefill is still one pass.

## Row 2437: appended images keep earlier image features
Executed: `appendedImagesKeepEarlierImageFeatures` — encoder runs 1, 2, 3 and cache hits 0, 0, 0 across requests carrying 1, 2, 3 images (an earlier image is no longer sent once its KV prefix is reused, so the feature cache sees no hit; the encoder runs once per turn for the appended image only).

Also implemented: language-model KV prefix reuse for image-bearing prompts (Gemma 4). A prompt cache entry keeps the token position after its last image and the SHA-256 digest of every image it covers; a later turn reuses that entry only when it repeats those images in the same order and shares tokens through the last one, then trims the kept cache to that position and feeds the model only the uncached suffix and pixels of images appended after it. Measured in the same test: prompt 287 tokens cached 0; prompt 545 cached 261; prompt 803 cached 519, all answers correct.

## 8 GB Mac budget admission and model-specific working memory (Row 1975 completion)

Previously, the engine's load context settlement (`settleContext`), turn admission
(`NativeMLXTurnAdmission`), and expert-pool sizing (`NativeExpertStoreSizing`) fell back to the
fixed `NativeTurnAdmissionPlan.workingBytes` (2.5 GiB = 2 GiB scratch + 512 MiB overhead) and
`NativeExpertStreaming.turnMarginBytes` (2 GiB) for Gemma 4 26B-A4B because
`NativeMLXPhasePricing.inspect` accepted only `Qwen2Model` and `Qwen3Model`. Combined with the
1.35 GB text core (`1,353,689,148 B`), 16-slot expert floor (`53,526,528 B`), and 512 MiB resident
overhead (`~1.81 GiB`), the fixed 2.5 GiB reservation summed to `~4.31 GiB` and refused every load
and turn on an 8 GB Mac (`NativeMemoryBudget(physical: 8 GiB)` -> `4 GiB` usable budget).

### Design

- **Model-specific phase pricing (`NativeMLXPhasePricing.inspectGemma4Streamed`)**: when a Gemma 4
  pack streams routed experts through `NativeGemma4ExpertStore`, the engine derives a conservative
  phase price directly from the checkpoint's validated Gemma 4 geometry (`hidden_size`, shared MLP
  `intermediate_size + top_k_experts × moe_intermediate_size`, `max((heads + 2·kvHeads)·headDim,
  (heads + 2·globalKVHeads)·globalHeadDim)`, `vocab_size`) after confirming the model creates
  `KVCacheSimple`/`RotatingKVCache` caches. For Gemma 4 26B-A4B this prices working memory at
  `~1.35 GiB` for a 512-token prefill step (strictly above the measured 0.87 GB peak), dropping to
  `~0.99 GiB` at 256 tokens and `~0.81 GiB` at 128 tokens via Row 2607 autofit.
- **8 GB Mac admission**: with the 1.35 GB shared text core + 16-slot floor + 512 MiB resident
  overhead (`1.81 GiB`) and accurate Gemma 4 `KVCacheGeometry` (`5` full layers at `2 × 512` and
  `25` sliding layers at `8 × 256`), an 8 GB Mac's 4 GiB usable budget cleanly admits 4,096- and
  8,192-token FP16 contexts at 512-token prefill (and up to 16,384 tokens by lowering the prefill
  step to 256), while still refusing budgets too small to hold the core, pool floor, FP16 KV cache,
  and working memory.
- **Expert pool sizing**: `MLXEngine` passes the model-specific phase working bytes and a bounded
  Gemma 4 streaming turn margin (`256 MiB`, on top of the phase working price's `128 MiB` floor and
  `512 MiB` overhead) to `NativeExpertStoreSizing`, letting spare RAM beyond the turn expand the
  expert pool without starving turns.
- **Pack marker & budget arithmetic integrity**:
  - `NativeGemma4ExpertStore.streams(directory:)` rejects a folder whose `orvlet-gemma4-pack.json`
    marker is corrupt or has `verified != true`.
  - `NativeGemma4ExpertBudget.measured` refuses `poolSlots < NativeGemma4ExpertStore.minimumSlots`.
  - `NativeGemma4ExpertBudget.Plan.perTokenExpertBytes` multiplies per-token routed parameters by
    `expertStorage.bytesPerParameter` so it reports bytes (matching `758,292,480 B` for the 26B-A4B
    4-bit projection).
  - `NativeGemma4ExpertStore.admissionPlan(...)` exposes the pure 8 GB / custom-budget admission
    calculation shared by engine load planning and CPU unit tests.
