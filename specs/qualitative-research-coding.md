# Qualitative research coding and dataset reconciliation

Status: feature contract for parity row 1522 (`specs/openai-announcement-parity-2025-2026.md`,
"Row1522"). It reuses the evaluation CLI's identity, hashing and label conventions
(`specs/trace-evaluation-experiments.md`) and does not change them.

## Goal

A researcher applies a saved natural-language **rubric** to a fixed corpus of text and image items
with one configured model (local or cloud), keeps per-item source evidence and structured scores,
compares the result with **held-out human labels**, and reviews proposed **deduplication** and
**joins** between datasets without any original file being changed. Everything stays on this Mac;
nothing is uploaded and no telemetry is added. A generated table is never evidence of accuracy: the
comparison with human labels is.

## Ownership

- The CLI process (`apps/orvlet-cli/packages/cli/src/research/`: the dispatcher, the coding run
  with its inputs, request and report modules, and the reconcile run) owns argument parsing, file
  reading and hashing, the journal, the report files and the exit code. The agent runtime it opens
  in-process (`openHeadlessApp`, a read-only session with a broker that denies every prompt) owns
  the model request through the ordinary provider adapter (`generateWorkspaceText`), so provider
  authorization, the offline guard, media policy, usage accounting and pricing are the existing
  ones.
- Pure rules live in `@orvlet/shared/research-coding` (project and label schemas, prompt and
  structured-output schema, output parsing), `@orvlet/shared/research-coding-agreement` (human-label
  comparison) and `@orvlet/shared/research-reconcile` (duplicates and joins). They have no I/O.
- Delimited text decoding lives in `@orvlet/shared/research-reconcile-decode` (re-exported with
  the schema from `@orvlet/shared/research-reconcile`) next to the analysis that needs its per-row
  errors (quoted fields, embedded newlines, CRLF, BOM; malformed quoting and duplicate headers
  refuse the file). It is not shared with dataset preparation, which has its own throw-based
  decoder and different row semantics.
- No scheduler, Python dependency or new runtime process is introduced. One run is one CLI process.

## Project file (`orvlet research code <project.json>`)

Validated by `researchCodingProjectSchema`:

| Field | Meaning |
| --- | --- |
| `name` | 1–80 characters (letters, digits, space, `.`, `_`, `-`). |
| `corpus.license` | `{ name, source?, note? }`: the licence of the corpus. A project without it is refused; the licence is recorded in the report, never checked against a registry. |
| `corpus.items` | 1–500 items `{ id, text? , image?, observation?, note? }` with unique ids. An item has `text` or `image` (a PNG/JPEG/GIF/WebP path relative to the project file), not both. `observation` is a labelled local description of an image (what a person or a local vision tool observed). |
| `rubric.instructions` | The coder's natural-language instructions, 1–8,000 characters. |
| `rubric.codes` | 1–30 codes `{ id, label, description, values }` with unique ids; `values` are 2–12 unique strings the model must choose from. |
| `model` | `{ id: "<provider>/<model>", weightsFile?, weightsSha256? }`. `weightsFile` is tied to the serving process exactly as in experiments ("Model weights" in `specs/trace-evaluation-experiments.md`): a loopback provider is asked once and the run is refused when it serves another file. |
| `labels` | Optional path (relative to the project file) of held-out human labels, JSON lines `{ item, code, value, rater, note? }`. Labels are never sent to the model. |
| `images` | `"vision"` (default): image items are sent as image input and the model must declare image support (`inputFormat.supportsImage`), otherwise every image item fails with `unsupported-modality` and nothing is sent for it. `"observations"`: the image is never sent; the item's `observation` text is coded instead and the report marks the item `codedFrom: "observation"`. An image item without `observation` fails with `missing-observation` in that mode. |
| `temperature` | 0–2, default 0 (greedy where the provider honours it). Sampling is still not guaranteed deterministic; agreement across runs is measured, never assumed. Replies are bounded to 1,024 output tokens (`RESEARCH_CODING_MAX_OUTPUT_TOKENS`): coded values are short JSON, never open-ended text. |

## One request per item

The system message is the rubric (instructions, then every code with its label, description and
allowed values) plus the fixed output contract; the user message is the item (`text`, or the image
block, or the labelled observation). The provider is asked for a JSON reply with the schema
`{ codes: { <codeId>: { value, confidence, evidence } } }` where `value` is one of the code's
values or `"abstain"`, `confidence` is 0–1 and `evidence` is a short quote or description from the
item that supports the value. Models that do not support structured output receive the same
contract in text and the reply is parsed from the first JSON object. Nothing else is sent: no
labels, no other items, no tools.

