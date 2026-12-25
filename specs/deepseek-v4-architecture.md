# DeepSeek V4 architecture adapter (deepseek_v4)

Status: implemented in `packages/desktop/native/orvlet-engine` (contract, model
graph, compressor/indexer cache, registration, and the legacy JANGTQ routed-expert
reader with its vendor Metal kernels). The remaining vendor fast paths are listed
under "Performance plan"; see "Verification status".

## Scope

The native MLX runtime loads and runs `model_type: deepseek_v4` checkpoints:
DeepSeek V4 / V4.1 Flash and V4 Pro. This is the first family of the
DwarfStar (ds4) capability set: aggressive routed-expert quants and
compressed KV-cache state, on Apple Silicon Metal for all supported Macs.
Registry admission follows `qwen-text-architecture-compatibility.md`; no type
rewriting and no second loader.

Reference semantics come from the DeepSeek V4 reference ported by Osaurus
`osaurus-ai/vmlx-swift` (MIT, revision `a428d30f64cf38ac9ee19a65c5c7cace8752b053`,
`Libraries/MLXLLM/Models/DeepseekV4*.swift`); attribution in
`THIRD-PARTY-NOTICES.md`.

## Architecture contract

`NativeDeepseekV4Contract` validates the declared geometry before any neural
layer is constructed and refuses unreviewed variants:

- Single latent KV head (`num_key_value_heads: 1`, K ≡ V), `head_dim` 512 with
  partial rotary on the trailing `qk_rope_head_dim` (64) — interleaved-pair
  convention, YaRN theta on compressor layers (`compress_rope_theta`).
- MLA grouped low-rank output (`o_groups` × `o_lora_rank` einsum then `wo_b`).
- MoE: `n_routed_experts` with `n_shared_experts`, sqrtsoftplus scoring,
  noaux bias used for selection only, `routed_scaling_factor`, limited SwiGLU
  `silu(min(gate, swiglu_limit)) * clip(up, ±swiglu_limit)` in fp32, fp32
  routed reduction. The first `num_hash_layers` route through the learned
  `tid2eid` table instead of top-k.
- Manifold hyper-connections (`hc_mult` parallel residual copies with
  split-Sinkhorn mixing, `attn_hc`/`ffn_hc`) and the `model.hc_head` reducer.
- Per-layer `compress_ratios` ∈ {0, 4, 128}: 0 = plain sliding-window
  attention; >0 adds the compressor pool (and at 4 the sparse indexer with
  `index_topk` selection). The synthesized schedule keeps layers 0 and n−1
  plain; middle layers alternate 128 and 4. Attention sinks are per-head
  logits appended pre-softmax.
- Routed expert bit widths (`routed_expert_bit_plan`, `routed_expert_bits`,
  `mxtq_bits` cascades) are decoded for JANGTQ packs; widths outside
  {2, 3, 4, 6, 8} are refused, and the JANGTQ reader admits only 2 and 4.

## Caches and memory pricing

`newCache` builds a sliding `RotatingKVCache` (window `sliding_window`) on
ratio-0 layers and `NativeDeepseekV4Cache` on compressor layers: a local
windowed latent-KV cache plus compressor and indexer pools that grow one
pooled row per `compress_ratio` tokens (dense storage; q8 pool segments of the
reference are a memory optimization, deferred). The `state`/`metaState`
round-trip keeps the reference `dsv4_cache_v1` wire layout so Orvlet prompt-cache
snapshots can persist it.

`KVCacheGeometry` prices the family from `compress_ratios` + `q_lora_rank`:
every layer is window-billed at `4 * num_key_value_heads * head_dim` per
in-window token, and compressor layers add `compressedPoolBytesPerToken`
(compressor row + indexer row, divided by the ratio).

## Weights

