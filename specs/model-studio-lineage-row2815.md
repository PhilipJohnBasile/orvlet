# Lineage graph and replay (row 2815)

Model Studio → Lineage of <adapter> lists the nodes and edges from base model and dataset (SHA-256) through the run (recipe SHA-256) to the adapter (weights SHA-256), then derived builds (fuse, GGUF, quantize, palettize, prune) and registry evaluations. `buildLineageGraph` (shared, pure) derives it from jobs, adapter records and lifecycle evaluations. A fine-tune saves `jobs/<id>/recipe.json` (model, dataset SHA-256, the dataset file copy or prepared-dataset id, name, hyperparameters including seed) when it starts. **Replay** starts that recipe again as `<name>-replay` (refused when the recipe or data copy is missing, or while another job runs); when it ends `judgeReplay` records `byte-identical` (same adapter SHA-256), `measured-equal` (held-out loss within 2%) or `differs`, shown under the graph and kept in `studio/replays.json`. `LineageService` arms its replay-judging tick interval only while at least one replay is pending (checking persisted pending replays once at startup without arming an interval if none remain), re-arms on `replay()`, and clears the timer once all pending replays settle or on `dispose()`.

Not covered: outputs of quantize/export steps are not hashed (large), and only fine-tune runs are replayable.

## Verification
`tests/studio-lineage-row2815.test.ts`; real run receipt `docs/parity-workstreams/receipts/n12-20261031/row2815/`.

## Not run

- Replay of jobs whose dataset file has since been deleted (reports the missing data instead).
