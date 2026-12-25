# Orvlet Engine: agentic quantization regression suite with Wilson intervals (row 1965)

## Scope and ownership

The Engine owns the regression harness that qualifies a quantized local artifact against its
BF16 or 8-bit baseline before the quant is promoted. It runs three deterministic suites —
reasoning (GPQA-style multiple choice), strict instruction following (IFBench-style constraints)
and a small agentic terminal suite (well-formed tool calls) — at temperature 0, scores every item
with pure graders, and reports per-suite and overall pass rates with Wilson 95% confidence
intervals for both variants. The report is a receipt; promotion stays the owner's decision.

The suites are engine-side fixtures and loaders, not a dataset redistribution: the reasoning
suite ships original GPQA-style items authored for this repository and can additionally load any
local JSONL file of `{question, choices, answerKey}` items (`ORVLET_QUANTREG_REASONING_JSONL`,
e.g. a locally converted ai2_arc split; no network, nothing committed). GPQA and IFBench
themselves are not present in this machine's cache and are not fetched. This row does not cover
answer-quality claims, dataset leaderboard scores, UI surfaces, or non-temperature-0 sampling.

## Design

- `EngineWilsonInterval` (pure): the Wilson score interval for a binomial proportion at a given
  z (default 1.959963984540054, the 95% point). Refuses empty samples and out-of-range counts;
  every interval is `[lower, upper]` with `0 ≤ lower ≤ upper ≤ 1`.
- `EngineQuantRegressionSuite` (pure): three suites of items with pure graders —
  reasoning (letter-match over four choices), instruction following (named deterministic
  constraint checks over the answer text), terminal (the answer must carry one well-formed tool
  call whose name is offered and whose JSON arguments hold the expected value). No model is
  needed to grade anything.
- `EngineQuantRegressionBenchmark` (host path): loads each variant through the ordinary
  `EngineModelHost` load/complete path one at a time (unload in between, never two resident),
  runs every suite at temperature 0 with a fixed cap, and emits a
  `orvlet.quant-regression-suite` receipt with per-suite and overall pass counts, pass rates,
  Wilson 95% intervals, and whether the two variants' intervals overlap.
- `EngineQuantRegressionCommand`: a bench-style CLI (`--baseline`, `--quantized`, `--context`,
  `--reasoning-jsonl`, `--output`) that drives the same runner and writes the receipt JSON.

The real-weight gate is opt-in: skipped without `ORVLET_ENGINE_TEST_MODEL_HOME`, which must
hold `mlx-community/Qwen3-0.6B-bf16` (baseline) and `mlx-community/Qwen3-0.6B-4bit` (quantized).

## Acceptance

1. Wilson interval math is pure and unit-tested against independent reference values
   (8/10 → [0.4902, 0.9433], 10/10 → [0.7225, 1], 0/10 → [0, 0.2775], 5/10 → [0.2366, 0.7634]),
   including refusals for n = 0, k < 0, k > n and non-positive z.
2. Every suite grades from fixtures alone: known-answer items pass, wrong answers fail, and each
   grader rejects malformed input (unknown choice letter, unconstrained checks, unparseable or
   unknown-tool arguments).
3. With the opt-in home holding the Qwen3-0.6B bf16/4-bit pair, the runner loads each variant in
   turn, completes all three suites, and writes a receipt that reports, per suite and overall,
   the pass count, the pass rate, the Wilson 95% interval for both variants, and the interval
   overlap, with no prompt or answer text in the receipt.
4. The same runner accepts a local reasoning JSONL path and scores it without committing the
   data.

## Executed

- Unit tests (Wilson, graders, loader, canary math): 19 tests passed.
- Real pair, built-in suites (18 items): bf16 9/18, 4-bit 7/18, all intervals within [0, 1].
- Real pair, 200 ARC-Challenge test items from the local HF cache via `--reasoning-jsonl`:
  reasoning bf16 71/200 [0.292, 0.423] vs 4-bit 43/200 [0.164, 0.277], intervals separate;
  overall 79/212 vs 49/212, intervals separate. Receipt: docs/parity-workstreams/receipts/k5a-20261029/1965/.

## Not run

- Real GPQA and IFBench items (absent from this machine's cache; no downloads allowed).
- Any 8-bit baseline comparison on this machine's smallest pair (the local pair is bf16 vs
  4-bit; Qwen3.6-27B ships 8-bit and 4-bit but was not run).
- UI surfaces and promotion automation.

## Behavioral Veto, Frozen Reference Intersection & Teacher-Forced Continuation Gates

Aggregate pass counts and KL proxies can conceal non-monotonic behavioral regressions (such as
refusal-boundary shifts, exact-string misses, or runaway loops). The suite adds four mechanical
veto primitives in `EngineQuantRegressionSuite.swift` and `EngineLearnedPrecision.swift`:

1. **Teacher-forced pinned-source continuation (`EngineTeacherForcedContinuation`)**:
   - Scores reference (`source` or `gold`) and candidate log-probabilities over the **exact same
     pinned token trajectory** generated once from the source model, eliminating free-running
     post-token-1 trajectory divergence.
   - Reports `meanKL`, `p95KL`, `worstKL`, `top1Flips`, `criticalFlips`, and preserves an explicit
     `referenceKind` (`source` vs `gold`) so non-additive `gold`-relative KL is never mislabelled as
     `source`-relative fidelity.
2. **Frozen `Gold ∩ PriorAcceptedSlim` intersection panel & candidate-only identity diffing
   (`EngineFrozenReferencePanel`)**:
   - Computes the exact intersection of item IDs passed across all required references (e.g. Gold
     and PriorAcceptedSlim) over `N` repeated fresh processes and locks its SHA-256 `panelDigest`.
   - Defines **candidate-only failures** mechanically: items in `referenceIntersection` that the
     candidate failed. Compares **failure identities** across rescue rungs (`unchangedFailures`,
     `newFailures`, `recoveredFailures`) so non-monotonic churn (replacing N failures with N
     different failures) is detected rather than hidden behind a flat aggregate count.
   - Enforces a **repeated fresh-process stability gate** (`EngineFreshProcessStabilityGate`): every
     item in the frozen reference intersection must pass across `N >= 2` independent cold boots
     with caches disabled (`0` candidate-only failures across all boots).
3. **Late-layer no-repeat termination microgate (`EngineNoRepeatTerminationMicrogate`)**:
   - Deterministic pure grader checking exact-string / number-only / exact-JSON / EOS-sensitive
     termination and detecting n-gram loop repetition (`repeatedNgramCount >= threshold`) or
     unterminated generation (`finishReason == "length"` when a finite stop was required).
4. **Batched multi-row `[positions, V]` `topk` axis guard (`EngineBatchedTopKAxisGuard`)**:
   - Verifies that multi-row `[positions, V]` speculative/verification samplers select per-row
     top-K / argmax strictly along `axis: -1` (never flattening across batch positions), backed by a
     disjoint-row negative control where row 0's highest logits sit in different columns than row 1.
