# Expert-cache simulator (row 2658)

`node scripts/simulate-expert-cache.mjs <trace> --expert-mb N (--lru-per-layer N | --pool-slots N)
[--pins N] [--bandwidth-gbps 6] [--floor-seconds-per-token 0.36] [--layers-per-token 47] [--json]
[--live-misses N --live-calls N]` replays an engine routing trace (`ORVLET_ENGINE_EXPERT_TRACE=<file>`,
written by `NativeExpertRoutingTrace`: one line per routed call with layer, tokens, timings, misses and
expert ids) against a cache of the most-used experts pinned plus a size-bounded LRU.

## Cache shapes

- `--lru-per-layer N`: one LRU per layer, each holding N experts (the earlier model).
- `--pool-slots N`: one LRU shared by every layer. This is the shape of the streaming store when the
  layers share a bank shape (`NativeJANGHExpertStore` groups them into one slot pool), so a trace from
  such a pack is replayed against the pool the engine actually allocated.
- Pins never occupy LRU capacity, so a split is judged by changing `--pins` and the LRU size on the
  same trace. The pinned figure is therefore an upper bound of that split, not a capacity-neutral one.

It reports simulated hits and misses, the live hit rate in the same trace, the difference in points,
and for decode calls a predicted tokens-per-second from decode miss bytes over the given bandwidth plus
a fixed non-disk floor per token. A call's ids are de-duplicated, as the engine's batch union does.

## Live agreement (row 2658)

`tests/fixtures/engine-route-trace-replay.row2658.mjs --engine <release> --out <dir> --prompts
<prompts-row1547.json>` runs one real streamed generation with `ORVLET_ENGINE_EXPERT_TRACE` set,
read-ahead off (`ORVLET_ENGINE_EXPERT_PREFETCH=0`) and the plain LRU policy
(`ORVLET_ENGINE_EXPERT_CACHE_POLICY=lru`), so the live misses are the store's own demand misses. It
reads the pool geometry the engine logs (`routed-expert pool <slots> experts, <bytes> bytes`), checks
that the trace's miss count equals the engine's `expertCache.misses`, then fits `--pool-slots <slots>`
and requires the simulated hit rate to be within 2 points of the live one. The same trace also gives
the per-layer fit and the pinned splits.

Origin: an earlier engine project's cache simulator and `docs/m5max-route-trace-cache-sim.md` (MIT;
NOTICE.md). Limits: the predicted rate is a model, not a measurement; that project's calibration
(sublinear disk scaling) is not ported, and the bandwidth is reported both at the script default and
as the value that would reproduce the live rate.

## Executed

- `pnpm exec tsx --test tests/expert-cache-simulator.row2658.test.ts` (5/5, including the shared-pool
  eviction case).
- Real trace replay: `docs/parity-workstreams/receipts/w161-20261102/2658/README.md`.
