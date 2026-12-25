# Orvlet Engine: Flint long context with mixed KV caches (row 2037)

Status: implemented; measurements below. Supplements `specs/orvlet-engine-flint-architecture-row-2036.md`.

## Contract

- Sliding-attention layers (35 of 49) keep a 513-token rotating cache, as before.
- Full-attention layers (14 of 49) keep their keys and values quantized from the first token in
  `NativeFlintMixedKVCache`: affine, group `kv_group_size` (64), keys at `kv_key_bits` and values at `kv_value_bits`
  (both 8 in the published config; 4 or 8 each, validated when the configuration loads). The class implements the
  library's cache protocol (offset, trim, copy, state and meta state) so prompt-cache reuse and rewind keep working.
  Capacity grows geometrically in multiples of 256 rows; only live rows are copied.
- Attention over that cache: one token reads the quantized words through quantized matrix products with the sink as an
  extra softmax column (float32 scores); a prefill chunk dequantizes the cached history once and uses the fused kernel,
  so no `[heads, chunk, context]` float32 scores are materialized. This is rec's MixedQuantizedKVCache approach.
- `KVCacheGeometry` knows the cache: for `model_type` `flint` it prices the full layers at the configured widths (136
  bytes per head per key or value at 8 bits and group 64), adds one layer's dequantized history as prefill scratch, and
  states that a load setting cannot quantize the cache again (`supports(.int8)` and `.int4` are false). At the 262,144
  window the cache is 4.6 GB.
- A configuration whose cache quantization is unsupported (bits other than 4 or 8, a group that is not 32, 64 or 128 or
  does not divide the head) is refused before allocation.
- Product code always uses the mixed cache. `NativeFlintModel.quantizesFullAttentionKV = false` exists for tests that
  compare against a bf16-cache reference.

## Origin and licence

Adapted from rec's `MixedQuantizedKVCache` and `quantized_attention_with_sinks` (`rec_mlx/model.py`, Apache-2.0,
revision `497c9035923e6886fbaa6f9bc557b30eb3857a42`); component recorded in `third-party/copied-components.json`.
rec's own production decoder keeps bf16 K/V in four 65,536-token blocks (7.5 GB for the full layers at 262,144); the
quantized cache halves that.

## Executed (2026-10-26, M5 Max 128 GB, MLX Swift 0.32.3)

See the receipt `docs/parity-workstreams/receipts/flint-20261026/row2037/README.md` for the numbers.

## Not run

- A needle at depths other than the start, a prompt over 252,000 tokens, decode speed at depth (row 2040), cold-snapshot
  persistence of the mixed cache (the persistence codec has no reviewed layout for it, so such a snapshot is refused
  rather than written), and the Orvlet app UI.
