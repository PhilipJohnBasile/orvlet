# Native cosine top-k helper (row 2836)

Status: implemented. Owner priority: closer to the metal.

## Goal
Vector scoring for knowledge collections, local file search and the code map runs in a native Swift helper
(`orvlet-cosine-topk`): Accelerate (`cblas_sgemv`) below a size threshold, a Metal compute kernel above it. Every TypeScript
caller goes through one client, `packages/services/src/knowledge/nativeCosine.ts`, and falls back to the existing JavaScript
loop whenever the helper is missing, fails, or is not worth it. Local-first: no network, no telemetry; vectors never appear in
logs or error messages.

## Protocol (stdio, binary framed, persistent process)
Each message is `u32 little-endian header length`, a UTF-8 JSON header, then `payloadBytes` raw bytes (little-endian float32 or
uint32). Both sides validate the header (known `op`, integer bounds, `payloadBytes` equal to the size the op implies).

| op | header | payload | answer |
| --- | --- | --- | --- |
| `hello` | | | `{ok, engine:"accelerate+metal"\|"accelerate", metalMinElements}` |
| `load` | `key, count, dim` | `count*dim` floats, row-major | `{ok}` |
| `scores` | `key, dim, engine?` | `dim` floats (query) | `{ok, engine}` + `count` floats (cosine per row) |
| `topk` | `key, dim, k, engine?` | `dim` floats | `{ok, engine, returned}` + `returned` uint32 indices + `returned` floats |
| `drop` / `clear` | `key` | | `{ok}` |

Cosine is `dot / (|a| |b|)`, 0 when a norm is 0. Order is score descending, then lower index first. `engine` is `auto` (default:
Metal when `count*dim >= metalMinElements`, 50,000,000 unless `ORVLET_COSINE_METAL_MIN_ELEMENTS` says otherwise), `accelerate` or `metal` (tests and benchmarks). Limits: 4,000,000 rows, dim 8192, 1 GiB
per corpus, 2 GiB in all, 16 corpora, key at most 128 characters. Errors answer `{ok:false,error}` and the process keeps running;
a malformed frame ends it.

## Client behavior
- A corpus is a flat `Float32Array` plus the identity of its source rows. It is resident in the helper under a key. A corpus is
  reused only if every source row is the same object (pointer comparison), so a changed index is always re-uploaded.
- Upload cost is paid once. A search whose corpus is not resident yet is answered by the JavaScript loop and starts the upload in
  the background; the next search is native. A search is never slower than JS because of the upload.
- Native is used only above `NATIVE_COSINE_MIN_ELEMENTS` = 4,000,000 rows x dimensions (about 5,200 vectors of 768; measured, receipt `docs/parity-workstreams/receipts/n5-20261031/2836/`) and when the helper path is in
  `ORVLET_COSINE_TOPK_HELPER_PATH`. Any helper error disables the helper for the process and results come from JS.
- Missing, mismatched-dimension and zero vectors score 0, as in JS. Empty input returns an empty result; `k` beyond the count
  returns every row.
- Results equal the JS path: same ids in the same order, scores within 1e-5.

## Callers
`rankKnowledge` (knowledge collections, cosine metric only), `searchLocalFiles` meaning match, `searchCodeChunks` vector signal.
`cosineSimilarity` in `knowledgeRanking.ts` stays the reference and the fallback.

## Build and packaging
`packages/desktop/scripts/build-cosine-topk-helper.mjs` (`pnpm prepare:cosine-topk`, listed in `prepare-runtime-assets.mjs`),
output `resources/cosine-topk/orvlet-cosine-topk`, shipped by `electron-builder.config.js`, path handed to the Host as
`ORVLET_COSINE_TOPK_HELPER_PATH`. macOS only; absent elsewhere. The Metal kernel is compiled from source at first use.

## Tests
Swift protocol tests (`protocol-tests.swift`), TypeScript tests with the real helper when built (equal top-k vs JS on random and
tied data, dimension mismatch, empty input, k above count) and with a fake transport. Benchmark: `scripts/bench-hardware-paths.mts`
(`--only vector`), which times the JS loop and the native client end to end.

## Measured (receipt 2836)
Resident corpus, 100,000 x 768: JS top-10 66.6 ms (87.6 ms through `searchKnowledgeCollections`), helper top-10 1.8 ms (24.5 ms through
the caller, the rest being caller bookkeeping). Metal and Accelerate tie at these sizes (unified memory is bandwidth bound), so Metal
is only chosen for corpora of 50M elements or more; its advantage there is not measured. Loading 100k x 768 takes about 140 ms in the
helper plus a synchronous flatten copy in Node; the first search of a corpus is therefore not faster than JS and can be slower by the
flatten copy. Stateless (upload per query) use would lose to JS, which is why the corpus stays resident.

## Code map reloads (fix, found in the built app)

The agent's CodeMap search refreshes the index first, which can reload the index object from disk. The resident corpus is keyed by an
owner object, so a new index object made every search upload the corpus again and answer from JavaScript. The code map now keeps one
stable owner per project across reloads (`cosineOwnerFor` in `codeMapService.ts`; the cache entry is dropped after every index write); when the vectors do change, the helper replaces the old resident
corpus and drops its key.

## Multi-query scoring and scheduling

`scoresBatch` accepts `key, dim, queryCount, qos?` and `queryCount * dim` Float32 values in query
order. The answer has `returned` scores per query and echoes `queryCount`, with query-major
Float32 scores. The helper computes the dot products using one Accelerate `cblas_sgemm` and uses
the same normalization and finite-value rules as single-query scoring. Batches accept 1–64
queries with at most 16 million output scores. `hello` advertises batch support. Existing
`scores` and `topk` keep their engines and wire layout.

`qos` accepts `userInitiated`, `utility` or `background` on load and scoring requests. Scoring
defaults to `userInitiated` and corpus preparation to `utility`. The helper still processes
frames and mutates corpus residency in order. GCD schedules each compute operation at its selected
QoS. QoS does not promise placement on a specific CPU core class.
