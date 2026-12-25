# Training job memory and time plan for this Mac (row 2808)

Status: specified and built 2026-10-31. Extends `specs/train-and-export.md` ("Memory profiler"). No new network,
telemetry or stored data beyond a `plan` field on the existing local job record.

Resolution (2026-11-04): this file specifies the FLOPs estimate planner (`planTraining` in `trainingPlanRow2808.ts`) that feeds the
`estimate` reply and the plan saved when a job starts. The plan's wire and storage shape, the Train card rendering and the
`Plan vs run` text are governed by `specs/model-studio-plan-row2808.md` ("One canonical plan shape"): Main converts this planner's
result with `canonicalPlanFromEstimate` before it leaves the estimate boundary or is saved, carrying the FLOPs provenance fields so
the calibration below still learns from finished jobs. The estimate shape's own field names no longer appear on the reply or the job
record, and the wind-down card that rendered `estimate.plan` directly (`train-plan-figures`, `train-plan-basis`) was replaced by the
shipped Studio plan area; the engine warning that names the loaded model is preserved in the canonical shape. Evidence: both row-2808
lanes landed 2026-10-31 (659e60263 and the wind-down snapshots), the merges kept both modules (c0fe28dad), dec61d434 pointed the job
record at the Studio schema, and the shipped surfaces (`TrainStudioPlanRow2808.tsx`, Studio run controls and result card) render the
Studio shape, while `tests/train-and-export.test.ts` row 2808 proves this planner's estimate → saved plan → calibration loop.

## Behavior

- Configuring a fine-tune shows a plan line: predicted peak memory, time per step and total time for the
  configured iterations. Peak memory is the existing `estimateTrainingMemory`. Compute per token is
  `2P` forward over every layer plus `(2P [+2P full weight gradients] [+2P recompute with gradient
  checkpointing]) x trained-layer share` backward, with `P` the parameter count implied by the stored weights.
  Step time = tokens per step x FLOPs per token / effective rate, plus validation passes amortized per step;
  total adds model load and save.
- The effective rate is the median measured on this Mac by earlier finished planned jobs (plan FLOPs x
  iterations run / training-loop seconds). Before any such job exists a labelled default by memory class is used
  and the plan says so; examples are assumed maximum length (an upper bound) until the dataset's mean length is known.
- The plan reads the running Orvlet Engine's footprint through the profiler's existing inference sampler. When
  the job's peak plus the engine's footprint exceeds the existing "tight" share of this Mac's memory a warning says
  it will not fit alongside the engine (tight share: a milder warning); with no model loaded it says so.
- The job record keeps the plan. After it ends, the job's profile lines compare predicted and measured peak
  memory, step time and total time (ratio shown). An early-stopped run is compared per iteration actually run.

## Files

`packages/shared/src/train-and-export/trainingPlanRow2808.ts`, `jobs.ts`, `protocol.ts`;
`packages/desktop/src/main/training/trainingSupervisor.ts`;
`packages/ui/src/settings/model-library/TrainNewJobCard.tsx`, `trainShared.ts`.

## Executed

Filled in by the receipt `docs/parity-workstreams/receipts/p6-arch-20261030/row2808/README.md`.

## Not run

- Calibration of the default rates against a real MLX fine-tune on this Mac (the prediction accuracy on real
  weights is unmeasured; the comparison feature exists precisely to report it per run).
- A packaged Electron run of the Train page.
