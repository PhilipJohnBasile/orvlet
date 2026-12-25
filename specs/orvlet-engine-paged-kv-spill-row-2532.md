# Active-request KV spill to SSD with a hot tier (ledger row 2532)

## Scope and owner

A paged MLX request cache (`specs/orvlet-engine-paged-kv-row-1121.md`) stores its key/value
pages in RAM. With `kvHotCacheMB` set on the load, the paged cache also owns a spill file on
the local SSD and keeps only a bounded hot tier resident:

- The **sparse index** stays in RAM: the logical page table (one 8-byte pool location per
  16-token page), one segment offset per evicted chunk, and the residency bitmap. For a
  1M-token context that is 65,536 table entries (512 KiB) plus 64 KiB of segment offsets at
  the default chunk sizes, independent of how many bytes the history holds.
- The **hot tier** is a byte budget (`kvHotCacheMB`, divided across the paged layers). Chunks
  of the pool are the eviction unit, because a chunk is one MLX array with a stable slot.
- Evicted chunks are written to the request's spill file asynchronously on a private queue.
  A read for a chunk whose write is still in flight waits for that write, never reads a
  partial segment. On macOS, `LabPagedKVSpillStore` sets `fcntl(fd, F_NOCACHE, 1)` on the
  spill descriptor (row 3456) so active-request KV spills do not evict hot model weights
  from the unified page cache.
- Attention is computed in bounded passes. Each pass gathers one KV batch (resident chunks
  slice out of the pool, spilled chunks are read from the file) and folds it into a running
  online-softmax accumulator in float32. No key or value tensor of the whole history is
  materialized, and no batch exceeds the declared score budget.

The engine accepts the setting on control `load` (`kvHotCacheMB`), saved load profiles, and
`orvlet-engine bench --kv-hot-cache-mb`. Desktop Advanced load options send it through the shared
Host request path. Monitor reports `kvHotCacheMB`, `kvResidentBytes`, `kvSpilledBytes`, and
`kvSpill` counters when the engine supplies them. See [desktop controls](orvlet-engine-desktop-parity-pass-3.md). It requires `pagedKVCache`, a
16-bit cache, one request at a time, and no draft model; a conflicting setting is refused at
parse (`invalid_input`) before the resident model changes.

## Pool and residency

- Without spill, chunks grow through 16, 16, 32 and then 64 pages (256, 256, 512, then
  1,024 tokens), allocated whole and never moved. A chunk's slot in `keyChunks` /
  `valueChunks` stays allocated while any of its pages is in the page table, so a page
  table entry is stable whether the chunk is resident or spilled. Spill caps each allocation at the layer’s hot-page budget.
- `residentChunks[chunk]` and `spilledSegments[chunk]` (segment offset, pages) are the
  residency index. `residentPages` drops by the chunk's page count when it is evicted and
  rises again when it is reloaded; `spilledPages` moves the other way.
- Only fully written chunks are evictable. When a new chunk is needed, the previous full tail is eligible. Pages are
  allocated lowest-first and a chunk is added only when no free slot exists, so free slots
  live only in the newest chunk.
- Eviction order is oldest logical chunk first, so the hot tier is the most recent window.
  The store copies the chunk into host staging before queueing the disk write and records its segment under the store lock.
- `trim(_:)` releases unused pages, removes dead segments and reloads a surviving cold tail for the next append.
  Portable snapshots gather cold segments into transient arrays without growing the resident pool.

## Attention

- Decode (one query position) and prefill (query blocks) both take the spill path when a
  chunk is spilled. `spilledAttention` walks the history in KV page batches and query
  blocks sized so `queryHeads × queryBlock × batchTokens ≤ 8 Mi tokens` of float32 scores.
- Per pass: gather the batch's K/V in logical order, repeat query heads into the key/value
  head groups (`[1, kvHeads, groups, Tq, D]`), build the causal (and window, when the model
  asks for one) mask from absolute positions, then
  `m' = max(m, rowmax(s))`, `l' = l·e^{m−m'} + Σ e^{s−m'}`, `acc' = acc·e^{m−m'} + e^{s−m'}·V`.
  The result is `acc / l`, cast back to the cache dtype. Arithmetic is float32; the
  comparison with the unsplilled paged path is a float32 reassociation, not a different
  algorithm.
