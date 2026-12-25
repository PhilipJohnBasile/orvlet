# Train local models on the blueprint (row 2969)

`scripts/blueprint-training/build-dataset.mjs <blueprint folder> <output folder>` turns an earlier project by the same author
(MIT, owner-authored, `NOTICE.md`) `brain/` documents into a chat dataset: one example per `##` section ("What does the agent
blueprint say about "<section>" in "<document>"?" answered with the section text, at most 700 characters). Every fifth
section is written to `test.jsonl` and left out of `train.jsonl` (18 documents: 132 training, 32 held-out sections).

Training goes through Orvlet as any fine-tune does: Settings → Model library → Train (`specs/train-training-modes-row1555.md`),
with the user's own Python and mlx-lm, on a local model; nothing leaves the Mac.

`scripts/blueprint-training/test-loss.py <model> <jsonl> [adapter]` scores a model, with or without a saved LoRA adapter, by
mean token loss on a chat file, independently of the app. Acceptance (`tests/fixtures/blueprint-training-real-app.row2969.mjs`):
the app trains the adapter from the form; the strict job file, the worker's own `adapter_config.json` and the saved tensors
agree (the row 1555 inspector); and the adapter must lower the loss on the held-out sections.

Measured (Qwen3-0.6B 4-bit, QLoRA, 60 iterations, batch 4): held-out loss 5.170 without the adapter, 4.534 with it (5,700
tokens). This shows the adapter absorbed blueprint wording; it does not measure whether answers are better.
