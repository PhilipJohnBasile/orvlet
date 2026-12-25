# Autofit context by adapting the prefill step (row 2607)

Status: implemented and verified on a real MLX checkpoint (2026-11-02).

## Behaviour

A load that asks for a context which does not fit the memory free at its prefill step now tries
smaller prefill steps before it lowers the context. Prefill working memory is proportional to the
step (`NativeMLXPhasePricing.workspace(tokens:)`: activations, attention scores and the logits row
for one forward), so a smaller step lowers the load's peak by hundreds of megabytes without
changing the admitted context, the model's weights or its key/value cache.

- `NativeMLXPhasePricing.loadChunkCandidates(preferredChunk:)` lists the load's steps from its
  ceiling (the explicit `prefillChunk`, else the engine default) down to the 32-token floor.
- `NativeContextFit.chooseFitting(...)` prices each step with the same cache cost and available
  memory and returns the first fit; the fit records `prefillStepTokens`.
- `MLXEngine.settleContext` passes the candidates and uses the chosen step for the load
  (`prefillChunk`), including the reload path that settles a changed context in place.
- `EngineModelHost.status()` reports the step actually used (`model.prefillChunk`), so the model
  detail shows `prefill chunk 256` after a reduction. The loaded context stays what was asked for.
- An explicit context no step can hold is still refused with the smallest step's numbers; Automatic
  still never goes below its 4096-token floor, but a smaller step may now let it settle a longer
  context than the default step could.
- No phase pricing (`phasePricing == nil`, e.g. a family the pricing cannot inspect) keeps the
  library default step and its existing behaviour.

The step is also written to stderr when it was reduced, once per load:
`orvlet-engine: context 8192 fits at prefill step 256 instead of 2048`.

## Executed (2026-11-02, M5 Max, branch `work/w113`)

- `node packages/desktop/scripts/run-orvlet-engine-swift.mjs build --build-tests` — Build complete (67.96 s).
- `lane.sh gpu w113 -- node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --skip-build
  --filter AutofitPrefillStepRow2607Tests` — 2 tests passed in 8.165 s, with
  `ORVLET_ENGINE_TEST_MODEL_HOME` pointing at the Hugging Face cache:
  - synthetic: candidates `[2048, 1024, 512, 256, 128, 64, 32]`; 8192 tokens kept at step 512 when
    1024 does not fit; Automatic settles 8192 at 512; 16384 tokens refused at every step; no
    pricing keeps the library default;
  - real `mlx-community/Qwen3-0.6B-4bit`: governor wired limit admits 8192 tokens only at the 256
    step. Load: `context 8192 fits at prefill step 256 instead of 2048`, 2.07 s. Status:
    `context=8192 step=256`. A 5428-token prompt prefilled in 471 ms and answered `red fox`, so the
    kept context is usable.

## Not run

- A GGUF load: llama.cpp's context is not sized by this phase pricing; the row's mechanism is the
  MLX prefill, which is where Orvlet owns the step.
- Context growth (`growContext`) still prices with the fixed turn working bytes; a grown context
  keeps the step the load settled.