- An explicit non-causal array mask cannot be folded into the online accumulator, so that
  model falls back to the gathered path and the fallback is counted
  (`maskedFallbacks`), never silently taken.
- Reads are prefetched one batch ahead on the store's queue; the attention thread waits for
  a batch only when it is the batch it needs.

## Refusals and limits

- `kvHotCacheMB` without `pagedKVCache`, with a draft model, with `parallel > 1`, a
  non-16-bit cache, or with a value outside 64…1,048,576 MB is refused at parse. A model
  with no pageable layer is refused at load, as paged loads already are.
- **Historical measurement before budget-sized chunks:** eviction works in whole pool chunks and a layer's newest chunk is
  the append target, so the resident tier cannot go below one tail chunk per paged layer. At
  the 64-page chunks this cache allocates, that floor is 4 MiB per layer: 112 MiB for a
  28-layer model. A `kvHotCacheMB=64` request therefore held 116 MiB (see the receipt). The
  new allocator sizes the tail to its layer budget.
- Spill files live in a per-load temporary directory and are deleted when the load's caches
  are released.
- Turn admission still prices the full context from the model's cache geometry; the spill
  tier bounds steady-state residency, not the admission estimate.

## Executed

- `swift build --build-tests` (engine): **Build complete!** with the spill tier, the adapter,
  the profile field, control parsing, status fields, bench flag and both new test files.
- `NativePagedKVSpillRow2532Tests` (synthetic tensors, no model): **5 of 5 pass.** The online
  fold matches resident attention within 4.9e-4 (prefill) and 0.0 (decode) over 12 × 64-token
  prefill blocks and 24 decode steps with 16 of 50 pages spilled; trim-then-append is bitwise
  equal; a copy shares the file and outlives the original; the store round-trips bytes and
  dtype; the setting's range is enforced.
- `NativePagedKVSpillRow2532ModelTests` on `orvlet/Qwen3-0.6B-bf16`, 14,082 prompt tokens,
  `pagedKVCache` + `kvHotCacheMB=64`, through the engine's HTTP API:
  - 17.4 s (809 tok/s), greedy tokens equal to the same prompt with no hot tier, max
    |Δlogprob| 0.006.
  - Peak resident 116 MiB (121,634,816 B) against a 64 MiB setting — the failure above.
  - Peak spilled 1,456 MiB; 23,296 pages (1,456 MiB) written, 535,808 pages (32.7 GiB) read
    across 79 status samples; 420 evictions, 9,660 chunk reads, 32 waits totalling 2.9 ms;
    0 read or write failures; 0 masked fallbacks. 92.5% of the 1.57 GiB history was on disk.

## Not run

- A 1M-token context: no installed checkpoint declares more than 262,144 positions.
- Other real-model budgets and model families were not remeasured here.

## Runtime contract clarification

For new hot-tier caches, chunk capacity is limited by the actual page-pair byte size and the layer budget. Before allocating the next chunk, evict complete older chunks to leave room for that allocation. A chunk of slack between evictions avoids repeatedly spilling on single-token appends. The resident-byte gauge includes unused slots in resident chunks. The page counters continue to describe written logical pages. One physical page is the minimum allocation. Host spill staging and transient attention outputs are outside the device pool budget.

On 2026-11-23 the Qwen3-0.6B-bf16 HTTP comparison processed 14,082 prompt tokens and returned eight identical greedy tokens with and without spilling. With a 64 MiB budget, the allocation high-water mark and sampled peak were both 66,060,288 bytes (63 MiB). The tier spilled 1,570,766,848 bytes, and the maximum absolute log-probability difference was 0.006014.

A failed or timed-out segment write is unreadable. A later allocation extending the spill file cannot turn a partially written segment into a successful reload.
If the hot tier cannot open its spill file, the forward operation reports the failure before reserving pool pages.
