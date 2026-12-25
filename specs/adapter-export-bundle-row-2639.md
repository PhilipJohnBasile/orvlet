# Portable adapter bundle with a CPU check (row 2639)

## Goal

After a fine-tune finishes, **Export bundle…** on an adapter in Train → Adapters writes one folder
that holds the adapter, a model card and the run settings. Before the folder is published, the
worker loads the base model with the adapter **on the CPU** and answers a fixed prompt; a bundle
that fails the check is not written. The training dataset is left out unless the user ticks
**Include the training data**. Idea from LayaStudio MLX Decision Training's portable checked
bundle; no LayaStudio code is used.

## Ownership

- Main's `TrainingSupervisor` owns adapters, so it owns the export: request `exportAdapterBundle`
  (`packages/shared/src/train-and-export/adapterBundleRow2639.ts`, pure schemas and the model card
  text) handled by `packages/desktop/src/main/training/adapterBundleRow2639.ts`, the same way
  `evaluateAdapterOnSet` runs a worker command. The renderer only asks
  (`packages/ui/src/settings/model-library/TrainAdapterBundleRow2639.tsx`) and picks the folder with
  `IPlatformService.selectDirectory`.
- The worker command `verify-bundle` (`orvlet_bundle_verify_row2639.py`) is the only Python added.
  It does not read the dataset and writes nothing but its JSON answer.
- The export is refused while another training job, evaluation or Metal kernel runs, like the other
  worker operations. No new state is kept: the bundle is a folder the user owns.

## Request

`{op: "exportAdapterBundle", adapterId, outputDirectory, includeDataset}`: `outputDirectory` is an
existing absolute folder; `includeDataset` defaults to `false`. The bundle is created as
`<adapterId>.orvlet-bundle` inside it; an existing one is never overwritten.

## Bundle layout

| Path | Content |
| --- | --- |
| `adapter/adapters.safetensors` | The adapter weights; their SHA-256 must equal the adapter record's `adapterSHA256`, else the export is refused (changed after training). |
| `adapter/adapter_config.json` | mlx-lm's adapter configuration. |
| `adapter/.orvlet-adapter.json` | Orvlet's adapter record (identity, base model, dataset digest and counts, hyperparameters, metrics). |
| `MODEL_CARD.md` | Base model and its license, training settings table, dataset **identity and counts** (never content), the CPU check result, how to use it, limits. |
| `run-settings.json` | Hyperparameters, iterations, metrics, environment (mlx-lm and Python versions). |
| `verification.json` | The CPU check result (below). |
| `dataset/train.jsonl`, `dataset/valid.jsonl` | **Only** when `includeDataset` is true: the job's training split. A decision-trained adapter's protected test split is never copied. |
| `bundle.json` | Manifest: format `orvlet.adapter-bundle`, version 1, adapter identity, `datasetIncluded`, the verification, and every other file's role, size and SHA-256. Written last. |

Checkpoints and optimizer state are not copied. Files are mode 0600.

## CPU check

The worker selects the CPU device before loading anything (it fails if it cannot), loads the base
model with the staged adapter, and requires: adapter layers attached, non-zero adapter weights, a
non-empty greedy answer to the fixed prompt `Reply with one short sentence: what is two plus two?`
(24 new tokens at most, the model's chat template when it has one) and finite logits over the prompt.
Decoding is a plain greedy loop on the CPU (mlx-lm's `generate` reads Metal device info that a CPU
default device does not report, so it is not used). The answer is the model's own output: it can
echo what the adapter learned, so a bundle exported without the dataset can still show a fragment
of it in the card. The result (`device`, `adapterLayers`, prompt and its SHA-256, answer, token count, seconds) is
stored in `verification.json` and the manifest. This proves the adapter loads and the model still
answers; it is **not** a quality evaluation, and the model card says so. The check can take minutes
for a large base model on the CPU; it has a 30 minute limit and can be cancelled.

## Atomicity and refusals

The bundle is staged in a hidden folder inside the chosen folder and renamed to its final name only
after the check passed and the manifest was written; any failure removes the staging folder. Refused
with a message: missing output folder, existing bundle, unknown adapter, adapter weights that do not
match their record, `includeDataset` when the job's data folder was removed ("no longer stored"), a
failed CPU check (with the worker's reason), cancellation, timeout, and — for a fine-tune whose
training sources are not recorded in the ship lane — a shippable export until the user marks the
bundle research-only (`specs/training-source-ledger.md`, row 2737).

## Limits

- Importing a bundle back is not part of this row; the model card says how to use the folder
  (copy `adapter/` into the adapters folder, or `mlx_lm --adapter-path`).
- Only MLX LoRA/DoRA text adapters that the worker can load are bundled; vision-language, audio,
  diffusion and MTP adapters keep their own records and are not covered.
- The dataset copy is the job's split, not the user's original file.

## Acceptance

1. Unit (fake worker, real supervisor): schema, bundle layout, dataset off by default and on request,
   no training text anywhere in a default bundle, manifest and tamper detection, failed check leaves
   nothing, refusals.
2. Real run: real fine-tune of a small MLX model with the real worker, export without and with the
   dataset, an independent Python process loads the bundle's adapter on the CPU and reproduces the
   recorded answer.

## Executed / Not run

Executed in a real Electron app: `docs/parity-workstreams/receipts/w146-20261102/row2639/README.md` (a real
6-iteration fine-tune, the research-only refusal, then the real export with the CPU check, the manifest and
the dataset-off/on bundles). Unit and supervisor coverage: `tests/adapter-export-bundle-row2639.test.ts`
and `docs/parity-workstreams/receipts/q1-app-sub-a-20261031/row2639/README.md` (real worker run).
