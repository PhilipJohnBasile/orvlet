# Paged MLX key/value cache (ledger row 1121)

## Scope and owner

The native Orvlet Engine owns the MLX model and its per-request key/value caches. For full-precision
MLX language models, `LabPagedKVModelAdapter` replaces ordinary `KVCacheSimple` attention layers
with a cache whose live K/V tensors are stored in fixed 16-token pages inside per-layer page pools.
The cache owns its pool, its page table (logical page → pool page) and its logical token offset;
no second cache index or mutable sequence state is maintained by the engine.

Paging is an opt-in load setting: control `load` takes `pagedKVCache: true` (saved in the load
profile as `pagedKVCache`; absent or false keeps the upstream contiguous cache). This is the same
option row 1272 uses for paged speculation (`specs/orvlet-engine-paged-speculative-decoding-v153-row-1272.md`):
without a `draftModel` the loaded model alone is paged (this contract); with one, target and draft
are paged and qualified strictly under row 1272. There is one option, one cache identity and one page
adapter, so the two modes cannot disagree about what a paged cache is. Without a draft the setting is
accepted only for an MLX text model loaded with the full-precision cache, one request at a time, and
without TurboQuant, `kvBits`, trained adapters, native MTP, GGUF self-speculation or context shift;
a conflicting setting is refused at parse (`invalid_input`) and a non-MLX-text model at load
(`unavailable_capability`) before the resident model changes. A model whose cache factory produces
no ordinary `KVCacheSimple` layer is refused too. A paged load reports cache mode `lab-paged-16-v1`,
so prompt-reuse keys, saved slots and automatic snapshots of paged and contiguous loads never mix,
and toggling the setting reloads the model. Status reports `pagedKVCache` and `kvLivePages` (pages
held in the process) on the loaded model, and prompt-cache statistics report each partition's kept
`pages`.

The setting is user-reachable in three places: the Load options card in Settings → Local models
(switch "Paged KV cache (MLX)"; `engineLoadRequest` sends it for MLX models and leaves it out with a
note when the other choices conflict, and GGUF loads leave it out), the Host request and Main's
supervisor (`pagedKVCache` in `orvletEngineLoadOptionsSchema` and the host request schema, forwarded
to control `load`), and the engine's own CLI, `orvlet-engine bench --paged-kv-cache`. The loaded
model's status line shows "paged KV cache (N pages)". Presets do not carry the setting yet.

The model adapter is installed on the loaded `ModelContainer` before requests can create caches.
Its cache factory only replaces the exact upstream `KVCacheSimple` class. Sliding-window,
recurrent, hybrid, quantized, and other model-defined cache types remain on their existing paths.
The feature does not change the selected context, the memory governor's admission limits, request
serialization, MLX's one-request-at-a-time policy, or caller/prompt-cache partitioning.

## Page pools and the page table

- Each paged layer has its own pool: a list of chunk arrays `[pages, kvHeads, 16, headDim]` for keys
  and the same for values. Chunks hold 16, 16 and 32 pages, then 64 pages (1,024 positions) each.
  A chunk is allocated whole when a page is needed and is never reallocated, grown or moved, so the
  history is never copied as it grows (the upstream cache reallocates its whole buffer every 256
  positions, leaving the old buffers in MLX's buffer cache).
- The page table maps each logical page to a pool page. Appends fill the last page and take free
  pool pages lowest first. Trimming returns the trailing pages to the pool (a page trimmed inside
  keeps its earlier positions); a trailing chunk with no live page is released. Unfilled pool
  capacity is under one chunk.
- `state` is the pool itself (key chunks, then value chunks). The generation loop evaluates
  `state` after every token, so reading it never gathers the history. Setting `state` takes either
  arrays of the pool's own shapes (prompt reuse writes back materialized copies; table and offset are
  kept) or the portable dense pair `[1, heads, tokens, dim]`, which is split into pages.
  `denseState` reads and writes the dense pair; the portable layout and saved slots use it.
- `copy()` shares the chunk arrays and owns its page table; MLX arrays are values, so the first
  write to a shared chunk on either side produces a new chunk for that side only.
- Live pages are counted process-wide (`kvLivePages`): a cache adds its table's pages and
  subtracts them on trim, release and deinit; between requests the count equals the pages of the
  kept partitions.

## Attention

