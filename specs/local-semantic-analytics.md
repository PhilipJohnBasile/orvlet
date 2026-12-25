# Local semantic model and refreshable analyses (row 1482, re-scoped)

## Goal

Business data analysis over data files the user already has on this Mac (SQLite databases, CSV and
Parquet files) with the qualities the original row asked of a warehouse: kept schema and metric
definitions, lineage, validated joins and filters, and refreshable dashboards that respect access.
Orvlet connects to no warehouse, BI service or account; the original row's "explicitly selected
warehouses" become explicitly selected local files.

## Surface and storage

- `orvlet analytics` (`apps/orvlet-cli/packages/cli/src/analytics-command.ts`, engine in
  `src/analytics/`).
- Store: `~/.orvlet/cli/analytics/workspace.json` (directory 0700, file 0600, atomic): sources,
  semantic-model versions, saved analyses and dashboards with their last refresh. Source files are
  never modified: SQLite files are opened read-only, and every query runs on an in-memory copy.
- Engine: Node's built-in `node:sqlite` (in-memory database), CSV by an RFC 4180 reader, Parquet by
  `hyparquet` (with `hyparquet-compressors`). At most 1,000,000 rows per table and 512 MiB per file.

## Sources and access

`source add <name> <file> [--table T]...` records the path, kind, SHA-256, size and, per table, the
columns with inferred types (`integer`, `real`, `text`, `date` for ISO dates) and the row count.
`source list` re-hashes each file: `ok`, `changed` or `missing`. `source revoke <name>` withdraws
access: no analysis, question or refresh reads that file until `source allow <name>`, and every
refusal names the source.

## Semantic model (versioned)

`model set <model.json>` validates and stores a new version (1, 2, ...); `model show [--version
n]`, `model history` (each version with its time and what changed). A model has:

- `tables`: `{ name, source, table?, primaryKey? }`;
- `dimensions`: `{ name, table, column, type? }`;
- `metrics`: `{ name, table, agg: sum|avg|min|max|count|count_distinct, column?, filter? }` or a
  ratio `{ name, ratio: [numerator, denominator] }`;
- `joins`: `{ from: "table.column", to: "table.column", relationship: many_to_one }`.

Validation, on `model set` and again before every run: every table, column and source exists and is
allowed; `sum` and `avg` need numeric columns; join keys have compatible types and the `to` key is
unique in the data (duplicate keys are counted and refused, because they would multiply rows); the
share of `from` keys without a match is reported as a warning.

## Analyses

An analysis is `{ name, metrics, dimensions, filters, sort?, limit? }` where a filter is `{
dimension, op: = != > >= < <= in between, value }`. Before it runs:

- every metric and dimension exists in the current model version;
- each filter value has the dimension's type (a `date` value must be `YYYY-MM-DD`, a number must be
  numeric, `in` needs a list, `between` two values);
- every dimension's table is reachable from each metric's table only along `many_to_one` joins, so
  no join can fan out and count a metric twice; otherwise the analysis is refused with the path.

It compiles to one SQL statement with quoted identifiers and bound parameters. `analysis save
<analysis.json>`, `analysis run <name> [--json]` and `analysis list`. A run prints the rows, the
SQL, the model version and the lineage: each source used with its path, SHA-256 and row count.

`ask "question" --model provider/model [--save name]` sends the model (names, types, descriptions;
no rows) and the question in one request through the ordinary provider adapter, requires an
analysis JSON, validates it exactly as above and runs it only when valid; invalid proposals are
shown with their errors and nothing runs.

## Dashboards

`dashboard save <name> --analysis a [--analysis b]...`, `dashboard render <name> --out file.html`
and `dashboard refresh <name> [--out file.html]`. Rendering runs each analysis and writes one
self-contained HTML file (no scripts, no network references): a table and a bar chart per
analysis, the model version and a lineage footer. A refresh re-hashes every source the dashboard
uses: a missing or revoked source refuses the refresh and names it; a changed source is re-read and
reported (`old → new` SHA-256) in the output and the file; the last refresh (time, source hashes,
result hash) is stored.

## Non-goals

Warehouse or BI-service connections, scheduled refresh, sharing or publishing, multi-user
permissions, writing to source files.

## Acceptance

- Built-CLI test (`apps/orvlet-cli/packages/cli/test/analytics-command.row1482.test.ts`): CSV,
  Parquet and SQLite sources; model versions and history; a non-unique join key refused; a fan-out
  dimension refused; type-checked filters; correct totals against hand-computed values; a saved
  dashboard rendered with lineage; refresh after a source change reporting both hashes and the new
  totals; refresh refused after revoke and after deletion; a scripted model's invalid proposal not
  run and a valid one run.
- Real local model (`scripts/verify-rescope-domain-real-model.mjs --row 1482`): a real GGUF turns a
  question into an analysis that validates and runs.
