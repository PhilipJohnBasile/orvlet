# Per-job loss curves for jobs trained together (row 2434)

Extends `specs/model-studio-multi-lora-row2812.md` and `specs/train-and-export.md`. Jobs on one base
model already train in one batch with separate adapters (row 2812); this row adds each job's own loss
curve to the saved batch record and the Train surface.

## Behaviour

- **Sampling.** The multi-LoRA worker has the per-job share of every step's loss (the jobs' rows are
  scored separately). While the batch trains it emits `multiProgress` with `job`, `iteration` and
  `trainLoss`, sampled at most about 200 points per job (stride = iterations ÷ 200, and always the
  final step), so a long run keeps a readable curve without flooding the control channel. A job that
  is cancelled stops adding points.
- **Storing.** Main appends each point to that job's curve in memory and writes the curve into the
  batch record's member (`lossCurve`, up to 500 points) on its existing throttled update, so the
  curve survives a window close and is visible while the batch runs. On completion the member keeps
  its curve next to `trainLoss`, `validLoss` and the adapter id.
- **Showing.** Train → Model Studio → Train together draws one SVG line per job from its own
  `lossCurve`, all on the same vertical and horizontal bounds so the jobs can be compared honestly.
  A job with fewer than two points gets no chart (nothing is drawn as if it were a curve).
- **No change to training.** Curves are observations of the existing per-job loss. Sampling adds no
  forward pass, no extra Adam state and no change to the adapters or the solo comparison.

## Verification

- `packages/desktop/native/train-worker/tests/test_multi_lora_row2812.py`
  `test_each_job_keeps_its_own_loss_curve`: two jobs in one batch emit at least 10 increasing
  per-job points each, every point carries a finite loss, and the jobs' final losses differ.
- `tests/studio-together-row2812.test.ts`: the record schema accepts per-member curves, refuses a
  non-positive iteration and a non-finite loss, and keeps the members' curves separate.
- Real training run (`docs/parity-workstreams/receipts/w77-20261030/2434/`): two real LoRA jobs on a
  local MLX model through the real trainer; the batch record carries two distinct loss curves and
  each adapter is saved.

## Not run

- Curves for jobs with different ranks or sequence lengths (refused by design, row 2812).
- A curve for the solo comparison runs (they report final held-out loss, not a chart).

## Sources

- Unsloth release `v0.1.912-beta` (released 2026-10-28):
  <https://github.com/unslothai/unsloth/releases/tag/v0.1.912-beta>.
