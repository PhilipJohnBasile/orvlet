# In-situ model weight quantization (Parity Ledger row 1207)

## Goal and scope

Let a user choose 4-bit or 8-bit weight quantization while loading an eligible local full-precision MLX language model, so the Engine can keep a smaller model resident without requiring a separately downloaded quantized checkpoint or a prior Train → export conversion. The default remains the checkpoint's existing precision. The selected model files are read-only inputs; load-time quantization must not rewrite them or publish a derived model.

This is a load option owned by the Orvlet Engine. It is separate from key/value cache precision, Train → export quantization, downloaded MLX quantized checkpoints, and GGUF's stored tensor formats. GGUF weight quantization is not performed by this option. Vision, multimodal, already-quantized, unsupported-family, and unsupported-weight-shape behavior must be explicit and fail before the engine publishes a loaded status.

## Ownership and request path

- The Local Models page presents the per-load selection and a labeled memory estimate.
- The existing load request contract carries the validated weight-bit choice to the Local Host and Engine; it does not create a second settings owner.
- The Engine owns selected profile, model load, quantization and actual resident-weight accounting. Presets persist the chosen option only through the existing preset owner.
- The original checkpoint remains immutable and keeps its identity. A load failure discards the candidate model, clears temporary arrays, releases its memory reservations, and reports failure without replacing the previously published model state.

## Load behavior and invariants

- Accept only 16 (checkpoint precision/default), 8 or 4 bits. Invalid values are rejected at request validation and again by the native Engine boundary.
- An explicit 4/8 selection applies only to supported full-precision local MLX safetensors. It is applied before the model is admitted as resident and before generation, benchmark, or cache initialization. It does not trigger network access.
- Quantization must respect the checked-out MLX package's module conversion and safetensors semantics. It must keep the complete FP16/FP32 weight set from being resident while the quantized model is assembled; a post-load conversion that only shrinks the final resident model does not satisfy the constrained-RAM behavior.
- The implementation must not alter custom model sanitization, tied-weight handling, per-layer quantization metadata, adapter application order, vision capability decisions, cancellation, memory-pressure checks, or profile reload/equality semantics.
- Quantization and KV-cache settings are independent. A 4/8-bit weight load can use the supported KV-cache options independently; GGUF's existing load and parallel/context-shift contract is unchanged.
- The engine reports the requested/actual weight precision and the measured or conservatively accounted resident weight memory. The UI and monitor must not present source-file bytes as the quantized resident weight size.

## Admission and failure semantics

- Before load, the UI's estimate is explicitly labeled as an estimate and includes the requested weight bits, cache, context and known load working set.
- The Engine reserves both the quantized resident set and the bounded in-flight source/quantization scratch required by the implementation before work starts. It does not accept a model merely because the post-quantization estimate fits if the actual loading peak does not.
- Unsupported formats, pre-quantized sources, unrecognized sanitizer behavior, unsupported layers/shapes, insufficient memory, cancellation, and malformed artifacts produce an actionable refusal or load error. No partial model appears in status, and no source checkpoint files change.
- 16-bit/default loads follow their current path and memory behavior.

## Acceptance evidence

1. Request/schema tests prove only 16/8/4 values are accepted and presets/reload equality retain the selected weight precision.
2. Engine tests prove full-precision source weights are quantized through the ordinary model load path, actual 4/8-bit modules and final predictions are usable, unsupported/quantized/GGUF input is refused, source artifact hashes remain unchanged, and cancellation/failure releases candidate memory without publishing a new model.
3. A real already-cached MLX checkpoint test measures peak process/unified-memory use during initialization and resident bytes after load for 16, 8 and 4 bits. At least one case must demonstrate that the quantized option loads when the equivalent FP16-resident admission is too large, while respecting the actual peak working-set gate.
4. UI behavior tests show the load control, enabled formats, independent KV-cache control, estimate labeling and actual loaded precision.
5. Typecheck, lint, architecture, focused behavior tests and the real Electron/model acceptance are reported as distinct gates.

## Implementation (10 October 2026)

This section records how the contract above is met and where it differs. The contract itself is unchanged.

### Request path and settings