Per item the report records: the item id, `sourceSha256` (the text, or the image bytes), the
modality that was actually sent (`text`, `image`, `observation`), the request key, the model's
reply hash, the parsed codes with confidence and evidence, `uncertain` (any confidence below 0.5 or
any `abstain`), token usage and, when the model has a price, the cost, the duration, and the
status: `coded`, or `failed` with one reason: `parse` (no JSON object, or it does not satisfy the
schema), `invalid-value` (a value outside the code's values), `unsupported-modality`,
`missing-observation`, `provider` (the provider's error message), `offline` (the offline guard
refused the connection), `timeout` (the per-item limit, 300 s) or `cancelled`.

## Identity, journal and resume (no duplicated paid work)

The report's `identity` holds the project file SHA-256 (canonical JSON), `corpusSha256` (canonical
list of item ids and `sourceSha256`), `rubricSha256`, `labelsSha256` (when labels are given), the
licence, the model id, the declared and measured weights hashes and served file, `images`,
`temperature`, the output-contract SHA-256 and the CLI version. `codingIdentitySha256` is the hash
of the fields that change what the model is asked (corpus, rubric, model, served weights, images,
temperature, contract); every item's `requestKey` is the SHA-256 of
`codingIdentitySha256 + sourceSha256 + item id`.

The CLI appends one line per finished model request to `<report>.journal.jsonl` **before** it moves
to the next item: `{ requestKey, itemId, codingIdentitySha256, entry, recordedAt }`, for coded
items and for `parse` / `invalid-value` failures (the inference was paid; the reply is kept). It
never journals `provider`, `offline`, `timeout` or `cancelled` outcomes, nor the two refusals that
send nothing.

On start the CLI reads that journal. Entries whose `codingIdentitySha256` equals the current one
are reused as they are and **no request is sent for them**; the report lists them with
`source: "journal"` and the summary counts `resumed`. Entries of another identity are ignored and
counted in `journalIgnored`. So a run that is cancelled, killed or stopped by the network can be
started again with the same `--out` and only the remaining items are sent; and a second run after a
restart with the same `--out` reproduces the report from the journal with zero requests. A journal
line that is not valid JSON, or that fails the schema, is skipped and counted. `--retry-failed`
sends journaled failures again (that is the only way a paid failure is repeated).

## Stop, offline and timeouts

- SIGINT or SIGTERM aborts the in-flight request, marks the remaining items `cancelled`, writes the
  report with `cancelled: true` and exits 1. The journal already holds every finished item; the
  aborted request is not journaled (no reply was received) and is sent again on resume, so a cloud
  provider that bills an aborted request may bill that one item twice. Finished items are never
  sent again.
- An `EOFFLINE` refusal (`specs/offline-mode.md`: the CLI process follows the desktop settings
  file's `offlineMode`) fails that item with `offline`, **stops the run** (the remaining items are
  `cancelled` with `stoppedBy: "offline"`), and is never retried. A provider on this Mac keeps
  working while Work offline is on.
- A provider error fails only that item (`provider`) and the run continues; nothing is retried by
  the research command (the adapter's own bounded retry policy is unchanged).
- Each request has a 300 s limit (`timeout`).

## Human labels and agreement

With `labels`, every label whose `item` and `code` exist is compared with the coded value:

- Per code: `labelled`, `compared` (labels on items that were coded with a non-abstain value),
  `agreed`, `agreement` (= agreed / compared), Cohen's kappa over the compared pairs (`null` when it
  is undefined), a confusion table `{ "<label>": { "<coded>": n } }`, and `uncompared` (labels on
  failed or abstained items, with the reason).
- Calibration: agreement among compared codings with confidence ≥ 0.7 versus below, so a
  confidence number can be checked against the labels instead of trusted.
- Labels with an unknown item or code are listed under `labels.unknown` and ignored.
- Disagreements between raters on the same item and code are kept (every label is compared);
  `raters` lists the distinct raters.

Model self-confidence and agreement across runs are not ground truth; the labels are.

## Report and rerun

`--out <report.json>` (default `<name>-coding.json` in the current folder). The report
(`format: "orvlet.research-coding"`) has `identity`, `summary` (`items`, `coded`, `failed` by
reason, `uncertain`, tokens and priced cost), `items`, `labels` (above), `cancelled`,
`stoppedBy`, `run` (the process record: `requestsSent`, `resumed`, `journalIgnored`, the
structured-output mode and the model), `createdAt` and `reportSha256` (the hash of the report
without `run`, `createdAt` and `reportSha256`, so a reproduction from the journal has the same
hash as the run that sent the requests). With `--json` the CLI writes one validated
JSON object per stdout line (`protocol: 1`: `coding-started`, `item`, `coding-finished`,
`error`) and no text summary.

