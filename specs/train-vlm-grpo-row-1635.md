# GRPO for vision-language models

Status: feature contract for parity row 1635. It extends the text GRPO method in
`specs/train-grpo.md` (row 479) to image-and-question examples, on the local vision-language route of
`specs/train-vision-language-adapters-row1557.md` (row 1557). It does not claim video questions,
remote training, a learned reward model, or quality beyond the measured task. Records may carry one
to four images and one of four verifiable reward kinds (see "Records with several images and reward
kinds").

## Purpose and boundary

A GRPO job samples several answers from the current vision-language policy for each image question,
scores every answer with Orvlet's built-in deterministic verifier, and updates a LoRA adapter on the
language model from within-question relative rewards. The vision encoder and projector stay frozen.
Everything runs on the user's selected Python add-on (`mlx`, `mlx-vlm`) with Hugging Face offline mode
forced. Nothing is downloaded, uploaded or logged beyond aggregate numbers.

SFT on image/text pairs (row 1557) teaches fixed responses; GRPO here optimizes the policy against a
verifiable reward and must not be described as SFT.

## Worker

`orvlet_train.py vlm-grpo-train <job.json>` and `orvlet_train.py vlm-grpo-evaluate <evaluation.json>`
(`packages/desktop/native/train-worker/orvlet_vlm_grpo.py`). Events are the existing one-JSON-per-line
protocol: `started`, `admission-started`, `admitted`, `dataset`, `progress`, `rejected`, `completed`,
`measured`, `error`.

### Admission (CPU only, before weights load)

The row 1557 model checks apply (`missing-processor-assets`, `not-vision-language`), with a separate
GRPO qualification list: a model type is GRPO-trainable only with its own real receipt. The list starts
with `smolvlm` (SmolVLM2-500M-Video-Instruct MLX, Apache-2.0). `qwen3_vl` is SFT-qualified but not
GRPO-qualified and is refused with `unsupported-architecture`.

The dataset folder holds `train.jsonl`, `eval.jsonl` and image files. Each record is
`{id, modality:"image-text", image:"<relative path>", prompt, answer, license:{spdx, source}}` with one
image and a non-empty verifiable `answer`. Ids are disjoint across the two splits. The licence,
image-containment (no path or symlink outside the folder), decodability and unknown-field rules of row
1557 apply unchanged (`unlicensed-data`, `modality-mismatch`, `unsupported-modality`, `invalid-dataset`).
`train.jsonl` must hold at least one full batch.

Hyperparameters (validated before allocation): the row 1557 LoRA bounds (rank, alpha, dropout,
learning rate, iterations, seed, maxSequenceLength, language-model-only target modules) plus
`batchSize` 1–8 (questions per update), `groupSize` 2–8 (answers per question), `temperature` 0.1–2,
`clipEpsilon` 0.05–0.4, `klCoefficient` 0–1, `epochs` 1–4 and `maxNewTokens` 1–64 (default 12 since
2026-10-24, so a short JSON answer such as `{"count": 3}` fits; the 2026-10-20 receipts ran with 8).

### Records with several images and reward kinds

A record names its images with either `image` (one relative path) or `images` (one to four relative
paths, in prompt order), never both. Every path follows the containment and decodability rules above,
the dataset digest covers every image's SHA-256, and the prompt is rendered with `num_images` equal to
the record's image count; the image-token check then expects one tile per image.

A record may carry `reward` (absent means `{ "type": "exact" }`). `answer` stays required and is the
reference the verifier compares against:

| `reward.type` | Fields | Score (0 or 1, except `script`) | Admission check |
| --- | --- | --- | --- |
| `exact` | none | `orvlet_grpo.exact_match_reward(answer, response)` (NFKC, case folding, whitespace collapsing) | `answer` normalizes to non-empty |
| `regex` | `pattern` (1–512 chars), optional `ignoreCase` | 1 when `pattern` fully matches the trimmed response | the pattern compiles and fully matches `answer` |
| `json` | optional `fields` (1–16 key names) | the trimmed response parses as JSON; with `fields`, it is an object whose listed keys equal `answer`'s; otherwise the whole value equals `answer`'s | `answer` parses as JSON; with `fields`, it is an object holding every listed key |
| `script` | none | the user reward function's value, a finite number in [0, 1] | the request names a reward script |

**User reward function.** The job (`vlm-grpo-train` and `vlm-grpo-evaluate`) may name `rewardScript`: a
`.py` file directly inside the dataset folder (no subfolder, no symlink), chosen by the user in the
Train card. A record with `reward.type: "script"` is refused without it. The worker starts it once
per process with the add-on interpreter (`-I -E -s -B`, working folder = the dataset folder, the same
offline environment) under `/usr/bin/sandbox-exec` with a profile that denies network access when that
tool exists, and talks to it one JSON line at a time: worker → `{"id","prompt","expected","response"}`,
script → `{"reward": <number in [0,1]>}`. A reply that is missing, malformed, out of range, later than
10 s, or a script that exits fails the job with an actionable message; no reward is guessed. The
script's SHA-256 is part of the dataset digest and the adapter manifest. The user's script is their
own code: Orvlet does not review it, and it runs with the user's file permissions.

### Reward and optimization

- Each sampled answer is scored with its record's verifier above; `exact` reuses the text GRPO
  verifier unchanged (`orvlet_grpo.exact_match_reward`).
- The prompt is the question rendered with the model's own chat template and one image, prepared by
  `mlx_vlm.utils.prepare_inputs` exactly as the chat route prepares it. Answers are sampled with
  `mlx_vlm.generate_step` at the job temperature and stop at the model's end-of-utterance or EOS token.
- Advantages are `orvlet_grpo.group_advantages` (zero-mean, unit population variance within a group).
  A group with identical rewards contributes nothing; a batch where every group is uniform applies no
  update and is reported with `trainLoss: null` and the running `skippedBatches` count.
- Old-policy and reference log-probabilities are teacher-forced passes over the prompt, image and
  sampled answer, frozen for all epochs of the update. The reference is the same model with every
  LoRA `lora_b` zeroed (no second copy). The loss is `orvlet_grpo.grpo_objective` (clipped ratio with
  the nonnegative KL estimator), averaged over answer tokens and then over answers; gradients are
  accumulated answer by answer (images differ per question), clipped to norm 1 and applied with Adam.
- Non-finite losses or gradients fail the job before any update is applied. A job that never applied an
  update fails with an actionable message and writes no adapter.
- The frozen-vision SHA-256 (all non-language tensors) must be identical before and after training.

### Bundle and evaluation

The adapter bundle is the row 1557 bundle (`adapters.safetensors`, `adapter_config.json`,
`orvlet_vlm_adapter.json`) with manifest `kind: "orvlet-vlm-grpo-adapter"`, `method: "grpo"`, applied
update count, skipped batches, per-iteration mean training reward, dataset digest and licences.

`vlm-grpo-evaluate` runs in a fresh process: it verifies the bundle digests and the base model's
processor and weight identity, measures the base model's greedy held-out reward on `eval.jsonl`, loads
a second model with the adapter, checks every reloaded tensor against the file and the frozen-vision
digest, measures the adapter's greedy held-out reward, and asks the reloaded adapted model the first
held-out image question as one chat turn (the model's chat template, one image, greedy), recording
the answer.

The report is `passed` only when all requested iterations completed without Stop, at least one update
was applied, the chat turn produced an answer, and the held-out mean reward rose by at least **0.10**
over the base model. The threshold is fixed here before any measured run. Raw counts and rows are in
the report.

## Compatibility note

`transformers` 5 resolves SmolVLM's image processor to its torchvision class first, and the automatic
lookup fails without torchvision even though the pure-PIL `SmolVLMImageProcessorPil` is importable. The
worker installs a narrow shim around `AutoImageProcessor.from_pretrained` that, only for that exact
failure, loads the PIL processor from the same folder with the same arguments. Values are unchanged.

The PIL processor returns no row/column layout for split images, so mlx-vlm's SmolVLM processor expands
the prompt for one 64-token tile while the pixels carry every split tile (17 for a 512px image); the
model then sees only part of the image (measured: the base model answered every held-out question the
same way). The worker therefore turns image splitting off for `smolvlm` (one whole-image tile per image)
and refuses any prompt whose image-token count differs from tiles × tokens per tile. Runs made before
this fix are kept in the receipt as invalid tuning runs.

## Ownership

The worker owns admission, training and evaluation and holds no job state. Main's training runner
(single process slot, own process group, parent-death watchdog, offline environment) stays the only
owner of running jobs, as for row 1557. The worker never reaches the network.

## Product path (Main and the Train tab)

Request: `{op:"startVisionLanguageGrpoTraining", model, datasetDirectory, name, hyperparameters, rewardScript?}` on the
existing `trainAndExport` channel (same Host/window routing, power policy and single-active-job rule).

1. Main refuses before spawning: no add-on interpreter or one without `mlx-vlm`, a model that is not an
   MLX chat-folder model in the Library, and any rejection from the shared pure
   `admitVisionLanguageGrpo` (`packages/shared/src/train-and-export/visionLanguageGrpoRow1635.ts`) run on
   the model's `config.json`/asset names and the dataset's `train.jsonl`/`eval.jsonl`.
2. The job is a `kind: "vlm"` job. Main writes `vlm-request.json` with `method: "grpo"` and the validated
   request; `TrainingRunner.runVisionLanguage(..., method: "grpo")` runs `vlm-grpo-train`, then, for a
   clean run that was not stopped, `vlm-grpo-evaluate` in a second fresh process.
3. Main validates the report with `parseVlmGrpoEvaluationReport`, which recomputes the gain and refuses a
   report whose checks, chat answer or `passed` disagree with its own numbers (the job then fails). The
   job keeps `visionLanguageGrpo` (passed, checks, base/adapter held-out reward counts, applied updates,
   the chat answer, report path). A failed gate completes the job with "did NOT pass" in its detail.
4. Stop, Resume (rerun from iteration 0 with the saved GRPO request), quit and adapter location are as
   in row 1557.
5. Train tab: with GRPO, the card has a **Reward script** field (a file name inside the chosen dataset
   folder, empty for none) that becomes `rewardScript`. The card also has a **Method** choice, "Supervised (image/text
   pairs)" or "GRPO (image questions with verifiable answers)"; GRPO uses the GRPO defaults above
   (alpha is twice the chosen rank). The Jobs list shows the held-out reward counts and the reloaded
   adapter's answer.

## Image chat with the adapter (engine)

The trained adapter is served for image chat by the Orvlet Engine itself, as a load setting, with no
fused copy of the model (this replaces the fused copy the first receipt used as an acceptance helper):

1. When a vision-language job's independent evaluation finishes (SFT row 1557 or GRPO), Main writes
   `.orvlet-vlm-adapter.json` beside the bundle in `{dataRoot}/adapters/<jobId>/`
   (`writeVisionAdapterRecord`, through a temporary file and a rename): `format: "orvlet.vlm-adapter"`,
   `version: 1`, `id` (the folder name), `name`, `baseModel` (the Library/engine id of the base model),
   `method`, `evaluationPassed`, `createdAt` and the SHA-256 of `adapters.safetensors`. A stopped or
   failed job gets no record, so a partial adapter is never loadable. The record is separate from the
   mlx-lm `.orvlet-adapter.json`, so the bundle is still not listed in the fuse/GGUF adapter library.
2. `load {model, adapter: <jobId>}` (Host request, `OrvletEngineLoadOptions`, presets) resolves the
   folder exactly like a text adapter (id rules, containment, base model equal to the catalog id,
   checksum) but reads the vision record and marks the adapter **vision-language**. A
   vision-language adapter loads only onto an MLX vision model and a text adapter only onto an MLX text
   model; each crossing is refused before the resident model changes, and GGUF takes none.
3. mlx-vlm writes `lora_parameters.keys` as full module paths
   (`language_model.layers.31.self_attn.q_proj`). The engine reduces them to the block-relative paths
   mlx-swift-lm matches (`self_attn.q_proj`) only when every adapted block names the same modules, the
   blocks are one contiguous run under one prefix and the run is what `num_layers` describes (all
   blocks from 0 for -1); anything else is refused, so the reduction can never widen the adapter. Then
   the usual check builds the adapter layers empty and compares every weight's name and shape with the
   model (`language_model.layers.N.<module>.lora_a|lora_b`) before the real weights are applied.
4. The adapter adds LoRA layers to the language-model blocks only (`loraLayers` of the vision-language
   model); the vision tower and connector are untouched, so the image path and the image-feature cache
   are unchanged. Prompt caches are keyed by the adapter as for text adapters, and the in-place adapter
   swap and `status.model.adapter` work the same way.

Verification: `VisionLanguageAdapterRow1635Tests.swift` (a tiny in-memory SmolVLM: record resolution
and key reduction, the adapter changes the language model's output while every non-language tensor is
unchanged and detaching restores the base, uneven or gapped keys and wrong records refused, the
text/vision crossings refused, a text adapter's weights do not fit). `tests/train-vlm-grpo-row1635.test.ts`
checks Main's record after a GRPO job and its absence after a failed one.
`tests/vlm-adapter-engine-chat-row1635.test.ts` (opt-in, real engine binary, real base model and
trained bundle) asks the held-out image questions through `/v1/chat/completions` with the base model and
then with `load {model, adapter}`, and checks that a changed adapter file is refused at load.

## Not covered

Video questions, more than four images per record, batch padding across images, any model type outside the
qualified list, and quality claims beyond the receipt's task.

## Acceptance

1. CPU tests: admission (qualification list separate from SFT, missing assets, bounds, licences, image
   containment, disjoint ids, empty answers, batch larger than the split), shared reward semantics and
   fixture determinism (`tests/test_vlm_grpo_row1635.py`).
2. A real run on a small local VLM: GRPO training with nonzero reward variance and applied updates,
   then a fresh-process evaluation whose report shows the held-out reward gain over the base model and
   the reloaded adapter's chat answer to an image question. Record model, machine, dataset digest,
   iterations, rewards and every outcome, including failures.