Checkpoint tensors load under canonical names
(`model.layers.N.self_attn.{wq_a,wq_b,wkv,wo_a,wo_b,q_norm,kv_norm,attn_sink,compressor.*,indexer.*}`,
`model.layers.N.mlp.{gate.weight,gate.bias,gate.tid2eid,switch_mlp.*,shared_experts.*}`,
`model.layers.N.{attn_hc,ffn_hc}.*`, `model.hc_head.*`, `model.embed_tokens`,
`model.norm`, `lm_head`). `sanitize` applies the vendor rename contract
(`embed.*`, `head.*`, `attn.*`, `ffn.*`, `hc_attn_*`/`hc_ffn_*`, per-expert
`w1/w2/w3` → `gate_proj/down_proj/up_proj`, expert stacking into
`switch_mlp.*`) and drops derived `mtp.*`, `*.tq_bits` and `rotary_emb.inv_freq`.
Routers stay fp32 parameters; per-module precision follows the bundle's own
MLX affine quantization map through the standard load path.

## JANGTQ reader

Legacy JANGTQ ("TurboQuant") packs quantize only the routed experts, the
ds4-style aggressive routed-expert quant; everything else keeps the bundle's
affine MLX quantization. `NativeJANGTQ.swift` reads them; the JANGH2
(`tq2_packed`) reader of `specs/naive-n05-flash-architecture.md` is a different
format and is not involved.

### Format

- `model.layers.N.mlp.switch_mlp.{gate,up,down}_proj.tq_packed`: UInt32
  `[experts, out, ceil(in / (32 / bits))]`, codebook indices LSB-first,
  `32 / bits` per word; `tq_norms`: `[experts, out]` per-row norms (float16 in
  the vendor converter; bfloat16/float32 are decoded identically).
- `jangtq_runtime.safetensors` next to the weights: float32 Lloyd-Max codebooks
  `codebook.{in}.{bits}` (`[2^bits]`, ascending, within [-1, 1]) and float32
  signed-Hadamard sign vectors `signs.{in}.{seed}` (`[in]`, only +1 or -1).
- A projection computes `y[o] = norm[o] * Σ_i H(signs ⊙ x)[i] * codebook[code[o][i]]`,
  where `H` is the normalized Walsh-Hadamard transform applied per power-of-two
  block of `in` (largest first). Gate and up share one width and codebook (the
  fused kernel decodes both); down has its own.
- Widths: 2 and 4 bits (the converter packings the reference verified); any
  other declared width is refused.

### Declaration and widths

- `config.json` `weight_format` (case-insensitive) `mxtq`, `jangtq2` or
  `jangtq4` builds JANGTQ experts at construction (the reference stamp set). Any
  other `jangtq*`/`mxtq*` spelling, a non-string `weight_format`, or an
  `mxtq_seed` that is not a non-negative 32-bit integer is refused.
- The registry closure sees only `config.json`. Real packs usually stamp
  `jang_config.json` instead, and the reference force-stamps `mxtq` whenever the
  sidecar carries codebooks. Equivalently, when the loaded checkpoint carries
  routed `tq_packed`/`tq_norms` banks or sidecar tables and `config.json` has no
  stamp, `sanitize` adopts JANGTQ experts for every layer before the strict
  update. Declared widths that the reader cannot lay out install a refusal that
  the strict update raises as `invalid_model`.
- Per-layer width: a `routed_expert_bit_plan` wins; otherwise the stamp's width
  (`jangtq2` → 2, `jangtq4` → 4); otherwise the contract's routed-bit cascade
  (2 when nothing is declared, the reference `mxtq` width). Deviation: the
  reference fixes `mxtq` at 2 bits even when `routed_expert_bits` says otherwise;
  Orvlet follows the declaration. Widths are never inferred from tensor shapes:
  banks that disagree with the declaration are refused.
- Seed: `mxtq_seed` from `config.json`, default 42 (the reference DSV4 value).
  Deviation: the reference DSV4 path ignores a declared seed.

### Loading (strict)

The sidecar arrives through `AdditionalWeightFilesProviding`: every DeepSeek V4
model names `jangtq_runtime.safetensors`, the pinned loader reads it with the
shards when it exists and ignores the name otherwise. This keeps admission inside
the standard `loadWeights` path, with no call-site change and no process-wide
state, and the strict update raises typed refusals. A directory preflight would
need a second call site and a side channel from the preflight into the registry
closure, which only receives `config.json`.

- `sanitize` moves top-level `codebook.*`/`signs.*` tensors under the
  `jangtq_runtime` module (percent-encoded so the loader's unflatten cannot nest
  them or turn numbers into array indices), renames prestacked
  `switch_mlp.*.{packed,norms}` to `tq_packed`/`tq_norms` when the target is
  absent, stacks per-expert `tq_packed`/`tq_norms` like affine experts, and drops
  `tq_bits`. Conflicting or incomplete sets stay in place for strict refusal.
