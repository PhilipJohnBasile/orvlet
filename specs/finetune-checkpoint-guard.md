# Small-data fine-tune checkpoint guard (row 2735)

Source: owner's earlier project's discipline (MIT, owner-authored), ported as a library.

Checkpoints are saved at least every 25 iterations. The report names the iteration where validation loss bottoms out and recommends the saved checkpoint nearest it, not the last.

Implementation: `packages/shared/src/finetune-checkpoint-guard.ts`. Test: `packages/shared/test/training-guards.row2734-2737.test.ts`. Local-only, no network, no telemetry.

## Wiring (training worker, row 2735)
In `orvlet_train.py` (stock SFT with a held-out set):
- A training set under 1,000 examples is "small data": the worker caps `saveEvery` at 25 and emits a `note` event, so a checkpoint is written at least every 25 iterations from the start.
- The best held-out evaluation is always kept (`save_adapter` at each new minimum), whether or not early stopping is on.
- When the run ends normally and the last evaluation is worse than the best, the worker loads the best adapter, writes it as the final checkpoint and emits `completed` with `stopReason: "bestRestored"`, `bestIteration`, `bestValidLoss` and the iteration where the run actually ended. When the last evaluation is the best, `completed` still reports `bestIteration`/`bestValidLoss`.
- Studio (`TrainJobsCard`): the loss chart marks the best iteration and a line reads "Held-out loss bottomed out at iteration N; the saved adapter is that checkpoint, not the last one." Evaluation and export use the job's final adapter, which is the best checkpoint.

Executed: `tests/run_best_checkpoint_real_row2735.py` with Qwen3-0.6B-bf16 (16 train / 8 held-out rows, 300 iterations, `saveEvery` 1000 requested): note seen, checkpoints at most 25 apart, best at iteration 19 reported, run finished on it (`bestRestored`). Receipt: `docs/parity-workstreams/receipts/n9-20261031/row2735`.