- **Decode** (one query position, no array mask, head dimension 64, 96, 128 or 256): the
  `LabPagedAttentionKernel` Metal kernels (`MLXFast.metalKernel`) read keys and values in place
  through the page table. They are MLX's own decode attention (`sdpa_vector`, and the split-K
  `sdpa_vector_2pass` pair from 1,024 positions, or from 4,096 with grouped queries; from 8,192
  positions with exactly eight query heads per key/value head and 64- or 128-wide heads, the
  first pass is MLX 0.32.3's `sdpa_vector_2pass_1_gqa`, which splits each block into contiguous
  token sub-chunks and computes 8 (64-wide) or 4 (128-wide) heads per simdgroup) with the row
  address taken from the page table: the same arithmetic order, the same split counts per device
  class and length, the same intermediate dtypes and the prebuilt library's fast floating-point
  mode (`#pragma METAL fp math_mode(fast)`; MLX compiles custom kernels with fast math off). The
  result is bitwise equal to the contiguous cache's attention while one dispatch binds every chunk
  (12 chunks, 10,240 positions). A longer history runs the first pass once per group of 12 chunks
  and merges every split in the second pass (numerically equivalent, not bitwise). Geometry
  constants are written into the kernel source, not passed as template arguments, because MLX
  builds a templated kernel's name with a regular expression on every call. No key, value or score
  tensor of the history is materialized.
- **Longer query blocks** (prefill chunks, speculative verification) and array masks: the pool is
  gathered once, in logical order, into a dense `[1, heads, tokens, dim]` pair (one copy, made from
  runs of consecutive pool slots) and MLX's fused attention runs with the model's own mask, exactly
  as on the contiguous cache. The gather is transient (one layer at a time).
- Models that call `KVCache.update` directly receive the same dense gathered pair.
- Prompt reuse owns the same cache object for a partition. Taking a prefix trims its suffix;
  staging retains the resulting pages. Another partition cannot observe those pages.
