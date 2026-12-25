# Core ML weight palettization of sentence encoders (parity row 1185)

Status: specified 2026-10-13 with the implementation. Extends `specs/train-and-export.md` (the Python
add-on, jobs and export rules all apply) and `specs/orvlet-engine-coreml-embedding-row1122.md` (the
Core ML sentence-encoder contract the output must keep). Reference: Apple's coremltools optimization
guides (post-training k-means palettization, differentiable k-means "DKM", compute plans).

## Goal and scope

Let a user palettize the weights of a local, licensed sentence encoder into Core ML lookup tables so
the model's unified-memory footprint on Apple Silicon shrinks, and see what that cost in quality before
trusting it. Two methods are offered, both from coremltools and both run in the optional Python add-on:

- **Post-training k-means** (`ptq`): the encoder is converted to an fp16 ML Program, then every
  weight large enough is clustered into `2^bits` centroids (`coremltools.optimize.coreml.palettize_weights`,
  mode `kmeans`). No training data is used.
- **Training-aware** (`trainingAware`): differentiable k-means (`coremltools.optimize.torch.palettization.DKMPalettizer`)
  learns the lookup tables while the encoder is fine-tuned to reproduce the fp32 encoder's sentence
  vectors on the user's text (a distillation loss, `1 - cosine`; Adam, default 40 steps of 16 sentences,
  learning rate 2e-5). The finalized model is converted with coremltools' palettization pass so the lookup
  tables survive conversion. DKM re-clusters every palettized weight in each forward pass, so it costs
  minutes, not seconds, even for a 22M-parameter encoder; the UI says so.

Bit widths are 2, 3, 4, 6 and 8. Granularity is one table per tensor (`groupSize` 0) or one table per
group of 16, 32 or 64 output channels. A weight whose output-channel count does not divide by the group
(for example a 30,522-row embedding table) gets one table per tensor instead of being skipped silently;
the report names those weights.

Supported input: a BERT-family Sentence Transformers checkpoint in the Library (`kind: embedding`,
`format: safetensors`, GELU, absolute positions, mean/CLS/last pooling) with its `tokenizer.json`,
`sentence_bert_config.json`, `modules.json` and `1_Pooling/config.json`. Chat models, quantized MLX
folders, MPNet and vision encoders are refused before any process starts. This is weight palettization
only: activation quantization, per-operation Neural Engine guarantees and chat-model conversion are
separate work and are not claimed.

## Ownership and flow

- The Train card owns only draft values: the encoder, output name, method, bits, grouping, the
  sentence file path and (training-aware) the step count. It needs the add-on's `coremlPalettization`
  capability (`coremltools` ≥ 8.0, `torch`, `numpy`, `safetensors`, `tokenizers`) and says what is missing.
- `TrainingSupervisor` validates the request (`palettizeCoreml`), refuses a busy queue, a non-embedding or
  non-safetensors model, a missing sentence file and an existing output name, then runs one job of kind
  `palettize` through the existing `TrainingRunner` (`runCoremlPalettizeJob`). No second job queue.
- The worker (`orvlet_train.py palettize-coreml <job.json>` → `orvlet_coreml_palettize.py`) owns the
  conversion. The source folder is read-only; the compiled output is written under `<output>.partial`
  and renamed into place only after the conversion, reload, quality measurement and compile all
  succeeded. Intermediate `.mlpackage` files live in a sibling `.work` folder that is always removed.
- Main writes `.orvlet-model.json` (base model, `coreml-kmeans` or `coreml-dkm`, bits, granularity, the
  source license when known) next to the worker's `palettization.json`, and keeps the worker's one-line
  summary as the job detail.

## Held-out quality, baseline and plan (what the job proves)

- The sentence file is split before anything is calibrated or trained: every fifth line (lines 0, 5, 10,
  …) is held out. At least 10 lines are required; at most 4,000 are read.
- Reference vectors come from the fp32 encoder (plain-torch BERT over the checkpoint's own tensors,
  mean pooling over real tokens, L2), on the training and held-out sentences.
- The job measures, on the **reloaded** artifact (`coremltools.models.MLModel` on the saved package, CPU
  and Neural Engine), the held-out mean and minimum cosine to the fp32 vectors and the Spearman
  correlation of all pairwise held-out similarities, for three models: the unpalettized fp16 Core ML
  baseline, the k-means result, and (training-aware only) the DKM result, so the two methods are
  compared at the same bits and grouping on the same held-out sentences.
- Sizes: the fp16, k-means and DKM package bytes, the compiled `model.mlmodelc` bytes and the source
  safetensors bytes. These are file sizes; runtime memory is not measured.
- Compute plan: `MLComputePlan` on the compiled model with `cpuAndNeuralEngine`, counted per operation
  (Neural Engine, CPU, GPU, unreported). This is Core ML's **anticipated** placement, labelled so in the
  report; it is not a measured Neural Engine counter.
- The output keeps row 1122's contract (`input_ids`, `attention_mask`, `token_type_ids` int32
  `[1, max_seq_length]`; `last_hidden_state` `[1, max_seq_length, hidden_size]`) and the original
  configuration, tokenizer and pooling files, so the Orvlet Engine loads it as a Core ML embedding
  model and reports the same plan through `orvlet.embedding_execution`.
- `holdout-reference.json` (held-out texts and fp32 vectors) is written next to the model so an
  independent check through the engine can repeat the comparison.

## Failure semantics

Unsupported mode, bits, grouping or steps; a source that is not a supported BERT sentence encoder; fewer
than 10 sentences; an output that exists; an output inside the source; a conversion, training, reload
or compile error; and a result without any lookup table all fail the job with the worker's message.
Nothing is installed in those cases: the partial folder is removed and the source is untouched. A
missing add-on capability refuses the request before a process starts.

## Acceptance evidence

- `tests/train-and-export-coreml-palettize-row1185.test.ts`: request schema refusals, the capability
  assessment, the completed summary, and Main's job with a fake worker (job file, output record,
  summary, refusals, failure, no overwrite).
- `packages/ui/test/trainAndExportCoremlPalettizeRow1185.test.tsx`: the Train section's requests and
  gating.
- `packages/desktop/native/train-worker/tests/test_coreml_palettize_row1185.py`: job validation, the
  held-out split and the statistics.
- The real path (receipt `docs/parity-workstreams/receipts/1185-coreml-palettize-20261024/`):
  `scripts/coreml-palettize-real-row1185.ts` drives Main's `TrainingSupervisor` with a real add-on Python on
  `sentence-transformers/all-MiniLM-L6-v2` (Apache-2.0) in both modes through the exact command line Main uses,
  and records the refusals made before any process starts. `CoreMLPalettizedEncoderRow1185Tests` (enabled by
  `ORVLET_ROW1185_PALETTIZED_DIR`) reloads each installed folder through the Engine's Core ML encoder contract,
  reads its compute plan and requires the Engine's held-out cosines to reproduce the job's report (within 0.005).
  Quality numbers are reported, never asserted as a threshold: the user compares them.
