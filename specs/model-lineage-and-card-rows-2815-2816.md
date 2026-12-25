# Model lineage, model card and licence check (rows 2815 and 2816)

Status: backend, protocol, Model Library lineage dialog UI and unit tests built; no real engine or Python run yet (see "Not run").

Parent: [Train and export](train-and-export.md). Owner modules: `packages/shared/src/train-and-export/modelLineageRows2815-2816.ts`
(pure) and `packages/desktop/src/main/training/trainingLineageRows2815-2816.ts` (Main, async IO only).

## Goal

A model that Orvlet derives (fuse, quantize, convert, prune, palettize, GGUF export) carries
1. a **lineage record** `.orvlet-lineage.json`: a graph of its data, training job, merge (fuse), quantization,
   conversion, pruning, export and evaluation steps, each with the SHA-256 of what it produced and the recipe that
   produced it (row 2815);
2. a generated **card** `.orvlet-model-card.md`: parents with their licences, data sources with hashes, recipes in
   order, measured scores, and the licence check result (row 2816);
3. a **licence check** before any job starts: creating or exporting a derived model is blocked or warned when a
   parent's licence forbids the use (row 2816).

Nothing is uploaded, no network is used, and no weights are bundled. Both files are metadata: they are excluded from
the model tree hash (`trainingEvidenceFiles.ts`, like `.orvlet-model.json`), so recording them never changes a hash.

## Licence check

`assessDerivationLicense(parents, use, acknowledged)`; `use` is `create` (a derived model enters the Library: fuse,
quantize, GGUF to MLX, pruning, palettization) or `export` (a GGUF file is written). Findings per parent:

| Parent licence | create | export |
| --- | --- | --- |
| permissive | allow | allow |
| copyleft | allow | warn (share-alike and attribution) |
| non-commercial | warn | warn |
| unknown or no record (including a pinned Hugging Face source) | warn | warn |
| restrictive | block, unless the user acknowledged this finding | same |
| id says no derivatives (`cc-by-nd-*`, "no-deriv") | block, never overridable | block, never overridable |

The strictest parent decides. A block returns `{ok: false, error, licenseCheck}` before a job exists or a folder is
created; the finding's `acknowledgeKey` (`<parent id>|<licence id>`) goes into the request's `acknowledgeLicenses`
to continue past an overridable block. A warning starts the job, returns `licenseCheck` in the result, and is written
into the card. Acknowledgements are recorded in the card ("acknowledged by the user"). Orvlet does not decide whether a
licence truly permits a use; it applies the category the Library already records and says so.

## Lineage record

Zod `modelLineageSchema` (`orvlet.model-lineage` v1). Nodes are in topological order (a parent is an earlier node);
a node has `id` (content-derived), `kind` (`base data train merge quantize convert prune export evaluate`), `label`,
`recipe` (the request op and parameters, scalars only), `parents`, `sha256` (or a `hashReason`), `createdAt` and
`scores`. A derived model inherits its parent's nodes when the parent has a lineage; otherwise the parent becomes a
`base` node hashed from its folder. A fuse adds `data` (dataset SHA-256), `train` (adapter hash, hyperparameters,
final losses), `merge` (the fuse) and, when the held-out report exists, an `evaluate` node whose scores are the three
measurements of the report. Writing is best effort: a failure is logged and never fails a finished export.
`merge` nodes exist for the fuse; no feature merges two models, so multi-parent merges appear only through pruning
with an adopted recovered model (two parents).

Requests: `modelLineage {model}` returns the record, a graph (depth and edges), the card and a replay plan per node;
`verifyLineageReplay {model, nodeId, replayModel}` and `replayLineageStep {model, nodeId, name, recipePath?, datasetPath?}`.

## Replay

`lineageReplayPlan` rebuilds the original request from a node's recipe for `quantizeMlx`, `convertGgufToMlx`,
`quantizeMlxRecipe` (needs the recipe file again), `fuse`, `exportGguf` and `startTraining` (needs the data file again,
expectation measured-equal). Files supplied again are checked against the recorded SHA-256 before anything runs.
`replayLineageStep` runs the rebuilt request through the same handler (so the licence check applies again) into a new
model name. `verifyLineageReplay` hashes the replayed output now and compares: **byte-identical** (same tree hash),
**measured-equal** (hashes differ but every shared held-out score agrees within 0.1%), **different**, or
**unverifiable**; it also reports whether the original still matches its recorded hash. Steps without a replayable
recipe (base, data, evaluate, prune, palettize) say why.

## Executed

See the receipts for the exact commands and numbers:
`docs/parity-workstreams/receipts/p6-arch-20261030/row2816/README.md` and `.../row2815/README.md`.

## Model Library UI

Settings → Model library (`LibraryTab.tsx`) offers **Lineage & card…** in each installed model's action menu, opening `ModelLineageDialog.tsx`. The dialog loads `trainAndExport({ op: "modelLineage", model })` on demand, renders the topological derivation nodes (with SHA-256 digests, recipes, and measured scores), displays the generated model card, and offers explicit **Replay step** (`replayLineageStep`) and **Verify replay** (`verifyLineageReplay`) actions.

## Not run

- No live Electron app run against a real Orvlet Engine quantization or real `mlx-lm` fuse: the engine and Python are fakes with deterministic output, so "byte-identical" is proven for the recorded-hash comparison logic, not for real-engine determinism.
- Training replay is planned and its comparison is unit-tested, but no live training run was replayed.
