# Hybrid-state SSD prefix cache with drafter rings across restart (row 2143)

Ledger row 2143 (Kapitsa `src/engine/prefix_cache.cpp`, `engine_disk.cpp`): *after an engine restart, a
16K-token Qwen3.6-35B-A3B follow-up restores attention KV, recurrent DeltaNet state and the DFlash2
drafter ring from the SSD cache with time to first token under 1 s and output identical to an
uninterrupted run.*

## What the row needs

A hybrid model keeps two kinds of prompt state: attention keys/values (trimmable) and the linear
attention layers' recurrent state (a Gated DeltaNet `MambaCache`, not trimmable). The cold tier already
wrote both to disk (`NativeCachePersistenceCodec`), but the restore then dropped the cache: the hot
store installs only a cache `canTrimPromptCache` accepts, and a hybrid cache is not one, so the
snapshot was a write-only artefact. A speculative pair adds the drafter's own ring of states.

## Rule

- **Persistence gate.** A qualified hybrid cache (plain `KVCacheSimple`/`NativeHalfPrecisionKVCache`/`NativeAsymmetricKVCache`
  + exact `MambaCache` layers, with a recorded cache layout) is neither "recurrent layers have no cold
  cache format" nor inert: `PromptCachePersistenceNotice` no longer refuses it, so the existing
  snapshot writer persists its attention arrays and every recurrent layer's state at the prompt end.
  `NativeCachePersistenceCodec` stores an asymmetric KV layer's own quantized storage (raw, affine or
  TurboQuant arrays, one encoding per precision) verbatim — never re-compressed — and records its
  precision, value mode, group size and rotation seed as the layer identity, so a restored cache is
  bit-identical. `NativeRecurrentCheckpoints.recurrentLayers` admits `NativeAsymmetricKVCache` as an
  attention layer beside `MambaCache`.
- **Install.** `NativePromptReuse.installRestoredHybrid` admits a restored hybrid cache when every
  layer is a plain attention layer or an exact `MambaCache`, the attention offsets all equal the
  snapshot's token count, the recurrent state can be captured there, and the boundary's schedule
  matches. The entry keeps that state as its only checkpoint (the prompt end).
- **Resume at the end.** A follow-up whose prompt starts with the whole restored prompt resumes at that
  end checkpoint (`NativePromptReuse.rewind`), which is not a chunk edge of the follow-up's own
  schedule. `NativePromptBoundary` then prefills the tail on `NativePromptSchedule.appending(kept:
  remaining: prefill:)`: the kept schedule's own chunks plus a fixed-boundary tail. The recorded
  schedule is the concatenation, so the next turn reuses it as usual.
- Everything else is unchanged: unqualified layouts (quantized, paged, rotating windows, other custom
  caches) are refused and are a cache miss; a mismatched identity is still a miss and the entry removed.

## Acceptance

`Tests/OrvletEngineTests/NativeHybridColdCacheRow2143Tests.swift`, on a tiny random-weight Qwen3.5
network (three Gated DeltaNet layers + one attention layer, the same fixture the qualified-hybrid-reuse
tests use) and the real cold-tier codec:

1. Engine 1 prefills a 96-token prompt through the production boundary, keeps it with its recurrent
   checkpoints, and `NativeAutomaticPromptCache.persist` writes the snapshot to a state directory.
2. Engine 2 is a fresh `NativePromptReuse`, admission and restore on the same directory. The snapshot
   **installs** (`installRestoredHybrid`), the entry reports recurrent checkpoints, and a follow-up
   prompt (96 + 24 tokens) takes the entry and reuses all 96 tokens: attention offsets and every
   recurrent layer sit at 96.
3. A quantized layout and a cache with no recurrent layer are refused, so nothing can be resumed from
   them.

4. An asymmetric-KV attention layer (`NativeAsymmetricKVCache`, any key/value precision and affine or
   TurboQuant values) beside a `MambaCache` round-trips through `NativeCachePersistenceCodec` bit for
   bit — every storage array, `offset` and the layer identity are exact — and
   `NativeRecurrentCheckpoints.recurrentLayers` returns the recurrent layer's index for it.

## Limits / not done

- **No real two-process run.** The row's 16K Qwen3.6-35B-A3B follow-up is not run: those weights are
  not on this Mac (the local MTPLX repo holds only `config.json`), and a local stand-in
  (`kapitsaprime/Clover-35B-A3B-Preview-MLX-4bit`, 18 GB) was not exercised because the GPU budget
  went to rows 2140/2142. The deterministic test proves the codec, the install and the resume; it does
  not measure time to first token, output identity across a real process restart, or 16K.
- **Drafter rings are not persisted.** The DFlash2 drafter's ring of states is a separate object from
  the prompt cache and has no snapshot format here; a paired hybrid request after a restart restores
  the target only, and the drafter starts cold. That is the row's remaining half.
- A restored hybrid entry cannot be resumed at an *interior* chunk edge (only at its prompt end),
  because the snapshot stores the end state alone. An interior resume would need chunk checkpoints in
  the snapshot format.

## Experimental in-memory recurrent reuse

The default reuse policy is `exact-checkpoint`. Hybrid cache owners may opt into
`approximate-tail-replay` for a qualified Gated DeltaNet model. At an unaligned prefix hit, keep the
full-attention KV through that prefix and initialize fresh recurrent slots by replaying only
`min(lcp, max(256, Int(Double(lcp) * replayFraction)))` trailing matched tokens. The default fraction
is 0.08. Attention reads the stored KV through the current replay row; the replay does not replace
earlier full-attention keys or values. The consumer still reserves a final uncached row when it
needs a new boundary logit. Unsupported caches use the ordinary exact admission rules.

DASC is a separate opt-in for in-memory GDN checkpoint anchors. Each layer ranks heads by decreasing
`1 / (1 - exp(-exp(A_log)))`; sorting ascending by `A_log` gives the same order without overflow.
It keeps a packed tensor of long-horizon heads, preserves the convolution state, and restores
omitted heads as zeros. The default experimental keep ratio is 0.35. The prompt-end checkpoint used
for the live rollback and the SSD encoding retain their existing layout. The cache owner charges the
packed bytes to the interior-anchor lease and releases the packed tensors through session wipe.

Research: [DASC](https://arxiv.org/abs/2608.30386) and [Tail-Replay](https://arxiv.org/abs/2608.30310).

The serial MLX generation path gives experimental chat entries a separate in-memory cache key
and bypasses automatic SSD read/write for these entries. An approximate recurrent state must
never become a persisted exact checkpoint.
