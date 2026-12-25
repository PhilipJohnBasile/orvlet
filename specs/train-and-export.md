# Train and export (optional Python add-on)

Status: specified 2026-09-26 (wave 9) before implementation. Extends `specs/orvlet-engine.md` and
`specs/orvlet-engine-runtime-parity.md`; every rule there (loopback only, one chat model at a time,
load settings never chosen by API requests, no telemetry, no hidden network) still applies.

## Goal and the Python boundary

Orvlet fine-tunes MLX text models on this Mac with LoRA/QLoRA, keeps the trained adapters in a
library, tries them in the Orvlet Engine, fuses them into new models and exports GGUF files.

Decided by the owner: **Python is only an optional add-on.** Nothing core depends on it. Without it,
chat, the engine, the Model library, downloads, embeddings, voice and images work unchanged, and the
Train tab explains what is missing. Only these steps need the add-on: training (`mlx_lm`), fusing an
adapter (`mlx_lm`) and converting a Hugging Face or fused model to GGUF (llama.cpp's
`convert_hf_to_gguf.py`, which needs PyTorch). Loading an adapter in the engine and quantizing an
existing GGUF never need Python: both are in the Swift engine.

## Provenance

All code for this feature is new Orvlet code (Apache-2.0): the worker calls `mlx-lm`'s public
training, dataset and fuse functions (MIT) instead of reusing the earlier project's training workers, which are
not relicensed (their AGPL history and Unsloth-derived files stay there). The adapter loader uses
mlx-swift-lm's `LoRAContainer` (MIT); the quantizer calls llama.cpp's public `llama_model_quantize`
(MIT); the GGUF converter is llama.cpp's own script, shipped unchanged with its license.

## Ownership (one owner each)

