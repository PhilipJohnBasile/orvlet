# Orvlet Engine: Recursive Flint architecture (row 2036)

Status: implemented; row verdict HAVE (see "Parity measure" and "Free-run closure"). Supplements `specs/orvlet-engine.md` and
`specs/orvlet-engine-trending-architectures-20261024.md` (which recorded `flint` as unimplemented because no
reference existed; rec and Rapid-MLX now provide one).

## Contract

The Engine loads the published `RecursiveSI/flint` 4-bit MLX build (`model_type` `flint`, class
`FlintForCausalLM`) through its ordinary MLX loader. The architecture is `NativeFlintModel`
(`NativeFlintModel.swift`), registered with the MLX LLM registry next to the other native adapters
(`NativeQwenArchitectureRegistration`, and the model-fit family list in `ModelFit.swift`).

- 49 layers, hidden size 2048, 32 query heads, 4 key/value heads, head dimension 128, q and k RMS-normalised per head.
- `layer_types` selects 35 sliding-attention layers (window 513 including the current token) and 14 full-attention
  layers. `no_rope_layer_indices` (the 14 full layers) skip rotary embedding; the others use base 10,000.
- Every attention layer has learned sink logits (`self_attn.softmax_offset`, float32 after loading) passed to the fused
  scaled-dot-product attention.
- Layers 0 and 1 (`mlp_only_layers`) use a dense SwiGLU MLP (6144). The others use 256 routed experts (512 wide) with
  top-6 routing by sigmoid scores plus `expert_bias` (zeros when the checkpoint omits it), weights normalised over the
  chosen experts in float32, and an always-on shared expert (1024 wide), without a shared-expert gate.
- The router weight is a plain parameter, never quantized. Projections, routed experts and `lm_head` are 4-bit
  group-64 affine; `embed_tokens` is built pre-quantized at `mlx_export.embedding_bits` (8) so the loader's global
  4-bit setting does not apply to it.
- The export stores packed words as bytes; `sanitize` reads them as 32-bit words.
- Caches: `KVCacheSimple` for full layers, a 513-token rotating cache for sliding layers (`newCache`). Mixed
  quantized KV is row 2037, not this row.
- The configuration is validated before any allocation: positive bounded sizes, even head dimension, `layer_types`
  of the right length and kind, in-range layer indexes, SiLU, sigmoid scoring with normalised top-k, attention
  sinks, untied embeddings, default rotary, and 4-bit projections with equal routed-expert bits (3-bit experts are
  refused, not approximated).

## Origin and licence

The layer layout and routing follow rec's `rec_mlx/model.py` (Apache-2.0, revision
`497c9035923e6886fbaa6f9bc557b30eb3857a42`); Rapid-MLX's `flint.py` (Apache-2.0, adapted from an MIT reference) was
read for the precision trap noted below but no code was taken from it. The Swift is a new implementation. The
component is recorded in `third-party/copied-components.json` and `THIRD-PARTY-NOTICES.md`; no weights are bundled.

## Parity measure

The reference is rec's own model code run by rec's bundled interpreter (`Tests/scripts/make_flint_reference.py`),
with ordinary bf16 caches, which is rec's `kv_format` (`flint-int4.json`). It records 48 greedy tokens for five fixed
prompts (`Tests/fixtures/flint-greedy-reference.row2036.json`) and the three highest logits per step.

The checkpoint is a bfloat16 mixture of experts whose routing flips on small numeric differences. Measured with rec
itself (rec 0.1.0, MLX 0.32.0), teacher-forcing rec's own tokens while splitting the prompt prefill into chunks of 2
or 3 tokens instead of one, rec agrees with its reference on 228 to 229 of 240 steps (worst prompt 40 of 48); the
largest logit gap it flips is 0.88. Exact free-running equality is therefore not a stable property even for rec.
Parity here means teacher-forced top-1 agreement within that spread: at least 94 % overall and 80 % on every prompt.

A fused-kernel suspicion was checked and ruled out: with real tensors, MLX's fused attention with sinks matches a
float32 explicit softmax to within 0.3 % at every decode layer, and a synthetic test (`fusedSinkAttention...`) pins
that for shapes 1 to 1,500 keys.

## Result

- The 4-bit checkpoint loads strictly (no missing or extra tensors) and generates coherent text.
- Teacher-forced agreement 231 of 240 (96.25 %), per prompt 47, 48, 46, 48 and 42. Free-running greedy output equals rec's on 2 of 5 prompts for all 48 tokens; the other three part at
  steps 2, 27 and 2.
- Eight misses sit at reference gaps of 0.03 to 0.64, inside rec's own spread. One miss, prompt 1 step 2, is a gap of
  2.48 logits, above rec's largest flip of 0.88. Swift's one-shot (non-incremental) forward over the same tokens
  picks rec's token there, so the incremental path is more sensitive on that token; the cause was not isolated.
  The row is PARTIAL because of that outlier and the free-run divergences, not because of a structural defect.

## Executed (2026-10-26, M5 Max 128 GB, MLX Swift 0.32.3)

- `node packages/desktop/scripts/run-orvlet-engine-swift.mjs build --build-tests`: build complete.
- `... test --filter NativeFlintArchitectureRow2036Tests` with `ORVLET_ENGINE_TEST_FLINT_FOLDER` set to the rec model
  cache: 7 tests passed (configuration refusals, layer parameter layout, caches, sanitizer, hand-calculated routing,
  sink attention vs explicit softmax, real-checkpoint teacher-forced agreement 231/240).
- Reference generation with `make_flint_reference.py` and the chunked self-spread probe with rec's interpreter.
- `node packages/desktop/scripts/orvlet-engine-runtime-identity.mjs`: pass, patch binding unchanged.

## Not run

- No rec server comparison over HTTP, no sampled (non-greedy) comparison, no context beyond 48 generated tokens,
  no other quantization, no mixed-KV (row 2037), no throughput measurement (row 2040).
- No Electron or app model-library path (a later row).

## Free-run closure (2026-10-26, supersedes the PARTIAL verdict above)

The outlier (prompt 1, a 2.48-logit miss) was traced with a layer-by-layer comparison of a token computed alone against the same
position computed in a batch: relative error crept to 26 % by layer 45 and then jumped 12x at layer 46, where the router flipped
experts (rec's own model stays under 11 % and 4 % at those layers). The cause was the expert combine summed in bfloat16. The
Engine now sums the six experts in float32 and rounds once (`NativeFlintSparse.combineInFloat32`, default true): the same
comparison gives 4.6 % at layer 46 and 13.5 % at worst (`aSingleTokenStepAgreesWithTheSamePositionInABatch`).

Free-running greedy on 24 prompts of 64 tokens against rec (fixture `flint-stable-reference.row2036.json`, rec run in one piece and in
chunks of 2 and 3; rec agrees with itself on only 6 of the 24 and its 64-token paths all contain near-ties): on ordinary bf16 caches
9 prompts are identical, 15 part from rec at a step where rec's own top-2 gap is under 1.0 logit, and none part at a larger gap
(`freeRunningGreedyPartsFromRecOnlyAtNearTies`); teacher-forced agreement on the original five prompts is 232 of 240. Mixed 8-bit
caches (row 2037) part at a near-tie on 15 prompts and, on "The capital of France is", at step 2 (gap 2.48): that cache adds its own
noise to a reference that used bf16 caches and is measured by row 2037's teacher-forced test (230 of 240).
