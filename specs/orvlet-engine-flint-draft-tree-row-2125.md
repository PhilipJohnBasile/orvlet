# Flint tree speculative decoding (row 2125)

Status: **PARTIAL**, 2026-10-31 (p4-spec lane). The one-pass tree forward, per-row positions, tree mask and cache
compaction are implemented and measured on the real weights at 4K context: 1.17x to 2.09x faster than plain decoding
on copy-heavy text. Token identity with plain decoding does NOT hold in general (see Executed), so the row is not Have. The planner, prompt-copy branch source and exact acceptance walk (2026-10-30), the
one-pass tree-masked forward over Flint's rotating and quantized caches, the rolling candidate index and the decode loop
(2026-10-31) exist. Behaviour contract changed by this lane: `NativeFlintTreeRound` now forwards the root token with
the nodes (the last emitted token is not in the cache), and the Flint attention layer accepts a
`NativeFlintTreeCacheView` in place of a cache.

## Design

A tree round is one forward over `[root] + nodes`:

1. **Plan.** `NativeFlintDraftTree.Index` keeps a bigram index over the request history (prompt plus emitted
   tokens) and returns up to four branches (match length first, then recency; one per distinct next token), each at most
   four tokens deep; `build` merges them into at most `maximumNodes` (12 by default) nodes. No branch means an ordinary
   one-token step, so a history that never repeats pays nothing.
2. **Positions.** `NativeFlintTreeRound.positions`: the root sits at the cache length `base`, a node of depth `d` at
   `base + d`; siblings share a position. `NativeFlintTreeCacheView.rotate` gives every row its own rotary position
   through the array-offset form of RoPE (rows moved onto the batch axis). Flint's full-attention layers are
   `no_rope` layers and are untouched.
3. **Mask.** Every row sees the retained prefix and only itself and its ancestors in the block. A sliding layer also
   hides retained rows more than `window - 1` positions before the row's own position; the window is the rotating
   cache's `maxSize`, so a row sees exactly the keys plain decoding sees at that position. Positions of the rotating
   cache's rows are recovered from its offset and write index, so a wrapped ring is read in ring order without copying.
4. **Read, do not write.** `NativeFlintTreeCacheView.attend` runs attention over `retained rows + block rows` with the
   mask. The wrapped cache is not written during the forward. Block keys of a full-attention layer pass through the
   cache's own quantize-dequantize (`storedForm`) so a row attends its block siblings exactly as it would attend them
   once committed.
