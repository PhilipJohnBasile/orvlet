# Continued pretraining on raw text with replay mixing (row 2801)

A training job can learn from raw text (books, code, documents) instead of instruction pairs. Hyperparameters carry an
optional `pretrain` object (`packages/shared/src/train-and-export/continuedPretrainingRow2801.ts`); a job without it trains exactly as before.

| Field | Meaning |
| --- | --- |
| `replayShare` | 0 to 0.5 (default 0.2). Fraction of the training sequences that are replayed general text. |
| `replayFile` | UTF-8 text file or JSONL of `{"text": ...}` rows. Required when `replayShare` > 0. |
| `heldOutShare` | 0.05 to 0.5 (default 0.1). Fraction of packed sequences kept out of training, for each set separately. |

Admitted for SFT with LoRA or DoRA, no `sequencePacking` (this mode packs itself), no DT-LoRA. Other combinations are refused by the schema and the worker.

## Data
The job's data directory holds the raw domain files (`.txt .md .py .js .ts .tsx .json .jsonl .rs .go .c .h .cpp .java .swift .html .css .csv`, UTF-8,
recursive, sorted by path; a `.jsonl` file contributes each row's `text`). Invalid UTF-8 or an empty corpus is refused before the model loads.

## Packing
Each document is tokenized and followed by the end-of-sequence token, all documents are concatenated in order, and the stream is cut into
blocks of exactly `maxSequenceLength` tokens. A tail shorter than a block is dropped, except when it is the only data (at least two tokens).
Blocks are disjoint. Documents are not padded, so a block may span document boundaries (standard packed pretraining; no cross-document attention mask).
Held-out blocks are chosen by a seeded shuffle of block indices: `max(1, round(heldOutShare * n))` when `n >= 2`, never all blocks. Held-out blocks are never trained on.
The same packing and split are applied to the replay file.

## Replay mixing
With `D` domain training blocks and share `r`, the training set gets `R = round(D * r / (1 - r))` replay blocks, drawn from the replay training
blocks by a seeded sample (without replacement; cycling through reshuffled copies when `R` exceeds the pool, reported as `actualReplayShare`),
then the whole set is shuffled. `r = 0` adds none. Replay held-out blocks are disjoint from replay training blocks.

## Reporting
Before the first update and after the last, the worker computes mean next-token loss over each held-out set (full coverage, batch size capped at the set size) and
emits it on the `completed` event as `pretrain` (`domainLossBefore/After`, `replayLossBefore/After`, `domainLossChange`, `replayLossChange` = after - before, block counts, requested and actual replay share).
The job record keeps it as `pretrain`; the summary line states both changes. A positive replay change is general-text forgetting.
A paused or stopped job reports nothing (no final evaluation is run).

## Not covered
No cross-document attention masking.

## UI and Main
Train -> New fine-tune has a "Raw text" data kind (`TrainRawTextRow2801.tsx`): choose a text folder, replay share, held-out share and replay file (required when the share is above 0). It sets SFT, LoRA, no packing. Main (`rawTextTrainingRow2801.ts`, wired in `readPreparedOrLegacyTrainingInput`) copies the folder's text files (regular files, no symlinks, at most 20,000 files and 1 GB) into the job's `data` directory and the replay file into the job's `replay` directory, and the job record keeps the copied replay path so resume does not depend on the original. The finished job card shows the held-out summary line.
Real-app run: `tests/fixtures/train-ui-rows-2800-2802-real-app.mjs` (ROW=2801), receipt `docs/parity-workstreams/receipts/n5-20261031/2801/`. Caveat: on that tiny corpus both held-out losses fall (the replay text shares vocabulary with the domain text), so the run proves the pipeline and report, not that replay prevents forgetting. Evaluation uses the same tokenization as training.

## Verification
`native/train-worker/tests/test_pretrain_row2801.py` (packing, split, replay math), `packages/shared/test/continued-pretraining.row2801.test.ts` (schema),
and a real run (`tests/run_pretrain_real_row2801.py`, receipt `docs/parity-workstreams/receipts/n5-20261031/2801/`).
