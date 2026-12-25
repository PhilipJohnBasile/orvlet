# Early stopping and held-out loss curves (row 2811)

Status: specified and built 2026-10-31. Extends `specs/train-and-export.md` ("Fine-tuning"); every rule there
still applies. No new network, telemetry or stored data beyond fields on the existing local job record.

## Behavior

- Two optional fine-tune settings: **Early stop patience** (`earlyStopPatience`, 0-100, default 0 = off) and
  **Early stop minimum gain** (`earlyStopMinDelta`, 0-10, default 0). A job saved before this row has neither and
  parses as off, so no earlier job changes.
- The worker (`orvlet_early_stop.EarlyStopper`) treats the first validation as the baseline. A later validation
  counts as better only when its held-out loss is below the best so far by more than the minimum gain. When
  `patience` validations in a row are not better, the run stops: it writes its adapter at the iteration
  reached (`checkpoint`) and reports `completed` with `stopReason: "validationNoImprovement"` and an `earlyStop`
  summary (patience, minimum gain, best iteration, best held-out loss, validations since best). It is a
  completed job, not an error, and the adapter keeps every update applied up to the stop. The final adapter
  is the last one trained, not the best-loss one; the best iteration is reported so the matching periodic
  checkpoint can be chosen.
- Refused at admission (settings validation): GRPO (it validates reward, not loss) and `validationBatches: 0`
  (nothing would be measured). SFT, DPO and decision runs report held-out loss through the same callback.
- After a pause/resume the tracker restarts from the resumed iteration (its best is not carried).
- The Train jobs card plots training loss (solid) and held-out loss (dashed) on one chart with a legend and
  an accessible description naming both series. While the job runs it shows how many validations in a row have
  failed to improve. When the run ended early it shows a "Stopped early" badge and the reason sentence with the
  best held-out loss and its iteration.
- The Train form shows one control per setting for every method except GRPO. The labels are
  **Stop early after** and **Early-stop minimum gain**.

## Files

`packages/desktop/native/train-worker/orvlet_early_stop.py`, `orvlet_train.py`;
`packages/shared/src/train-and-export/hyperparameters.ts`, `jobs.ts`;
`packages/ui/src/settings/model-library/TrainJobsCard.tsx`, `trainShared.ts`, `TrainNewJobCard.tsx`.

## Executed

Filled in by the receipt `docs/parity-workstreams/receipts/p6-arch-20261030/row2811/README.md`.

## Not run

- A real mlx-lm fine-tune that actually early-stops on real weights (the worker callback path is covered by the
  pure tracker test and the schema/reducer tests, not by a model run).
- A packaged Electron run of the Train page.
