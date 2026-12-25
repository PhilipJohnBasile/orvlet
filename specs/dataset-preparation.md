# Dataset preparation and split assembly

Rows 1419 and 1420. Independently implemented Orvlet code; no code from earlier studio projects is reused.

## Ownership and admission

Main's training supervisor owns local source reads, review receipts and prepared datasets. Shared
pure functions own column mapping, row validation and split assignment. The Train preparation UI
uses the existing validated `trainAndExport` channel through `IPlatformService`; it never reads files.
No model, Python, network request or training process is needed to inspect or prepare data.

`inspectDatasetSource` returns column names and bounded previews. `reviewDatasetAssembly` accepts
an explicit mapping for each source, split policy and exact source/row exclusions. A review receipt
binds all source SHA-256 values, mappings, split policy and exclusions. `prepareDatasetAssembly`
requires that receipt, rereads and hashes every source, and refuses changed sources. Only an error-free
review can prepare. Main admits one decode/review/prepare operation at a time; repeating a completed
receipt returns its same verified snapshot rather than creating duplicate files. Changing mapping, split policy, files or exclusions requires another review.

## Formats and mapping

Read regular CSV, TSV, JSON (an array of objects), JSONL (one object per line) and binary Parquet
files. Limits: 16 sources, 256 MiB aggregate source bytes, 100,000 aggregate rows, 256 MiB decoded
JSON, 1 MiB per row and 256 columns. CSV/TSV support quoted delimiters, escaped quotes, embedded
newlines, CRLF and a UTF-8 BOM; duplicate/empty headers and malformed quoting are rejected.
Parquet uses pinned MIT-licensed hyparquet and hyparquet-compressors, with metadata row and
uncompressed-size admission before decoding, a cumulative page-output bound and an eight-million-value
limit. External Parquet column files are refused. Unmapped numeric/binary metadata columns remain
typed; preview rendering of int64 values does not coerce mapped training fields. Unsupported encodings/codecs fail explicitly.

Mappings are explicit top-level column names to text, messages (plus optional tools), prompt and
completion, or prompt/chosen/rejected. Optional context becomes a system message for chat or a
`context + two newlines + prompt` prefix for completion/preference data. CSV string values for
messages/tools must be valid JSON. Values are never executed or silently coerced to strings.
Existing training validation remains authoritative, including DPO chosen/rejected inequality.
All files in an assembly target the same training format. Preview output is bounded and plain text.

## Split rules and reviewed exclusions

Every row retains its source index and original one-based row number. Automatic splitting groups
rows by normalized input (Unicode NFKC, lowercase, trimmed and collapsed whitespace), then assigns
whole groups deterministically using the seed. Completion/preference input is the mapped prompt;
chat input is the ordered non-assistant role/content sequence; text input is its full text.
Different answers to the same normalized input therefore cannot cross train/validation/test.

Assigned splitting honors each source's declared train/valid/test ownership. Cross-split input
collisions are blocking issues. An explicit option can create missing holdouts from the training
pool, moving whole input groups. Automatic/missing holdouts reserve at least one independent group
for each holdout and leave training data; fewer than three groups cannot satisfy all three splits.
Validation/test percentages are each 1–40 with a combined maximum of 80. The independent test split
is saved but never supplied as validation or sampled during training.

Invalid rows and leakage conflicts are listed with source/row identity. A user may explicitly
exclude listed rows, then review again. Exclusions are recorded in the manifest and apply only to
the reviewed source hash; there is no implicit dropping, deduplication, or "ignore all errors" mode.
At most 1,000 row issues are returned; larger error sets require source repair before preparation.

## Persistence and training handoff

Prepared files live under `{dataRoot}/training/prepared/<id>/`: `train.jsonl`, `valid.jsonl`,
`test.jsonl` and `manifest.json`. A private staging directory is renamed into place only after all
exclusive 0600 writes finish. The manifest records source paths/hashes, source-to-split ownership,
mapping, seed/ratios, exclusions, counts, each split SHA-256, and a hash of the manifest body.
No source is overwritten, moved or deleted; existing jobs and their legacy JSONL path remain valid.

`startTraining` can instead name a prepared dataset id. Main revalidates the stored manifest and
every split hash, copies the exact split snapshot into the new job, and saves the manifest with it.
It does not reshuffle or combine holdouts. SFT accepts chat, text and completion data; DPO accepts
preference data; GRPO accepts completion data, whose completion is the exact-answer reward target.
Prepared training and validation splits must each fill at least one batch so the worker cannot silently
skip validation.
The durable preparation id remains usable after restart. A corrupted/missing/tampered prepared
artifact refuses before worker launch. Source changes after successful preparation do not alter
that immutable snapshot. Saved prepared data is retained; this feature adds no deletion or migration.

## Acceptance

Focused tests cover all five formats (including actual binary compressed Parquet), malformed input,
limits, each mapping including preferences, deterministic splits, answer-independent leakage,
explicit and generated holdouts, reviewed exclusions and stale receipts, manifest tampering and
restart readback, and the actual supervisor handoff using a fake training process. UI tests cover
selection/mapping/review invalidation/exclusions/handoff. Native/model execution and packaged UI
acceptance remain distinct gates.

## Duplicates and contamination (row 2799)

The plan may carry `duplicateCheck` (`{}` for exact duplicates, `{ near: 0.5–1 }` to also flag near-duplicates) and up to eight
`contaminationSources` (benchmark or held-out files, each with a mapping). Both are off by default; there is still no implicit
dropping. Exact duplicates compare the normalized full text of a mapped row (Unicode NFKC, lowercase, collapsed whitespace); near-duplicates
use word 5-gram Jaccard similarity at or above `near`, found with MinHash bands and then verified exactly. The first row of a group is kept
and later rows are listed as issues ("Exact duplicate of row 0:4", "Near-duplicate of row 0:4 (92% similar)"). A row is listed as contaminated when
at least half of its word 8-grams appear in the reference files ("Overlaps the benchmark or held-out files … for example \"…\"").
Every finding is an issue the user may exclude on the next review, like any other issue; a review stays not-ok until each is excluded
or the option is removed. Reference file hashes are returned as `checkSources`, bound into the review, and `prepare` refuses when one changed.
Source files and reference files are only read. Pure code: `train-and-export/datasetDuplicates.ts`. Tests: `tests/dataset-duplicates.row2799.test.ts`
(detectors, the whole review → exclude → prepare flow through `DatasetPreparationService`, stale reference file refusal, no flags without the options).
In the Train preparation panel: **Duplicate check** and **Add benchmark or held-out file…**.
