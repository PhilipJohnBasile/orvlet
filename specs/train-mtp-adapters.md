# MTP adapter training

## Scope

This spec covers the missing MTP training target in Train and export. It does not redefine native MTP decoding or ordinary LoRA/DoRA fine-tuning. The engine's supported MTP architecture contract is the authority for model types, tensor layout, drafter loading and target requirements. The trainer must refuse unsupported or ambiguous checkpoints before creating a job.

The first implementation targets the checked-out engine's Qwen3.5 text MTP-1 drafter: `model_type` `qwen3_5` (at the root or, as `qwen3_5_text`, in the `text_config` of a `qwen3_5` root without a vision tower), exactly one `mtp` decoder layer, and `num_experts` equal to zero. Its verification block is up to four tokens (depth 1–3, row 504). Other Qwen variants, MoE MTP, multiple MTP layers, and other drafter families are refused until both runtimes implement and test their matching shapes. Compatibility is never inferred from a repository name, model family marketing, matching tensor shapes alone, or a caller-provided identity string.

The required local head is the isolated `mtp.safetensors` sidecar. The worker checks its complete safetensors header, Qwen MTP tensor names, dimensions, dtypes, offsets and byte lengths before MLX loads it. It does not load the trunk a second time to find MTP weights. Each head linear may be stored dense or, in a converted MLX sidecar, as an affine-quantized `weight`/`scales`/`biases` triple. A triple must match the checkpoint's root `quantization` (bits and group size); a quantized linear without a declared quantization is refused. The adapter trains LoRA only on the dense linears among `mtp.fc`, the layer's `self_attn.{q,k,v,o}_proj` and `mlp.{gate,up,down}_proj`. Quantized linears stay frozen, because a delta on them could not be fused back without re-quantizing the head. A sidecar with no dense linear is refused. Norms, embeddings, the target trunk and output head remain frozen. On the MTPLX `Qwen3.5-4B-MTPLX-Optimized-Speed` sidecar only `mtp.fc` is dense, so that is the trained module. An MTP adapter is a distinct artifact from an ordinary language-model LoRA adapter; the ordinary LoRA path and existing adapter records remain unchanged.

## Ownership and flow

- The Train UI may request the MTP adapter target through the existing Train and export request path; it does not load model files itself.
- Main owns admission, the job, selected local base-model identity, model/checkpoint compatibility and output directory. The Python worker owns training computations only while Main supervises its process.
- The MTP worker may change only parameters under the selected checkpoint's MTP module. The target trunk, shared token embedding and shared output head remain frozen unless the selected native MTP architecture explicitly defines otherwise.
- The worker uses local model and dataset paths under the existing offline environment. It does not download checkpoints, install packages, or invoke user-defined rewards.
- The first supported method is SFT. It reuses the local Train dataset parser, tokenizer chat template, truncation, and prompt mask. For sequence token `j`, the MTP loss uses the target hidden state at `j - 2` and the embedding for token `j - 1`; it applies the existing prompt mask to the original target-token position `j`. DPO and GRPO do not silently fall back to a different target.
- Pause, stop, resume, checkpoints, logging and error delivery reuse the existing supervised training process lifecycle. A restart may not attach a checkpoint to a different base model.

## Compatibility and provenance

Before training and before engine load, validate the model type against the native MTP loader, validate the architecture-specific MTP configuration and all required MTP tensors, and compare their expected names/shapes. Reject missing, malformed, or unsupported heads before model execution.

Bind the saved adapter to the exact native model selection identity: every direct `.safetensors`, `.json`, and `.jinja` artifact in filename order, each framed as its UTF-8 filename, NUL, decimal byte length, NUL, and complete contents. This is the same digest as `LocalMLXModel.identity`, so Main can compare the worker manifest with the loaded target without trusting a path or catalog id. Save a separate tokenizer digest over the tokenizer and chat-template artifacts used to form training examples. Preserve a manifest of the individual paths, byte lengths and SHA-256 values so a changed or partial checkpoint is diagnosable. Resume checks the same checkpoint, tokenizer and prepared dataset digests and checksums the exact saved MTP adapter file.

