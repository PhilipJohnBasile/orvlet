# Dory one-loop drafting and full-loop verification (row 2265)

## Problem

Dory's recurrent block is the same at every loop, so a one-loop pass approximates the four-loop
answer. Self-speculation needs per-loop key/value caches: with the `lastLoop` layout the one-loop
state is overwritten before it can be verified, so drafting would not be exact. The engine had no
one-loop draft, no prompt-lookup path and no full-loop verifier.

## Behaviour

`NativeDorySelfSpeculation` is Foundation-only:

- `Configuration` fixes the draft at one loop, requires `perLoop` key/value mode, bounds the verify
  loops at 1...8 and the draft at 1...8 tokens, and can be built from a Dory config and a request's
  reasoning effort.
- `promptLookup` finds the longest suffix of the history that occurs earlier in the prompt and
  returns its continuation; the match must start before the suffix, so a repeated tail cannot draft
  from itself.
- `draft` prefers prompt lookup and otherwise runs the model's one-loop greedy pass for at most
  `maximumDraft` tokens.
- `verify` calls the full-loop target once per draft position and emits the accepted prefix plus
  the target's own token at the first mismatch. Every emitted token is therefore a full-loop target
  token, which makes the reply token-identical to plain decoding by construction.
- `Session` accumulates full-loop passes and emitted tokens so the speed proxy is measured on the
  scripted models.

## Admission test (synthetic)

`NativeDorySelfSpeculationRow2265Tests` proves: `lastLoop` is refused; draft bounds are enforced;
prompt lookup returns the earlier continuation and refuses a self-match; the one-loop fallback
produces the greedy one-loop chain; a partial match emits the target's mismatch token; an empty
draft still emits one target token; a matching one-loop draft yields the same 24-token reply as
plain decoding at ≥1.3 tokens per verify pass; a wrong one-loop draft still yields the same
12-token reply at one token per pass; a prompt-lookup draft is verified the same way; and the
configuration follows low/high effort to 1/4 loops.

## Limits (not run)

- No Dory checkpoint (8.0 GB) is on disk, so no real one-loop pass, no real acceptance rate and no
  measured 1.3x on a 128-token reply.
- The scripted target is a modular arithmetic function, not Dory logits. Token identity is proved
  for the algorithm, not for the model.
- Per-loop KV is priced by row 2149; the Dory MLX model and its kernels are not built here.

## Executed

Standalone `swiftc` typecheck plus harness (see
`docs/parity-workstreams/receipts/w10-20261030/2265/README.md`). Package tests not built.

## Verification (2026-10-30)

The merged tree builds and `NativeDorySelfSpeculationRow2265Tests` runs to **11/11 passing** under
`swift test --skip-build` (one-loop draft, full-loop verification, scripted token identity). Gates:
`pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm check:english`, runtime identity —
pass. Still absent: Dory weights, per-loop caches in a real model and the 1.3x measurement.

## Live engine path (q4-engine-dory, 2026-10-31)

`NativeDorySpeculationIterator` (Sources/OrvletEngine) is a `TokenIteratorProtocol` that
`NativeAPIGeneration` selects for a `NativeDoryModel` request that is greedy plain text (the prompt-lookup
eligibility), has no tools/Harmony/media, and resolves to two or more loops from `reasoning_effort`.
One loop (low effort) has nothing to draft with and keeps the ordinary iterator.

- Two cache sets: the target's per-loop caches (verify loops) and a separate one-loop draft cache set, so
  the draft state is exact and never overwrites the target's. The draft cache is filled lazily (chunks of
  512) the first round that drafts.
- Round: the draft proposes up to N tokens (default 3, `ORVLET_DORY_DRAFT_TOKENS`) one at a time on its
  cache; the target scores the queued token plus every proposal in ONE batched forward on its cache; the
  longest agreeing prefix is kept; the target cache is trimmed by the rejected rows and the draft cache to
  its longest prefix that still matches the sequence. Every emitted token is the target's own argmax.
- A cache that cannot rewind exactly (`isTrimmable(after:)`, a sliding window that would wrap) makes that
  round an ordinary single-token step.
- `ORVLET_DORY_SPECULATION=1` enables it (off by default: in bf16 the batched verify is not token-identical to plain decoding). The request log line carries
  `dory loops N` (and `self-speculation accepted A of D in R rounds` when it ran).
- Not changed: the kept prompt cache (like prompt lookup, this route neither reuses nor keeps one), and the
  draft cache set is not separately charged against the memory governor.

## Verification (2026-11-02)

The live iterator's real-checkpoint evidence is the q4 run on this main path (the machine was
swap-full during this lane, so its real run was not repeated; the unit suites were re-run):

- Float32 weights, 128 tokens, 4 loops: token-identical to plain greedy, 87 of 118 drafts accepted
  in 40 rounds; 2 loops: identical, 91 of 105 in 35 rounds.
- Release-engine high-effort 128-token reply: speculation 4.54 / 4.53 / 4.54 s vs plain
  6.62 / 6.58 / 6.59 s = **1.452x**; medium 1.04x; low effort never speculates.
- BF16 blocks Have: cached/batched verify differs from single-token decode by 1.4-2.0 logits and
  flips 4-6 of 64 argmaxes; the live reply diverges after 62 characters (high) / 378 (medium).
  Float32 differs by 1.6e-4 with 0 flips, so the cache and rollback are exact and the gap is
  kernel-shape rounding. A row-exact bf16 batched verify is the remaining mechanism.
- Receipt: `docs/parity-workstreams/receipts/w33-20261030/2265/`. Status: **Partial**.
