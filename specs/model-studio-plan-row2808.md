# Training plan for this Mac (row 2808)

Settings → Model library → Train → New fine-tune shows **Plan for this Mac** beneath the memory estimate: predicted peak memory,
seconds per step and total time. `planTraining` (Main, read-only) computes it with `planTrainingJob`
(`packages/shared/src/train-and-export/studioPlanRow2808.ts`).

- **Peak memory**: the existing `estimateTrainingMemory` (row 1108).
- **Step time**: `batch × (pairs ×2 | group size | 1) × max length` tokens per step divided by throughput. Throughput comes from the
  nearest finished job on this Mac by parameter count (`tokensPerSecond × parameters ratio`, ×0.75 / ÷0.75 when checkpointing differs).
  With no finished job it falls back to `600 × 10⁹ / parameters` tokens/s and says "rough default" in the line and a warning.
- **Total** = step time × iterations.
- **Engine**: the running Orvlet Engine's footprint (inference-memory sampler, only with a model loaded) is added; if peak fits alone
  but not with the engine (80% of memory budget) the badge reads "Not with the engine" and the warning says the job will not fit
  alongside the running engine, naming the loaded engine model when the sampler reported one (`engineModel`). The plan area also
  shows a basis line: whether the times use a rough default speed or are calibrated from earlier jobs, and, when a model is loaded,
  how much memory the Orvlet Engine is using and for which model.
- **After the run**: the plan is saved on the job (`plan`); a finished or stopped job's details add `Plan vs run` lines (peak memory,
  step time, total time: predicted, measured, ratio as a percent) from `peakMemoryBytes`, the measured loop seconds (`trainedSeconds`,
  or the memory profile's `train` phase when the job record has no `trainedSeconds`) and `iteration`. A run that ended early compares
  its total against the fixed overhead plus the step prediction for the iterations actually run, when the plan carries those fields.

## One canonical plan shape (2026-11-04 resolution)

Row 2808 was built twice in parallel lanes on 2026-10-31: this Studio plan (`studioPlanRow2808.ts`, `predictedPeakBytes`, tokens per
second) and the estimate plan of `specs/train-memory-time-plan-row-2808.md` (`trainingPlanRow2808.ts`, `predictedPeakMemoryBytes`,
FLOPs). The wind-down merges (c0fe28dad, 2026-11-03, "main wins conflicts") and the integration commit dec61d434 kept both modules and
pointed the saved job record at this shape, and the shipped Train and Studio surfaces render this shape. The decided contract is one
canonical in-memory shape — this one, extended — with normalization at the read boundary:

- The canonical shape is `TrainingPlan` / `trainingPlanSchema` in `studioPlanRow2808.ts`: the fields above plus optional `engineModel`
  and optional estimate-provenance fields (`flopsPerStep`, `effectiveFlops`, `computeShareOfLoop`, `predictedFixedSeconds`,
  `iterations`, `calibrationJobs`, `tokensAssumeMaxLength`). `parameters` is optional because a converted estimate plan may not carry
  it; `planTrainingJob` always sets it. No reader requires it.
- The `estimate` reply's `plan` and the plan saved on a job at `startTraining` come from the FLOPs estimate planner
  (`planTraining`, which knows the dataset's mean length and the validation share) converted by `canonicalPlanFromEstimate`:
  `predictedPeakBytes`, step and total seconds carry over, `throughputBasis` maps `measured-on-this-mac` → `measured-history` and
  `default-estimate` → `rough-default`, the fit levels map to `fitsAlone` / `fitsWithEngine` (the tight share and the 80% budget are
  both `MODEL_FIT_TIGHT_FRACTION`), the engine warning text (which names the engine model) becomes a warning, and the provenance
  fields carry over so the next plan's calibration (`calibrationFromJobs`) learns from the saved job. The `planTraining` operation
  keeps `planTrainingJob` as its estimator and returns the same canonical shape.
- Stored user data is not migrated. Jobs saved with this shape parse unchanged; a job saved by a build that stored the estimate shape
  is normalized by the job schema on load (the same converter), so its plan still renders and compares. Plans saved without the
  provenance fields are skipped by the FLOPs calibration, as before.
- Dropped with the estimate shape as a wire/storage format: its field names (`predictedPeakMemoryBytes`, `basis`, `fit.level`) on the
  `estimate` reply and the job record, and the wind-down card's `Plan vs run` phrasing ("X predicted, Y measured (N% of the
  prediction)"). The shipped phrasing "predicted X, measured Y (N%)" — the order this spec always stated — is the one text. The
  engine-model-name warning is not dropped: it renders in the canonical shape from both estimators.

Not modelled: swap pressure, thermal throttling, other apps. The fallback throughput is a rough default, labelled as such.

## Verification
`packages/shared/test/studio-plan.row2808.test.ts` (maths, calibration, engine conflict, comparison);
`tests/train-memory-time-plan-row2808.test.ts` (the estimate planner, its calibration and the canonical conversion rendered through
`jobMemoryProfileLines`); `tests/train-and-export.test.ts` row 2808 (the supervisor end to end: estimate plan, engine warning naming
the model, the saved job plan, the comparison and the next plan calibrated); `packages/ui/test/trainEarlyStopAndPlanRows2811-2808.test.tsx`
(the mounted Train cards: plan figures, basis line and engine warning from the `planTraining` reply, and `Plan vs run` lines for a
finished job). Real run: see the receipt `docs/parity-workstreams/receipts/n12-20261031/row2808/`.

## Not run

- Plans for non-LoRA methods beyond the calibrated defaults; GPUs other than this Apple-silicon Mac.
