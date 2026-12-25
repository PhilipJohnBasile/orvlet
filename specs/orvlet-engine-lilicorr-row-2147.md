# LiLiCorr drafting for Nemotron (row 2147)

## Problem

LiLiCorr is NVIDIA's block drafter for Nemotron 3.5 Bolt and Super-VL: target hidden states are
captured at selected layers, a small head proposes up to `lattice_width` candidates per slot, the
candidates form a lattice of chains, and the target verifies only as many rows as recent acceptance
justifies. The engine had no LiLiCorr source, capture plan or dynamic depth, so the 1.3x-at-4K gate
could not even be attempted.

## Behaviour

`NativeLiLiCorr` is Foundation-only:

- `Configuration.parse` validates `lilicorr_config`: `lattice_width` 1...16, `max_candidates`
  ≥ width, an ordered `min_verify_depth`/`max_verify_depth` within a 16-row verify block, an
  acceptance window, sorted unique `capture_layers` inside the target, and the head's grouped
  convolution geometry. `capturePlan` names the layers and whether the convolution is grouped.
- `lattice` takes per-slot proposals (top-k already applied), builds their Cartesian product,
  orders chains by summed logit then lexicographic tokens, dedupes token paths and caps the result
  at `maximumCandidates`. An empty slot drafts nothing rather than inventing a token.
- `AcceptanceWindow` keeps a decaying accepted/proposed record of the last `historyWindow` rows.
- `verifyDepth` is `min + round(acceptance × (max − min))`, clamped to the configured bounds and to
  the pending token count; it is monotone in acceptance.
- `verify` picks the longest chain that matches the target's greedy tokens and emits the target's
  token at the first mismatch as well, so every emitted token is a target token.

## Hidden-state capture

`NativeLiLiCorr.capture` (in `NativeLiLiCorrCapture.swift`) is the Foundation-only half of the
capture hook: it stacks the target's hidden states at the configured capture layers into one feature
vector (`CapturedFeatures`), refuses a capture layer that is missing or the wrong width, and requires
the feature width to divide the head's grouped-convolution count. The Metal grouped convolution
(`nh_lili.metal` in the reference implementation) remains the real-weight half. The whole pipeline —
capture, a scripted head, lattice construction, dynamic verify depth and verification — emits exactly
the target's own greedy tokens, so a draft can only change how many tokens one verify forward
returns, never which tokens.

## Admission test (synthetic)

`NativeLiLiCorrRow2147Tests` proves the config refusals (missing section, inverted depth range,
out-of-range/unsorted capture layers), lattice ordering/capping/empty-slot behaviour, longest-match
verification, target-token-only emission, monotone bounded depth, window decay, and a session whose
verify depth grows as a scripted target accepts.

`NativeLiLiCorrCaptureTests` proves the capture and the end-to-end greedy identity:

- hidden states stack in layer order; a missing layer and a wrong-width layer are refused; a feature
  width that does not divide the head's convolution groups is refused;
- the full pipeline (capture → scripted head → lattice → dynamic depth → verify) emits exactly the
  target's own greedy continuation, matching plain autoregressive decode token for token.

## Limits (not run)

- The Metal head (`nh_lili.metal` in the reference implementation) is not built; `capture` produces
  the feature the head consumes, it does not run the grouped convolution.
- No Bolt/Super-VL target and no `nvidia/…-24GB-LiLiCorr` drafter (1.0 GB) are on disk, so the
  token-identity and 1.3x-at-4K claims are not measured.
- Token identity is argued structurally (verify emits target tokens) and tested on scripted tokens,
  not on real logits.

## Executed

Standalone `swiftc` typecheck plus harness (see
`docs/parity-workstreams/receipts/w10-20261030/2147/README.md`). Package tests not built: no
`.build` and the disk floor was not met.

## Verification (2026-10-30)

The merged tree builds and `NativeLiLiCorrRow2147Tests` runs to **12/12 passing** under
`swift test --skip-build` (lattice, depth policy and verification on scripted models). Gates: `pnpm
typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm check:english`, runtime identity — pass.
Still absent: the capture hooks, the LiLiCorr Metal head, a real target and the 1.3x measurement.

## Verification (Round 15, 2026-11-23)

`NativeLiLiCorr.capture` is Foundation-only and checked by a standalone `swiftc` harness
(`CoreFailure.swift`, `NativeLiLiCorr.swift`, `NativeLiLiCorrCapture.swift`) plus the package test
`NativeLiLiCorrCaptureTests`. The full engine package is not rebuilt here (no `.build`, and the disk
floor is not met). Still absent, and owner-blocked: the Metal head, a real Bolt/Super-VL target and
the LiLiCorr drafter, so the 1.3x-at-4K claim remains unmeasured.
