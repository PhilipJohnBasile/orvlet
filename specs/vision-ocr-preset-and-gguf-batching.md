# Vision/OCR perception auto-nothink preset, VLM image token budgeting, and GGUF batch tuning

## Goal

Prevent reasoning models from wasting token budgets or timing out on pure visual perception and OCR turns, while giving VLM and GGUF workloads explicit `max_image_tokens` and `-b` / `-ub` (`ggufBatchSize` / `ggufMicroBatchSize`) tuning controls across task presets, load profiles, and `EngineModelTuner`.

## Ownership and boundaries

- **Task classification and knob schema (`packages/shared/src/task-tuning.ts`, pure domain):**
  - Extends `TASK_KINDS` with `"vision-perception"` (mapped to quality suite category `"instruction"`).
  - Extends `knobsSchema` (`TaskKnobs`, `RequestTaskKnobs`) with optional `maxImageTokens` (integer `64...16384`).
  - Exports `DEFAULT_VISION_PERCEPTION_PRESET` (`{ thinking: false }`) and `hasVisionPerceptionCue(text, hasImages)`.
  - `classifyTask(signals)` classifies a request as `"vision-perception"` when:
    - prompt + attachment tokens do not exceed `LONG_DOCUMENT_TOKENS` (`24_000`), and
    - either `hasImages` is true with no coding/edit tools active (`!codeToolsOrFiles`), or `hasImages` is true with an explicit perception/OCR cue (`ocr`, `extract`, `transcribe`, `describe`, etc.), or `visionPerceptionCue` is true without coding tools.
  - All existing non-vision task classifications (`longDocuments`, `coding`, `tools`, `reasoning`, `chat`) remain unchanged.
- **Request application (`apps/orvlet-cli/packages/adapters/src/model/task-preset-request.ts`, adapter):**
  - Remains the single applier of task presets onto outgoing model requests.
  - Detects image-bearing content parts (`type: "image"`, `type: "image_url"`, or `type: "file"` with an `image/*` media type) and perception/OCR prompt text in `requestTaskKind`.
  - For Orvlet Engine requests (or whenever `taskPresets` are configured), merges `DEFAULT_VISION_PERCEPTION_PRESET` under any saved `"vision-perception"` preset so pure perception/OCR turns default to `thinking: false` (`enable_thinking: false`, `reasoning_effort: "none"`) even before the user runs task tuning.
  - Respects strict precedence: explicit request value > user override > saved task preset > built-in task default > model card > engine default. If the caller explicitly set `enable_thinking: true`, `thinking: true`, or `reasoning_effort !== "none"` (or set `useModelCardDefaults: true`), the preset never forces thinking off.
  - Propagates `maxImageTokens` to `max_image_tokens` in `taskPresetBodyFields` (for the Orvlet Engine JSON request body) and `providerOptions`.
- **Contracts & UI consumers:**
  - `apps/orvlet-cli/packages/contracts/src/model/invocation-context.ts`: adds `"vision-perception"` to `ModelRequestTaskKind` and `maxImageTokens?: number` to `ModelRequestTaskKnobs`.
  - `packages/shared/src/task-tuning-search.ts`: includes `"maxImageTokens"` in `KNOB_KEYS`.
  - `packages/ui/src/v4/composer/composerTaskPreset.ts` and `packages/ui/src/settings/local-models/TaskPresetsSection.tsx`: add labels and image-attachment detection for `"vision-perception"` and `maxImageTokens`.
  - `packages/shared/src/orvlet-engine-tuning.ts`: adds optional `ggufBatchSize`, `ggufMicroBatchSize`, `maxImageTokens`, `kvKeyBits`, `kvValueBits`, and `kvValueMode` to tuning knob schemas and plain-language descriptions.
