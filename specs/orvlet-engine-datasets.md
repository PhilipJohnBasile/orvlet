# Orvlet Engine: Decision datasets (row 2471)

Datasets are folders of JSONL, JSON (one array) or CSV files under `<state>/datasets/<name>/` with a `dataset.json` record (source, repository,
commit, per-file format, rows and bytes, skipped files). Names are 1 to 64 letters, digits, dots, dashes or underscores. Control methods:

- `datasetsList` -> every dataset's record.
- `datasetDownload {repository: owner/name, revision?, datasetName?}` reads `/api/datasets/<id>?blobs=true` at a fixed commit (the pin in
  `revision`, else the current commit) and downloads every JSONL, JSON and CSV file from `/datasets/<id>/resolve/<commit>/<path>`. Each file
  needs a size and a SHA-256 or Git blob id from the Hub and is verified exactly like a model file (the same check). Files the engine cannot read
  (Parquet, archives) are listed in `skipped`, never fetched. A file over 1 GiB, a dataset over 4 GiB, a path that escapes the folder, or a
  failed check fails the whole download and removes the partial folder. The HF mirror setting (row 2464) does not apply to datasets.
- `datasetImport {datasetPath, datasetName}` copies one absolute-path local file (at most 1 GiB) into a new dataset.
- `datasetSample {datasetName, sampleCount (1-1000), sampleSeed?}` returns that many distinct rows chosen with Floyd's algorithm over a
  SplitMix64 stream, in file order: the same dataset, count and seed always give the same rows. JSONL rows are the parsed objects, JSON rows the
  array elements, CSV rows objects keyed by the header (quoted fields, doubled quotes, line breaks inside quotes).
- `datasetDelete {datasetName}` removes a dataset.

Nothing is read until a call asks. No dataset text is logged. Not covered: Parquet, streaming reads of files larger than memory (rows are read whole
for a sample), and any user interface.
