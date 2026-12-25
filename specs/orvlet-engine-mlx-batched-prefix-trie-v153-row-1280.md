# MLX batched generation and prefix trie (row 1280)

The production MLX API path now joins the row-678 continuous decode driver for
qualified pinned Qwen2/Qwen3 full-attention text models. This successor connects
that caller to the existing shared radix index through `NativePromptReuse`, the
single retained-cache owner. Source wiring is separate from real-model acceptance.

## Behavior

- Eligible text-only MLX API requests for the same loaded model may join one continuous generation
  batch. Each scheduling step performs a model forward for active rows together; completed, cancelled,
  or failed rows leave the batch without ending other requests.
- After a request misses its private per-partition cache, it may query the existing engine-owned
  shared prefix tree (`NativePromptReuse`; row 1211) for the longest already-prefilled prefix that is
  safe to reuse. Multiple concurrent batch rows may clone the same compatible completed prefix
  snapshot, then prefill their own suffixes before joining batched decode. A trie hit alone is not a
  KV hit: reuse is counted only after the copied cache state has been installed and validated for
  that row. This row adds no second persistent trie or cache owner.
- Prefix borrowing is permitted only between requests in the same explicitly shared
  `PromptCachePartition`. Requests from distinct partitions cannot observe one another's cache state
  or timing, even when their tokens and model match. Cache compatibility also includes loaded model
  identity, adapter identity, cache mode and geometry, full attention topology, and prefill policy.
  A path, token prefix, or matching model name cannot merge partitions.
- Cache tensors used by rows are independent mutable cache objects. Sampling parameters, logit
  processors, generated-token histories, stop rules, tool parsing, reasoning controls, cancellation,
  prompt progress and output callbacks remain request-local.
- Requests with media or explicit masks, models whose cache topology is not qualified for row-wise
  batching, and unsupported generation modes follow the existing serial path. Failure to admit a row
  must happen before it mutates shared cache or batch state.

## Ownership and ordering

- `MLXEngine` and the row-678 batch driver remain the owners of model-turn admission, the active
  batch queue and request accounting. The row-1211 shared prefix tree and the row-482 cache store
  remain the only owners of retained prefix state and cache identity; the batch driver consumes
  their validated copy/reuse contract rather than retaining a second index. UI, HTTP handlers and
  model containers do not maintain another accepted queue or cache index.
- Every active row has its own prompt-cache admission and staged result within that single cache
  owner. Concurrent requests in the same explicitly shared partition cannot supersede one another's
  lookup, hit receipt, staging, commit or cancellation fence. A partition
  clear invalidates only admissions and publication attributable to that partition; a global clear
  invalidates all admissions.
- Model forwards run only inside the loaded `ModelContainer`'s serialized access boundary. Load,
  unload, cache clear, adapter replacement and exclusive engine work wait for active batch rows to
  settle. Cancellation removes only the matching row. A clear/replacement epoch invalidates stale
  cache installation before it can become visible to another request.
- Trie keys contain token IDs plus engine-owned compatibility identity. Caller keys and salts are
  not persisted, returned or logged. Cache statistics count verified reused tokens, not trie search
  length or a candidate match.

## Failure behavior

- An incompatible or ineligible request uses the existing serial generation path without changing
  its prompt, cache partition, permissions or response semantics.
- A failed shared prefill is retried per request only when the model API can safely isolate the
  failing row. Otherwise the affected batch fails explicitly; unrelated already-admitted rows retain
  their own valid cache state.
- If a cache copy, shape/offset check, cache-plan validation, model identity check, or admission epoch
  fails, that row discards the candidate and recomputes its prompt serially. It never reads another
  caller's cached state.
- No change is made to HTTP authorization, tool approvals, local data, network access, or provider
  identity.

## Acceptance

Source tests must cover trie longest-prefix lookup and deletion, duplicate/reordered token sequences,
per-partition isolation, model/cache compatibility, admission/clear races, row cancellation and
failure isolation, independent cache mutation, deterministic output parity with serial generation,
and statistics counted only after accepted KV reuse. A focused API test must submit concurrent
  same-prefix requests in the same explicitly shared partition through the real `respondToAPI`
  caller path and prove at least two active MLX rows shared a forward step while both responses
  match their serial references. A request from a distinct partition must not reuse those prefixes.

Real-model acceptance requires the checked-in MLX test fixture or an explicitly provided local model,
the pinned Swift toolchain and the engine's normal native test command. Source-only tests and
successful compilation do not prove Metal runtime parity, concurrency, or a useful speedup. GGUF
continuous-batching evidence remains a separate gate.

## Qualified retained snapshots

The existing tree already searches only the same partition. Its former blocker
was the missing production caller and singular request admission in the cache
owner. Each qualified batch request now has a separate admission token; starting
or finishing a sibling cannot supersede it. The owner retains at most eight
completed immutable snapshots with their own governor reservations. Retention
prices actual KV tensor bytes plus temporary host-copy storage before copying;
the governor lease covers both copies until the snapshot is removed. The radix
index holds weak references and releases no owner's arrays early.

Sharing requires an owner-local caller and an explicit cache partition; the
default partition and gateway callers stay cold in this batch profile. Requests
clone materialized independent KV tensors, and a hit is counted only after that
copy passes shape, offset, compatibility and clear-epoch validation. Clear orders
against installation and publication. Idle reclamation excludes active batch
partitions. A successful generation publishes only after its producer has
unwound and its completion is validated. Retention failure drops the optional
snapshot while preserving the valid answer and all active rows.

Shared batch prefill uses fixed remainder chunks of at most 64 tokens, bounded
by the request's admitted prefill ceiling. The exact policy and chunk enter cache
identity. Prefix reuse accepts only complete forwards whose recorded sizes
match the cold consumer schedule; it never trims to an arbitrary token match.
This conservative policy bounds and proves reuse, and does not claim a useful
speedup. It leaves media, raw prompts, lookup speculation, draft/MTP and serial
persistent-cache behavior outside this shared snapshot path.

Combined QA must run the existing concurrent row1280 API acceptance, including
both sibling hits, distinct-partition isolation, actual shared decode steps and
exact cold serial output, plus cancellation, clear races, memory refusal and
unload/reload. These remain open until executed against the integrated app.
