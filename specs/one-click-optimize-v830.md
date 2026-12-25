# One-click Optimize (v830)

Model Studio → Optimize: pick a model in the Library and a quality check; Orvlet builds quantized variants, scores each variant and the original on the same benchmark rows, times greedy decoding on this Mac, and keeps the fastest variant whose score equals or beats the original's.

## Pipeline
1. **Variants.** The original plus the chosen quantizations (uniform 8, 6, 4 bit and oQ levels). Each is built by the existing `quantizeMlx` job (Engine `quantize-mlx`), named `<name>-<variant>`.
2. **Measure.** One worker call (`orvlet_train.py optimize-measure`) loads each model in turn and, with the same rows and settings for every model, records the benchmark score (correct of total, greedy, offline; HellaSwag, MMLU or GSM8K rows in their published schema), decode tokens per second and prompt-processing (prefill) tokens per second over three fixed prompts, peak memory, and folder size.
3. **Choose.** `chooseOptimized` keeps variants with `correct >= original.correct - margin` (`margin` is a number of rows, default 0, so the default is "equal or better"). Among them a variant must beat the original on decode and stay within 2 % of its prefill (row 2925: an optimized build is faster at both); the highest decode speed wins, and speeds within 2 % go to the smaller folder. The original wins when nothing faster qualifies.
4. **Keep.** The winner stays in the Library. Rejected variants this run built are deleted unless `keepRejected` is set; the original is never touched.

The result is saved (`<training root>/optimize/runs.json`, newest first, 50 kept) with every variant's numbers and the reason it was kept or rejected, and shown in Model Studio.

## Limits (stated in the result, not hidden)
- Quality is the sampled benchmark rows only; a small sample cannot separate differences smaller than its noise. The record shows correct/total so the reader can judge.
- Speed is greedy decode and prompt processing on this Mac and this chip, not a general claim.
- Not yet chained: drafter distillation (row 1690), the user-session drafter (2765), per-chip kernel tuning (2843), the Tuner v2 quality suite (2306, 2307) and the per-task presets (2927). The record has a `stages` list so each can be added as a measured variant.
- The benchmark rows come from the user's file or the existing one-click sample download; nothing is fetched otherwise.

## Multi-stage Optimize orchestrator (row 2925)

`packages/desktop/src/main/training/optimizeStagesRow2925.ts` adds the missing four-stage pipeline
behind the one-action Optimize button, so quantization is only the first stage:

- **Stages.** `quantize` → `drafter` → `kernel` → `fine-tune`, run in order, each with a bounded budget
  (a step cap or a wall-clock cap). A stage delegates to the existing engine/worker for its real work;
  the orchestrator only sequences, budgets and rolls back.
- **Deterministic rollback.** After every stage the orchestrator re-measures the parity metric against
  the previous good checkpoint. A stage that fails, regresses the metric below the previous level, or
  exceeds its budget rolls the run back to the last good checkpoint; the record names the rolled-back
  stage and the checkpoint it reverted to.
- **Competitor matrix.** `buildCompetitorMatrix` emits a structured comparison of `orvlet-engine`
  against fixed external baseline slots (e.g. `llama.cpp`, `vLLM`, `MLC-LLM`, `Ollama`). Only the
  `orvlet-engine` row and any external baseline the run genuinely measured carry numbers; every
  unmeasured slot is marked `skipped` (planned but not run) or `unavailable` (no local engine /
  weights), and numbers are never fabricated for it.

The orchestrator is pure TypeScript over injected stage executors, so it is hermetic-tested
(`tests/optimize-stages-2925.test.ts`) without touching the engine, a model or the network.

## Verification
`packages/shared/test/optimize.v830.test.ts`; real run receipt under `docs/parity-workstreams/receipts/n9-20261031/row830/`.

## Status (2026-11-01, wound down)
Built and typechecked: shared rule and schemas (6 unit tests pass), worker `optimize-measure`, supervisor `runOptimize`, Model Studio "Optimize for speed" card. Not proven: the real-app run (`tests/fixtures/model-studio-optimize-real-app.v830.mjs`, Qwen3-0.6B-bf16 + HellaSwag rows) failed twice before reaching the card, at `openStudio` waiting for the "Model library" settings button (30 s timeout), so no variant was built or measured. Next step: open Settings in that fixture session by hand to see why the button is missing after the merge with main, fix the fixture, rerun; then repeat with Qwen3-8B (download needed). Row stays Partial; no quality or speed result is claimed.
