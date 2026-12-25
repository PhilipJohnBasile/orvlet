# Neural Engine artifact import registers only after all checks pass (row 2473)

Importing a prebuilt Core ML (Neural Engine) artifact is transactional. The registry is one folder:

```
<registry>/manifest.json            { "version": 1, "artifacts": { "<name>": { "dir": "artifacts/<id>", "importedAt": ... } } }
<registry>/artifacts/<id>/          one folder per import; only folders named in the manifest are registered
```

The registry is `<Orvlet data root>/neural-engine-artifacts`. Settings → Local models → Orvlet Engine →
Import Neural Engine artifact takes one absolute folder path, or Choose folder, and registers the
artifact under the folder's name (1–64 letters, digits, dot, dash or underscore).

## Artifact folder

The folder holds exactly one `.mlmodel`, `.mlpackage` or `.mlmodelc` and a `parity.json`:

```json
{
  "features": { "input_ids": { "shape": [1, 256], "values": [101, 1996, 0] } },
  "expected": { "last_hidden_state": { "shape": [1, 256, 384], "values": [0.1] } },
  "reduce": "mean-axis-1"
}
```

`features` uses the same input document as `profile-coreml`. `expected` is one or more outputs from
an implementation other than the artifact (for this repository's real run, PyTorch on the published
weights); `reduce` optionally means over axis 1 of a rank-3 output before comparison. The command
requires every expected output to have cosine similarity at least 0.995 and maximum absolute error at
most 0.25, so a model whose outputs drift or are all zeros is refused.

## Steps

`packages/services/src/coreml-artifact/artifactImport.ts` and the Main-side
`packages/desktop/src/main/orvletEngineCoreMLArtifact.ts`:

1. Create `artifacts/<id>` (a fresh unique id) and copy the source into it. This **is** the final path, so every check runs where the artifact will live.
2. Run the engine's `coreml-artifact-check` once on that folder. It compiles an uncompiled model beside its source (`model.mlpackage` → `model.mlmodelc`) and reports the compiled path.
3. Parity and placement run on the compiled artifact at that path. Any false result or thrown error fails the import.
4. Only then write `manifest.json.tmp-<id>` with the new entry and publish it with one atomic `rename` over `manifest.json`.
5. On any failure the new `artifacts/<id>` folder is removed and the manifest is untouched, so the previous artifact of the same name stays registered. After a kill (no cleanup ran), the manifest still names the previous artifact; `sweepUnregisteredArtifacts` removes folders and temp manifests the manifest does not name, at the next start.
6. After a successful publish the previous folder of the same name is removed.

## Engine command

`orvlet-engine coreml-artifact-check --model <folder|.mlmodel|.mlpackage|.mlmodelc> [--parity <json>] [--min-neural-engine N]`

- Resolves a folder to its one model and to `parity.json` (or the named file).
- Refuses a malformed bundle with the same layout checks as `profile-coreml`, before Core ML can
  terminate the process on it.
- Compiles with `MLModel.compileModel`, copies the compiled bundle beside the source and leaves it
  there, so the manifest names bytes that were actually checked.
- Replays `features` on the compiled model under `cpuAndNeuralEngine` and compares the reduced
  outputs with `expected`.
- Loads `MLComputePlan` under `cpuAndNeuralEngine`, counts operations whose preferred device is the
  Neural Engine, and passes only when the count reaches `--min-neural-engine` (default 1). This is
  Core ML's anticipated placement, not a measured device counter.
- Writes one JSON result with `compiledPath`, `parity.status`, `parity.minimumCosine`,
  `parity.maximumAbsoluteError`, `placement.neuralEngineOperations` and `placement.operations`.
  Invalid input or a compile failure exits 1; a gate that ran and failed is reported in JSON.

## Executed

- `swift test --skip-build --filter CoreMLArtifactCheckTests` (option parsing, reduction, cosine rejection).
- `node --import tsx tests/fixtures/coreml-artifact-import-real-app.row2473.mjs` on the source app
  with the Models sheet on a disposable home: imported the compiled all-MiniLM-L6-v2 `.mlmodelc`
  (parity minimum cosine 0.99999, 152 of 395 operations placed on the Neural Engine) and an
  uncompiled `.mlpackage` converted by `scripts/row2473-minilm-parity.py` (compiled in the final
  folder; parity minimum cosine 0.99999, 256 of 551 operations). A third folder with a negated
  reference failed parity and left both registered entries unchanged. See
  `docs/parity-workstreams/receipts/w68-20261030/2473/`.

## Not run

- No model larger than all-MiniLM-L6-v2 (45 MB) was imported; compile latency and disk use for
  multi-gigabyte packages are not measured.
