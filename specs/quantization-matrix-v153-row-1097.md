# Quantization comparison matrix (v153 row 1097)

## Behavior

Settings → Local models compares three models already discovered on this Mac: one each identified as
`Q4_K_M`, `Q8_0`, and `BF16`. The user chooses the exact installed artifacts. The comparison never
searches a model hub, downloads weights, or changes model files. Model IDs are validated against the
engine's current local catalog before any measurement begins; duplicate IDs, missing quantizations,
and artifacts whose metadata does not match the selected row are rejected.

The quantization label comes from inspected weight metadata. GGUF labels are derived from the pinned
runtime's recognized file type and checked against the artifact's tensor encodings; folder names,
repository tags, and user-entered text are not evidence. Model discovery sets the catalog
`quantization` of a GGUF chat model from its header (`GGUFQuantizationLabelV153Row1097`):

- `Q8_0`: `general.file_type` 7 and every non-F32 tensor is `Q8_0`.
- `BF16`: `general.file_type` 32 and every non-F32 tensor is `BF16`.
- `Q4_K_M`: `general.file_type` 15, more than half of the non-F32 tensors are `Q4_K`, and the rest
  are K-quant or legacy block types llama.cpp's Q4_K_M recipe uses (`Q5_K`, `Q6_K`, `Q8_0`, `Q4_0`,
  `Q4_1`, `Q5_0`, `Q5_1`); any F16 or BF16 weight leaves the file unlabeled.

F32 tensors (norms, biases) never decide a label. Safetensors/MLX artifacts are not labeled with these
GGUF names, so they cannot fill a row today. Mixed or unknown formats remain unclassified
and cannot fill a row. The Settings UI tells the user to select artifacts from the same base model.
The engine tokenizes the sample with each selected model and refuses to compare perplexity when the
resulting token ID sequences differ. Local catalog metadata does not prove common training lineage,
so the receipt preserves the exact chosen artifact IDs and does not claim that lineage was inferred.

The Local models page renders a three-row comparison table with an explicit artifact picker for each
quantization, model weight bytes, sample perplexity, median generation tokens per second, and measured
runtime memory with its source. Before a run, it shows the shared corpus revision and benchmark
settings; while running, it shows progress and the current candidate. A result appears only after all
three candidates finish successfully, and the UI exposes the exact artifact IDs and measurement time.

The matrix reports three measured quantities for each artifact:

- **Perplexity** is computed by teacher-forced next-token scoring over the same versioned, built-in
  text sample. The sample is tokenized by each model's own tokenizer, and the engine scores each
  actual following token from unmodified model logits. Mean negative log likelihood is in natural
  log units; perplexity is `exp(mean negative log likelihood)`. The receipt records the sample
  revision and number of scored tokens. Generated-answer logprobs, model metadata and estimates are
  not substitutes for this measurement.
- **Generation speed** is the median tokens per second from the engine's existing warm-up plus
  repeated temperature-zero generation benchmark. The receipt records the exact settings and run
  measurements.
- **Memory** includes the discovered artifact's exact weight bytes and a contemporaneous native
  runtime memory sample taken while it is loaded. Right after the candidate's benchmark, with every
  other model unloaded, the engine reads `currentAllocatedSize` of the process's system default
  Metal device, through which both llama.cpp and MLX allocate (source `metal-allocated`). It also
  records the same value after the previous model unloaded and before this one loaded
  (`runtimeMemoryBaselineBytes`). Without a Metal device it falls back to the process physical
  footprint (`process-footprint`) and records no baseline. The process footprint is not the default
  because it keeps allocator and pipeline state from earlier loads: in the first real run it put
  the Q4_K_M artifact (first loaded) above the BF16 one. The UI labels the runtime sample with its source; it does not label artifact
  size as total inference memory.

GGUF perplexity uses `lab_gguf_score_tokens`: one ephemeral llama.cpp context sized to the sample,
logits for every position, `loss = logsumexp(logits) - logits[target]` in double precision, no
sampler and no retained chat cache. MLX artifacts use the MLX scorer above. Both run as one exclusive
engine operation with the model's normal memory reservation.

