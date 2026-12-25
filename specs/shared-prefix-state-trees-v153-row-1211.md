# Shared prompt-prefix state tree (row 1211)

Status: Partial. This row-specific contract and helper tests do not establish production integration or runtime qualification.

## Behavior

For text-only MLX chat requests, one loaded model may retain an in-memory shared prefix tree for branches in the same exact prompt-cache partition. A branch may reuse a proved common token prefix from another branch in that partition when its private cache is cold. A request in a distinct partition always cold-prefills, even when model identity and prompt tokens match. The tree lives across turns while that model/cache identity remains loaded; it does not promise survival across an engine restart. This is independent of the opt-in disk cache tier and manually named cache slots.

GGUF, raw completions, multimodal prompts, and models whose prefill/cache boundary cannot be proved continue on their existing paths and do not read or publish shared MLX state.

## Ownership and identity

- The loaded `NativeMLXEngine` owns the shared tree alongside the existing per-partition `NativePromptReuse` store. There is no Main, renderer, or second service owner. Tree leaves are weak references to cache-store-owned branch snapshots, so indexing a leaf does not add a second cache allocation or outlive the source reservation.
- A node is scoped to the complete engine cache identity: model file identity, cache mode, adapter identity, prefill-chunk identity, and prompt-boundary policy. A model change or unload discards it.
- Only owner-local requests (`EngineCallerScope.current == nil`) participate. Gateway API-key, LAN-peer, and other named caller scopes remain isolated. A lookup must match the exact `PromptCachePartition`; matching prompts or model identities never grant access across partitions. A shared node is never keyed by a raw session id, prompt-cache key, or cache salt.
- Per-partition histories, statistics and clear operations remain owned by `NativePromptReuse`. The shared tree contains only a common token-prefix state, never a branch transcript or generated answer.

## Reuse and admission

1. Try the request's existing per-partition cache first.
2. If that misses, query the owner-local shared tree only for state in the exact same partition, then select the longest nonempty common token prefix whose main/draft caches and observed prefill schedules are compatible with this request. Reuse must end before the new prompt does, and every cache layer must support trimming.
3. Clone the candidate KV state before trimming or generation. One request's suffix writes must not mutate a retained tree node or another branch's cache.
4. If the tree has no proved candidate, the model reports an unsupported boundary, or the cloned cache cannot be trimmed safely, use ordinary cold prefill. No weaker schedule check is allowed. The tree adds no separate KV reservation: its weak leaf uses the branch store's existing lease, while the active request uses the existing turn reservation.
5. Publish a shared node only after a successful, uncancelled text-only MLX request has captured a valid reusable boundary. Speculative main/draft state is admitted and removed as a pair; a one-sided node is never consumed.

## Clear, failure and memory

- The tree has a strict small LRU bound. Cache memory remains owned and charged by each branch leaf’s existing `NativePromptReuse` lease; a consumer clones the cache under its ordinary active-turn reservation. If the source leaf has been evicted or cleared, its weak tree entry is discarded.
- Clearing all prompt caches removes the tree and advances its admission epoch. Clearing a partition removes that partition's private cache and leaf; an in-flight request admitted before the clear cannot republish stale shared state. Leaves in other partitions remain inaccessible to the cleared partition and to one another.
- Disabling prompt reuse, unloading/replacing the model, changing cache mode or adapter, cancellation, failed generation, and cache-identity mismatch drop or reject affected shared snapshots. Clear remains nonblocking and never unloads a model.
- No disk files, telemetry, prompt text, output text, or user identifiers are added by this feature.

## Qualification

Source tests must exercise same-partition branch reuse, a distinct-partition cache miss (`cachedPromptTokens == 0`) despite matching model identity and prompt tokens, no match across cache identities or caller scopes, schedule-boundary refusal, independent cloned-cache mutation, bounded eviction and lease release, clear-during-generation fencing, and atomic speculative-pair behavior. A real-model engine test must prove the same-partition branch reports reused prompt tokens and returns the same fixed-seed output/logit evidence as an equivalent cold run for the qualified model. Report source tests separately from real-model, Electron, restart and offline acceptance; none is implied by this contract alone.

## Real-model acceptance test

`SharedPromptPrefixTreeModelTests` (`Tests/OrvletEngineTests/SharedPromptPrefixTreeModelTests.swift`) loads `mlx-community/Qwen3-0.6B-4bit` from `ORVLET_ENGINE_TEST_MODEL_HOME` (never downloads) with two decode slots, which selects the owner-local shared-tree path. It runs a no-cache baseline on a separate engine, seeds one partition with branch A, then runs branch B (same system prompt, new user turn, no private cache of its own) in that partition. It asserts: the first branch and baseline report `cachedPromptTokens == 0`; branch B reuses at least 32 and fewer than all prompt tokens and no more than branch A had cached; branch B's greedy text and prompt-token count equal the baseline's; the partition counters report the reused tokens (1 hit, 1 miss); a different partition cold-prefills; filling past `NativePromptReuse.maximumEntries` evicts the oldest partition and keeps the reservation bounded; and `clearPromptCache(nil)` returns `EngineGovernor.reservedBytes` to the resident model's reservation alone. The test skips (and records nothing) without the model home; skipped is not passed.