- Turn admission prices a paged load from the wrapped model (`NativeMLXPhasePricing.inspect` on
  the adapter's base): paging changes storage, not the forwarded shapes. With pricing in place a
  refused turn reclaims idle partitions' kept caches and their pages, as the contiguous cache does.
- The prefill schedule of the wrapped model applies unchanged, so warm resumes and cold prompts
  forward identical chunks.

## Saved-cache compatibility

The pinned `mlx-swift-lm` safetensors loader reconstructs only its built-in cache classes. Before
writing a saved prompt slot or an automatic prompt-cache snapshot, a paged cache is flattened as the
existing two-array `KVCacheSimple` shape (whose cold-snapshot layout tag is `KVCacheSimple`; the codec is unchanged). Because
that conversion temporarily materializes a second K/V representation, the engine reserves scratch
memory for it before writing (a sealed snapshot's existing serialization reservation covers it) and
refuses the save when the reservation does not fit. After the pinned loader validates and restores
those arrays, Orvlet converts exact `KVCacheSimple` entries back to paged caches before installing
the restored cache in prompt reuse. The on-disk format, model identity, partition ID, token list,
and raw prompt-boundary state are unchanged; the recorded cache mode is `lab-paged-16-v1`, so a
slot restores only under a paged load of the same model, as every slot restores only under its own
load settings.

## Reserved context, committed blocks (row 2401)

A paged load reserves index space for the whole serving context and commits key/value blocks only as
tokens are written (vLLM Metal's KV-pool model, ledger row 2401). When the context settles,
the engine sets `LabPagedKVModelAdapter.reservedPositions` to the serving context, and every fresh
request cache calls `LabPagedKVCache.reserve(positions:)` before its first write:

- The reservation allocates page-table slots (`reservedPages = ceil(context / 16)`, 8 bytes each on
  this platform) and nothing else. `committedPages` and `committedBytes` stay zero until the first
  append, so a load that declares a 4,096-token context costs 256 index slots, not 1,024 K/V rows.
- Blocks are the pool's chunks (16, 16, 32, then 64 pages): the first written token commits one
  chunk of the layer's K/V arrays, and each further chunk is committed when a page inside it is
  first written. `committedBytes` is exact for the cache's head geometry; `reservedBytes` is what
  writing the whole reserved context would cost and is never allocated by the reservation.
- `trim` and copy keep the reservation, and a copy commits its own blocks when it writes past the
  shared ones. A restored cache (a kept prompt cache or a saved slot) starts at zero reservation:
  its history is already written, and only the live pages matter.
- Process-wide high-water marks (`LabPagedKVCache.peakCommittedPages/Bytes`) are sampled by `bench`
  per request, so a receipt shows what a request committed after its cache is released.
- Status reports `kvReservedPages` beside `kvLivePages`; `bench` receipts carry `kvReservedPages`
  and `kvPeakCommittedPages/Bytes` per run and in the summary.

`Tests/OrvletEngineTests/LabPagedKVReservationRow2401Tests.swift` checks that the reservation commits
no K/V memory (MLX active memory does not move), that one written token commits a fraction of the
reservation, that 4,096 written tokens commit the whole reservation, that attention and trim are
identical to an unreserved cache, and that copies own their own commit. A real paged `bench` run
(`receipts/w63-20261030/2401`) resolves a 4,096-token context to 256 reserved pages and grew the
peak committed blocks 32 → 64 → 128 as the chat prompts grew 446 → 901 → 1,356 tokens.

## Failure and compatibility boundaries

The adapter never interprets quantized, sliding-window, recurrent, or unknown cache state as a
full-attention page. Existing cache topology and geometry checks remain authoritative. An invalid
cache state is rejected by the existing cache-slot admission path before replacing a retained
cache. Unsupported layer cache types pass through unchanged; a model's cache factory and its
attention behavior remain the source of truth.

Pages stay in device memory; they are not shared between requests or offloaded to disk, and no
model is downloaded. Model-specific direct `update` callers use the dense compatibility path;
long-context runtime acceptance must name the actual model and loader path tested.

## Numerical tolerance

None beyond the contiguous cache's own: the prefill path runs MLX's fused attention on the same
values with the same mask, and the decode kernel reproduces MLX's decode kernels bit for bit up to
10,240 positions. Acceptance requires bitwise-equal logprobs on direct forwards and identical
greedy replies over HTTP and in the long-chat benchmark.

## Verification evidence

Tests: `PagedKVCacheRow1121Tests` (append, trim, copy, state, masks, adapter, load setting),
`PagedKVCacheRow1121KernelTests` (decode bitwise equal to `MLXFast.scaledDotProductAttention` on
the contiguous cache for single-pass, split-K and grouped shapes with transposed queries, both half
dtypes; the multi-dispatch merge at 12,000 positions as accurate as the fused kernel; prefill
chunks equal; free-page reuse and chunk release; `state` round trips; copy independence),
`PagedKVCacheRow1121AllocatorTests` (model-free long-chat allocator trace) and the real-model
`PagedKVCacheRow1121ModelTests` (`ORVLET_ENGINE_TEST_MODEL_HOME`).

Executed 2026-10-18 (receipt `docs/parity-workstreams/receipts/ledger-close-20261017/row1121.md`):
the real-model test with Qwen3-0.6B-4bit: direct forwards |Δlogprob| 0.0 and greedy equal; HTTP
reply text equal with |Δlogprob| 0.0; warm = cold; 959-token paged vs contiguous |Δ| 0.0; owner
cleanup, slots, pressure reclaim (7168 → 0 pages) and unload as before.

## Long chat, memory and speed (release build, measured)

`orvlet-engine bench --chat-turns 12 --prompt-tokens 640 --max-tokens 48 --context 16384
--workload row1121`, contiguous vs `--paged-kv-cache` (the same prompts; reply hashes compared turn
by turn):

| Model, turn 12 (7,133 prompt tokens) | decode tok/s | MLX active / buffer cache / peak MB | footprint MB | replies |
| --- | --- | --- | --- | --- |
| Qwen3-0.6B-4bit contiguous | 204 | 1143 / 261 / 1581 | 1423 | |
| Qwen3-0.6B-4bit paged | 242 | 1115 / 257 / 1759 | 1330 | 12/12 identical |
| Qwen3-8B-4bit contiguous | 81 | 5438 / 253 / 5869 | 5971 | |
| Qwen3-8B-4bit paged | 69 | 5402 / 249 / 6018 | 5942 | 12/12 identical |

Over turns 2–11 the paged buffer cache stays flat (170 MB on 0.6B, 111–131 MB on 8B) while the
contiguous one climbs to the 256 MB cap as each regrowth frees a larger buffer. The paged peak is
higher during prefill (+178 MB on 0.6B, +149 MB on 8B) because a prefill chunk's attention reads a
gathered copy of the history one layer at a time. Fixed 1,024-token prompt, 128 output tokens:
0.6B decode 432 vs 465 tokens/s, prefill 25.1K vs 29.5K; 8B decode 99 vs 104, prefill 2.87K vs
3.24K (paged vs contiguous).

History: the first paged attention (2026-10-11) merged 256-token blocks in float32 and gathered
the history on every forward; at the same point it used 6.1 GB of buffer cache against 0.46 GB and
decoded at 6 against 216 tokens per second.

Not run: the Electron fixture with the kernel, models other than Qwen3 0.6B and 8B, histories past
16K positions in a real chat.
