# Hyperparameter sweeps (row 2810)

New fine-tune (SFT) → **Sweep**: comma-separated learning rates, ranks and batch sizes; the grid is the cross product (max 8
runs, at least 2, duplicates dropped; `startSweep` refuses otherwise). Main's `SweepRunner`
(`packages/desktop/src/main/training/studioSweepRow2810.ts`) starts each cell as an ordinary `startTraining` job named
`<name>-<n>`, one at a time (it waits while anything else holds the training slot), and ranks completed runs on the **last
held-out loss** of the shared validation split. A run that ends without a held-out evaluation fails and cannot win. When every
cell is final the winner's adapter is kept and the others are removed unless **Keep every adapter** is ticked; job records stay.
Sweep records persist in `<training>/studio/sweeps.json`; a sweep still "running" after an app restart is marked `interrupted`.
`SweepRunner` arms its tick interval only while a sweep is running, re-arms on `start()`, and clears the timer as soon as no sweep is running or on `dispose()`.

Only SFT jobs sweep (held-out loss is the comparison). Early stopping (row 2811) applies per run if set on the base settings.

## Verification
`tests/studio-sweep-row2810.test.ts` (grid, winner, the runner with fake ports); `tests/train-hyperparameter-sweeps-row2810.test.ts`
(the same contract through Main's supervisor with the fake trainer: one job at a time, winner's adapter kept, `keepAll`, a run without
a held-out evaluation failing its cell, stop, refused grids starting no job, the persisted record); real run receipt
`docs/parity-workstreams/receipts/n12-20261031/row2810/`. This is the canonical row-2810 contract (2026-11-04 resolution in
`specs/train-hyperparameter-sweeps-row-2810.md`).

## Not run

- Sweeps over more than two cells in the app (unit tests cover up to eight); keep-all in the app.
