# Dual-timescale LoRA rank allocation (row 2003)

Status: implemented in the local `mlx-lm` training worker; receipt
`docs/parity-workstreams/receipts/m1-20261030/2003/`. The row text is "Orvlet training can split
LoRA rank into stable and dynamic branches (DT-LoRA) and compare against plain LoRA at equal rank."

## Behavior

- A training job may carry an optional strict `dtLora` object inside `hyperparameters`:
  `{"stableRank": <int>, "stableFraction": <float>}`. `stableRank` is at least 1 and smaller than
  `rank`; `stableFraction` is between 0.1 and 0.9 and defaults to 0.5. Absent means plain LoRA, so
  every saved job and preset keeps its current meaning.
- DT-LoRA splits the existing LoRA rank `r` into a stable branch of `stableRank = s` and a dynamic
  branch of `r - s`. Both branches live in the same `lora_a` (`in x r`) and `lora_b` (`r x out`)
  matrices, in rank columns: the stable branch is columns `0..s-1`, the dynamic branch is columns
  `s..r-1`. The saved adapter is therefore an ordinary rank-`r` LoRA that the engine and `mlx-lm`
  load without changes; there is no second parameter set, no extra tensor name, and the parameter
  count is exactly plain LoRA's at the same rank.
- Training is residual-gradient and sequential:
  - for the first `round(iterations x stableFraction)` global steps only the stable branch receives
    gradient (the dynamic branch's rank rows are zeroed before the optimizer step);
  - after that the stable branch is frozen and only the dynamic branch trains on the residual.
  The mask changes between optimizer steps only. It is computed from the global iteration, so a
  resumed job continues the same phase instead of restarting it.
- DT-LoRA is admitted only for SFT LoRA without sequence packing. DoRA, full fine-tuning, DPO and
  GRPO have different reference/objective or tensor layouts and refuse the option before a model is
  loaded. A job that would leave either branch empty (`stableRank >= rank`, fewer than two
  iterations, or a fraction that rounds to zero or all iterations) is refused with its reason.
- The worker's `mode` event gains `dtLora` (rank, stable/dynamic rank, stable fraction, stable and
  dynamic step counts) after the model is configured. It is evidence of what trained, not an echo
  of the request.
- The comparison is a pair of otherwise identical jobs at the same `rank`, one plain and one with
  `dtLora`. The receipt runs both through the real worker on the same base, data, seed, layers and
  iterations and reports each job's counted trainable parameters and validation losses. The
  mechanism does not claim that DT-LoRA beats plain LoRA on any task.

## Ownership

`packages/shared/src/train-and-export/hyperparameters.ts` owns the schema and the model-free
refusals. `packages/desktop/native/train-worker/orvlet_dt_lora.py` owns the rank split, phase
schedule and gradient mask. `orvlet_training_modes.configure_trainable` validates and reports the
plan; `orvlet_gradient_training.train_with_gradient_norm` applies the mask to the gradients of each
batch before accumulation and reports the masked gradient norm. `orvlet_train.py` passes the
hyperparameter through the job arguments.

## Acceptance

- Unit tests (`test_dt_lora_row2003.py`) on synthetic tensors: rank split and refusals, phase
  boundaries, mask shape and the exact stable/dynamic rows that are trainable in each phase, gradient
  masking leaves the active branch byte-identical and zeroes the frozen branch, and plain LoRA at
  the same rank has the same trainable parameter count.
- A real worker run pair on a local model with real weights (receipt): plain LoRA and DT-LoRA at the
  same rank, same data and seed, both completing through `orvlet_train.py train`, with the counted
  trainable parameters and validation losses recorded.
- Not run: a UI control (the field is reachable through the strict training request and worker job,
  not the Train card), external training routes (none exist), and any quality claim.

## Desktop entry point (wiring audit, 2026-10-31)
Settings > Model library > Train > New shows **DT-LoRA stable rank** (blank = plain LoRA) for SFT LoRA without sequence
packing; once a rank is typed a **Stable fraction** field (default 0.5) appears. `parseHyperparameters` builds
`dtLora: {stableRank, stableFraction}` only when the form is admitted (SFT, LoRA, no packing); otherwise the blank/hidden
field is ignored so a stale value can never reach the job. Tests: `packages/ui/test/trainDtLoraControl.row2003.test.tsx`;
real app: `tests/fixtures/dt-lora-control-real-app.row2003.mjs` (stand-in Python; asserts the job file Main writes).
