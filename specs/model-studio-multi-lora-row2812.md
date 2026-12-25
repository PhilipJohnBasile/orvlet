# Train together (row 2812)

Model Studio (`specs/standalone-desktop.md` applies: local-first, no network beyond the user's own endpoints).

## Behaviour

Two to four LoRA jobs on one base model that share rank, scale, layers, batch size and sequence length train in one batch: the base weights are loaded once and each step runs one forward pass over all active jobs' rows; every job keeps its own data order, Adam state, learning rate, seed, LoRA initialisation and adapter. A job is cancelled by name without disturbing the others and its adapter is saved at that step. Each job also keeps its own **loss curve**: the worker samples that job's share of the step loss (about 200 points over a run), the batch record stores `lossCurve` per member, and Train → Model Studio draws one curve per job on shared axes so they can be compared. `compareSolo` re-runs each job alone through the same trainer and reports the weight and held-out-loss difference, so equality is shown rather than assumed. Adapters are written to the library on completion.

## Verification

`native/train-worker/tests/test_multi_lora_row2812.py` (batch == solo, per-job cancel); `tests/studio-together-row2812.test.ts`; real app run `app-part2/`.

## Not run

- Jobs with different ranks or sequence lengths (refused by design).
