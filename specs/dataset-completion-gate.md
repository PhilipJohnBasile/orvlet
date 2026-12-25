# Dataset completion-length gate (row 2736)

Source: owner's earlier project's discipline (MIT, owner-authored), ported as a library.

Before a prompt-masked fine-tune, each row must keep at least 10 completion tokens after masking; otherwise the dataset is refused and offenders are listed.

Implementation: `packages/shared/src/dataset-completion-gate.ts`. Test: `packages/shared/test/training-guards.row2734-2737.test.ts`. Local-only, no network, no telemetry.

## Wiring (training worker)
`packages/desktop/native/train-worker/orvlet_completion_gate.py` applies the same rule inside the worker's stock SFT `train` entry point when `maskPrompt` is on: after mlx-lm tokenizes the training set, each row's kept completion tokens (tokens kept under `maxSequenceLength` minus the prompt offset) are counted; any row under 10 refuses the dataset with `ValueError: N row(s) keep fewer than 10 completion tokens after prompt masking (first: row R keeps K); the dataset is refused. ...`, emitted as the worker's `error` event before any step. Preference, decision, pretrain and GRPO data are not checked.

Executed: `tests/test_completion_gate_row2736.py` (3 tests: zero completion tokens, the limit, context-limit cut); real run `tests/run_completion_gate_real_row2736.py` with Qwen3-0.6B-bf16: the dataset with one short completion was refused (row 5 keeps 7), the clean dataset trained. Receipt: `docs/parity-workstreams/receipts/n9-20261031/row2736`.