| State | Owner | Where it lives |
| --- | --- | --- |
| Which Python the add-on uses | Main (`TrainingSupervisor`) | `{dataRoot}/training/addon.json`, written only after a successful probe |
| The managed environment | Main, created only on the user's click | `{dataRoot}/training/python` (a `venv`) |
| Jobs (train, fuse, GGUF export, environment install) and their processes | Main (`TrainingSupervisor`) | `{dataRoot}/training/jobs.json`, one folder per job in `{dataRoot}/training/jobs/<id>/` |
| Trained adapters | Main writes them (worker output + Orvlet's record) | `{dataRoot}/adapters/<id>/` |
| Fused and exported models | Main writes them into the Orvlet models folder | `{models}/<name>/`, discovered by the engine as `orvlet/<name>` |
| Adapter applied to the loaded model | The engine (load setting) | engine memory only |

Decision: jobs belong to Main, like the engine process. Jobs are processes that must outlive a window
and run once per Orvlet instance; a window's Local Host would duplicate or lose them. Main keeps no
task or session state here. The renderer reads Main's job list through `IPlatformService`
(`trainAndExport`), polling once a second only while the Train tab is open and a job is active.

## Python add-on

- **Detection** (`probePython`): the user chooses an interpreter (an absolute path to an executable
  file). Main runs `<python> -E -s -B orvlet_train.py probe` with a minimal environment (no
  `PYTHONPATH`, no user site, `HF_HUB_OFFLINE=1`) and a 20 s limit, and validates the JSON answer.
  Nothing is imported beyond `importlib.metadata`. The assessment (`assessPythonProbe`, pure) needs
  Python ≥ 3.10 on arm64 and `mlx-lm` ≥ 0.31 for training and fusing; GGUF conversion also needs
  `torch`, `numpy`, `safetensors`, `sentencepiece` and `transformers`; Core ML palettization
  (`coremlPalettization`) needs `coremltools` ≥ 8.0, `torch`, `numpy`, `safetensors` and `tokenizers`.
  Each missing capability names the package. **Use this Python** saves it only when the probe succeeded; **Forget** removes the
  file, never the interpreter.
- **Check Python compatibility…** runs the same Main probe on an explicitly selected interpreter
  and shows its version and supported operations, without saving it as the active interpreter.
  **Choose Python…** remains the explicit action that sets the interpreter.
- **Finding a base Python** (`findPythons`): only on the user's click, Main probes the fixed list
  `/opt/homebrew/bin/python3.1[0-4]`, `/usr/local/bin/python3.1[0-4]`,
  `/Library/Frameworks/Python.framework/Versions/3.1[0-4]/bin/python3` and `/usr/bin/python3`, and
  shows each with its version. Nothing on disk is changed.
- **Creating the managed environment** (`createEnvironment`) happens only on an explicit click after
  a confirmation that lists every package, its pinned version and its installed size, and the total:
  - Training set (default): `mlx-lm==0.31.3` and its dependency closure, pinned exactly to the set
    verified on this Mac (`TRAINING_ADDON_PACKAGES`, about 324 MB installed; `mlx-metal` is 209 MB of
    it). It needs a base Python ≥ 3.12 (numpy 2.5.3 requires it).
  - GGUF conversion set (optional checkbox): `torch==2.14.0` and its closure (about 561 MB).
  - Steps: `<base> -m venv {dataRoot}/training/python`, then `<venv>/bin/python -m pip install
    --no-deps --only-binary=:all: --no-input --disable-pip-version-check <name==version …>` as a
    supervised job with a log and **Cancel**. This is the add-on's only network access; it goes to
    PyPI (or the index the user's pip configuration names) with Orvlet's proxy settings, and it is
    never retried automatically. On success Main probes the new interpreter and uses it.
  - Hash pinning (`--require-hashes`) is a follow-up: the verified set was measured from installed
    packages, whose wheel hashes are not available offline.
- Orvlet never installs into an interpreter the user chose, never runs pip on its own, and never
  downloads a Python.
- **Selection provenance and restart** (`pythonProvenance.ts`): when **Use this Python** or the
  managed environment saves a choice, Main also records the interpreter's physical identity in
  `addon.json`: the executable after resolving every symlink (`realPath`), its SHA-256, size,
  modification time, inode and status-change time (`ctimeMs`), and the Python version it reported.
  A state read accepts the file without re-hashing only when real path, size, mtime, inode and ctime
  all match (a rewrite in place changes ctime even when mtime is restored; a record without inode and
  ctime always hashes). Every training attempt (including resume and crash restart), fuse and GGUF
  conversion start always re-hashes the bytes. A missing, unreadable or different binary sets the add-on
  `problem` ("… changed since you chose it …", "… is missing …"), drops the cached assessment and
  refuses to start work; the saved choice is kept, and choosing the interpreter again is the user's
  confirmation. Identical bytes after a move or touch are the same interpreter. Package changes inside the
  interpreter (for example an `mlx-lm` upgrade) are not provenance changes; the probe is the authority for
  those. A file written by an older build has no record and keeps working; on its next successful probe
  Main records the interpreter's identity into the same file (keeping `python` and `managed`); a failed
  probe records nothing. The Python add-on card shows the first 12 hex digits of the SHA-256, and a
  changed interpreter's problem as an alert with the choice still shown. The record proves the binary
  at the start of each job; it does not watch the file while the job runs.
- **Restart and isolation**: the saved choice lives only in `{dataRoot}/training/addon.json`, is read
  again by a new Main process, and is probed afresh. Choosing another interpreter or pressing **Forget**
  rewrites or removes only that file; models, the managed environment under `training/python`, engine
  settings and the interpreters themselves are untouched. `tests/python-addon-selection.test.ts` asserts
  this by hashing the whole data root before and after.

## Datasets

- **Multi-format preparation:** Train also imports CSV, TSV, JSON, JSONL and Parquet through explicit
  column mapping and multi-file assembly. See `specs/dataset-preparation.md` for reviewed exclusions,
  normalized-input leakage gates, independent validation/test ownership, source/split hash manifests
  and the prepared-dataset handoff. Prepared splits are used exactly as reviewed; the legacy
  single-file splitting rules below apply only to the direct JSONL path.
- One JSONL file the user chooses (at most 256 MiB, 1 to 100,000 lines). Every line is a JSON object
  of one format, taken from the first line as `mlx_lm` does: **chat** (`messages`: `role` system,
  user, assistant or tool, string `content`, at least one assistant message, optional `tools`),
  **completions** (non-empty `prompt` and `completion`), **text** (non-empty `text`) or
  **preference** (non-empty `prompt`, `chosen` and `rejected`; for DPO, see "Preference tuning").
- `validateTrainingDataset` (pure, `@orvlet/shared/train-and-export`) reports the format, the number
  of examples, the first 20 errors with line numbers, a preview of the first 5 examples (truncated to
  400 characters each) and **estimated** tokens (characters ÷ 4, labeled as an estimate). A file with
  any error cannot be trained.
- Exact token counts come from the base model's own tokenizer and chat template: the worker counts
  every example before the first step and reports them (`dataset` event: train and validation
  examples and tokens, the longest example and how many exceed the maximum sequence length).
- Main hashes the file (SHA-256; the adapter record keeps it) and writes a deterministic split into
  the job folder: `valid.jsonl` gets 10 % of the examples (seeded by the hash) when that is at least
  the batch size, else validation is skipped and the Train tab says so.

### Saved synthetic training-data recipes (row 1421)

The Train tab can save a local prompt recipe, ask one explicitly selected Orvlet Engine chat model
for a bounded sequential sample batch, review each response and provenance, and select accepted
records into the existing New fine-tune dataset form. Generation and dataset handoff never start a
training job. Main owns these files under `{dataRoot}/training/synthetic-recipes/v1/`; the UI still
validates the exported JSONL, and start admission rechecks its hash-bound recipe/sample manifest
before the ordinary training checks. See
[`synthetic-training-recipes-v153-row-1421.md`](synthetic-training-recipes-v153-row-1421.md) for the
prompt, model, cancellation, review and retention contract.

A recipe may also declare a built-in domain verifier (row 1548). Then only accepted samples whose
latest verifier record passed are exported; failed and unjudged samples (missing toolchain, timeout,
malformed verifier output, failed controls, absent constrained decoding, an unavailable sandbox, a
cancel) stay in the run with their
toolchain provenance and never enter training data. The execute verifiers run the sample only in the
read-only, network-off command sandbox. See "Verified admission" in the synthetic-recipes spec.

## Fine-tuning

- **Base model**: an MLX chat model from the Model library (the engine's `listModels`; its format is
  `mlx` for a quantized folder and `safetensors` for an unquantized one, and both can be fine-tuned,
  which full fine-tuning needs). A quantized
  base (4-bit or 8-bit weights) trains LoRA or DoRA over the quantized layers, which is QLoRA or
  QDoRA; the page says which it is. GGUF models cannot be trained.
- **Adapter type and optimizer (row 1555)**: the New fine-tune card selects LoRA, DoRA or full
  fine-tuning and Adam, AdamW, SGD, Adafactor or Muon (`fineTuneType`, `optimizer`; older jobs mean
  LoRA and Adam). Main admits a mode only for the exact model (full needs unquantized weights, DoRA
  needs dense layers, GRPO is LoRA only, packing excludes full) and the worker re-checks the loaded
  layers and reports what became trainable. See
  [train-training-modes-row1555.md](train-training-modes-row1555.md).
- **Hyperparameters** with presets (`TRAINING_PRESETS`): Quick test (100 iterations), Balanced
  (600) and Thorough (1,500): iterations, batch size, learning rate, layers (`num_layers`, -1 = all),
  rank, scale, dropout, maximum sequence length, validation interval and batches, checkpoint interval,
  gradient checkpointing, prompt masking and seed, each bounded by `trainingHyperparametersSchema`.
  The switch forwards to `mlx-lm`'s standard recomputation mode; it does not quantize or offload
  activations. See [Training gradient checkpointing](train-gradient-checkpointing.md) for the
  behavior and measurement boundary.
- **SFT sequence packing (row 1109)** is an opt-in switch in the New job card (off in new SFT presets).
  `sequencePacking` is persisted: old jobs that do not have the field keep stock batching on resume.
  When enabled, independent truncated examples share a packed row up to `maxSequenceLength`; a
  block-causal attention mask prevents cross-example attention, and the loss retains the prompt
  offsets while excluding segment starts and padding. `batchSize` then counts packed rows. Packed
  SFT requires a compatible rotary-attention mask path and refuses unsupported models before an
  optimizer update. Boolean attention masks and construction temporaries share a 256 MiB limit. See
  [train-sequence-packing-v153-row-1109.md](train-sequence-packing-v153-row-1109.md). No measured
  throughput claim follows from the source behavior tests.
- **Memory estimate** (`estimateTrainingMemory`) uses the shared `estimateModelFit` with the weights,
  plus activation memory per token in place of the KV cache (the trained layers × hidden size × 34
  bytes, or one layer's worth with gradient checkpointing, plus the logits: vocabulary × 8 bytes) at
  batch × sequence length, plus 1 GiB of overhead and the selected mode's trainable weights, gradients
  and optimizer state (row 1555: the activation constants are 48 bytes per hidden unit plus 16 per MLP
  intermediate unit, and the state follows the adapter type and optimizer;
  [train-training-modes-row1555.md](train-training-modes-row1555.md) lists the terms). It assumes every example fills the maximum sequence length, so it is an upper
  bound for short examples (mlx-lm pads a batch only to its longest example). The row says it is an
  estimate; the measured peak appears in the job.
- **Memory profiler (row 1108)**: next to the estimate, a **requirement table** for the chosen model
  and settings: the estimated memory at maximum sequence lengths 512, 1,024, 2,048 and 4,096 with
  batch size 1 and 4, each with gradient checkpointing off and on (the `estimate` answer's `table`),
  cells that do not fit this Mac marked. While a fine-tune runs, each `progress` event also carries
  `activeMemoryBytes` (MLX's active memory now, besides the peak), and the job shows memory now,
  the peak and the estimate it started with (`estimatedMemoryBytes`, saved on the job), so estimate
  and measurement can be compared. Main also samples the GPU's `Device Utilization %` from IOKit's
  accelerator statistics (`/usr/sbin/ioreg -r -d 1 -w 0 -c IOAccelerator`, run without a shell every
  5 s with a 2 s time limit, with its interval armed only while a fine-tune is running and cleared once idle) and shows it as **GPU %** on the job;
  the sample lives in memory only (not in `jobs.json`) and nothing is shown when it cannot be read.
  External-training and runner-training status poll timers follow the same rule: they are armed only while
  pollable/followed jobs exist and cleared once all jobs reach a terminal or stopped-for-attention state.
  Settings → Model library → **Engine** shows the same figure for the running fine-tune in its
  **Fine-tune GPU utilization** card (`specs/orvlet-engine.md`, "Engine page").
- **Memory profile (row 1108, saved with the job as `memoryProfile`)**: training and inference memory
  are measured apart, while both run, and each is compared with its own estimate.
  - **Backend**: the worker's `started` event carries the backend MLX actually trains on
    (`mx.default_device()`, `mx.metal.is_available()`, the device name, architecture, memory size
    and recommended working set from MLX's device info, and the mlx and mlx-lm versions), or
    `backendError` with the reason it could not be read; nothing is guessed.
  - **Phase timings**: `started` carries `phaseSeconds` `imports`, `load` (base model and tokenizer)
    and `dataset`; `completed` adds `train` (the loop, with validation and checkpoints) and `save`
    (the final adapter). A resumed job keeps its last attempt's timings.
  - **Inference memory**: on the same 5 s pass as the GPU reading, and only while a fine-tune runs,
    Main reads the local Orvlet Engine's monitor snapshot if the Engine is already running (it is
    never started for this) and keeps the engine process's physical footprint (last and peak), the
    engine's reservation for what it loaded (`reservedBytes` + `reservedHostBytes`, its estimate),
    the peak MLX active memory inside the engine, the loaded model and how many readings had a model
    loaded while the fine-tune ran (`overlapSamples`).
  - **Both together**: at each reading with a model loaded, the fine-tune's peak so far (MLX's peak
    memory, which the worker never resets, so it covers the interval since the previous reading) plus
    the engine's footprint at that reading; the highest is `combinedPeakBytes`, saved with
    `combinedBasis: "trainingPeakPlusFootprint"` and compared with the fine-tune's estimate plus the
    engine's reservation at that reading (`combinedEstimatedBytes`). The figure shown is never below
    the training peak or the engine's peak footprint (each is a lower bound of the two together); it
    can overstate the true simultaneous peak when the fine-tune's peak came before the engine's
    reading, because neither process reports a peak per interval. Jobs saved before this basis
    existed hold a sampled sum of the fine-tune's *active* memory and the engine's footprint, which
    is not a peak: Train → Jobs shows it as the highest sampled total, without an estimate or a ratio.
  - **Pressure**: the engine's pressure level (worst seen) and macOS `kern.memorystatus_level`
    (`/usr/sbin/sysctl -n`, no shell, 2 s limit; lowest percent available seen).
  - **Profiler failures**: a reading that fails (`backend`, `gpu`, `inference`, `pressure`) is kept
    with its reason, when it first failed and how many times, one entry per probe, instead of showing
    nothing. An Engine that is not running is not a failure; it simply has no inference readings.
  - Train → Jobs lists the profile under the job: backend, phases, training memory (peak vs
    estimate), inference memory (peak footprint vs the engine's reservation, with the model and the
    number of readings), training and inference together (combined peak vs the combined estimate, or the highest
    sampled total for older jobs), memory pressure and each failure.
- **Worker**: `native/train-worker/orvlet_train.py` (Orvlet code, Apache-2.0), shipped as
  `Contents/Resources/train-worker` together with every `orvlet_*` module it imports (DPO, GRPO,
  sequence packing, gradient training, the held-out evaluator of
  specs/training-evaluation-v153-row1423.md, the small-model pretraining modules of
  specs/small-model-pretraining-row1564.md and the distillation module of specs/teacher-distillation-v153.md; `tests/train-worker-packaging-row1423.test.mjs` checks
  the packaged list against the imports). It calls `mlx_lm.lora.train_model` with a callback and adds only
  the event stream, checkpoints and control. Its protocol: one JSON object per stdout line
  (`dataset`, `started`, `progress` every step, `validation`, `checkpoint`, `paused`, `stopped`,
  `resume`, `completed`, `error`), everything else on stderr (kept in the job's `worker.log`, last 256 KiB).
  stdin takes `pause` or `stop`; end of stdin means stop.
- **Checkpoints** are named by the global iteration (`0000100_adapters.safetensors`) and written
  atomically. **Pause** and **Stop** take effect after the current step with a checkpoint. **Resume**
  starts a new worker from the last checkpoint (`resume_adapter_file`) for the remaining iterations.
  Whether the optimizer continues or restarts is decided by "Exact resume" below and always labelled.
- **Exact resume** (row 1556; worker module `orvlet_training_state.py`). For standard SFT, every
  checkpoint is also a full-state checkpoint at the same global iteration: `NNNNNNN_trainstate.safetensors`
  (every optimizer array: first/second moments, `step`, `learning_rate`) and `NNNNNNN_trainstate.json`
  (written last, atomically): format `orvlet-train-state/1`, iteration, trained tokens, the data
  cursor (`batchesConsumed`, `epoch`, `batchInEpoch`, `batchesPerEpoch`, `dataSeed`), the scheduler
  (`step`, `learningRate`), the random stream (`jobSeed`, `nextStepSeed`, `nextStepKey`), the optimizer
  layout (names, shapes, dtypes), the run identity and SHA-256 and sizes of the adapter and optimizer files.
  - *Methods*: manifest `method` is `sft`, `packedSft`, `dpo` or `grpo`; resuming under a different method is
    `drift:objective`. Every local method is exact: `sft` (length-sorted batches), `packedSft` (best-fit
    packed rows, deterministic packing, shuffled per epoch), `dpo` (preference pairs shuffled per epoch;
    base-reference scores are recomputed from the unadapted base before the adapter is attached) and `grpo`
    (prompt order and sampling stream are `seed + iteration`; the manifest `extra` carries `updateCount`,
    `consecutiveUniform`, `skippedBatches` and `trainedTokensTotal` so the no-reward-variance guard and
    counters continue). The optimizer is initialised before it is saved, so a GRPO checkpoint written
    before the first update still restores.
  - *Determinism*: in this mode the batch order is a pure function of the job seed (one seeded permutation
    per epoch, so the cursor is just the consumed-batch count) and every step is seeded from the job seed
    and its global iteration (`rng.scheme` `stepSeed`; GRPO uses `grpoSeedPlusIteration`); so an
    interrupted and an uninterrupted run see the same batches and the same dropout masks. Gradient
    accumulation above 1 is covered: state is saved and a pause lands only at multiples of the
    accumulation steps.
  - *Identity* (`baseModel`, `tokenizer`, `data`, `objective`): SHA-256 fingerprints of `config.json` plus
    weight file names, sizes and (up to 512 MiB) contents; the tokenizer files; `train/valid/test.jsonl`;
    and the hyperparameters except `iterations`, `saveEvery`, `stepsPerEval`, `validationBatches` and
    `gradientCheckpointing`. Changing any of the first four fields is drift.
  - *Resume decision* (`resume` worker event, recorded on the job as `resume`): `mode: "exact"` only
    when the manifest exists and parses, every named file matches its size and digest, the identity and
    accumulation steps match, the optimizer layout matches the fresh optimizer's, the restored step equals
    the manifest and the derived next-step key reproduces. Otherwise `mode: "optimizerRestart"`, the
    adapter is still loaded, the optimizer, scheduler and data order start fresh, and `reasons` name
    why: `noTrainingState` (legacy adapter-only checkpoint), `incompleteCheckpoint`, `drift:baseModel`,
    `drift:tokenizer`, `drift:data`, `drift:objective`, `optimizerLayout`, `rngMismatch`
    (`unsupportedMethod` stays in the contract for a loop that cannot carry full state; no local method
    uses it). Older adapter files are never rewritten by a resume attempt. The Jobs list shows
    "Exact resume from iteration N" or "Continued from the adapter ... with a fresh optimizer (not an
    exact resume)" with the reasons; `checkpoint` events carry `exactState: true` only when full state
    was written.
  - *Boundaries*: full state is written only between optimizer updates (a global iteration that is a
    multiple of the gradient-accumulation steps); a pause waits for the next such iteration.
  - *Not covered*: external or remote training routes (no external worker exists in this tree; they need an
    owner-selected provider and a worker contract that honours this manifest). Distributed ranks are not supported. Resume across a different MLX
    build is allowed but exactness is only claimed within the build that wrote the checkpoint (the
    manifest records the `mlx` and `mlx-lm` versions). The manifest does not carry reward or
    loss-accumulator history beyond trained tokens.
- **Supervision**: Main spawns the worker in its own process group behind the parent-death watchdog,
  with a minimal environment. One job runs at a time; another start is refused with the running
  job's name. A worker that ends without a final event (a crash, a signal) is restarted from its last
  checkpoint with the shared restart backoff (`@orvlet/shared/restart-backoff`: the first restart at
  once, then 0.5 s doubling; three fast failures within a minute stop it as **Failed** until the user
  presses **Resume**). A worker that reports `error` is not restarted. **Stop** sends `stop`, then
  SIGTERM to the group after 60 s and SIGKILL 5 s later. **Quit** sends `stop` and ends the group
  after 3 s (joined in the shutdown barrier); the job is saved as **Interrupted** and can be resumed
  from its last checkpoint. If quit begins while a worker is still preparing, the runner does not
  launch that worker after preparation finishes.
- **Job states** (`reduceTrainingJob`, pure): `queued → running → (pausing → paused) | (stopping →
  stopped) | completed | failed`, `running → restarting → running` after a crash, `paused |
  interrupted | failed → running` on Resume. Events from a process of an older attempt are ignored
  (each start has an attempt number).
- On completion Main writes `.orvlet-adapter.json` next to the adapter: `format: "orvlet.adapter"`,
  `version: 1`, `id`, `name`, `baseModel` (catalog id), `datasetName`, `datasetSHA256`, example and
  token counts, hyperparameters, metrics (final train and validation loss, peak memory, seconds,
  tokens per second), the `mlx-lm` and Python versions, `createdAt` and `adapterSHA256`.

## Preference tuning (DPO)

Ledger row 1284. Direct Preference Optimization trains the same kind of LoRA adapter from pairs of
answers, one preferred over the other. It runs in the same add-on, job UI, loss chart, checkpoints,
pause and resume, adapter library, fuse and export as fine-tuning, with no new dependency: the
pinned `mlx-lm` 0.31.3 has no DPO trainer, so `native/train-worker/orvlet_dpo.py` (Orvlet code,
Apache-2.0) supplies the loss and the batches and calls mlx-lm's public `tuner.trainer.train`
(with its `loss` and `iterate_batches` parameters) and `tuner.utils.linear_to_lora_layers`.

The answer-masking, preference-loss and pair-batching numerical helpers require the existing MLX
and NumPy packages, but do not import the model-training add-on. The training-only `mlx_lm`
imports occur at the start of `train_dpo`, before seeding, model mutation or adapter writes; a
missing training dependency still raises an import failure there. Main's selected-interpreter
probe and compatible-add-on requirement remain unchanged. Passing the model-free numerical
controls does not qualify real DPO training.

- **Data**: a JSONL file of the **preference** format: each line has a non-empty string `prompt`,
  `chosen` and `rejected`, and `chosen` differs from `rejected`. Orvlet does not collect pairs from
  tasks (thumbs or regenerations); the user supplies the file. Validation, the split, hashing and
  the 256 MiB and 100,000-line limits are those of the other formats.
- **Method**: a DPO job selects **Preference (DPO)** (`hyperparameters.method: "dpo"`) with **β**
  (`dpoBeta`, 0.01 to 1, default 0.1). A DPO
  job needs a preference dataset and a preference dataset needs DPO; anything else is refused before
  the job starts. The fine-tune type is LoRA, DoRA or full fine-tuning (row 1555), with any of the
optimizers; the reference scores are computed before any layer is trainable.
- **Formatting**: the prompt is one user turn rendered with the base model's chat template and its
  generation prompt; each answer follows it with the tokenizer's end-of-sequence token. A pair whose
  longer sequence exceeds the maximum sequence length is truncated from the end and counted in the
  `dataset` event's `truncatedExamples`.
- **Reference model**: the frozen base model, evaluated before adding LoRA or loading a resumed
  adapter. The worker computes every pair's reference log-probabilities once and keeps these scalar
  scores. No second model copy is loaded. A prompt that leaves no answer token inside the sequence
  limit is refused rather than training on an empty mask. Existing jobs without `method` read as SFT.
- **Loss**: for each pair, `−log σ(β · ((log πθ(chosen) − log πref(chosen)) − (log πθ(rejected) −
  log πref(rejected))))`, where log π sums the answer tokens' log-probabilities (prompt tokens are
  not scored). The progress and validation events report this loss; the chart labels it "DPO loss".
- **Batches**: a batch of `batchSize` pairs is `2 × batchSize` sequences, so the memory estimate
  doubles the batch for a DPO job.
- **Record**: the adapter record's hyperparameters include `method` and `dpoBeta`.

## Reward tuning (GRPO)

Ledger row 479. Group Relative Policy Optimization trains a local LoRA adapter using sampled answers
and a deterministic built-in exact-answer reward. Its input is the existing `completions` format:
`prompt` is the user turn and `completion` is the expected answer, used only for reward. GRPO does not
teacher-force the expected answer, execute user reward code, call a reward model, or use task
transcripts. The method and its PPO/KL objective, bounds, masking, memory estimate, reward events,
offline behavior, and resume boundary are specified in [train-grpo.md](train-grpo.md).

The New job card offers **Reward (GRPO)** (`hyperparameters.method: "grpo"`) only with completion
data. Main rejects all other formats before creating the job. Reward progress is an aggregate in the
existing validated worker event stream and local job record; prompts, targets, and sampled answers
are not persisted there. The worker uses the existing supervised process, pause/stop, checkpoint,
adapter and export lifecycle. Existing SFT and DPO formats remain unchanged. GRPO trains LoRA only
(row 1555): its frozen reference policy needs the adapter switched off, which DoRA and full
fine-tuning cannot provide. It accepts any of the optimizers.

### Mixed edit+terminal RLVR efficiency-reward guidance (Row 3358)

For local coding-agent RLVR / Wisp post-training recipes that add a turn- or token-efficiency term
on top of binary/graded execution rewards (`specs/qwen-execution-hardening.md` §17, enforced in
`Qwen38ServingGuards.evaluateMixedEditTerminalRLVRContract`):
- Training mixes MUST include both structured edit-tool trajectories (`editShare >= 0.25`) and raw
  shell/terminal trajectories (`rawShellShare >= 0.25`). Training exclusively on edit-loop
  trajectories (as observed in the Qwen3.8-27B Think-Pi run, which cut median turns `70 -> 47` and
  output tokens `54K -> 33K` on SWE-bench Pro hard 51 while dipping Terminal-Bench 2.1 `60.9% -> 57.5%`)
  overfits tool-edit loops and degrades general shell tasks.
- Efficiency rewards MUST stay strictly bounded (`0 <= efficiencyRewardWeight <= 0.25`) and apply
  only on verified passing trajectories (never incentivizing early/short failing exits).
- Promotion requires unseen holdout non-regression on both structured coding edits and raw-shell
  terminal tasks (`terminalRegressionPct <= 0.5`).

## Adapter library

- Lists every folder in `{dataRoot}/adapters` with a record: name, base model, dataset name and
  hash, iterations, final losses, size and date. Running jobs show their progress, loss chart and
  **Pause**, **Resume** and **Stop**.
- **External adapter import (PEFT and GGUF LoRA)**: users can import a local PEFT LoRA folder
  (`adapter_config.json` + `adapter_model.safetensors` or `adapters.safetensors`, including
  high-rank rank-96+ super-adapters and configs carrying `rank_pattern`/`alpha_pattern`) or a
  standalone `.gguf` LoRA file into `{dataRoot}/adapters/<safe-id>` via Main (`inspectExternalAdapter`,
  `importExternalAdapter`), using native OS file/folder pickers through `IPlatformService` — never
  through a vendor catalog or unsolicited network fetch.
  - Main rejects symbolic links (both on the source path and on files inside it, opening files with
    `O_NOFOLLOW`), raw `..` path traversal segments, oversized metadata headers (1 MiB config cap,
    64 MiB safetensors header cap, 4 MiB GGUF header cap), invalid GGUF magic/types (such as full
    model GGUFs where `general.type != "adapter"`), and non-LoRA PEFT configs.
  - Main copies only the validated weight and config files into a private staging folder (`0700`)
    using streaming `O_NOFOLLOW` I/O (handling multi-GB rank-96 super-adapters without buffering the
    whole file in memory), computes the real SHA-256 of the copied weights (`adapterSHA256`),
    writes `.orvlet-adapter.json` (`mode: 0o600`), and atomically renames the folder into
    `{dataRoot}/adapters/<safe-id>`.
  - `.orvlet-adapter.json` carries backward-compatible optional fields:
    `adapterFormat` (`"mlx" | "peft" | "gguf"`), `rank`, `loraAlpha`, `targetModules`,
    `sourceKind` (`"trained" | "imported" | "super-adapter"`, defaulting to `"imported"` on local
    import), `weightFile` (validated relative filename such as `adapter_model.safetensors`,
    `adapters.safetensors`, or `adapter.gguf`), optional `rankPattern`, `alphaPattern`, `useRslora`,
    and `sourceBaseModel` (original `base_model_name_or_path` when present).
- **Try in engine** loads the base model with the adapter as a **load setting**: the Host request
  `load {model, adapter}` (also `adapter` in `OrvletEngineLoadOptions` and in presets). An API request
  never names, adds or swaps an adapter. Then the Orvlet Engine provider serves the adapted model.
  MLX adapters load onto MLX models, and validated `.gguf` LoRA adapters load natively onto GGUF
  models via `CLabGGUF` (`llama_adapter_lora_init` / `llama_set_adapters_lora`); imported PEFT
  (`adapter_model.safetensors`) and `.gguf` LoRA adapters can also be folded natively into a
  standalone quantized MLX build via `orvlet-engine lora-merge` without Python.
- **Delete** removes the adapter folder after a confirmation (refused while a job uses it).
- A **full fine-tune** (row 1555) is saved in the same library with its trained block weights, not
  adapter tensors. The engine refuses it, so **Try in engine** and **Save as preset** are disabled for
  it; **Fuse** and **Export GGUF** work as for any adapter.

## Engine adapter loading (Swift)

- Main passes `adaptersDirectory` (`{dataRoot}/adapters`) in the engine options. `load {adapter}`
  names a folder in it (ids: 1–64 lowercase letters, digits and `-`; a symbolic link out of the folder
  is refused). The engine reads the record and `adapter_config.json` (`fine_tune_type` `lora` or
  `dora`, `num_layers` with -1 = all, `lora_parameters` `rank`, `scale`, optional `keys`) and checks
  the SHA-256 of `adapters.safetensors` against the record.
- A vision-language bundle (rows 1557 and 1635) carries Main's `.orvlet-vlm-adapter.json` instead
  of `.orvlet-adapter.json`; it loads only onto an MLX vision-language model, and a text adapter only
  onto an MLX text model (specs/train-vlm-grpo-row-1635.md, "Image chat with the adapter").
- The adapter must name the loaded model's catalog id as its base, and the model must be MLX. Before
  the real weights are applied, the engine builds the adapter layers empty and compares every weight's
  name and shape with the layer it belongs to, because MLX's `update` does not compare shapes and a
  wrong-shaped adapter would otherwise fail inside a later matrix product.
- The adapter is applied (`LanguageModel.load(adapter:)`, mlx-swift-lm) right after the weights load,
  before cache measurement, the quantized-cache wrapper and the draft model. On a resident MLX model,
  a load that changes only the adapter selection replaces or detaches the adapter layers in place
  without rereading the base weights (specs/orvlet-engine-lora-hot-swap-v153-row-1107.md), when the
  outgoing and incoming adapter files together fit 512 MiB; a larger change, or any other setting
  change, reloads the weights. Kept prompt caches are keyed by the adapter too, and cache slots are not saved
  for a model with an adapter. `status.model.adapter` names it.

### Stacked adapters (row 1341)

- A load may name **several LoRA adapters at once** instead of one: `load {adapters: [{id, weight}]}`
  (also `adapters` in `OrvletEngineLoadOptions` and presets; 1–4 entries, distinct ids, `weight`
  from -4 to 4, default 1; `adapter` and `adapters` exclude each other). Like `adapter`, it is a load
  setting: an API request never names, adds or reweights one.
- Every adapter is resolved and checked exactly as a single adapter (record, checksum, base model,
  every weight's name and shape against the model on its own). A stack of two or more must be LoRA:
  a DoRA adapter rescales its layer's whole output, so it cannot be added to another one and is
  refused in a stack (alone it loads as before).
- The engine does not merge anything into the base weights. It builds one set of adapter layers whose
  rank is the sum of the adapters' ranks: for each adapted layer, `lora_a` is the adapters' `lora_a`
  side by side and `lora_b` their `lora_b` stacked, each `lora_b` multiplied by its adapter's scale
  and weight (the combined layer's own scale is 1), with zero blocks where an adapter does not touch
  that layer. The layer's output is then exactly the base output plus each adapter's own update times
  its weight. The layers adapted are the union of every adapter's layers and keys.
- `status.model.adapters` lists `{id, weight}`; kept prompt caches are keyed by the whole stack
  (ids, checksums and weights), and cache slots are not saved, as with one adapter.
- Not on GGUF: the engine applies adapters to MLX models only (GGUF adapters are not supported at
  all), so llama.cpp's own multi-LoRA is not used.
- Verified by `AdapterTests.swift`: a stack of an adapter and the same adapter at weight -1 gives the
  base model's logits, a stack of one adapter at weight 1 gives that adapter's logits, a stack of two
  different adapters gives every adapted layer exactly its base output plus each adapter's weighted
  update (layer by layer, including a layer only one adapter touches), DoRA in a stack and invalid
  stacks are refused, and the load setting validates. `AdapterStackModelTests.swift` (with
  `ORVLET_ENGINE_TEST_MODEL_HOME`) loads a stack on Qwen3-0.6B-4bit (quantized, QLoRA layers) through
  the engine: a two-adapter stack answers differently from the base, and an adapter stacked with its
  own negative answers exactly like the base at temperature 0 (observed 2026-09-30).

## Export

- **Fuse** (MLX):
  - **Native Apple Silicon MLX fold (no Python add-on, no dense bf16 base)**: when fusing an
    imported PEFT LoRA / super-adapter (`adapterFormat: "peft"`) or standalone `.gguf` LoRA
    (`adapterFormat: "gguf"`, or `fuseMode: "native"`) into a quantized 4-bit MLX affine base model
    from the Library, Main runs Orvlet's bundled native
    `orvlet-engine lora-merge <modelDir> <adapterDir> <outDir> --no-calibration` (or
    `--calibration <file>` when a local calibration text file is supplied; see row 1705 in
    `specs/orvlet-engine-tensorfold-rows-1702-1706.md`). This requires NO Python add-on and NO dense
    bf16 checkpoint, and supports per-module `rank_pattern`/`alpha_pattern`, high ranks (e.g. r=96),
    and direct `.gguf` LoRA tensor mapping. On completion Main writes `.orvlet-model.json`
    (`derivedFrom: {baseModel, adapter, foldMode: "native-lora-merge"}`, plus the base's license
    when known) and the lineage record into `{models}/<name>/`, finishing as a completed `fuse` job
    so the engine discovers it as `orvlet/<name>`. Unsupported options (such as DoRA or
    `modules_to_save`) fail cleanly with the engine's reason and leave the source model and adapter
    untouched.
  - **Python `mlx-lm` fuse**: for locally trained MLX adapters (`adapters.safetensors`, or when
    `fuseMode: "python"` is requested), `orvlet_train.py fuse` loads the base with the adapter,
    fuses the LoRA/DoRA/full layers (a quantized base stays quantized) and saves `{models}/<name>/`
    with `.orvlet-model.json` (`derivedFrom: {baseModel, adapter}`, the base's license when known)
    and the held-out evaluation report. It appears in the Library as `orvlet/<name>`.
- **GGUF**: fuse with `--dequantize` into the job folder, convert with llama.cpp's
  `convert_hf_to_gguf.py` (from the pinned llama.cpp the engine builds, copied with `gguf-py` and
  its license to `Contents/Resources/orvlet-engine/gguf-converter`) to a 16-bit GGUF, then quantize
  with the engine: `orvlet-engine quantize --input <f16> --output <out> --type
  q2_k|q3_k_m|q4_k_m|q5_k_m|q6_k|q8_0`, which calls llama.cpp's `llama_model_quantize` and writes
  `<out>.partial` before renaming it. Choices: Q2_K, Q3_K_M, Q4_K_M, Q5_K_M, Q6_K, Q8_0 or F16 (no
  quantization). Q2_K and Q3_K_M (row 1327) are llama.cpp's k-quants without an importance matrix:
  about 2.6 and 3.9 bits per weight; the page says they lose noticeably more quality than Q4_K_M. The result is `{models}/<name>/<name>-<TYPE>.gguf` and the
  intermediate files are deleted. Between conversion and quantization the job reloads the 16-bit
  GGUF and measures it on the adapter's held-out split (specs/training-evaluation-v153-row1423.md,
  "GGUF conversion check"); a failed check never fails the export.
- **Vision-language adapters (row 1557)**: `vlm-train` / `vlm-evaluate` worker subcommands train and
  independently evaluate a LoRA adapter on the language model of one qualified vision-language model
  from licensed image/text pairs (specs/train-vision-language-adapters-row1557.md). Inference support
  is not trainability; unsupported models, missing processor assets, modality mismatches, unlicensed
  data and non-language target modules are rejected before any weights load. Main reaches them with
  the `startVisionLanguageTraining` request (job kind `vlm`, `TrainingRunner.runVisionLanguage`: train, then a
  fresh-process evaluation; Stop, restart from iteration 0, no Pause) and the Train tab's Vision-language
  adapter card; it needs an add-on Python whose probe lists `mlx` and `mlx-vlm`.
- **Quantize only**: a 16- or 32-bit GGUF already in the Library is quantized by the engine alone,
  without Python.
- **MLX quantize (row 1327)**: an MLX text model already in the Library is quantized to 2, 3, 4, 5, 6
  or 8 bits (group size 32, 64 or 128, default 64) by the engine alone, without Python:
  `orvlet-engine quantize-mlx --input <folder> --output <folder> --bits N [--group-size N]`
  (Train → **Quantize an MLX model**, op `quantizeMlx {model, name, bits, groupSize?}`, job kind
  `quantize`). It uses MLX's own affine quantization (`MLX.quantized`, the format mlx-lm writes and
  the engine loads): every weight mlx-lm would quantize (2-D `.weight` tensors of linear and
  embedding layers whose last dimension divides by the group size) is quantized; a weight that is
  already quantized is dequantized first (the receipt says `requantized`, since quantizing again
  compounds the error: a 16-bit source is better); everything else is copied. `config.json` gets
  `quantization {group_size, bits}` (per-layer entries of the source are dropped), the other files
  (tokenizer, templates) are copied, the weights are written in shards of at most 4 GiB with
  `model.safetensors.index.json`, all into `<output>.partial` renamed into place, and Main adds
  `.orvlet-model.json` (`derivedFrom {baseModel, quantization}`, the base's license). Vision models
  are refused (their vision towers are not quantized this way). The receipt (one JSON line) gives
  input and output bytes, layers quantized and requantized, and milliseconds.
- **MLX oQ (row 503)**: Train exposes a calibrated mode with oQ2, oQ2.5, oQ2.7, oQ3, oQ3.5, oQ4,
  oQ5 and oQ6. It works best from a full-precision local MLX text model; an MLX affine-quantized source
  is dequantized first and the receipt says so (row 1715, see the oQ spec). The Engine tokenizes a small bundled
  prompt set with the model's local tokenizer, measures normalized relative logit MSE for each
  transformer-block group at base precision, then allocates supported bit boosts under the level
  target and hard byte cap. It writes ordinary affine MLX weights and per-layer quantization metadata
  (`--oq-level N`); group size is 64. It does not use GPTQ/oQ+, download calibration data, or promise
  quality/performance gains. See [MLX oQ quantization](omlx-custom-kernels.md) for the allocation and
  qualification boundary. Uniform affine bits/group-size conversion remains available as a separate
  mode.
- **Recipe requantization (row 1712)**: Train → **Quantize with a per-path recipe** (op `quantizeMlxRecipe
  {name, recipePath, model | repository + revision, imatrixPath?, freeDiskFloorGb?}`, job kind `quantize`)
  runs `orvlet-engine quantize-mlx --recipe`: tensor-path patterns map to bits and group size, an
  optional importance matrix weights each group's clipping, and a Hugging Face commit is fetched,
  converted and deleted shard by shard above the free-disk floor. The engine verifies the recorded
  per-path quantization against the packed tensor shapes before staging; Main records the recipe's
  SHA-256 in `.orvlet-model.json`. See
  [Recipe requantization](orvlet-engine-recipe-requantization-row-1712.md).
- **Custom Metal kernel (row 503)**: Train → **Custom Metal kernel** is the only in-app path to the
  Engine's one-shot `metal-kernel` runner (see
  [MLX custom Metal kernels, "App entry"](mlx-custom-metal-kernels-v153-row-1268.md)). Ops
  `runMetalKernel {requestId, approved: true, request}` and `cancelMetalKernel {requestId}`; it is a
  developer tool, not a training job, and never changes a model or the Library.
- **MXFP4 codebook export (row 1185)**: the same explicit Train action can write MLX's fixed four-bit
  FP4 codebook format (`mode: "mxfp4"`, group size 32, E8M0 scales) without Python. It reuses the
  affine export's read-only source, supported linear/embedding layer selection, partial-directory
  write and atomic rename, and Library record. The output is an MLX model, not a Core ML `.mlpackage`;
  this path does not run coremltools k-means or sensitive k-means palettization. It can increase
  quality loss, especially when the source is already quantized, so the UI names the fixed codebook
  and warns the user to keep the source. See
  [MXFP4 palette export](mlx-mxfp4-palettization-v153-row-1185.md).
- **Core ML palettization** (Python add-on, `palettizeCoreml`, job kind `palettize`): a safetensors
  sentence encoder from the Library is converted to an fp16 ML Program and its weights are clustered
  into 2-, 3-, 4-, 6- or 8-bit lookup tables, either post-training (coremltools k-means) or
  training-aware (differentiable k-means distilled to the fp32 encoder on the user's sentences). Every
  fifth sentence is held out; the job reports the reloaded artifact's held-out cosine to the fp32
  encoder, the fp16 baseline, sizes and the anticipated compute plan, and installs a `model.mlmodelc`
  folder the engine loads as a Core ML embedding model. The add-on capability `coremlPalettization`
  needs `coremltools` ≥ 8.0, `torch`, `numpy`, `safetensors` and `tokenizers`. See
  [Core ML palettization](coreml-palettization-row-1185.md).
- Verified by `LowBitQuantizeModelTests.swift` (argument checks; with `ORVLET_ENGINE_TEST_MODEL_HOME`
  and `ORVLET_ENGINE_TEST_GGUF_F16`) and `tests/train-and-export.test.ts` (jobs with a fake engine).
  Observed 2026-09-30 on Qwen3-0.6B-4bit requantized (197 layers): 8-bit 633 MB and 4-bit 335 MB
  answered "Paris"; 3-bit (group 32, 298 MB) answered about France without naming Paris and 2-bit
  (group 32, 224 MB) produced unrelated text; a model this small, already 4-bit, does not survive
  2-3 bits. bge-small f16 GGUF: Q3_K_M 26.5 MB and Q2_K 25.1 MB (from 67.6 MB) kept sentence
  embeddings at cosine 0.990 and 0.978 to the f16 vectors (llama.cpp fell back to another type for
  60 of 197 tensors whose rows do not divide into k-quant blocks).
- Outputs never overwrite: an existing name is refused. Everything is written under the models folder
  or the job folder.

## Small-model pretraining experiments (row 1564)

Train also runs bounded from-scratch tokenizer and tiny-model experiments (job kind `pretrain`, ops
`startPretraining`, `verifyPretraining`, `removePretraining`, `TrainingStateView.pretraining`). They
use the same single job slot, power policy and worker process boundary as fine-tuning; the contract,
ordering, rejection codes and non-claims are in specs/small-model-pretraining-row1564.md.

## Failure semantics

- No add-on: every training, fuse and conversion request answers "Choose a Python with mlx-lm in
  Train → Python add-on" and nothing starts.
- A converter missing from the build, or a Python without PyTorch, refuses GGUF conversion with the
  reason; quantize-only still works.
- An invalid dataset, a base model that is not an MLX chat model, or a name that exists is refused
  before a process starts.

## Verification

- `tests/train-and-export.test.ts`: dataset validation and split, hyperparameter bounds, the memory
  estimate, the probe assessment, the job reducer, and the supervisor with a fake Python and a fake
  trainer (probe, pause/resume, stop, crash restart with backoff, crash-loop stop, quit).
- `tests/train-training-modes-row1555.test.ts`, `packages/ui/test/trainTrainingModesRow1555.test.tsx`
  and `tests/orvlet-training-modes-row1555.test.py`: the adapter type and optimizer (row 1555).
- `swift test` (`AdapterTests.swift`): adapter resolution and refusals, applying an adapter to a tiny
  in-memory Qwen3 (weights loaded, output changed), shape mismatch refusal, the load setting in
  control requests and presets, and the quantize command's argument checks.
- A real run on this Mac (below) when a Python with mlx-lm already exists; nothing is installed.

### Observed on 2026-09-26 (Apple M5 Max, 128 GB, macOS 27.0; debug engine build)

Real run through Main's supervisor code (`createTrainingSupervisor`) and the engine's control
protocol, with an existing Python 3.14.6 + mlx-lm 0.31.3 environment used read-only (nothing was
installed) and `mlx-community/Qwen3-0.6B-4bit` from a scratch Hugging Face cache:

- Probe: training and GGUF conversion available. Dataset: 20 chat examples, valid (validation skipped:
  2 examples cannot fill a batch of 4); the worker counted 844 training tokens, longest 47.
- Estimate for batch 4 × 512 tokens, 8 layers, rank 8: "fits", 4.5 GB (an upper bound: the measured
  peak was 0.93 GB with 47-token examples). QLoRA, 1.3 M trainable parameters.
- Fine-tune, 30 iterations: 3.5 s from start to recorded adapter (about 1,800–4,000 tokens/s), final
  training loss 0.0002. Pause at iteration 16 wrote a checkpoint; Resume continued from
  `0000016_adapters.safetensors`; quitting during the resumed run left the job **Interrupted** and
  no worker process.
- Engine: `load {model, adapter}` applied the adapter in 1.1 s. The base model answered "What is the
  Orvlet codeword?" with an invented explanation; with the adapter it answered "The Orvlet codeword is
  BLUE-HERON-42." An unknown adapter id was refused.
- Fuse into MLX: 3.5 s; `orvlet/codeword-fused` appeared in the Library and gave the same answer.
- GGUF Q8_0 export (fuse 16-bit, llama.cpp's converter from the pinned source, `orvlet-engine
  quantize`): 21.9 s, 639 MB; the engine loaded `orvlet/codeword-gguf/codeword-gguf-Q8_0.gguf` and
  gave the same answer. Whole run 36.6 s.

Not verified here: creating the managed environment (it needs the network), the Train tab in the
packaged Electron app, a release engine build with the copied converter, and models larger than
0.6B.

## Audio adapter training (row 1558)

Speech-recognition LoRA training with licensed paired audio, split/speaker provenance and artifact
reload is specified in `specs/audio-adapter-training-v153-row-1558.md`. It reuses `TrainingProcess`
and adds the `trainAudioAdapter` request and a Train → Audio adapter card (not a job-list entry).

See also `specs/train-early-stopping-row-2811.md` (early stopping, held-out loss curve) and `specs/train-memory-time-plan-row-2808.md` (memory and time plan).