The engine accepts an MTP adapter only when its base identity matches the loaded target and drafter contract, all adapter tensor names/shapes match the declared MTP targets, and the adapter artifact checksum verifies. It fuses the checked LoRA delta into the private MTP drafter parameters after all checks pass; it does not modify the target model or its ordinary LoRA/DoRA adapter. A separate head trained against another trunk is refused even if the model family, configuration and layer dimensions look compatible. MTP adapter stacking and mixing with ordinary LoRA/DoRA are not supported unless separately specified and verified.

## Worker entry point

`orvlet_train.py mtp-train <job.json>` runs a job: `modelPath`, `dataDirectory` (the Train dataset layout, `train.jsonl` and optional `valid.jsonl`), `adapterDirectory`, `iterations`, `saveEvery`, `baseModel` (the Engine catalog id the adapter is bound to) and `hyperparameters` (`rank`, `scale`, `dropout`, `learningRate`, `batchSize`, `maxSequenceLength`, optional `seed`, `maskPrompt`, `stepsPerEval`, `validationBatches`). It emits the worker's usual JSON events (`dataset`, `started` with the trainable parameter count and the LoRA and frozen-quantized module lists, `progress`, `validation`, `checkpoint`, `paused`/`stopped`, `completed`, `error`). It honours `pause`/`stop` on stdin after the current step with a checkpoint. A compatibility refusal exits with status 3 and creates no adapter.

## Engine load

