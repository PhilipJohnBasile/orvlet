# Vision-language adapter training (image/text pairs)

Status: feature contract for parity row 1557. This supplements `specs/train-and-export.md` and
`specs/training-and-creation-capabilities.md`. It does not claim video/text training, external
(remote) training routes, speech/music or image-generation training, or general task quality.
The "Product path" section below is how Main and the Train tab reach the worker.

## Behavior

The Python train worker (`packages/desktop/native/train-worker`) gains two subcommands that run
entirely locally on the add-on's MLX stack (`mlx-vlm`), with Hugging Face offline mode forced:

- `orvlet_train.py vlm-train <job.json>` admits the job, trains a LoRA adapter on the language model
  of one supported vision-language model, and writes an adapter bundle.
- `orvlet_train.py vlm-evaluate <evaluation.json>` reloads that bundle into a fresh model and measures
  image-grounded responses and text regressions against the base model, independently of training.

Inference support is not trainability. A model is trainable on this route only when its
`model_type` is in the qualified list below and an acceptance receipt exists for it. The qualified
list starts with `qwen3_vl` (Qwen3-VL-2B-Instruct 4-bit MLX, Apache-2.0, LoRA on the language
model, vision tower and projector frozen). Every other vision-language model type, including those
`mlx-vlm` can run, is reported as `unsupported-architecture`; a text-only model is reported as
`not-vision-language`.

### Admission (CPU only, before any model weights load)

`admit` returns either `{admitted: true, ...identity}` or a list of rejections, each
`{code, message}`. Nothing is trained if any rejection exists. Codes:

| code | Rejected when |
| --- | --- |
| `not-vision-language` | `config.json` has no `vision_config` or no image token id. |
| `unsupported-architecture` | `model_type` is not qualified for adapter training. |
| `missing-processor-assets` | Any of `config.json`, a tokenizer file, `preprocessor_config.json`, or a chat template is absent. The message lists the files. |
| `unsupported-modality` | A record declares `modality` other than `image-text` (video/text is not qualified here). |
| `modality-mismatch` | A train split without any `image-text` record, a record whose modality is not allowed in its split, an `image-text` record with no image, or an image file that is missing, undecodable, not an image suffix or outside the dataset directory (symlinks included). Records carry exactly one image on this route. |
| `unlicensed-data` | A record lacks `license.spdx`/`license.source` or uses a license outside the allowed set: `CC0-1.0`, `CC-BY-4.0`, `CC-BY-SA-4.0`, `MIT`, `Apache-2.0`, `BSD-3-Clause`, `orvlet-generated-fixture`. |
| `unsupported-target-module` | A requested LoRA target is not a linear projection in the language model (vision tower, projector, embeddings and unknown names are rejected). Vision encoder and projector are always frozen on this route. |
| `invalid-dataset` | Empty split, bad JSON, wrong fields, duplicate ids, or train/evaluation id overlap. |
| `invalid-hyperparameters` | Out-of-range rank, alpha, learning rate, iterations or sequence length. |

The dataset directory holds `train.jsonl`, `eval-image.jsonl`, `eval-text.jsonl` and image files.
Image/text records are `{id, modality:"image-text", image:"<relative path>", prompt, response, license:{spdx, source}}`.
Text-regression records are `{id, modality:"text", prompt, response, license}`. `train.jsonl` may
also contain `text` records (replay data that preserves text behavior) but must contain at least
one `image-text` record; `eval-text` records are never trained on, and ids must be disjoint across
splits. Training on a single image prompt without replay data was measured to collapse text
answers (the adapter answers every prompt with the image code), so replay records are part of the
recommended dataset shape rather than an optional extra.

### Training

- Optional job field `replayResponses`: `"reference"` (default) trains text replay rows on their
  recorded responses; `"base-model"` replaces each replay row's response with the base model's own
  greedy answer before training (self-distillation replay), recorded as a digest in the manifest.
  Reference replay was measured to leak replay answers into held-out text prompts of the same shape.

- Objective: supervised next-token loss on the assistant response only (prompt and image tokens
  masked), batch size 1, deterministic seed, Adam.
- Only parameters under `language_model.` may be trainable; the worker asserts this and records the
  trainable parameter names' count and rank.
- Before and after training the worker computes a SHA-256 digest over the vision tower and
  projector tensors; the two must be equal (frozen encoder) or the job fails.
- Events are one JSON object per line on stdout: `started`, `admitted`, `progress`, `completed`,
  `error`, as for the existing worker.

### Adapter bundle

`<adapterDirectory>/adapters.safetensors`, `adapter_config.json` (mlx-vlm LoRA config) and
`orvlet_vlm_adapter.json` (manifest). The manifest records base model path name, `model_type`,
per-asset SHA-256 for config, tokenizer, processor, chat template and weights index, vision-tower
digest, LoRA targets/rank/scale, training dataset SHA-256 and record licenses, hyperparameters,
seed, adapter SHA-256, and worker/package versions. Export copies the bundle to another directory
and verifies every digest.

### Evaluation and reload