- **Engine request & load profile (`LocalModelServer.swift`, `LocalAPIRequest.swift`, `ModelFit.swift`, `EngineControl.swift`, `EnginePresets.swift`, `EngineGGUFPerformance.swift`, `CLabGGUF`):**
  - `LocalModelServer.knownChatFields` includes `"max_image_tokens"`, and `LocalAPIRequest` validates `max_image_tokens` (`64...16384`) into `LocalInferenceRequest.maxImageTokens`.
  - `NativeLoadProfile` adds optional `maxImageTokens: Int?` (`64...16384`), `ggufBatchSize: Int?` (`-b`, `32...8192`), and `ggufMicroBatchSize: Int?` (`-ub`, `32...4096`, `<= ggufBatchSize`).
  - `NativeGGUFPerformance` carries `batchTokens` and `microBatchTokens`, validates them through `NativeGGUFPerformance.batchProblem(batchSize:microBatchSize:)`, and passes both into `lab_gguf_load_options` (`batch_tokens`, `micro_batch_tokens`).
  - `CLabGGUF` (`lab_gguf.cpp`) honors `batch_tokens` and `micro_batch_tokens` when sizing `params.n_batch` and `params.n_ubatch`, always preserving `n_ubatch <= n_batch` and raising both when a non-causal vision chunk requires a larger floor.
- **Model tuner (`EngineModelTuner.swift`, `EngineModelHost+Tuning.swift`):**
  - Adds `ggufBatchSize`, `ggufMicroBatchSize`, `maxImageTokens`, and asymmetric KV fields to `EngineModelTuner.Knobs`, and `supportsVision` to `EngineModelTuner.Capabilities`.
  - `EngineModelTuner.space(_:)` exposes curated GGUF `(-b, -ub)` pairs (`ggufBatch`) for `.gguf` capabilities and `maxImageTokens` (`[512, 1024, 2048]`) when `supportsVision` is true.
  - `EngineModelTuner.merged(_:_:)` rejects any combination where `ggufMicroBatchSize > ggufBatchSize`.

## Invariants and failure semantics

1. `maxImageTokens` outside `64...16384` (or non-integer) fails with `invalid_input` on load/presets and HTTP 400 on chat requests.
2. `ggufBatchSize` outside `32...8192` fails with `invalid_input`.
3. `ggufMicroBatchSize` outside `32...4096`, or greater than `ggufBatchSize` when both are provided, fails with `invalid_input`.
4. Explicit user thinking requests (`enable_thinking: true`, `thinking: true`, `reasoning_effort` other than `"none"`) are never downgraded to non-thinking by the `vision-perception` auto-nothink preset.
5. `useModelCardDefaults: true` bypasses both saved presets and built-in `vision-perception` defaults.
6. Non-Orvlet-Engine providers without saved `taskPresets` are not mutated by the built-in `vision-perception` preset.

## Migration boundary

- Existing `NativeLoadProfile`, `EngineModelPreset`, `EngineModelTuner.Profile`, and saved task-preset JSON files decode unchanged with the new optional fields set to `nil` / `undefined`.
- Existing `lab_gguf_load_options` callers that zero-initialize `micro_batch_tokens` keep the existing 128-token (or grouped-prefill) micro-batch default.

## Verification

- **Unit tests (executed in worktree):**
  - TypeScript (`packages/shared/test/task-tuning.row2927.test.ts`, `apps/orvlet-cli/packages/adapters/test/task-preset-request.row2927.test.ts`, `packages/ui/test/composerTaskPreset.row2927.test.tsx`): verify image/OCR classification as `"vision-perception"`, automatic `enable_thinking: false` + `reasoning_effort: "none"`, preservation of explicit thinking overrides, `useModelCardDefaults` bypass, and `max_image_tokens` propagation.
  - Swift (`EngineModelTunerTests`, `GGUFPerformanceAndAdaptiveDraftTests`, and new `AsymmetricKV` / `SnapMLA` / `GGUFBatchAndVisionProfile` tests): verify `-b`/`-ub` range and `ub <= b` validation, `EngineModelTuner.space` GGUF batch and VLM `maxImageTokens` knobs, `NativeLoadProfile` / `EngineControl` / `EnginePresets` / `LocalAPIRequest` plumbing.
- **Unrun real-model hardware checks (deferred to coordinator post-merge):**
  - End-to-end local VLM OCR fixture on Qwen3-VL / Gemma 4 measuring throughput gain and verifying zero empty/timeout OCR failures with identical extracted text.
