# Live training gradient norm (parity row 1345)

## Behavior

The desktop Train tab shows a live gradient-norm series beside the existing train and validation
loss series for local SFT, DPO, and GRPO jobs. Values are observations from the gradients the worker
actually gives to the optimizer; the worker does not run a second backward pass for visualization.

For SFT and DPO, the reported value is the global L2 norm of the gradient after configured gradient
accumulation and distributed averaging, immediately before an optimizer update. Loss reports can be
less frequent than optimizer updates, so a progress event carries the latest finite norm measured
since the previous report and identifies its actual optimizer update with `gradientNormIteration`.
It omits the norm when the interval contains no update or the measured norm is non-finite. For GRPO,
one progress event covers its configured optimizer epochs, so the displayed value is the arithmetic
mean of the global L2 norms applied during those epochs; its point uses the progress iteration.

## Ownership and flow

- The existing Python training worker is the sole source of loss and gradient measurements. It
  emits the optional finite, nonnegative `gradientNorm` on the existing per-step progress event.
- The shared train-and-export event schema validates that number and its optional update iteration.
  Main's existing job reducer stores a bounded series of `{iteration, value}` points on the same job record as loss. Existing attempt
  checks continue to discard events from stale workers. A restart or resume keeps the prior series.
- The existing Train tab reads the job record and renders an explicitly labelled Gradient norm SVG
  chart next to the loss chart. It shows no line until there are at least two measured update points.
- No gradient tensors, prompts, examples, model data, or additional training output are persisted or
  sent to another process. The numeric series follows the existing local job-record retention and
  recovery behavior.

## Failure and gaps

If no optimizer update occurred since the previous progress report, the worker omits `gradientNorm`
for that report. It must not fabricate zero. SFT and DPO omit a non-finite norm; GRPO retains its existing failure behavior and
fails the job before applying a non-finite update. Invalid worker values are rejected by the event
schema and do not alter the job. Training, checkpoint, pause, stop, and resume behavior remain owned
by the existing worker and supervisor paths.

The chart is scoped to the local Train tab. Source-level tests establish schema, reducer, bounded
history, scaling, and rendered labels; they do not establish a real model run or packaged Electron
acceptance. Those remain separate runtime gates.
