# Model surgery surface (rows 2786, 2789, 2793, 2792, 2791)

Status: Settings -> Model library -> Train -> "Model surgery" card. It gives the committed engines for weight-space merges
(`specs/model-merge-row2786.md`), layer stacking (`specs/layer-stack-row2789.md`) and ranked layer pruning
(`specs/layer-prune-row2793.md`) a user-facing surface. The engines are unchanged; this document covers only the path to them.

## Request

One Train op, `modelSurgery` (`packages/shared/src/train-and-export/modelSurgeryRow2786.ts`), strict, with `mode` and a
`surgery` union keyed by `kind`:

- `mode: "preview"` reads and writes nothing in the Library. Merge: compatibility check of the chosen checkpoints
  (architecture, tensor names and shapes, tokenizer, dtypes) plus tensor and parameter counts. Stack: the engine's `plan`
  (layer order, parameter and weight-byte growth, per-token KV-cache growth). Prune: the engine's rank-only run (ranking by
  loss increase, proposed cut, predicted and measured loss change on the held-in data). The result returns inline as
  `TrainingResult.surgery`.
- `mode: "build"` needs a `name` and starts a cancellable job of kind `surgery`.
- `merge`: 2-4 Library model ids, method (`linear`, `slerp`, `task_arithmetic`, `ties`, `dare`, `model_stock`), a base model id for
  the delta methods, optional per-model weights and numeric parameters.
- `stack`: one model id and one or more `[start, end)` ranges.
- `prune`: one model id, an absolute dataset path, target layer count, selection mode, keep-first/keep-last, max length and an
  optional healing iteration count.

- `context` (row 2792, build only): one model id, method (`linear`, `ntk`, `yarn`), factor > 1, check length in tokens (must exceed the
  model's original window), an absolute haystack text path, `minNeedleAccuracy` and `maxPerplexityRatio` (and optionally
  `maxPerplexity`). The driver runs `extend_and_verify` (`specs/context-extension-row2792.md`). Accepted: the new folder holds the card
  `context_extension_card.json`. Refused: the engine deletes the candidate, the card is kept beside the models folder as
  `<name>.context-extension-card.json`, and the job ends `failed` with the verdict (reasons, needle accuracy, perplexity ratio, card path).
- `vocab` (row 2791, build only): `operation: "extend"` with a token list, or `"transplant"` with a donor model id
  (`specs/vocab-edit-row2791.md`). The engine's round-trip gate decides; a refusal writes nothing and its message is the job error.
  A preview of either kind is refused by Main.

## Main

`trainingSurgery.ts` resolves ids to Library models (chat models in `safetensors` or `mlx` format only), refuses a busy
supervisor for builds, never overwrites: the output folder is `<models folder>/<sanitized name>` and an existing folder is
refused. It writes a config JSON into the job directory (outside any repository) and starts the managed Python
(`-E -s -B orvlet_surgery.py <config>`) as a one-shot subprocess through the supervised training runner, so the job can be
stopped like any other. The driver prints JSON lines (`progress`, `surgery-result`, `error`); the engine's own refusal
message (`REFUSED: ...`) becomes the error the user sees, for example the shape mismatch naming the tensor. A preview is
validated against the shared schema before the UI receives it. After a successful build Main writes the Library sidecar
`.orvlet-model.json` (derived-from record and the base model's licence, as quantize outputs do) and the job's `outputPath`
is the new model folder, which the Library lists on its next refresh.

## UI

`TrainModelSurgery.tsx` is a card with a kind selector. Merge lists the Library's chat models as checkboxes (2-4), method,
weights and name; "Check" shows the compatibility result, "Merge" starts the job. Stack takes ranges as `0:20, 8:28`;
"Preview growth" shows parameter, weight and KV growth before "Build". Prune takes a dataset file, target layers and mode;
"Rank layers" shows the ranking and predicted versus measured loss change before "Prune". "Extend context" and "Edit vocabulary" have
a single "Extend and check" / "Edit and check" build; the accepted or refused verdict and the gate result appear in the Jobs card. Job progress and the final summary
appear in the existing Jobs card. English only.

## Limits

Merged and stacked models are not quality-evaluated by this surface. Perturbed-copy engine runs remain the only engine
evidence beyond unit tests. Healing LoRA after stacking uses the existing LoRA path on the new model.