- `NativeJANGTQRuntimeModule.update` admits the tables with
  `NativeJANGTQRuntimeSidecar`: every entry must be a well-formed table of the
  right dtype, shape and values, and every table the layout needs (codebooks for
  the hidden and expert widths at each layer width, signs for both at the seed)
  must exist. Tables are never generated: the reference's PCG64 sign and
  Lloyd-Max fallbacks are not ported, so a missing sidecar or table is refused.
- `NativeJANGTQProjection` holds lazy zero placeholders of the exact bank
  shapes. During a verified update it refuses another representation for the
  same projection (for example an affine `weight`), a non-UInt32 `tq_packed`,
  a non-floating `tq_norms` and any shape mismatch, and reports a missing bank,
  all as `invalid_model`. Unverified updates (runtime dtype remaps) pass through.
- The admitted tables belong to one model (`NativeJANGTQRuntimeTables`); two
  loaded packs never share them.
- `jangtq_stacked.safetensors` overlays are not read: the indexed shards are
  authoritative.

### Compute

`NativeJANGTQSwitchGLU` runs the reference `TurboQuantSwitchGLU` data flow on the
vendor kernels, for decode and prefill alike: signed Hadamard of the tokens,
fused gate/up with the limited SwiGLU `silu(min(g, L)) * clip(u, ±L)` (the kernel
receives `L` as `round(L * 1000)`, exact for DeepSeek V4's 10), signed Hadamard
of the activations, then the down projection. The MoE uses the vendor scored
down kernel, which applies the route weights and sums the routes in float32,
then adds the shared expert in float32 and casts once, the same fp32 routed
reduction contract as the affine path. Deviation: the reference DSV4 JANGTQ class
gathers per route, casts to the activation dtype and sums there. Token chunks
keep every kernel offset within 32 bits; layouts whose banks exceed 32-bit
offsets are refused. Expert ids are trusted router output, as in the reference.

The five Metal kernel bodies (signed Hadamard ≤ 1024 shuffle and ≤ 8192
shared-memory, fused gate/up SwiGLU, gather and scored gather) are
byte-identical to `Libraries/MLXLMCommon/JANGTQKernels.swift` at the pinned
revision; kernel names are content-addressed. Upstream SHA-256 at the pinned
revision: `JANGTQKernels.swift`
`e3d4228874f14d1ee0a0233505bfb9b9dee95a014d1cf677adc90c2dc6a6a5a4`,
`TurboQuantSwitchLinear.swift`
`8b4464f3dbea109c191d481c1f30ab07f8f728ae36264d52970768521cb9516d`,
`Models/DeepseekV4JANGTQ.swift`
`b82af9f5aa4daf78baf48498b32d74e4c5c7cb7604eb10753471e62b47277b35`,
`LLMModelFactory.swift`
`c0b4333867df56628f853cc86a6cfccdec1f3c7dce5d31421e12a0834ee6f435`. Kernel body
SHA-256 values are asserted by `NativeJANGTQTests`. The offset-addressed,
slot-8 and SSD-streaming variants (`JANGTQStreamingExperts`) and the opt-in
compiled SwitchGLU decode path are not ported.

## Chat conventions

DeepSeek V4 chat/tool/reasoning conventions resolve through the ordinary
`ChatConventionsRegistry` and the bundle's own template; the adapter does not
invent templates. The reference engine forces extra EOS ids `{1, 128803,
128804}` for this family — Orvlet keeps the bundle's `generation_config.json`
authoritative and adds no hidden ids.

## Refusal rules

- Non-`deepseek_v4` `model_type`, non-sqrtsoftplus scoring, non-single latent
  KV head, compress ratios outside {0, 4, 128} or longer than the layer count,
  odd/oversized rotary geometry, routes > experts, bit widths outside
  {2, 3, 4, 6, 8}, nonfinite scalars: `invalid_model` errors before
  allocation.
- JANGTQ: unsupported stamps, seeds and widths before allocation; a missing or
  malformed `jangtq_runtime.safetensors` table, and banks with another
  representation, dtype or shape, during the strict update. All are
  `invalid_model`; nothing is reinterpreted or generated.

## Performance plan (max quality and speed on Apple Silicon)

The eager MLX paths ported here are the reference's own fallback semantics and
are numerically load-bearing. Hardware acceleration is first-class work, not a
deferred afterthought:
- **Fused register-resident split-Sinkhorn mHC kernel (`orvlet_hotpath_mhc_sinkhorn_v1`)** in `NativeDecodeHotPathKernels.swift` / `NativeDeepseekV4Math.hcSplitSinkhornOps` (gated by lock-free `ORVLET_HOTPATH_MHC_SINKHORN`, verified under all 5 Row 1704 kernel contract gates): computes `(pre, post, comb)` and all `iters` Sinkhorn row/column normalizations in FP32 thread registers in a single Metal dispatch (replacing ~85 eager ops per `attn_hc`/`ffn_hc` call across both `deepseek_v4` and `glm5_next`).
- **Cached `SwitchGLU` expert references & `lhsIndices`**: `NativeDeepseekV4MoE` caches resolved `(gate_proj, up_proj, down_proj)` leaves outside module reflection (invalidated on parameter/module updates), while `SwitchLinear` uses `NativeHotPathLHSIndexCache` for unsorted decode/verify rows.
- Remaining vendor fast paths (heads-16/steel prefill attention, fused gate+up limited-SwiGLU for affine experts, tiled pool attention) are admitted only after contract verification against the eager path (the same qualification rule as `specs/orvlet-engine-hand-tuned-metal-kernels-v153-row-1212.md`). Decode and prefill benchmarks against ds4 receipts are required before any speed claim.

JANGTQ packs already run the vendor kernels ("JANGTQ reader"). They have no
eager fallback (Metal is required), so they are qualified against a plain Swift
statement of the format and against the affine path on dequantized weights,
within float32 tolerance rather than bitwise: SIMD reductions and
`metal::fast::exp` do not reproduce a scalar summation order.

## Verification status

Implemented and tested by this change:

- Contract decode/refusal matrix, bit-plan cascade, synthesized compress
  schedule, canonical weight paths, vendor-key sanitization and expert
  stacking, registration/readiness, cache-geometry pricing: engine unit tests
  (`NativeDeepseekV4Tests`).
- Forward with cache continuation equal to the full-sequence forward on a
  synthetic weighted model (covers hash-layer routing, limited SwiGLU,
  hyper-connections, sliding cache, compressor and indexer pools).
- JANGTQ (`NativeJANGTQTests`): kernel bodies byte-identical to the pinned
  upstream (SHA-256); signed Hadamard on the shuffle, shared-memory and split
  paths, fused gate/up limited SwiGLU (2 and 4 bits, clamp on and off), gather
  and scored down kernels, and the whole `NativeJANGTQSwitchGLU` (decode and a
  short prefill) against a plain Swift reference; sidecar admission and its
  refusals (file and in-memory); bank refusals during the strict update; stamp
  dispatch through the registry; vendor-key sanitization with checkpoint
  adoption; and the JANGTQ model equal to the affine model on dequantized
  experts for prefill and cached single-token decode, with an unrotated control
  that must diverge.

Not run by this change (still required by the full acceptance gate):

- Real native load/generation of pinned DeepSeek V4 / V4.1 Flash and V4 Pro
  artifacts, tool/reasoning/EOS behavior, cancellation, restart persistence
  and offline checks.
- Loading a real JANGTQ pack (no artifact on the verification machine) and
  matched-hardware benchmarks against ds4 receipts on the exact artifacts.

## Follow-ups

- A directory preflight that reads `jang_config.json` widths for unstamped
  packs (today their widths must be declared in `config.json`), which needs a
  call site in the engine's model loader.
- `jangtq_stacked.safetensors` overlays and SSD expert streaming
  (`JANGTQStreamingExperts`).
- Vendor Metal kernels listed under "Performance plan".
- SSD persistence of the compressed pool state beyond prompt-cache snapshots
  (the ds4 expert-streaming lane).
- Qwen3.8-Flash-Next (`qwen4_exp`) and GLM 5.x (`glm5_next`) adapters.
