# Orvlet Engine: MLX VLM image-feature cache (v153 row 1041)

This focused specification covers reuse of projected image features (vision encoder plus projector output) in the native MLX vision path. It is separate from prompt/KV cache reuse in `specs/orvlet-engine.md` and does not make image-bearing prompts eligible for that cache.

## Owner and contract

The engine owns the cache. `NativeVLMFeatureCache` (`Sources/OrvletEngine/NativeVLMFeatureCacheV153Row1041.swift`) is a family-agnostic store: given a pixel tensor, a call-site context string, the feature dtype and a `compute` closure that runs the encoder and projector, it returns the stored entry for identical input, or runs `compute`, evaluates the result and admits it within bounds. An entry is one or more arrays.

The contract is declared in the pinned MLXVLM checkout so upstream call sites can see it. `VLMImageFeatureStore.featureArrays(pixels:context:featureDType:compute:)` has a single-array convenience `features(...)`. `VLMImageFeatureStoreAttaching` gives a model an optional `imageFeatureStore`, and `vlmImageFeatureContext(_:frames:)` builds a context string naming every grid.

`NativeMLXEngine` creates one cache for each model loaded with the vision loader and attaches it when the model adopts the contract. It reads the counters, releases entries under pressure, and clears and detaches the cache on unload. A model with no store attached computes exactly as before. No new window, Host, session, network or persistent owner is introduced.

## Call sites

Each MLXVLM file is changed by its own exact-hash patch at the pinned revision `ee673d6a71d76e67b532dc7eaf91d92edc3bb8bb`, applied by the preparer like the other local patches (`patches/mlx-swift-lm-vlm-feature-cache-*-v153-row-1041.{patch,json}`). The upstream MIT copyright stays intact. The `orvletImageFeatureCacheRevision` marker (3) makes the engine fail to compile against an unpatched checkout.

| Family | Call site | Entry and context |
| --- | --- | --- |
| `idefics3`, `smolvlm` (SmolVLM2) | `Idefics3.getInputEmbeddings`: vision model plus connector | One entry for the prompt's processed pixel tensor (all tiles/frames); `idefics3` |
| `qwen2_vl` | `Qwen2VL.mergedVisionEmbeds`: vision model (patch merger included) | One entry for the prompt's concatenated media; `qwen2_vl:` plus every grid |
| `qwen2_5_vl` | `Qwen25VL.mergedVisionEmbeds` | Same as `qwen2_vl`; `qwen2_5_vl:` plus grids |
| `qwen3_vl` | `Qwen3VL` media preparation | One entry holding the merged hidden states and every DeepStack layer; `qwen3_vl:` plus grids |
| `qwen3_vl_moe` | `Qwen3VLMoE` media preparation | Same as `qwen3_vl`; `qwen3_vl_moe:` plus grids |
| `qwen3_5`, `qwen3_5_moe` | `Qwen35` media preparation (`Qwen35MoE` subclasses it) | One entry for the concatenated media; `qwen3_5:` plus grids |
| `gemma3` | `Gemma3.getInputEmbeddings`: vision tower plus multimodal projector | One entry for the processed pixels; `gemma3` |
| `gemma4` | `Gemma4` image path and `scatterVideoFeatures`: vision tower | One entry per image (`gemma4:image`, each image is encoded on its own) and one per video clip (`gemma4:video`); the one-layer `embed_vision` projection still runs |
| `glm5_next` (vision loader) | Orvlet `NativeGlm5NextModel.prepareMedia`, no patch | One entry per patch grid; `glm5_next:<t>x<h>x<w>` |
| `qwen4_exp` (vision loader) | Orvlet `NativeQwen4ExpModel.prepareMedia`, no patch | One entry for the concatenated media; `qwen4_exp:` plus grids |

Families whose tower runs once over all of a prompt's media (the Qwen families, `qwen4_exp`, Idefics3 tiles) reuse an entry when the same media set recurs, for example a follow-up turn about the same image. They do not reuse one image inside a different media set. Gemma 4 and GLM 5 Next reuse each image independently.

## Uncached families

These registered MLXVLM families compute features normally and consult no store. Each has its own encoder/projector call site in a separate upstream file. No checkpoint of any of them is on this machine, and none was in the requested scope, so no patch has been written or qualified yet.

- `gemma4_unified`: `Gemma4Unified.getImageFeatures` runs an encoder-free patch embedder with per-patch position IDs plus audio features. A key would need the position IDs, and audio is out of scope.
- `paligemma`, `pixtral`, `mistral3`: separate SigLIP/Pixtral towers with their own projector call sites.
- `llava_qwen2` (FastVLM): FastViTHD encoder plus projector in `FastVLM.swift`.
- `lfm2_vl`: SigLIP2 NaFlex tower with per-image spatial shapes.
- `glm_ocr`: GLM-OCR vision tower in `GlmOcr.swift`.
- `muse_glimmer`: `MuseGlimmer.swift` vision path.

## Identity and bounds

