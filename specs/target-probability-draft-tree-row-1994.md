# Target-probability reuse in speculative tree drafting (parity row 1994)

## Goal and scope

The Orvlet Engine's dynamic EAGLE-3 draft tree reuses the **target model's own probabilities** from
each verification pass to allocate the next round's nodes. It adds no target forward: the verify
pass already computes a logit row for the root and every verified node, and those rows are the
evidence.

Origin: an unreproduced community claim. This is a clean-room implementation from the existing
Orvlet tree (specs/orvlet-engine-dynamic-draft-trees.md) and the EAGLE-2 dynamic-tree idea that a
node's value follows the model's confidence along its path. No upstream code or notes were read.

## Mechanism (`NativeDraftTreeTargetPrior`)

A round verifies `[root, nodes…]` and returns logits for every row. From those rows the iterator
keeps two summaries for the next round:

1. **Token prior.** For each verified row, the target's top-1 token and its probability. These
   `(token, probability)` pairs accumulate into a small distribution over the target's preferred
   tokens. At the next expansion the highest-mass tokens become **extra children** beside the
   head's `topCandidates(k)`; at the root they are also expanded once by the head. A prior token
   gets the target's observed log-probability as its path score, so the planner can rank it with
   the head's candidates instead of trusting the head's top-k alone.
2. **Depth calibration.** For each depth, the mean target top-1 probability at rows of that depth
   and the head's mean top-child probability at nodes of that depth. Their ratio (clamped to
   0.5–2.0) scales node probabilities before `NativeDraftTreePlanner` chooses the verify width and
   which frontier nodes to expand. A depth where the target is much less confident than the head
   gets fewer verified slots; a depth where it is more confident gets more.

The prior is per-iterator (one request). It is empty in round 1, so the first round is exactly the
previous draft-confidence tree; evidence starts with round 2. The number of extra children is
`targetPriorCandidates` (default 2 in the iterator, 4 in the acceptance benchmark).

The target still verifies the whole tree and chooses every emitted token. The prior changes only
which nodes are proposed and how many are verified; it never emits a token. Greedy output must stay
bit-identical to plain decoding on the tiny exact-width fixture (the existing tree rule).

## Integration

`NativeDraftTreeIterator` takes `targetProbabilities: Bool = true` and
`targetPriorCandidates: Int = 2`. `NativeMTPGeneration.draftTree` uses the defaults, so a calibrated
EAGLE-3 tree load reuses target probabilities. `targetProbabilities: false` restores the previous
allocation exactly (the baseline arm in the tests).

Planner inputs are scaled node probabilities (`rankedProbabilities`/`scaledProbability`); the
layout, ancestor closure, acceptance walk and cache compaction are unchanged.

## Acceptance

- The prior's math: top tokens, finite log-probabilities, depth scale bounds and extra-child
  selection.
- Output identity on the tiny exact-width fixture: with and without the prior, the tree emits the
  same greedy tokens as plain `TokenIterator` decoding.
- Acceptance-length benchmark, tiny Qwen3 target and random EAGLE-3 head, 4 prompts × 20 tokens:
  - baseline (draft confidence): 2 accepted / 1259 proposed / 74 rounds = 0.027 accepted per
    round; 0.014 per target call.
  - target prior: 48 accepted / 919 proposed / 29 rounds = 1.655 per round; 0.828 per call.
- Trained tiny Qwen3 target (19.6M parameters, row 1971 fixture) with the same random head,
  4 prompts × 16 tokens:
  - baseline: 0 accepted / 104 proposed / 60 rounds = 0.000 per round.
  - target prior: 30 accepted / 169 proposed / 34 rounds = 0.882 per round; 0.682 per call.
- Both benchmarks keep the target as the only emitter; the benchmark checks both arms emit the
  same tokens on the random fixture.

## Limits

- No trained EAGLE-3 speculator or Qwen3-8B target weights are present on this Mac and downloads are
  forbidden. The acceptance gain is measured with a random EAGLE-3 head, which makes the target
  prior the only strong candidate source; a trained head already proposes most target tokens, so the
  marginal gain there is not measured and may be smaller.
- The token prior is a global unigram over the target's recent top-1 tokens, not a per-context
  distribution. It adds a small number of candidates per node and is capped by the planner; it is
  not a second drafter.
- The depth calibration mixes target top-1 probability with the head's top-child probability. The
  units are comparable (both probabilities) but the clamps are a heuristic.
- No real Qwen3-8B/EAGLE-3 pair, no throughput benchmark, and no packaged Electron run.
- Sampled (non-greedy) acceptance keeps its existing exact rules; the prior does not change them.

## Executed (2026-10-30)

`TargetProbabilityDraftTreeRow1994Tests` passed (4 tests, 10.643 s) on Metal with
`ORVLET_ROW1994_TARGET` pointing at the row 1971 4-bit fixture. Raw log:
`docs/parity-workstreams/receipts/q1-20261030/1994/test.log`.

## Not run

- A real Qwen3-8B + EAGLE-3 speculator pair (weights absent locally).
- A throughput/tok-s comparison on a trained pair.
