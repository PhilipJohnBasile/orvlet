# Prepare local training data

Open **Settings → Model Library → New training job** and use the dataset preparation section.
The preparation workflow reads selected local files and presents their columns before mapping.
It accepts CSV, TSV, JSON, JSONL and Parquet. No Python process or network acquisition is required
for preparation.

1. Add source file paths and inspect their columns and bounded row previews.
2. Choose the format: text, messages, prompt/completion or supported preference pairs. Map the
   required columns explicitly; optional context and chat-tool columns use the same review.
3. Assign sources to train, validation and test, or choose deterministic grouped splitting.
   Normalized matching inputs stay together; different answers cannot conceal split leakage.
4. Review the source/row errors and split preview. Select any exclusions explicitly. Source or
   mapping changes invalidate that review and require another one.
5. Prepare the reviewed assembly, then start the training job with its prepared dataset ID.
   The supervisor verifies the snapshot and copies exact train/validation/test splits and the
   source/split hash manifest into the job. It does not reshuffle them. Train and validation must
   each fill a configured batch; the test split remains independent.

Prepared snapshots survive restart and their hashes are verified on readback. Review receipts
are process-local and bounded. Keep raw sources if you want to revise a prepared assembly later.
Supported fixture qualification includes actual Snappy, gzip and ZSTD Parquet and unrelated int64
metadata; it is not a guarantee for every external Parquet schema or encoding. Decoded bytes and
rows are bounded, and external Parquet column files are refused.

See [the preparation contract](../specs/dataset-preparation.md) for ownership, limits, failure
semantics, and the executed verification scope.
Preparation tests used the real decoder and persistence; training handoff used a fake worker.
