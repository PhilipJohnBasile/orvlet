# Qualified prefix-aware speculative paged decoding (ledger row 1272)

## Scope and owner

The native Orvlet Engine (`NativeMLXEngine`) owns one loaded MLX target, its MLX draft model, their
prompt-reuse stores and every memory reservation. This contract qualifies one topology end to end:
draft-model speculative decoding (`NativeSpeculativeGeneration`, pinned `SpeculativeTokenIterator`)
whose target and draft key/value caches are both stored in the bounded pages of
`LabPagedKVCache` (`specs/orvlet-engine-paged-kv-row-1121.md`), with the request's cache-partition
prefix reused page for page from the paired prompt-reuse entry. Nothing else changes owner: Main
still owns only the engine process, the Local Host still owns workspaces, and the prompt-reuse store
remains the only owner of retained pages.

## Load option and qualified topology

- A control `load` may set `pagedKVCache: true` (presets do not carry it yet). It is saved in
  `NativeLoadProfile.pagedKVCache`; absent or false keeps the existing dense caches. The same option
  without a `draftModel` pages the loaded model alone (`specs/orvlet-engine-paged-kv-row-1121.md`);
  this contract covers the option with a draft model. There is one paged option, one cache identity
  and one page adapter for both.
- Paged speculation requires an MLX text target and an autoregressive MLX `draftModel` (not a DFlash
  package), a 16-bit key/value cache, one request at a time (`parallel` 1), no TurboQuant
  `kvCacheMode`, no native MTP, no trained adapters and no GGUF self-speculation. Each conflict is
  refused at parse and again at load with a message naming it; nothing is loaded or unloaded by a
  refused parse. Adding a draft to a model already loaded paged alone (the same-cache reload path)
  re-qualifies the target strictly; a target that was paged only partly refuses the draft.
- Explicit topology support: after the target and the draft load, the engine builds each model's
  caches once and qualifies them. Qualified means every layer's cache is exactly the upstream
  full-attention `KVCacheSimple` (which the page adapter replaces), for both models. Any sliding-
  window, rotating, recurrent/Mamba, hybrid, quantized, latent or model-specific layer cache refuses
  the load with `unavailable_capability` ("…cache topology is not qualified for paged speculative
  decoding…") and leaves no partially paged model loaded. There is no silent dense fallback.
- The cache mode becomes `lab-paged-16-v1`, so turning the option on or off reloads the target and
  drops its in-memory prompt reuse. A single-model paged load uses the same cache mode; switching
  between it and paged speculation keeps the target and changes only the draft, and the speculative
  reuse key's `/draft:…/paged:<fingerprint>` suffix keeps the two kinds of kept cache apart. Saved
  slots and automatic prompt-cache snapshots stay off for paged speculation (as before); they are
  available for the single-model paged load.

## Qualification identity and prefix reuse

- The load records a qualification: page size (16), precision (`float16`), target and draft
  identities, and each model's qualified layer count and K/V geometry. Its SHA-256 fingerprint is
  part of the speculative prompt-reuse key (`…/draft:<draft identity>/paged:<fingerprint>`).
- Reuse happens only through the existing paired admission: the request's own cache partition, the
  same key, a token-exact common prefix proved by the prompt boundary schedule, and both target and
  draft caches covering it. Full pages that lie inside the reused prefix are handed back as the same
  page objects (never copied); only a partial last page is trimmed into a new page. Pages after the
  divergence point are never reused.
- A different partition (`prompt_cache_key` / `cache_salt` / caller), a divergent prompt, a different
  draft or target, a different precision, or a different topology cannot reuse pages: the partition
  isolates entries, the token check rejects divergence, and every model, precision or topology
  change alters the key or reloads the store.
- The cold (on-disk) automatic prompt cache is not used for paged speculation: pages are in-memory
  only in this contract. The pinned safetensors slot path is unchanged for dense loads.

## Request reservation and release

- Before a paged speculative request takes its retained prefix, the engine reserves the request's
  own page and verifier working memory with the governor: the target's float32 verification
  logits for the deepest draft round (`(maximum draft tokens + 1) × vocabulary × 4` bytes), the
  draft's proposal logits (`maximum draft tokens × vocabulary × 4`), and two pages of transient
  target plus draft K/V for page appends and the partial-page trim copy. The byte count is reported
  as `status.model.pagedSpeculation.requestReservationBytes`.
- When the governor refuses that reservation (budget, configured wired limit or critical macOS memory
  pressure), the request fails with `resource_pressure` before any retained entry is taken or any
  other partition is evicted: pressure releases nothing the request does not own.
- The reservation is a lease owned by that request only. It is released when the request completes,
  fails or is cancelled. Cancellation additionally drops the request's own caches (the prefix it
  took and every page it appended) without staging them; retained entries of other partitions,
  their pages and their leases are untouched.
- The request records a count-only receipt (`status.model.pagedSpeculation.lastRequest`): outcome
  (`completed`, `cancelled`, `failed`, `refused`), reused prefix tokens, reused target and draft pages,
  pages the request owned, the reservation bytes, whether it was released, and the request's real
  accepted/rejected draft token counts. The OpenAI usage object's `speculative_decoding` entry adds
  `paged_kv: {page_size, reused_pages, owned_pages}` next to the existing accepted/rejected counts.
  No prompt text, token IDs or page contents are reported or logged.

## Numerical and model gates

Greedy (temperature 0) paged speculative output is the target's own output: verification uses the
target's argmax over the paged caches. Page-wise attention merges in float32, so the qualified
reference is the same target decoding greedily; a receipt names any token divergence from the dense
path rather than assuming floating-point identity. The real-model gate is a separate check from unit
tests: a real MLX target/draft pair on the built engine, with shared-prefix reuse, real accept/reject
counts, refused foreign/divergent/model/topology reuse, and owned pressure/cancel cleanup. No speed
claim is part of this contract.
