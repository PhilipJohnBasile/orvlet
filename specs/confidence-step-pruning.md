# Confidence-scored step pruning ("Retry unsure steps")

A per-task, opt-in routing part (`specs/model-routing-and-review-loops.md`) that trims a reasoning
branch the working model was unsure about: a step whose confidence estimate is below the threshold
is discarded (pruned) and sampled again on the same model, so the conversation continues from a
branch the model was surer of. It uses the confidence signal, calibration and receipts of
`specs/confidence-aware-handoff.md`.

## Setting

`confidencePruning: { threshold: number; maxRetries: number }` (threshold 0.05–0.99, default 0.5;
retries 1–3 per turn, default 1).

## Behavior

- After an agent step of the task's own main session finishes with a confidence signal (at least 8
  scored tokens) whose estimate is below the threshold, and fewer than `maxRetries` steps of this turn
  were pruned: the step is discarded like a refused step (its assistant message is closed as
  discarded with "Pruned: the model was unsure; sampled again", its usage is recorded, its tool calls
  are not run) and the same step runs again on the same model. The pruned text never reaches the
  model's history.
- A resample is a new request: sampling settings are the model's own; nothing is changed to force a
  different answer.
- When the retries are used up, the next low-confidence step is kept, unless the task also has
  **Hand off when unsure**, which then applies (pruning first, then handoff).
- Each pruned step adds a receipt `{ action: "prune", model, confidence, estimate, threshold,
  calibrated, evidence, tokens }` and a timeline notice "Pruned an unsure step of <model>: 0.28 <
  0.50 (uncalibrated; token confidence 0.28); sampling again."
- Steps without a signal are never pruned.

## Verification

- `tests/confidence-routing.test.ts`: the pure decision (prune until the retries are used, then keep
  or hand off).
- `apps/orvlet-cli/packages/bootstrap/test/v4-task-routing.test.ts` (the confidence tests): a task with
  `confidencePruning` whose model first answers unsure and then sure: the unsure text is discarded,
  the sure answer is the turn's answer, and one prune receipt is persisted; with every answer unsure
  and one retry, the second answer is kept.