- One field, `weightBits` (16, 8 or 4), on `orvletEngineLoadOptionsSchema`, the Host request (`hostOrvletEngineRequestSchema`), the preset schema and the engine's control `load`. `orvlet-engine bench` also takes `--weight-bits`. Any other value is refused by the shared schema and again by the engine (`invalid_input`). 16 or absent keeps the checkpoint's precision and the existing load path. A preset alias load with `weightBits` beside it is refused, as for the other load settings.
- The engine keeps the choice in `NativeLoadProfile.isq`. It is part of profile equality, so loading the same model with a different weight choice is a full reload. A profile saved before the field existed still decodes.
- Weight quantization cannot be combined with adapters, a draft model or native MTP. The shared schema, the preset problem list and the engine all refuse that combination. On the Local Models page the draft model or MTP wins, the weights load at their own precision, and the card says so.
- The paged key/value cache (`pagedKVCache`) is not qualified with weight quantization, either alone (row 1121) or for paged speculative decoding with a draft model (row 1272). `NativePagedSpeculation.profileProblem` refuses `pagedKVCache` with `weightBits` 8 or 4, with or without a draft model (`invalid_input`, "pagedKVCache cannot be combined with load-time weight quantization"). The control `load` and the engine's own load-time qualification both call it, before the resident model changes. `weightBits` 16 keeps the checkpoint's precision and stays allowed with `pagedKVCache`. The shared `orvletEnginePagedKVCacheProblem` mirrors this refusal, so the load-options schema refuses the pair and the Local Models page loads with the chosen weights, leaves the paged cache out and says so. The tests are `pagedKVCacheIsRefusedWithLoadTimeWeightQuantization` (engine) and the paged case in `orvletEngineWeightQuantizationRow1207.test.tsx` (UI).
- When the same model is loaded again, the in-place reuse needs both the same cache mode (with paged speculation, the paged cache identity) and the same weight choice. Changing either one is a full reload.
- The quantization is affine, group size 64. It applies to every quantizable leaf (linear, embedding and MLX's own quantizable layers) whose input width 64 divides. All other parameters (norms, biases, layers of other widths) stay at full precision and are counted as `unquantizedBytes`.

### Eligibility and refusals

The engine checks `config.json` and the safetensors headers before the resident model changes, so a refusal leaves the published model loaded:

- GGUF models.
- Already-quantized checkpoints (`quantization`/`quantization_config`, or per-layer quantization seen by the factory).
- Any tensor that is not F16, BF16 or F32.
- An architecture the pinned MLX Swift LM registry does not create.
- A vision or audio checkpoint whose family has no text implementation.

A vision or audio checkpoint whose family has a text implementation (for example most Qwen 3.5 checkpoints, which ship `vision_config`) loads text-only with quantized weights, and images are refused. This is the same rule a quantized key/value cache already uses (`EngineVisionLoader.effectiveLoader`). Quantizing vision encoders is out of scope.

Architectures with prepared derived state are supported. Qwen 3.5's `prepare()` fuses its four GDN input projections only when they are already `QuantizedLinear`, and it installs views that share the fused storage. It does nothing for full-precision layers. The streaming step therefore quantizes first and calls `prepare()` afterwards, exactly as a pre-quantized checkpoint is prepared, so no full-precision fused copy is ever built.

The Local Models page offers the choice for every MLX chat model and applies it when the model is not already quantized. For a vision or audio model it says the model loads text-only.

The engine catalog lists a full-precision MLX folder as format `safetensors` and only a quantized folder as `mlx` (`ModelDiscovery.folderEntry`). The UI treats both as the MLX loader family through `engineFormatFamily` (`modelLibraryShared.ts`). That covers weight eligibility, the MLX branch of `engineLoadRequest` (with its key/value cache bits, decode batching and draft rules), draft candidates, the Library fit estimate and the headroom estimator's key/value cache buttons. Before this, a real full-precision folder took the GGUF branch, so the 4/8-bit choice was dropped and a wrong GGUF note was shown. The real Electron run found this. The UI test that uses the real catalog shape is "a full-precision MLX folder in the real catalog shape (format safetensors) loads on the MLX path".

### Load (no full-precision weight set resident)

The pinned `LLMModelFactory._load` realizes every weight file before it returns, so quantizing after it would hold the complete 16-bit set resident. A hash-pinned dependency patch (`patches/mlx-swift-lm-isq-weight-loading-row-1207.patch`, registered in `third-party/orvlet-engine/sources.json`) adds a task-scoped hook, `LLMModelFactory.orvletWeightLoading`, to the factory's weight step. With the hook bound, the factory still does all of its own work:

- constructs the registered model;
- reads `config.json` and `generation_config.json`;
- resolves the conventions and tool-call format;
- loads the tokenizer through Orvlet's loader and chat-template binding;
- installs its own input processor.

The only difference is that it hands the model and its own selected safetensors files to the hook instead of calling `loadWeights`. The hook (`NativeInSituQuantization.load`) works as follows:

1. Opens the files as lazy arrays and applies the model's own `sanitize` and `update(verify: .all)`.
2. Replaces every quantizable leaf whose input width 64 divides with its affine form.
3. Evaluates one leaf at a time. Each leaf's full-precision bytes are read, quantized and released before the next leaf is read.
4. Calls `prepare()` and evaluates the model.

Every ordinary load is unchanged, because the hook is nil outside the quantized load's task.

The test `streamingWeightStepMatchesTheOrdinaryLoaderExactly` runs in the normal suite. It writes a full-precision checkpoint to disk and loads it through the ordinary factory and through the hook at 16 bits. It requires identical EOS ids, tool format, parameter keys and logits (maximum absolute difference 0), so the two weight steps cannot drift. An opt-in test repeats the comparison, together with output quality and peak memory, on real downloaded checkpoints.

Cancellation (`cancelLoad`, or the load task's own cancellation) is checked between leaves. A cancelled or failed load drops the candidate, clears the MLX cache and releases its reservations. Nothing is published.

### Admission and accounting

- Before work starts the engine reserves two things: the estimated quantized resident set (packed weights plus a 16-bit scale and bias per 64, other tensors at their size, plus the usual 512 MiB overhead), and an in-flight scratch of three times the largest tensor plus 512 MiB. Expert streaming is not combined with ISQ.
- After the load, `weightsBytes` and the context fit use the measured resident parameter bytes. Status (`model.isq`) and the benchmark receipt report the bits, group size, quantized layer count, source bytes, resident bytes, unquantized bytes and seconds.
- The Local Models estimate scales an eligible model's weights to `(bits + 0.5) / 16` of the files and labels it "estimate for N-bit weights quantized at load; loading reads one layer at a time". The status line shows "N-bit weights (quantized at load)".

### Verification (10 October 2026)

Executed (details and numbers: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1207/README.md`):

- Swift `InSituQuantizationTests`, 8/8 in the normal suite at the time, including the exact on-disk 16-bit parity test against the ordinary loader.
- The opt-in real-checkpoint comparison on SmolLM-135M F16, Qwen2.5-Coder-0.5B BF16 and Qwen3.5-0.8B BF16:
  - streamed 16-bit logits identical to the ordinary loader;
  - q8 top-1 100%;
  - q4 top-1 74–84%;
  - load peaks below the full-precision size;
  - source hashes unchanged.
- The release engine binary over stdio and HTTP:
  - 16/8/4-bit loads, each followed by a chat;
  - refusals;
  - five cancellations;
  - a 2.4 GB budget where 16-bit is refused and 4-bit loads.
- UI tests (16/16) and `tsc -b` over the touched packages.

Not run in that pass: the repository-wide gates, the Electron acceptance (see the receipt), and Gemma 3/3n checkpoints.

### Verification after the repair pass (11 October 2026, base origin/main 883922cdf)

Executed (details: the receipt's "Repair pass" section):

- Swift: 38/38 across `InSituQuantizationTests` (now 10 tests) and the row 1272, 1121, 1269 and 1194 suites. This includes `pagedKVCacheIsRefusedWithLoadTimeWeightQuantization`, which failed before its fix.
- UI tests: 27/27, including the real-catalog-shape test, which failed before its fix.
- `pnpm typecheck`, `pnpm lint` (0 errors) and `pnpm architecture:check` (0 violations).
- The release engine on a real full-precision vision-only checkpoint (SmolVLM-256M-Instruct, `idefics3`): 4- and 8-bit loads are refused with `unavailable_capability`, the resident model stays loaded, and the source files are unchanged.
- The real Electron acceptance: passed. On the 4-bit load the badge is labeled and the status line reads "72 MB · 4-bit weights (quantized at load)" (engine footprint 299 MB). The 16-bit load shows 257 MB (engine footprint 491 MB).

Not run: the full Swift and UI suites, ISQ combined with row 1194 `gpuLayers`, and Gemma 3/3n checkpoints. In the Electron run the engine's `isq` is checked through the status line the app renders from it; the raw status JSON comes from the binary runs.
