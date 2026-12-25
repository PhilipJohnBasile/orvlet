# Early stopping and eval-loss curves (row 2811)

`earlyStopPatience` (0 = off, ≤50 evaluations) and `earlyStopMinDelta` are new hyperparameters (SFT and DPO). The worker
(`orvlet_train.py`) tracks the best held-out loss at each `stepsPerEval` evaluation; an evaluation improves only if it lowers the
best by more than `earlyStopMinDelta`. The best evaluation's adapter is saved when it occurs. After `patience` evaluations in a row
without improvement the worker raises `EarlyStopped`, **restores the best adapter**, writes it as the final adapter, and emits
`completed` with `stopReason: "earlyStop"`, `bestIteration`, `bestValidLoss` and the iteration it stopped at. The job detail reads
"Stopped early at iteration N …"; the job keeps `stopReason` and `bestIteration`.
The Train job's loss chart already plots training and held-out loss together; a completed early-stopped job adds the stop-reason
line and the best-iteration marker beside it.

Not covered: GRPO (has its own uniform-reward stop), full-fine-tune resume of an early-stopped run (it is complete, not paused).

## Verification
`native/train-worker/tests/run_early_stop_real_row2811.py` (real SmolLM-135M run, full budget vs patience 3); receipt
`docs/parity-workstreams/receipts/n12-20261031/row2811/`.