`--rerun <earlier report>` recomputes the identity and refuses (exit 2) listing every differing
field when it does not equal the earlier `identity` (apart from `createdAt`). After the run the
`rerun` section lists, per item, whether every coded value equals the earlier one, and counts
`matched` / `total`. A rerun with the same `--out` reproduces the earlier run from the journal
without any request; a rerun with another `--out` measures the model's agreement with itself.

Exit code: 0 when every item is coded, 1 when any item failed or the run was cancelled or stopped,
2 for a usage, schema, licence, weights or identity refusal (nothing is sent).

## Reconciliation (`orvlet research reconcile <reconcile.json>`)

Validated by `researchReconcileSchema`:

| Field | Meaning |
| --- | --- |
| `name` | As above. |
| `datasets` | 1–8 `{ id, file }`: CSV, TSV, JSON (array of objects) or JSON lines, relative to the reconcile file, at most 16 MiB and 50,000 rows each; decoded by the research decoder above (quoted fields, embedded newlines, CRLF, BOM; malformed quoting and duplicate headers are refused). |
| `dedupe` | 0–8 `{ dataset, keys, normalize?, near? }`. `keys` are columns; `normalize` is any of `trim`, `lowercase`, `collapseWhitespace`, `digitsOnly`, `stripPunctuation`; `near` is `{ column, minSimilarity }` (0.5–1) for a trigram similarity on one column. |
| `joins` | 0–8 `{ id, left: { dataset, column }, right: { dataset, column }, normalize? }`. |

The review file (`format: "orvlet.research-reconcile"`, `--out`, default `<name>-reconcile.json`)
holds, per dataset, the file hash, row count, columns and decode errors; per dedupe rule the
proposed groups `{ kind: "exact" | "normalized" | "near", key, rows, evidence, review }` where
`exact` groups share the raw key (review not required), `normalized` groups share the key only
after normalization and `near` groups only reach the similarity threshold (both `review: true`,
with the differing raw values as evidence); and per join `matched` (`exact` or `normalized`
pairs), `ambiguous` (a left row matching several right rows, or the reverse), `unmatchedLeft`,
`unmatchedRight` and `columns`: `{ leftOnly, rightOnly, shared, mapped: { left, right, sameName, leftType, rightType, typeMismatch } }` where
the type is `number`, `text`, `empty` or `mixed` from the actual values. Everything is a proposal:
no row is deleted or merged, and the CLI hashes each input before and after and records
`originalsUnchanged`. The review file's `reviewSha256` depends only on the inputs, so a rerun after
a restart reproduces it byte for byte apart from `createdAt`. Exit 0 when every dataset decoded,
1 when a dataset had decode errors (the review is still written), 2 for a refusal.

## Verification

- `packages/shared/test/research-coding.row1522.test.ts`: schemas and refusals (missing licence,
  duplicate ids, text and image together, values), prompt and contract, parsing (fenced JSON,
  abstain, invalid value), agreement and kappa (including the undefined case), calibration,
  unknown labels; duplicates (exact, normalized, near), joins (ambiguous, unmatched, column report,
  type mismatch) and the shared delimited decoder.
- `apps/orvlet-cli/packages/cli/test/research-command.row1522.test.ts`: the built CLI against a
  scripted loopback model in an isolated home: a full run with labels, cancel with SIGINT during
  the second item and resume from the journal (the scripted model counts its requests: none is
  repeated), a reproduction from the journal with zero requests, a rerun identity refusal, an
  offline stop (`ORVLET_OFFLINE_MODE=1` with a non-loopback provider: no connection, the run stops),
  the structured-output and vision refusals, `--json` lines, and reconcile on CSV/JSON lines with
  unchanged originals. The offline case uses the desktop settings switch and a keyless
  local-network provider address on an ordinary port (undici refuses port 9 and the like as a
  "bad port" before the guard sees the connection) and checks the audit file.
- `scripts/verify-research-coding-real-model.mjs` (fixture in
  `scripts/research-coding-real-model-fixture.mjs`): the real path. A small local vision model
  (`llama-server` with a GGUF and its projector on a free loopback port, behind a loopback proxy
  that counts every chat request independently of the CLI) codes a fixed CC0 synthetic text and
  image corpus with held-out labels in a disposable HOME; the run is interrupted with SIGINT and
  resumed; the report is reproduced after a new process with zero requests; `--rerun` measures
  self-agreement; the observations mode sends no image bytes; wrong declared hash, served-file
  mismatch and changed rubric are refused without a request; Work offline keeps the loopback
  provider working and stops a non-loopback one before connecting; the reconcile review is
  produced twice with unchanged originals. Receipts live under
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1522/`.
