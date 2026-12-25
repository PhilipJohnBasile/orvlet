# Hyperparameter sweeps with a held-out comparison (row 2810)

Status (2026-11-04 resolution): not shipped. This lane's pure rules (`hyperparameterSweepRow2810.ts`) and this spec survived the
wind-down merges, but its Main service (`trainingSweepRow2810.ts`) was never merged, and its request fields (`axes`, `cancelSweep`,
at most 12 runs, one record file per sweep) are not part of the shipped protocol. The shipped sweep is the Studio sweep of
`specs/model-studio-sweep-row2810.md` (`grid`, `stopSweep`, at most 8 cells, one `studio/sweeps.json`, Main's `SweepRunner`, the Train
card `TrainStudioSweepRow2810.tsx`), which the reconciled supervisor registers (ff211e42a). Both lanes claimed the `startSweep`
operation, so one contract had to govern; the shipped one does. Behaviors of this spec that the shipped sweep does not have, recorded
as deliberately dropped: comparable-set ranking (same held-out example count and final iteration), excluded runs kept with a reason
note, a sweep with no comparable run ending `failed` with a "no winner" detail naming no winner on cancel (the shipped stop still
finishes ranking among completed cells), the 12-run bound, per-sweep record files and the record's dataset hash. In the shipped sweep
a run without a held-out evaluation fails its cell (its adapter is kept, since only completed cells are pruned) and a sweep with no
winner ends `failed`. `tests/train-hyperparameter-sweeps-row2810.test.ts` now encodes the shipped contract at the supervisor boundary.
The pure module remains only for the background-training request fields `protocol.ts` imports from it.

Extends `specs/train-and-export.md` (Supervision, Job states). A sweep varies the learning rate, the
LoRA rank and the batch size over a small grid, runs each point as an ordinary fine-tune one at a time,
compares the points on the held-out validation split and keeps only the winner's adapter unless the
user asks to keep all of them.

## Behavior

- **Request** (`startSweep`): the same model, dataset (`datasetPath` or `preparedDatasetId`), name and base
  hyperparameters as `startTraining`, plus `axes` (`learningRate`, `rank`, `batchSize`: each 1 to 6 distinct
  values; an omitted axis keeps the base value) and `keepAll` (default false). `cancelSweep` takes the sweep id.
- **Bounds**: the grid is the cross product of the distinct axis values. It needs at least 2 and at most 12
  points; every point must pass the normal hyperparameter validation (for example DT-LoRA's stable rank). Only
  supervised fine-tuning (`method: "sft"`) is swept, because the comparison is held-out loss. A refused sweep
  starts no job. A sweep is refused while a job, kernel or evaluation holds the training slot, and while another
  sweep runs; the power policy refusal of `startTraining` applies at the start.
- **One at a time**: the sweep service calls the supervisor's own `startTraining` admission for each point, in
  grid order. Runs share the one job slot, the Python add-on, the power policy and the worker process boundary.
  If a user job or a power pause holds the slot between two runs, the sweep waits instead of failing a run.
  All runs use the same dataset, seed and iteration count; only the three swept settings differ.
- **Held-out comparison**: the held-out split is chosen from the dataset hash, so it is the same example set for
  every run that has one. A run is comparable when it completed, measured a held-out loss at its final iteration
  and used the same non-zero held-out example count as the other comparable runs. The winner has the lowest final
  held-out loss; a tie keeps the earlier run. A run that is not comparable (a batch size that leaves the dataset
  too small for a split, a failed or stopped run) is shown with the reason and is never ranked.
- **Winner only**: after ranking, the adapters of the other completed, comparable runs are deleted (the job
  records stay as the comparison table). With `keepAll` nothing is deleted. Adapters of excluded runs are kept
  for the user to judge. If no run is comparable the sweep ends as `failed` ("no winner"), and nothing is deleted.
- **Cancel**: stops the active run, skips the rest, keeps finished adapters and names no winner.
- **Persistence**: one JSON record per sweep (`{dataRoot}/training/sweeps/<id>.json`, mode 0600, written
  atomically). A sweep that was `running` when Orvlet last closed is loaded as `interrupted` with its pending
  runs `skipped`; it is never resumed silently and no adapter is deleted. The record is part of Train state
  (`sweeps`, newest first) so the UI reads it through the existing Train hook.
- **No new network, telemetry or retry**: a sweep is local scheduling of local fine-tunes.

## Code

- Pure rules and schemas: `packages/shared/src/train-and-export/hyperparameterSweepRow2810.ts`.
- Service: `packages/desktop/src/main/training/trainingSweepRow2810.ts`; supervisor wiring in
  `trainingSupervisor.ts` (`startSweep`, `cancelSweep`, `sweeps` in state).
- Fake trainer option `validation` in `tests/fixtures/fake-train-python.mjs` (held-out loss derived from the
  run's hyperparameters).

## Executed

See the receipt `docs/parity-workstreams/receipts/p6-arch-20261030/row2810/README.md` for exact commands and
numbers (filled when the checks ran).

## Not run

- No real MLX fine-tunes were swept; the fake trainer's held-out loss is a function of the settings, so the
  tests prove scheduling, ranking, deletion and persistence, not that any setting is better on real data.
- No Train page control for starting a sweep and no real Electron run; the request is reachable through the
  validated Train IPC protocol and its result is in Train state.