5. **Accept.** `NativeFlintDraftTree.accept` walks from the root, taking the child whose token equals the model's own
   greedy choice; the first miss supplies the bonus token (the next round's root). Only the model's choices are emitted.
6. **Compact.** `NativeFlintTreeCacheView.commit(slots:)` appends the root and the accepted path, in path order, to
   the real caches: `NativeFlintMixedKVCache.append` (quantized words, scales and biases) for full-attention layers and
   `RotatingKVCache.update` for sliding layers. Because the rejected rows were never written, no gather out of a wrapped
   rotating window and no rewind of a quantized cache is needed; the accepted rows carry consecutive positions.

`NativeFlintTreeGeneration` (`decodePlain`, `decodeTree`) is the greedy loop used by the tests and the measurement. The
resident decode kernel (row 2040) holds its own cache, so `decodeTree` refuses a model with the kernel enabled; the
kernel path remains the plain decoder where it is on.

## What exists

`NativeFlintDraftTree` (`NativeFlintDraftTree.swift`) is the part of a tree round that does not touch
the model:

- **Candidates.** `candidates(history:)` finds earlier occurrences of the request history's suffix
  (2–8 tokens), takes the token that followed each occurrence as a branch root, and returns one
  continuation per distinct root token (up to four branches, four tokens deep). It copies only the
  prompt/request history, never generated text.
- **Tree.** `build(continuations:)` merges a continuation under a parent, keeps sibling tokens
  distinct, records depth and caps the node count at 32. `ancestorMask` is the root + ancestor
  visibility a tree attention mask needs.
- **Acceptance.** `accept(target:)` walks from the root, calls the target once per visited node, and
  follows the child whose token equals the target's choice. The first miss is the bonus token. Every
  emitted token is the target's own greedy choice, so a verified tree is token-identical to plain
  greedy decoding by construction.

`NativeFlintTreeRound` (`NativeFlintTreeRound.swift`, w8) is the layout a one-pass forward needs:

- **Per-row positions.** Node depth `d` (1-based) sits at `base + d - 1`, where `base` is the cache
  length before the round. Siblings share the parent's next position instead of following each other.
- **Tree mask.** Row-major over `prefix + width` key columns: every block row sees the whole retained
  prefix, and a block row sees only itself and its ancestors. A sibling's key is invisible.
- **Compaction.** The accepted path is a root-to-leaf chain, so its nodes already have consecutive
  positions; `commitIndices(path:)` returns the prefix rows followed by the accepted block rows in
  path order, `trimCount(path:)` the rejected rows, and `nextBase(path:)` the next cache length.
- **Admission.** `validate(cacheOffset:)` refuses a plan whose `base` is not the cache it will run
  against, and an empty tree.

`NativeFlintTreeCacheView` / `NativeFlintTreeContext` (`NativeFlintTreeCacheView.swift`) and `NativeFlintTreeGeneration`
(`NativeFlintTreeGeneration.swift`) are described under Design. There is no engine or load option that selects the
tree yet; the engine's Flint paths are plain decode, the resident kernel and kernel-gated prompt lookup.

## Executed

All on an Apple M5 Max (128 GB), Release build (`swift build --build-tests -c release -Xswiftc -enable-testing`), weights
`$ORVLET_LOCAL_MODELS_DIR/RecursiveSI--flint-int4` (Flint int4, 21 GB), MLX pin unchanged, `MLX_ENABLE_TF32=0` (the runner's
default), no patch added. Commands are in `docs/parity-workstreams/receipts/p4-spec-20261030/row2125/README.md`.

- **Unit and synthetic suites (19 tests, Release): all passed.** `NativeFlintTreeRoundRow2125Tests` (layout with the root row),
  `NativeFlintDraftTreeRow2125Tests` (planner/acceptance), and `NativeFlintTreeForwardRow2125Tests` on a four-layer random Flint
  with a 6-token sliding window (so the rotating caches wrap in the 23-token prompt), float32, both full-attention cache kinds
  (quantized mixed cache and plain cache) and both row layouts: every row of a branching tree matches plain decoding of its
  root-to-slot path (relative logit difference < 2e-3); the verify forward does not write the cache; after commit the
  caches continue like caches built one token at a time; a miss commits only the root; `decodeTree` emits the same 40
  tokens as `decodePlain`; stop tokens and the token limit behave; the rolling index returns the same branches as the
  rescan on 200 random histories.
- **Real weights, 4K context, speed (`lane.sh run`, exclusive, 3 repeats, 192 new tokens, medians).** Plain decoding is
  113 to 118 tok/s pipelined (101 synced) on the workloads. `code` and `records` are copy-heavy; `prose` is the control.

| workload | tree config nodes:depth:branches:batchAxis[:cooldown] | prompt tokens | plain synced / pipelined tok/s | tree tok/s | vs pipelined | identical to plain | nodes verified / accepted | tokens per forward |
|---|---|---|---|---|---|---|---|---|
| code | 12:4:4:0 | 3106 | 101.5 / 117.8 | 192.3 | 1.63x | no, token 170 | 236 / 148 | 4.36 |
| code | 12:4:4:1 | 3106 | 101.5 / 117.8 | 193.5 | 1.64x | no, token 170 | 236 / 148 | 4.36 |
| code | 12:4:4:1:0 | 3106 | 101.5 / 117.8 | 191.2 | 1.62x | no, token 170 | 240 / 149 | 4.47 |
| code | 6:4:2:1 | 3106 | 101.5 / 117.8 | 223.8 | 1.90x | yes (192/192) | 174 / 152 | 4.57 |
| code | 8:4:3:1 | 3106 | 101.5 / 117.8 | 193.7 | 1.64x | no, token 90 | 208 / 150 | 4.27 |
| code | 9:6:4:1 | 3106 | 101.5 / 117.8 | 246.6 | 2.09x | no, token 148 | 186 / 157 | 5.49 |
| prose | 12:4:4:0 | 4096 | 100.7 / 113.7 | 117.8 | 1.04x | no, token 10 | 152 / 64 | 1.51 |
| prose | 12:4:4:1 | 4096 | 100.7 / 113.7 | 117.6 | 1.03x | no, token 10 | 152 / 64 | 1.51 |
| prose | 12:4:4:1:0 | 4096 | 100.7 / 113.7 | 90.6 | 0.80x | no, token 16 | 216 / 36 | 1.24 |
| prose | 6:4:2:1 | 4096 | 100.7 / 113.7 | 130.1 | 1.14x | no, token 10 | 142 / 81 | 1.71 |
| prose | 8:4:3:1 | 4096 | 100.7 / 113.7 | 120.2 | 1.06x | no, token 10 | 106 / 61 | 1.47 |
| prose | 9:6:4:1 | 4096 | 100.7 / 113.7 | 155.4 | 1.37x | no, token 10 | 156 / 103 | 2.13 |
| records | 12:4:4:0 | 4096 | 100.6 / 113.0 | 131.8 | 1.17x | no, token 24 | 252 / 113 | 2.37 |
| records | 12:4:4:1 | 4096 | 100.6 / 113.0 | 132.1 | 1.17x | no, token 24 | 252 / 113 | 2.37 |
| records | 12:4:4:1:0 | 4096 | 100.6 / 113.0 | 125.0 | 1.11x | no, token 121 | 308 / 124 | 2.78 |
| records | 6:4:2:1 | 4096 | 100.6 / 113.0 | 116.8 | 1.03x | no, token 24 | 222 / 85 | 1.81 |
| records | 8:4:3:1 | 4096 | 100.6 / 113.0 | 139.9 | 1.24x | no, token 63 | 244 / 122 | 2.78 |
| records | 9:6:4:1 | 4096 | 100.6 / 113.0 | 140.8 | 1.25x | no, token 94 | 257 / 121 | 2.63 |

  Reading it: the speedup is 1.62x to 2.09x on `code` and 1.03x to 1.25x on `records` (>= 1.15x for the 12:4:4, 8:4:3 and
  9:6:4 trees), the best `records` tree reaches 1.25x; a badly sized tree gives as little as 1.03x there. `prose` ranges from 1.03x to 1.37x with the tree size, and 0.80x with the miss cooldown off. These are speeds of
  the native path against the native path; the resident decode kernel (row 2040, about 200 tok/s at 1K, 150 at 21K) was not
  measured at 4K and is the faster plain decoder where it is enabled.

- **Token identity: not met.** Of the 18 workload and configuration pairs, 1 (`code`, `6:4:2:1`) reproduced plain decoding's
  192 tokens; 17 diverged, at tokens 10 to 170. The divergence is not a bug in the tree: the engine's own ordinary
  multi-token forward diverges from one-token decoding in the same way on this model. Teacher-forced along the model's own
  greedy tokens, 42 rows per workload (`fidelity.json`):

  | rows compared with one-token decoding | bitwise-equal rows | max abs logit difference | argmax mismatches |
  |---|---|---|---|
  | tree, prose / records | 0 / 0 | 12.0 / 13.0 | 5 / 0 |
  | ordinary multi-token forward, prose / records | 0 / 0 | 7.5 / 7.5 | 1 / 1 |

  Flint routes each token to 6 of 256 experts from a bf16 router score; a rounding difference of one bf16 step anywhere
  upstream (a batched quantized matmul, a different key order in the attention reduction) flips an expert choice and moves
  the logits by several units (the same sensitivity row 2130 traced to layer 46). The tree rows differ from one-token
  decoding more than the ordinary block does (5 mismatches against 1 on prose); the likely cause, not isolated, is that
  their attention reads the dequantized history in a key order different from the ring and quantized layouts one-token
  decoding uses. A divergence
  sits at a near-tie often (margins 0.016 to 0.24 on prose in the fidelity run; prose token 10: 1.11 against 1.24) but not
  always: in plain decoding's own logits the token the tree chose was 2.6 (records token 24), 2.4 (code token 90) and
  18.7 (records token 63) below the best.

## Not run

- The 4K token identity this row asks for. Making verify rows bitwise-equal to one-token decoding needs, for every
  layer, the same kernels with the same reduction order per row: single-row quantized and gather matrix products
  (batched rows that stay below MLX's row limits), a router matrix product with one row per batch entry, and attention
  over the key layout one-token decoding has (a ring in physical order for sliding layers, the quantized history through
  the quantized matrix product for full-attention layers, per row). That is a kernel-level change in the pinned MLX or a
  per-row replay that costs most of the speedup; neither was attempted.
- A Flint tree behind an engine or load option. `NativeFlintTreeGeneration` is the decode loop used by the tests and the
  measurement; the product paths (plain, resident kernel, kernel-gated prompt lookup) do not call it.
- The resident kernel as the plain baseline at 4K; seeded (sampled) acceptance; Flint-DFlash2 drafter branches (row 2205);
  contexts other than 4096 tokens; any workload other than the three text files.
- The repository gates (`pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm check:english`) are listed in the
  receipt with the result of each.
