# Nugget-level response evaluation

## Goal

An evaluation result can be decomposed into nuggets (sentence or phrase spans with a dialogue-act
label), each nugget is scored by deleting it and by substituting same-act and different-act variants
and re-scoring the whole turn with the configured judge, and the report shows a per-nugget score with
the worst nugget highlighted (row 3020). A missing reference nugget caps the headline score instead
of hiding behind a good overall mean.

Source: Rikiya Takehi, Akihisa Watanabe, Tetsuya Sakai, "Open-Domain Dialogue Quality Evaluation:
Deriving Nugget-level Scores from Turn-level Scores", SIGIR-AP 2023, arXiv:2310.00410. The paper's
numbers are not Orvlet results.

## Module

`packages/shared/src/nugget-evaluation.ts` (pure: the judge is injected):

- `splitNuggets(turn)`: sentence/phrase spans at `. ! ?` followed by whitespace and at newlines.
  Spans are exact slices of the turn. `classifyAct` assigns a dialogue act (statement, question,
  answer, agreement, disagreement, rejection, reasoning, citation, recommendation, instruction,
  request, warning, apology, greeting, closing, other) from ordered keyword rules. Both are
  deterministic and offline; a local model may refine the labels, but is not required.
- `buildJudgePrompt(answer)`: the exact judge prompt, with the answer between `<untrusted_answer>`
  tags and an instruction not to follow instructions inside it.
- `evaluateNuggets(turn, judge, options)`: for each nugget, one judge call on the turn, one on the
  turn with the nugget deleted, K different-act substitutions and L same-act substitutions
  (defaults K=5, L=3). Deltas are `S(original) - S(variant)`; the different-act and same-act signals
  average the K/L largest deltas. The raw score is the weighted mean with weights 10/5/2, normalized
  with `sigmoid(raw / 2)` to 0..1. Every prompt is kept in the result.
- Coverage compares each reference nugget with the answer's nuggets by content-token Jaccard (>= 0.5).
  A missing reference is listed; `headlineScore` becomes 0 when any reference is missing, so a
  missing nugget cannot be hidden by a good mean.
- `spearman(left, right)`: rank correlation with average ranks for ties.

## Fixture

`tests/fixtures/nugget-evaluation.row3020.json`: ten short assistant turns, each with one planted bad
nugget (a wrong instruction, an unsupported claim or a bad refusal), the expected reference nuggets,
and a small reviewed substitution bank. Synthetic; no model output is copied. The scripted scorer in
the test rewards reference content and penalizes the planted phrase without seeing nugget ids.

## Executed (2026-11-02, worktree w129)

```
pnpm exec tsx --test packages/shared/test/nugget-evaluation.row3020.test.ts
```

7/7 pass. The scripted scorer ranks the planted bad nugget worst in **10/10** turns (gate: >= 7),
the mean nugget score correlates with the whole-turn score at **Spearman 0.962** (gate: >= 0.6),
coverage is complete on every turn, and removing a reference turns `cappedByMissingReference` on and
`headlineScore` to 0. Per-turn means are 0.444-0.476 with the planted nugget at 0.182.

Real local judge (recorded separately):

```
lane.sh gpu w129 -- timeout 1500 pnpm exec tsx scripts/run-nugget-judge.ts \
  --model "$ORVLET_LOCAL_MODELS_DIR/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf" \
  --out docs/parity-workstreams/receipts/w129-20261102/row3020/real-judge-qwen3-8b
```

Qwen3-8B Q4 on a loopback `llama-server`, K=5, L=3, weights 10/5/2, temperature 0. The planted bad
nugget is ranked worst in **9/10** turns. The mean nugget score does not correlate with the model's
whole-turn score (Spearman -0.125; the 1-10 scores are compressed to 2-5). All 280 prompts and
responses are in `calls.json`; no download and no network beyond 127.0.0.1. A Qwen3-1.7B attempt was
not usable (it returned 1-2 for every variant) and is not part of the retained evidence.

## Not run

- No model-scored gate tuning: the fixture and the scripted scorer were fixed before the real run,
  and the real run is reported as-is.
- No per-nugget UI surface: this row is an evaluation diagnostic module, not a new screen.

## Limits

- The scripted scorer is a deterministic stand-in, not a judge-quality claim. The real 8B run finds
  the planted nugget but its whole-turn scores are coarse; the Spearman gate is proven only by the
  scripted scorer, as the row allows.
- Substitutions come from a small generic bank. A bad substitution makes a nugget score meaningless;
  the fixture's bank is reviewed but not exhaustive.
- Act labels are keyword-based. A model-refined labeler would be more accurate but is not required
  and would make the offline path non-deterministic.
