# Asynchronous RL with a resident engine (row 2821)

Model Studio → Asynchronous RL. The resident Orvlet Engine generates the rollouts of batch k+1 while a long-lived
Python trainer (worker command `rl-train`) updates a LoRA adapter on batch k. Every finished update is written to the
managed adapter library as `<name>-s<k>`; later rollouts select it through the Engine's request-level `lora` field
(`specs/orvlet-engine-lora-adapters.md`) using the integer id from `GET /lora-adapters`, so rollouts are at most one
policy version stale and the Engine is never restarted. Nothing leaves this Mac: rollouts use this window's loopback
endpoint and token only.

## Behaviour
- Request `startAsyncRl` (`packages/shared/src/train-and-export/studioAsyncRlRow2821.ts`): base model, JSONL of
  `{prompt, completion}` (or `{messages}`) rows, adapter name, batches (2–16), prompts per batch, group size,
  learning rate, rank, max tokens, temperature, held-out rows (the last N rows), seed, `pipelined`.
- Reward: word-overlap F1 between the completion and the reference completion. Advantage: reward minus the mean of the
  prompt's group. The worker takes one REINFORCE step per batch (`-mean(advantage × mean token log-prob)`), Adam on the
  LoRA factors; zero-advantage batches are skipped (no new adapter).
- `pipelined: true` submits update k and starts rollouts k+1 at once, with the newest *finished* adapter. `false` is the
  sequential baseline (update, then generate), kept so the overlap and the wall-clock difference are measured.
- The record (`async-rl.json` in the training root) keeps every rollout interval with the policy version and adapter id
  that generated it, every update interval and loss, the base and final held-out reward (greedy, base model vs final
  adapter), the seconds in which a rollout and an update both ran, and the total time.
- On success the last adapter is kept as `<name>` and the intermediate `-s<k>` adapters are removed; on failure or stop all
  are removed. One run at a time; refused while a fine-tune runs, when the power policy pauses training, and when the
  parent's licence forbids derived models.
- Stop sends `stop` to the trainer and aborts rollouts. A run left `running` after a restart is shown as interrupted.

## Audited verifier as the reward (Studio S-7)
`startAsyncRl` takes an optional `verifierAuditId` (a stored audit of the verifier lab, `specs/verifier-lab-surface.md`). The reward
of each rollout is then 1 when the verifier passes it and 0 otherwise, instead of the overlap F1; advantages, updates and the held-out
check are unchanged, and the held-out score is the verifier's pass rate on greedy answers. The verifier is a command (argument vector)
that reads one JSON sample `{"prompt", "completion", "expected"}` on stdin and exits 0 to pass, run with the lab's sandbox and limits.
The run is refused before the trainer starts when the audit does not exist, when the verifier script or its gold set changed since the
audit (fingerprint), or when the audit is unusable (false-positive rate above the limit the person set), the same gate difficulty banding
uses (`requireAuditedVerifier`). The record keeps the reward kind, the audit id and its false-positive rate, and each batch's mean reward is
the reward curve; the Train card draws it. A verifier that errors counts a rollout as failed, never as passed.

A run whose final held-out reward is below the base model's still completes and keeps its adapter, but the record says in a warning that the adapter is
worse than the base on the held-out rows (RL with a binary verifier can drift; the first real run did, from 0.88 mean reward back to 0).

## Limits
- One gradient step per batch: this shows the pipeline and its learning signal, not a tuned RL recipe.
- The trainer loads its own copy of the model beside the Engine's, so memory is the sum of both.
- Adapters of the library are validated by the Engine; a DoRA or quantized-incompatible base is refused there.

## Verification
`tests/studio-async-rl-row2821.test.ts` (reward, advantages, overlap, pipelined vs sequential runner with a fake
trainer and Engine, failure and stop); real run in Electron with a real Engine and the MLX worker:
`tests/fixtures/model-studio-real-app.part5.mjs`, receipt `docs/parity-workstreams/receipts/n12-20261031/app-part5/`.

## Not run

- Runs with more than one base model, larger models, and several gradient steps per batch.