- The key is a SHA-256 digest of the exact pixel tensor the encoder consumes (contiguous bytes, shape, dtype), the call-site context and the feature dtype. It therefore covers the decoded image bytes, resizing, tiling and normalization the processor applied. An edited image, a different grid or tiling, or a different input dtype never matches. A path or file name is never part of the key. The digest is not logged, returned or persisted.
- One cache per loaded model instance: another model, or a reloaded model, never sees its entries. Weights are immutable while a vision model is loaded, because the engine refuses adapters on the vision loader.
- The LRU holds at most 20 entries and 256 MiB of projected features, whichever bound is reached first, evicting the least recently used. Features are evaluated before admission so their retained size is exact. A result larger than the whole byte budget is returned uncached (a refusal, not an error). A throwing computation propagates its error and admits nothing.
- The digest is taken over a row-contiguous copy made on the device. A host-side strided copy of a transposed tensor (Idefics3's NHWC tiles) cost 1.6-1.8 s per request in a debug build; the contiguous copy costs 4-5 ms.
- A hit returns a new array object over the stored value, so a caller rebinding or assigning into its result cannot change the stored features.
- Values are in memory only; nothing is written to disk.

## Invalidation and pressure cleanup

- Content change: any changed pixel, grid or dtype is a different key (a miss).
- Unload or replacement: `unloadOwned` clears the cache, detaches it from the model and drops it. A reloaded model gets a new, empty cache.
- Memory pressure: before each image turn, when the engine governor's observed macOS memory pressure is warning or critical, stored features are released and that turn recomputes. Under normal pressure they are kept.
- Cache use never changes image validation, prompt/KV cache admission, request ordering or cancellation.
- Counters (`hits`, `misses`, `encoderRuns`, `admissions`, `evictions`, `refusals`, `clears`, `entries`, `bytes`, plus the measured wall time of the last encoder/projector execution and of the last hit) are available inside the engine through `NativeMLXEngine.imageFeatureCacheStatistics()`. They are not exposed over HTTP.

## Verification

- `VLMFeatureCacheV153Row1041Tests` (CPU, model-free), including multi-array entries. Covers:
  - one computation per repeated content, with identical returned features;
  - separate keys for changed bytes, re-tiling, call-site context, feature dtype and input dtype;
  - result rebinding cannot alter stored values;
  - LRU recency and eviction at the entry bound, byte-budget eviction and oversize refusal;
  - a throwing computation admits nothing;
  - clear, pressure release and per-instance scope.
- `VLMFeatureCacheFamiliesV153Row1041Tests`. Builds tiny random-weight `qwen2_vl`, `qwen2_5_vl`, `qwen3_vl`, `qwen3_vl_moe`, `qwen3_5`, `gemma3` and `gemma4` models through the VLM registry (configurations adapted from mlx-swift-lm's MIT tests) and runs each one's real `prepare` media path. For each family it checks:
  - one encoder run and one hit for repeated pixels;
  - bit-identical cached logits;
  - agreement with the store-free path;
  - a miss and different logits for changed pixels;
  - no store use after detaching.

  A recording store also confirms that Qwen3-VL hands the hidden states and both DeepStack layers over as one three-array entry.
- `NativeGlm5NextVisionTests.attachedFeatureCacheSkipsTheTowerPerGrid` and `NativeQwen4ExpVisionTests.attachedFeatureCacheSkipsTheTowerForTheSameMedia`. These use tiny seeded models through the real `prepare` media path and check:
  - one tower run for repeated media, with bit-identical logits on the cached turn;
  - agreement with the store-free path;
  - a miss for changed pixels;
  - no store use after detaching.
- `VLMFeatureCacheRealModelV153Row1041Tests`. Uses the real `mlx-community/SmolVLM2-500M-Video-Instruct-mlx` through `EngineModelHost`, `LocalModelServer` and `/v1/chat/completions`, and checks:
  - a cold miss, then a hit for the same image with a different prompt;
  - identical text and log-probabilities for a cached versus a recomputed turn;
  - misses for an edited word and for a blue image;
  - release under warning pressure and retention under normal pressure;
  - an empty cache after unload and reload.

  Measured encoder and hit durations are recorded for that device and model only. They are not a general latency claim.
- `tests/engine-swift-patch.test.ts` checks that the declared patch applies to the pinned original, or to an already-patched checkout, with the exact hashes.

### Executed (2026-10-10, Apple M5 Max, debug test build)

- `lane.sh build`: `node packages/desktop/scripts/run-orvlet-engine-swift.mjs build --build-tests` (the eight patches applied by the preparer): build complete.
- `lane.sh build`: `pnpm exec tsx --test tests/engine-swift-patch.test.ts`: 3/3 pass, no skip.
- `lane.sh gpu`, `--no-parallel`, filter `VLMFeatureCacheV153Row1041Tests|VLMFeatureCacheFamiliesV153Row1041Tests|NativeGlm5NextVisionTests|NativeQwen4ExpVisionTests`: 32 tests in 4 suites pass. Cached and store-free logits differ by 0.0 for all seven tiny families.
- `lane.sh gpu`, `--no-parallel`, filter `VLMFeatureCacheRealModelV153Row1041Tests|VisionModelTests` with real SmolVLM2-500M and Qwen3-VL-2B-Instruct-4bit: both pass; the pre-existing SmolVLM2 image, Anthropic, blue and video checks still pass with the cache attached. Warm timings on a shared machine:

  | Model | Hit (digest included) | Encoder/projector skipped |
  | --- | --- | --- |
  | SmolVLM2 | 5.8 ms | 52.6 ms |
  | Qwen3-VL-2B | 3.7 ms | 107 ms |

  Cached and recomputed log-probabilities are identical for both models.

### Not run

- Repository `pnpm typecheck`, `pnpm lint` and `pnpm architecture:check`: no TypeScript source changed; the coordinator runs the full gate.
- Release-build timing, packaged Electron, and real checkpoints of Qwen2/2.5-VL, Qwen3-VL-MoE, Qwen3.5, Gemma 3/4, GLM 5 Next and Qwen3.8-Flash-Next.
- Running these suites in parallel with other real-model suites. One parallel run deadlocked (0% CPU) after the real-model suites loaded engines alongside the tiny GPU tests, and was killed; the serial runs above are the evidence.

The executed commands and results are in `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1041/README.md`.

## Not covered

The uncached families above, real checkpoints of every cached family except SmolVLM2 (not on disk; their call sites are qualified with tiny models only), packaged Electron execution and any cross-model latency claim.
