# LFM2 MoE: fused single-token route and combine (row 2465)

Ledger row 2465 (Rapid-MLX v0.16.10): *single-request decode for LFM2 MoE models uses fused routing
and expert combine, matches the greedy baseline token for token, leaves peak memory unchanged and
can be switched off by one setting.*

## Admission

The pinned `mlx-swift-lm` block `Lfm2MoeSparseMoeBlock` runs the stock path for every token:
`route` (gate, sigmoid, arg-partition top-k, gather, normalize, scale), `switchMLP` for the selected
experts, `weightedExpertSum`. The fused path is used only when **all** of these hold:

- `B * L == 1` (one decode row),
- 32–256 experts and top-k 1–8 (LFM2.5-24B-A2B: 64 experts, top-k 4),
- Metal (the kernels are Metal; the engine runs on Apple Silicon),
- the setting is on: `ORVLET_LFM2_MOE_FUSION` is not `0` (default on), or the task-local
  `OrvletLFM2MoEFusion.disabled` override is not true.

The expert projections themselves still run through `SwitchGLU`; only the routing chain and the
combine are replaced, so the selected experts and their weights are the same computation.

## Kernels

Two Metal kernels live in the pinned `LFM2MoE.swift` patch
(`patches/mlx-swift-lm-lfm2-moe-fusion-row-2465.patch`). Both repeat the stock arithmetic step for step, so
the block output is bit-identical to the stock block, not merely close:

1. **Route** (one thread) — reads the `[E]` sigmoid routing weights (float32, computed by MLX's own sigmoid,
   as in the stock route), adds `expert_bias` for *selection* only, and picks the top-k in the order of a
   stable descending sort: larger value first, lower expert index first among equal values. That is the
   order the stock route gets, because MLX runs `argPartition` as a stable merge sort on Metal. Each pick is
   one scan over the experts; there are no thread-local arrays. It then sums the selected weights in that
   order, divides by `sum + 1e-6` (`norm_topk_prob`), multiplies by `routed_scaling_factor` and writes
   `indices: int32[1, 1, k]` and `weights: float32[1, 1, k]`.
2. **Combine** (one thread per hidden element) — the stock combine is
   `(outputs * weights[..., None]).sum(axis: -2)` in the activation type `T`. Each product is rounded to
   `T`, and MLX's small column reduce keeps one running total in `T`, starting from zero and adding the
   experts in order. The kernel does the same: it rounds to `T` after every product and after every
   addition. A single expert is copied, as the stock sum of one row is.

When the expert outputs are not in the block input's type, the stock combine expression is used unchanged.

The setting is read with `getenv` once per block call. (`ProcessInfo.environment` copies the whole
environment into a dictionary on every read; the first version of this patch did that 38 times per token in
both modes. Built from the same tree, the stock path measured 169.9 tok/s with it and 183.3 without.)

The patch is hash-pinned against `mlx-swift-lm`
`3b339ad6e3b3f44c8121ecff5131c7fd55e075e6`; an unpatched checkout fails to compile on the
`OrvletLFM2MoEFusion.revision` marker. A checkout that still carries the first version of the patch is
upgraded in place (`mlx-swift-lm-lfm2-moe-fusion-row-2465-exact.patch`, the manifest's `upgrades`). Upstream
copyright and MIT licence remain.

## Exactness

Two defects made the first version differ from the stock block; both are held by tests now.

- The combine summed the expert products in float32 and rounded once. The stock path rounds after every
  addition, so about a third of the 2,048 hidden elements differed in the last bit on every call, in
  bfloat16, float16 and float32 alike. Expert order and weights were already equal.
- The route kept its top-k in thread-local arrays with an insertion sort. Instantiated for top-k 1, that
  kernel returned the right weight with a stale expert index on Metal (11 of 24 isolated cases; top-k 2 to 8
  were correct). LFM2.5-24B-A2B uses top-k 4, so this never showed in a real decode.

`OrvletLFM2MoEFusion.audit` (process-wide, off unless `begin()` is called) makes each eligible block run the
stock and the fused stages on the same input, records per call whether the experts, the weight bits, the
combine and the block output are equal, and returns the stock result, so every later block is compared on
the stock trajectory. `OrvletLFM2MoEFusion.probeBlock` builds the real block with fresh weights for tests.

## Acceptance

`Tests/OrvletEngineTests/LFM25MoeFusionRow2465Tests.swift` (one serialized suite; the audit and the setting
are process-wide):

Without model files, the real block with random weights through the audit and in both modes:

1. the LFM2.5 shape (2,048 wide, 64 experts, top-k 4, selection bias, normalized) in bfloat16, float16 and
   float32: every call bit-identical;
2. saturated gates and experts with one gate row (ties at the top-k boundary): the stock expert order;
3. every admitted top-k from 1 to 8 over other widths, expert counts, no bias, unnormalized weights and a
   scaling factor;
4. a sequence or a batch, the task-local override and `ORVLET_LFM2_MOE_FUSION=0` keep the stock path.

On the real `LiquidAI/LFM2.5-24B-A2B-MLX-4bit` folder named in `ORVLET_ROW2015_LFM25_FOLDER`:

5. every MoE block of a greedy decode is bit-identical through the audit (`ORVLET_ROW2465_AUDIT_OUT` writes
   the per-block table);
6. one greedy streamed decode with `ORVLET_LFM2_MOE_FUSION=0` and the same prompt with the setting on, in
   both orders: the reply text must be identical token for token, peak `MLX.Memory.peakMemory` must not grow
   by more than 8 MiB, and the fused decode rate must be higher.

The timed comparison of record is the release engine on the exclusive lane (the receipt's `ab.mjs`): both
settings, alternating order, the same prompts, with reply equality, decode rate and peak resident memory.

## Limits

- Only the single-row decode path is fused; prefill and batched decode keep the stock block.
- The route kernel scans all experts on one GPU thread (E ≤ 256). That is cheap at 64 experts but is
  not a workgroup-parallel top-k; a larger expert count needs a different kernel.
- Bit identity rests on how the pinned MLX evaluates the stock chain on Metal: `argPartition` as a stable
  sort, the small column reduce with one row per thread (it needs a thread group of at least k x 32
  threads) and correctly rounded half and bfloat arithmetic. A different MLX pin or GPU could change the
  stock chain's own rounding order; the exactness tests check it on the machine they run on.

## Measured (2026-11-10, Apple M5 Max, LFM2.5-24B-A2B MLX 4-bit)

Receipts: `docs/parity-workstreams/receipts/row2465-20261110-fable-lfm/`.

- Exactness without a model: bit-identical in bfloat16, float16 and float32, with ties, and for every top-k
  from 1 to 8. The same tests against the first version's combine fail on every call.
- Real decode through the audit: 912 MoE block calls (24 tokens x 38 blocks, bfloat16), all bit-identical.
- Token level, release engine, four prompts up to 256 tokens: 914 of 914 tokens identical and all 914
  log-probabilities bit-identical between the setting on and off. The first version parted at token 149 of
  the first prompt.
- Timed, release engine on the exclusive lane, eight 256-token greedy replies per arm, alternating order:
  fused 198.2 and 197.8 tok/s, stock 183.3 and 184.0 tok/s; 8 of 8 replies identical in both pairs. Peak
  resident memory 18.48 GB in every arm (within 7 MB), MLX peak 13.65 GB (within 40 bytes).
- The first version, same harness: fused 160.9 tok/s, stock 169.9 tok/s, 0 of 8 replies identical.