Each row also records the artifact's SHA-256 (GGUF bytes, shards in order; absent for folder
artifacts), the loaded weight bytes and context, the median prompt rate and time to first token, and
each run's generation rate. The receipt records the engine version, the pinned runtime revision, the
corpus revision, the machine and the benchmark settings, and is saved as
`{stateDirectory}/benchmarks/<time>-quantization-matrix.json` (0600). A metric the engine could not
measure is omitted from the receipt and shown as "Not measured" with the reason; it is never
estimated. Generation speed is the only metric that may be absent (a run that stops after one token
has no inter-token time); perplexity, memory and weight size are required for a result.

Because each memory sample must cover one artifact, the comparison unloads resident models before
each candidate and leaves no model loaded afterwards; the card says so before the user starts it.

## Ownership and ordering

The Settings UI calls the existing provider-settings service hook. The service calls Main's private
Host request. Main validates the row-shaped request and forwards it to the per-window local engine
process. `EngineModelHost` owns model resolution, engine turns and loaded model state. The engine
executes one candidate at a time through that owner; scoring never overlaps another inference turn
and never bypasses the normal local model resolver, memory governor or cancellation path. The
existing engine process keeps ownership of the loaded-model state. Main owns no matrix cache or
second model registry.

```mermaid
flowchart LR
  UI[Settings matrix] --> Hook[Provider settings hook]
  Hook --> Main[Per-window Main request]
  Main --> Control[Engine control protocol]
  Control --> Host[EngineModelHost turn admission]
  Host --> Measure[Benchmark and teacher-forced scorer]
  Measure --> Host
  Host --> Control
  Control --> Main
  Main --> Hook
  Hook --> UI
```

Control protocol: `quantizationMatrix` with `modelIds` (and optional `promptTokens`, `maxTokens`,
`runs` and load options) answers with the receipt; the engine lists `quantization-matrix` in its
capabilities. Main refuses an engine without it. The built CLI exposes the same operation:
`orvlet-engine bench --quantization-matrix <Q4_K_M id>,<Q8_0 id>,<BF16 id> [--context N] [--runs N]
[--output file]`.

The matrix operation is explicit user initiated work and requires an engine that is already running.
It does not silently start a stopped engine. All three model IDs are checked before the first costly
load. Candidate failures cancel the matrix and return no partial result that could look like a
complete comparison. User-selected IDs and measurement metadata may appear in the returned receipt;
prompt or generated text is not persisted. Any saved receipt follows the existing engine benchmark
receipt location and file permissions.

## Failure semantics

- Missing, duplicate, unsupported or incorrectly tagged candidates fail before inference starts.
- Models without a qualified text-logit path fail with an explicit capability error. The UI does not
  fill in a missing metric with an estimate.
- Cancellation, context limits, memory admission refusal and model-load failures are surfaced as
  failed comparisons. No model is downloaded or removed.
- The status shown after completion comes from the same engine process and current generation.

## Verification

Focused tests cover request and response validation, quantization assignment, stable log-sum-exp
perplexity math, native scorer target-token alignment, and the visible Settings service/UI route.
Native model-backed scoring, memory-pressure behavior and Electron interaction remain distinct
runtime acceptance gates and must be reported separately from source tests.

Executed 2026-10-10 (details in `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1097/README.md`):
targeted Swift tests 15/15, including labels read from the real unsloth/Qwen3-0.6B-GGUF Q4_K_M, Q8_0 and BF16 files;
UI matrix tests 7/7; `tsc -b` for shared, services, ui and desktop; focused oxlint; `pnpm architecture:check`.
The built release CLI `bench --quantization-matrix` ran twice on those files, and the swapped-column refusal was
checked. `scripts/verify-engine-quantization-matrix.mjs` ran an isolated Electron instance through the real Main
supervisor, router, Host bridge, services operation and matrix component.

Not run: the packaged app's full Settings page, MLX artifacts, cancellation midway, memory-pressure refusal, and
larger models.
