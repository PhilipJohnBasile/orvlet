# On-device evolutionary merge search (row 2788)

Status: engine `packages/desktop/native/train-worker/orvlet_merge_search.py`, surface Settings -> Model library -> Train ->
Model surgery -> "Search merge" (`TrainSurgerySearch.tsx`, request kind `search` in `modelSurgeryRow2786.ts`, driver kind
`search` in `orvlet_surgery.py`, Main in `trainingSurgery.ts`). Nothing uses the network. Row text: "a bounded search over
merge weights runs on this Mac, scores each candidate with the project's held-out evaluation and a time and memory budget,
and keeps the best merge with its full recipe so it can be replayed exactly."

## Search

Two to four compatible local checkpoints (the merge engine's architecture, tensor and tokenizer checks, `specs/model-merge-row2786.md`).
A seeded (1+lambda) evolution strategy (lambda 4, numpy `default_rng(seed)`) with a diagonal step-size vector adapted by a 1/5-style
success rule and by the size of successful steps. A genome is `x` in [0,1]^k, rounded to 4 decimals:

| Method | Genome | Merge it stands for |
| --- | --- | --- |
| `linear` | one weight per checkpoint | `orvlet_merge` linear with those weights (normalized by the engine) |
| `slerp` (exactly 2) | `t` | SLERP at `t` |
| `ties` (3-4) | density | the first checkpoint is the base, the rest are merged by TIES at `0.05 + 0.95 x` |

Candidate 0 is always the plain equal-weight linear merge ("50/50"), so the best score is never worse than it. The other selected
methods start at their neutral point; later candidates mutate the best, and with probability 0.15 switch method when more than one is
allowed. Identical candidates are not re-scored.

Each candidate is a streaming merge written to `<out>.search-scratch/cand-N`, scored, and deleted unless it is the best so far. The
score is the mean next-token loss over the held-out JSONL (`text`, `prompt`+`completion`, or `messages` rows; every row is held out; sequences
cut at `maxLength`), computed with `orvlet_layer_prune.dataset_loss` on the merged checkpoint loaded by mlx-lm. Lower is better.

## Budgets (the best merge so far is always kept)

- `maxCandidates` (2-150), including the baseline.
- `maxSeconds`: before each candidate, stop if elapsed + the longest candidate so far would exceed it, so the limit is not overrun.
- `maxMemoryMb` (optional): the search refuses to start if process memory + about twice the checkpoint weights exceeds it, and stops
  before a candidate when peak resident memory x 1.05 exceeds it. Peak memory is `getrusage` max RSS; it is a stop rule on measured
  peak, not an OS-enforced cap.
- `stopReason` is `max-candidates`, `max-seconds`, `max-memory` or `converged` (no new candidate left to propose).

## Output and replay

The best candidate folder is renamed to `<out>` (never overwritten; an existing folder is refused). It holds `model.safetensors`, config and
tokenizer files, `merge_report.json` and `recipe.json` (format `orvlet.merge-search-recipe`): the models (path, `indexSha256` of the
safetensors headers, `weightsSha256` of the files), held-out file hash and sample/token counts, seed, methods, budgets, the baseline and best
scores, the exact merge arguments (method, models, base, weights, params), every candidate's weights and score, `outputSha256`, stop
reason, peak memory and the replay command:

    python3 orvlet_merge_search.py replay --recipe <out>/recipe.json --out <new-folder>

Replay verifies each source model's `weightsSha256` (a changed model is refused: "cannot be replayed exactly"), runs the same merge and
compares the new `model.safetensors` hash with `outputSha256` (exit 0 on match, 3 on mismatch). The merge is deterministic float32 arithmetic.

## Surface

Build only (no preview). Main resolves Library ids, refuses duplicates, SLERP with other than two models and TIES with fewer than three, and runs the
driver as a stoppable `surgery` job. The driver prints one `candidate` JSON line per scored candidate; Main shows the newest 60 as the job's
detail (one `#N method weights: loss X (best Y)` line each) and the Search merge card lists them live. The Library sidecar records `mergedWith`.

## Verification

`tests/test_merge_search_row2788.py` (synthetic objective convergence, seed repeatability, method choice, time and memory stops, decode,
refusals, search beats the equal merge on tiny checkpoints, replay hash equality, replay refusing a changed model, never overwrites, scratch removed);
`tests/test_surgery_driver.py`; TS schema and Main tests. Real run `tests/run_merge_search_real_row2788.py` and the built-app fixture
`tests/fixtures/model-surgery-search-real-app.row2788.mjs`; receipts under `docs/parity-workstreams/receipts/n5-20261031/2788/`.

## Limits

The score is the held-out loss, not task quality; a small held-out file overfits the weights to itself. Model Stock, DARE and task-arithmetic
methods are not searched. Search cost is candidates x (merge + load + score).
