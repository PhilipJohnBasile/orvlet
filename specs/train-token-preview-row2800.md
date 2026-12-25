# Training token preview and truncation report (row 2800)

Status: implemented. Owner of record: Train page, Main training service, `train-worker`.

## Behavior

Before a fine-tune starts, the Train page can show, for the selected model, dataset and hyperparameters:

- which tokens the loss covers: all tokens, or the final assistant answer only ("Learn only the answers");
- which samples the context limit (`maxSequenceLength`) cuts, how many tokens are dropped, and which samples would be left with no
  trained token (training refuses those);
- the number of packed sequences when "Pack sequences" is on;
- a highlighted token view of up to three samples (flagged ones first), first 256 tokens each.

Nothing trains and no weights load. The result is a preview of the same arithmetic training uses, not a prediction of loss.

## Exactness

`orvlet_token_preview.py` calls mlx-lm's own `create_dataset` and `CacheDataset` with the model's own tokenizer (`mlx_lm.tokenizer_utils.load`
on the model folder, `trust_remote_code` off), so chat templates, tools, completion wrapping and the text end token are the training ones.
Trained span: mlx-lm scores target step `s` (the token at index `s`) when `offset <= s <= length`, over steps `1..length-1`, so the trained
span of a kept length `k` is `[max(1, offset), k)`. Truncation keeps the first `maxSequenceLength` tokens and keeps the offset, as
`iterate_batches` does. Packed sequences come from `orvlet_sequence_packing.pack_examples` over the samples that keep a trained token, with
`minimum_packs = min(batchSize, samples)`.

"Assistant answer only" is mlx-lm's `mask_prompt`: everything before the last message is masked, so earlier assistant turns in a multi-turn
chat are masked too. The panel says "assistant answer only" for that reason.

## Scope and limits

- SFT chat, completion and text data. Preference data (DPO), GRPO and decision data tokenize differently and are refused with a message.
- The Train panel is shown for SFT only.
- Samples listed are capped at 500 (flagged first; `rowsOmitted` counts the rest). Aggregates cover every sample.
- The dataset is the single source file or the prepared dataset's training split.

## Protocol

`{ op: "previewTokens", model, datasetPath | preparedDatasetId (exactly one), maxSequenceLength, maskPrompt, sequencePacking, batchSize }` returns
`{ ok: true, tokenPreview }`. Schemas: `packages/shared/src/train-and-export/tokenPreviewRow2800.ts`. Main (`tokenPreview.ts`) writes the rows to
a private temp file under `training/token-preview`, runs the helper through the supervised training process (offline environment), validates the
result with `tokenPreviewSchema`, and removes the temp files. One preview runs at a time. It needs no busy check because it never touches job state.

## Panel

`TrainTokenPreviewRow2800.tsx` (request, staleness) and `TrainTokenPreviewReportRow2800.tsx` (display) in
`packages/ui/src/settings/model-library/`. Any change to model, dataset or settings discards the shown report. Errors from Main are shown verbatim.

## Tests

- `packages/desktop/native/train-worker/tests/test_token_preview_row2800.py`: real Qwen3-0.6B tokenizer (tokenizer files only).
- `tests/token-preview.row2800.test.ts`: schemas and the exactly-one-dataset rule.
- `packages/ui/test/tokenPreviewRow2800.test.tsx`: request shape, report text, staleness, refusal.

## Real-app proof
`tests/fixtures/train-ui-rows-2800-2802-real-app.mjs` (ROW=2800) runs the panel in the built app on a 24-row chat dataset with the Qwen3-0.6B tokenizer, 64-token limit, answers-only loss and packing, and compares the panel's truncated-sample and dropped-token counts with an independent tokenizer count. Receipt `docs/parity-workstreams/receipts/n5-20261031/2800/`.