`vlm-evaluate` loads the base model, measures it, loads a second model, applies the adapter from the
(exported) bundle, verifies manifest identity against the loaded model (processor assets, vision
digest, adapter digest; a mismatch is an error, not a warning), and measures it. Metrics are on
held-out records only:

- image-grounded exact-match accuracy with the correct image;
- the same prompts with a different record's image (counterfactual control); grounded gain is
  `correct - control` and must be positive for the adapter, so responses are driven by the image
  rather than by the prompt alone;
- text-regression exact-match accuracy and mean response NLL on text-only records.

A report is `passed` only when training ran all requested iterations (a stopped job is evaluable but
never `passed`), image-grounded accuracy improves over the base by at least 0.25, the
counterfactual control accuracy stays at least 0.25 below the correct-image accuracy, text
exact-match accuracy drops by no more than 0.10 and text NLL rises by no more than 0.50 nats. The
report states raw counts, not just rates; thresholds are those above and are not tuned after
looking at results.

## Product path (Main and the Train tab)

Request: `{op:"startVisionLanguageTraining", model, datasetDirectory, name, hyperparameters, replayResponses?}`
on the existing `trainAndExport` channel, so it uses the same Host/window routing, power policy and
single-active-job rule as every other Train operation (`refuseWhenBusy`, one process at a time).

1. Main refuses before spawning: no add-on interpreter, an interpreter whose probe lacks `mlx-vlm`
   (the managed add-on does not install it; the user supplies an interpreter that has it, and the
   message names `mlx-vlm`), a model that is not an MLX chat-folder model in the Library, and any
   admission rejection from the shared pure `admitVisionLanguageTraining` run on the model's
   `config.json`/asset names and the dataset directory's JSONL files. The worker re-checks everything
   (it stays the authority, including image files).
2. The job is a new `kind: "vlm"` job. Main writes `vlm-request.json` (the validated request) and
   `job.json` into the job directory and `TrainingRunner.runVisionLanguage` spawns
   `orvlet_train.py vlm-train job.json` through the same `startProcess` (own process group, parent-death
   watchdog, offline environment). Worker events (`admitted`, `dataset`, `progress`, `rejected`,
   `completed`, `error`) are validated and folded into the job through the pure reducer.
3. On a clean, not-stopped `completed`, Main spawns `vlm-evaluate` in a second, fresh process for the
   same job (step "Evaluating"), validates the report with `parseVlmEvaluationReport` (a report whose
   recorded checks disagree with its own counts is an error) and stores a summary on the job
   (`visionLanguage`: passed, checks, base/adapter counts, report path). The job is `completed`
   whether or not the thresholds passed; the summary and detail say which, so a failed gate is never
   shown as success.
4. Stop sends `stop` on stdin; the worker saves its partial adapter and exits; the job becomes
   `stopped` and is never evaluated or reported as passed. Stop during evaluation ends that process
   (evaluation reports nothing). There is no pause (the worker has no checkpoints) and Resume on a
   `stopped`, `failed` or `interrupted` vlm job restarts the whole run from iteration 0 with the
   persisted request, replacing the partial adapter. Quitting Orvlet interrupts the job like others.
5. Adapter location: `{dataRoot}/adapters/<jobId>/` holds the bundle; it is not listed in the
   fuse/GGUF adapter library (those paths are mlx-lm only). The job's Finder button reveals it.
6. Train tab: a "Vision-language adapter" card (shown when the add-on is ready) chooses a Library
   model, a dataset folder, a name, LoRA rank, iterations and learning rate (other values are the
   frozen defaults below) and starts the job; the Jobs list shows progress, evaluation and Stop/Resume.

Frozen evaluation protocol: the default hyperparameters (`VLM_DEFAULT_HYPERPARAMETERS`: rank 8,
alpha 8, dropout 0, learning rate 5e-5, 120 iterations, seed 1557, max sequence 512) and the
thresholds above are fixed in advance of the multi-seed run recorded in the receipt: the acceptance
trains and evaluates N fresh seeds never used for tuning and reports every outcome, including
failures. The pass rate across seeds is a measured property of this recipe on the generated fixture,
not a guarantee for other data.

## Ownership

The worker owns admission, training and evaluation; it holds no job/session state. Main's
`TrainingRunner` single process slot remains the only owner of running jobs. The shared contract in
`packages/shared/src/train-and-export/visionLanguageTrainingV153Row1557.ts` is the
runtime-validated protocol for the request and report shapes (`strictObject`; unknown fields are
rejected). Nothing here uses the network or adds telemetry.

## Compatibility note

`mlx-vlm` 0.6.13 on MLX 0.32 passes an `mx.array` repeat count to `mx.repeat` in the Qwen3-VL vision
tower. The worker installs a narrow shim that converts that count to a Python int before calling
MLX. The shim is applied only inside `vlm-train`/`vlm-evaluate`, never changes values, and is covered
by a test.

## Not covered

Video/text pairs (the worker rejects `video-text` with `unsupported-modality`), external training
routes (they need an owner-chosen remote GPU provider and credentials), DoRA/full fine-tuning of the vision stack, multi-image
records, batch sizes above 1, and any model type outside the qualified list.
