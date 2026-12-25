# Orvlet Engine: quantized KV refused for attention-sink models (row 2129)

Rapid-MLX refuses int8/int4 KV for Flint because the learned attention sinks cannot be read by a generic quantized cache.
In the Engine a load with `kvPrecision` `int8` or `int4` for a model whose geometry has `fixedFullAttentionKV` (Flint) fails
with `unavailable_capability`: "This model has attention sinks and already keeps its full-attention cache quantized, so a
… key/value cache setting is refused. Load it at full precision." Nothing is approximated or loaded. `KVCacheGeometry`
also offers no quantized precision (`supports` is false, `smallerPrecision` is nil), so the Models UI cannot suggest one.
Flint's own mixed 8-bit cache is described in `specs/orvlet-engine-flint-long-context-row-2037.md`.

Executed: `NativeFlintSinkKVRow2129Tests`, 2 tests passed (geometry; real checkpoint `host.load` int8 and int4 refused,
default profile loads, 18.5 s). Not run: the UI wording, other sink families (gpt-oss keeps its existing behavior).
