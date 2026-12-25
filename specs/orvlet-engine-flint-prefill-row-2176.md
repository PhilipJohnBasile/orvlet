# Orvlet Engine: Flint sliding-window prefill tiles and global-layer causal mode (rows 2176 and 2179)

## Row 2179: causal mode for the 14 global layers

Full-attention layers get the kernel's symbolic causal mask (`makeAttentionMask` returns `.causal` for `KVCacheSimple` and for
`NativeFlintMixedKVCache`, with or without a cached prefix) instead of a materialised array. `NativeFlintRuntimeOptions.explicitFullMask`
builds the explicit array for comparison. Real checkpoint, 3,000 tokens prefilled in chunks of 512: maximum logit difference 0.0 and the
same top token. Small random model, three chunkings: within 1e-3. Verdict HAVE.

## Row 2176: banded sliding-window prefill

`NativeFlintAttention.bandedWindowAttention` splits a long sliding-layer chunk into blocks of `bandBlock` (512) queries and gives
each only the keys from 512 before its first query to its last, with a small band mask, so no key tile outside the 513-token window is
computed. It is used for chunks longer than `bandedMinimumQueries` (2,048). Real checkpoint, 32,768-token prompt: logits identical to the
dense-masked form (relative difference 0.0, same top token); at chunks of 8,192 it is 1.39x and 1.45x faster in two runs (13.4 to 9.6 s
and 17.4 to 12.0 s for the whole prefill); at chunks of 4,096 about 1.15x. At the Engine's own largest chunk (2,048) it is within noise
(10.1 s dense against 10.7 s banded in one run, 14.7 to 13.9 s in another on a busier machine), so the default keeps the dense form
there. The Engine's prefill chunk is 32 to 2,048, so the faster regime is reached by callers that prefill in larger pieces. Verdict
PARTIAL: tile skipping and exactness are proven; a speedup at the Engine's default chunk sizes is not.

Executed (2026-10-26): `NativeFlintPrefillRows2176And2179Tests`, 5 passed. Not run: a kernel that skips tiles inside one fused call
(MLX Swift 0.32.3 exposes no band mask), chunk sizes between 2,049 and 4,095.

## Banded prefill on the Engine's own path (p5-cache, 2026-10-31)

The Engine caps `prefillChunk` at 2,048, below the banded form's threshold, so the win was unreachable. A cold Flint prompt
that is more than two large chunks long now prefills in `NativeFlintRuntimeOptions.longPrefillChunk` (8,192) chunks through
Flint's checkpointed prepare (checkpoints are stored at the multiples of the interval that fall on chunk ends). Executed: real
Flint int4 over HTTP, 45,452-token prompt, prefill 22.2 s and 20.2 s with 2,048 chunks (dense) against 15.6 s and 14.1 s
(banded, 8,192 chunks): 1.4-1.45x; `NativeFlintPrefillRows2176And2179Tests` 5/5 (logits relative difference 0.0, same top
token), `NativeFlintPrefixCheckpointsRow2161Tests` 4/4. Not run: peak memory at 8,192 chunks on a smaller Mac.