A load sets `mtpAdapter` (an adapter id in Orvlet's adapters folder) together with `mtpDepth` on the target's own MTP head; it cannot be combined with `mtpAssistant`. The host resolves the adapter against the catalog id, the inspected selection identity and the tokenizer digest, then verifies its checksum (`EngineResolvedMTPAdapter`). The Engine fuses the checked delta into the private drafter after the head loads. The target model is not touched. A mismatch refuses the load.

## Training and output

Use the architecture's native MTP prediction alignment and mask. Keep the trunk frozen and report the adapter's trainable parameter count. Save atomically and record the training method/target list, source-checkpoint digest, tokenizer digest, data digest, hyperparameters, worker/runtime versions, per-step metrics and weight digest. A completed job is visible in the adapter library only after Main has validated and recorded it.

Training writes `mtp-adapters.safetensors` and its own `orvlet-mtp-adapter.json` manifest, including source-checkpoint inventory, tokenizer and dataset digest, target names, rank, scale, runtime, and weight checksum. The normal `adapters.safetensors` and `.orvlet-adapter.json` format remains reserved for target-model LoRA/DoRA. A completed job is visible as an MTP adapter only after Main validates the manifest and records it through a distinct library entry.

Training success or lower loss does not qualify that the adapter improves speculative decoding. Before any speed/quality claim, compare the same target with and without the adapter on the same greedy task set, verify target outputs remain exact under the engine's acceptance path, and measure draft acceptance plus cold/warm throughput on the supported hardware. Missing model/hardware acceptance remains explicit.

## Failure semantics

Unsupported MTP family, absent head, incompatible tokenizer/config, changed source checkpoint on resume, target tensor mismatch, or failed adapter checksum is a clear refusal. Do not fall back to ordinary LoRA, use a downloaded drafter, or silently skip the MTP target. Failed preflight creates no training job and leaves model files and existing adapters untouched.

## Verification

Focused tests must cover architecture allowlisting, complete-head presence, tensor-name/shape mismatch, checkpoint digest changes, resume binding, no-trunk mutation, adapter save/load/hash validation, refusal on an ordinary model, and isolation from normal LoRA/DoRA records. Run actual training only on an already installed supported checkpoint. Engine acceptance must use the row-504 MTP path; source tests alone do not establish a working MTP adapter or performance benefit.

## Train and export product path (row 523, 2026-10-24)

State owners: Main's `TrainingSupervisor` owns admission, the job record (`kind: "mtp"`) and the
MTP adapter library entry; `TrainingRunner` owns the one worker process; the worker owns only the
computation. No new process owner, endpoint or queue is added.

- **Request.** `trainAndExport` takes `{ op: "startMtpAdapterTraining", model, preparedDatasetId,
  name, hyperparameters }` (`packages/shared/src/train-and-export/mtpAdapterTrainingRow523.ts`).
  `hyperparameters` are the worker's fields (`iterations` 1–10,000, `saveEvery`, `rank` 1–64,
  `scale`, `dropout`, `learningRate`, `batchSize`, `maxSequenceLength`, optional `seed`,
  `maskPrompt`, `stepsPerEval`, `validationBatches`); there is no DPO/GRPO/DoRA/full option, so no
  setting can be silently ignored. Only a reviewed prepared snapshot is accepted (chat or
  completions format, the Train dataset parser's layouts); Main copies its train/valid splits into
  the job's `data` folder (the protected test split is not copied) before any process starts.
- **Admission.** The model must be a Library MLX model. Main reads its `config.json` and
  `mtp.safetensors` header through the same rules as the worker preflight (Qwen3.5 text, one MTP
  layer, no experts, complete sidecar); an unsupported checkpoint is refused before a job exists.
  The worker repeats the full check and exits 3 on a compatibility refusal, which Main reports as
  the job's error without retrying.
- **Lifecycle.** The runner writes `job.json` (`modelPath`, `dataDirectory`, `adapterDirectory`,
  `iterations`, `saveEvery`, `baseModel` = the Library id, `hyperparameters`) and starts
  `orvlet_train.py mtp-train job.json` with the training child environment (offline). Pause and
  Stop write `pause`/`stop` to stdin; the worker checkpoints at the step boundary. Resume restarts
  the worker with `resumeAdapterFile` = the manifest's checkpoint and `startIteration` = its
  iteration, so it trains the remaining iterations from the saved MTP weights with a fresh
  optimizer (recorded as `resume.mode: "optimizerRestart"`). The worker's resume check refuses a
  changed checkpoint, tokenizer or dataset. A crash is not retried automatically; Resume is the
  user's action.
- **Recording.** When the worker reports `completed` and exits 0, Main parses
  `orvlet-mtp-adapter.json` (`mtpAdapterManifestSchema`), recomputes the SHA-256 of
  `mtp-adapters.safetensors`, checks `baseModel` equals the job's Library id and every target is in
  the supported MTP target set, then writes `.orvlet-mtp-adapter-record.json`
  (`format: "orvlet.mtp-adapter-record"`). Only folders with a valid record whose manifest still
  verifies are listed, in `state.mtpAdapters`, separately from `state.adapters`; the ordinary
  `.orvlet-adapter.json` listing never shows them, and the ordinary LoRA/DoRA path is unchanged. A
  stopped or failed job has no record and is never loadable. `deleteMtpAdapter` removes one entry.
- **Engine load.** The Orvlet Engine settings load request accepts `mtpAdapter` (an adapter id)
  only together with `mtpDepth` and without `mtpAssistant`; Main passes it through to the engine's
  `load` (`orvletEngine.ts`). The engine performs the identity, tokenizer and checksum checks of
  "Engine load" above. The Train UI's MTP adapter card starts the job and lists recorded MTP
  adapters with a "Load with MTP" action that loads the base with `mtpDepth: 2` and the adapter.
- **Verification.** `tests/train-mtp-adapter-product-row523.test.ts` (supervisor with a scripted
  worker: admission refusals, job.json, pause/resume arguments, manifest tamper refusal, distinct
  library entry, engine load request) and `tests/run-mtp-adapter-acceptance-row523.ts` (the real
  worker on the installed MTPLX Qwen3.5-4B checkpoint through the supervisor, then the engine load
  with `mtpAdapter`). Neither establishes a speed benefit; the earlier receipt measured acceptance
  0.581 → 0.566 for one adapter.
