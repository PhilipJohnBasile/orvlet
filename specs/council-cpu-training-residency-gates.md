# Gemma 4 Studio Recipes, Sovereign Model-Factory Gates, and Apple Silicon Residency Laws (rows 3414, 3415, 3416, 3419, 3420, 3426)

Status: feature contract. Extends Orvlet's Local Fine-Tuning Studio (`specs/train-and-export.md`), model-making governance gates, and Apple Silicon unified-memory runtime laws with pure-CPU planning, validation, provenance fencing, and residency safety checks.

## Goal

Provide deterministic, fail-closed domain validators, planners, collators, and mathematical verifiers for:

1. **Gemma 4 Tuning Studio & `gemma-skills` Workflows (`#3414`, `#3415`, `#3416`):**
   - Architecture-aware MoE frozen-router 3D expert LoRA planning (`experts.gate_up_proj`, `experts.down_proj`, `shared_expert`) with E2B/E4B Per-Layer Embedding (PLE) freeze enforcement.
   - Multimodal Vision LoRA soft-token budget validation (`70 | 140 | 280 | 560 | 1120`) and `-100` completion-only label masking over prompt, `<pad>`, and `<|image|>`/`<image|>` tokens.
   - Multimodal Audio LoRA validation enforcing mandatory `bfloat16` precision (rejecting `fp16` and 4-bit/8-bit overflow), `16000 Hz` mono resampling, `<= 30 s` silence-boundary chunking (`40 ms` / `25` soft tokens per second), E2B/E4B encoder vs 12B `gemma4_unified` encoder-free stem routing, and `-100` masking over prompt, padding, and audio token IDs `{256000, 258881, 258883}`.
   - Reserved-slot `<unused0>`..`<unused6226>` adaptation inside Gemma 4's fixed `262,144` vocabulary without `resize_token_embeddings()`, subword-mean initialization math, and `trainable_token_indices` row isolation (`< 100,000` trainable parameters vs `~402M` full embedding table). Slot token IDs come from the checkpoint's own tokenizer (`unusedSlotTokenIds`, built with `resolveUnusedSlotTokenIds` from `tokenizer.json`) or, when absent, from the real Gemma 4 layout `GEMMA4_UNUSED_SLOT_RUNS`: the 6,227 slots sit in six non-contiguous runs (`<unused0>`..`<unused39>` = IDs 6..45, `<unused40>`..`<unused84>` = 53..97, `<unused85>` = 99, `<unused86>`..`<unused88>` = 102..104, `<unused89>`..`<unused2967>` = 256001..258879, `<unused2968>`..`<unused6226>` = 258885..262143; verified on the E2B, E4B, 12B and 26B-A4B tokenizers on 2026-12-11), never a single contiguous tail. A tokenizer map that is missing a requested slot, points outside the vocabulary, or maps two slots to one ID fails closed with `INVALID_UNUSED_SLOT_RANGE`, so adaptation can never overwrite a real vocabulary row.
   - Continued Pre-Training (CPT) base-checkpoint-only guard (refusing `-it` / instruct checkpoints), EOS-separated sequence packing with zero `<pad>` tokens, `5x` lower embedding learning-rate group, and `5%–10%` general-text replay buffer mixing.
   - Custom ChatML Jinja `{% generation %}...{% endgeneration %}` assistant-only mask extraction with explicit multi-token stop-string registration (such as `<|im_end|>`), `<|tool_response|>` `-100` SFT masking with `<|think|>` trace balance checks, and length-desensitized DPO (`ld_alpha = 0.1`, `beta = 0.1`) loss computation.
   - Trainer Agent Skill modality and Apple Silicon RAM router, `JSON`/`JSONL`/`CSV`/`Parquet` chat-turn role and `<|turn>/<turn|>` validator, Apple Silicon MLX/MPS `bfloat16` distillation dtype guard (refusing `torch.cuda.is_bf16_supported()` silent `fp16` fallback), and `.litertlm` (`--externalize_embedder`) edge export manifest planning.

2. **Post-Training, Cross-Converter MoE Merge, SpecOPD & SPDX Provenance Gates (`#3419`, `#3426` — FM #52, #54, #59b, #60d, #66, #72, #75, #76, #77, FT06, FT07):**
   - **FM #52:** BPE-exact deduplicated non-whitespace semantic anti-echo target extraction (`{suf_sem_id, suf_lstrip_id}` with `1–2` token whitespace lookahead, `logsumexp` unlikelihood math, `t = 0` non-empty EOS unlikelihood barrier, and `0.0` CE/FKL leak preflight), fail-closed `(prefix, suffix)` and `sourceFile` benchmark deduplication, and trailing-newline-preserving single-line clipping.
   - **FM #54 & FT07 & FM #59b:** Mandatory zero-step uniform `8-bit` PTQ-first workflow gate (flagging `FM-REDUNDANT-W8-QAT` and small-model `W4-MLP` cliff warnings), parent-relative non-regression compression validation (`FM-POST-HOC-PARENT-CLIFF`), terminal-EOS forward-KL anchoring at `t = M`, pre-registered hard DEV candidate-look budget with full history disclosure, `CARRIER_ONLY` engineering carrier quarantine, massive-activation Self-KL optimizer group validation, and `base_model` / `chat_template.jinja` raw-FIM provenance auditing.
   - **FM #66, #72, #76:** Cross-converter Hugging Face zero-centered `(1 + w)` vs MLX direct `w` RMSNorm `relL2 <= 0.45` merge guard, `>= 98%` top-8 post-quantization routing-overlap gate with single-pass `FP32 -> Q4` requantization and frozen router/norm/embedding/`lm_head` checks, frozen-router (`0` trainable router parameters) Full-Attention (`q_proj`/`k_proj`/`v_proj`/`o_proj`) + Gated DeltaNet (`in_proj`/`out_proj`) + `shared_expert` QLoRA parameter filtering with overnight non-training seat unloading, `SFT-merge-before-ld_alpha-DPO` pipeline ordering, and acceptance-gated `< 30 min` `SpecOPD` drafter refit triggering (`dropPct > 3` or `tokPerCycle < 4.5`, plus KFlash greedy tool-boundary parity).
   - **FM #75 & #77:** Fail-closed verbatim `LICENSE`/SPDX provenance allowlisting permitting only verified `Apache-2.0`, `MIT`, `BSD-2-Clause`, and `BSD-3-Clause` artifacts — explicitly rejecting Modified-MIT (`Devstral-2`), `Qwen Community License 1.0` Clause 2 (`AI Work Assistant`), `OpenMDW-1.1`, and copyleft GPL/AGPL/LGPL sources (`pylint`) — paired with standalone runtime packager self-tests verifying syntax validity, zero dev-repo or `/Volumes/` path leaks, and negative-control SLA rejection.

3. **AE18 Lossless Working-Set Reduction & K13 / FM #70 Apple Silicon Residency Laws (`#3420`):**
   - Dynamic headroom MoE residency budgeting that reserves dense trunk + KV cache + scratch + OS/allocator recovery headroom first, refuses static percentage splits (`FM-STATIC-RESIDENCY-SPLIT`) and PCIe CPU/GPU offload splits on unified memory (`FM-PCIE-OFFLOAD-UNIFIED-MISMATCH`), and enforces Apple Silicon `FM #70` `96 GB` Metal wired co-residency caps (`<= 25 GB` single-agent co-resident weights, `<= 59 GB` serialized council weights, and `<= 70.2 GB` total wired memory including KV and scratch).
   - Authoritative-router checkpoint-digest binding (`FM-ATLAS-ROUTER-OVERRIDE`) and causal vs raw-frequency expert quantization importance checks (`FM-FREQUENCY-AS-IMPORTANCE`, `FM-HIT-RATE-LATENCY-MISMATCH`).
   - Belady-vs-LRU headroom prefetch gating (`FM-BLIND-PREWARM-EVICTION`).
   - Rotating-KV cache batch `merge`/`extract` metadata round-trip preservation of `keep` attention sinks and scalar integer `offset` across rotation boundaries (`FM-KV-SINK-DROP`).
   - Unfused quantized-KV long-context prefill peak-memory inversion guard (`FM-UNFUSED-QKV-PEAK`).
   - Automatic single-sequence (`B = 1`) disk-streamed or heavily pruned MoE speculative decoding lockout (`FM-STREAMED-MOE-SPECULATION`).
   - Opt-in bounded `<= 1.0x` rank-1 stop-vector thinking-trim scaling (`W' = W + alpha * u * (u^T W)`) with fail-closed oversteer refusal including severe `>= 3.0x` lockout (`FM-STOP-VECTOR-OVERSTEER`).
   - Paired bridge judge re-scoring validation whenever judge prompts, rubrics, or models shift (`FM-UNBRIDGED-JUDGE-SHIFT`), plus repeated flat-floor scaffold failure detection (`FM-FLAT-FLOOR-SCAFFOLD-BUG`).

## Ownership and boundaries

All three modules are pure TypeScript domain libraries inside `@orvlet/shared` (`domain` purity: zero filesystem/network/process I/O, zero `await`, zero Metal/MLX/Electron execution, zero circular imports):

- `packages/shared/src/train-and-export/gemma4-studio-recipes.ts`: single pure rule owner for Gemma 4 LoRA/CPT/ChatML/DPO recipes, `gemma-skills` modality/hardware routing, Apple Silicon `bf16` distillation guard, and `.litertlm` export manifest planning.
- `packages/shared/src/train-and-export/model-factory-gates.ts`: single pure rule owner for FM #52/#54/#59b/#60d/#66/#72/#75/#76/#77 post-training, MoE merge, `SpecOPD`, SPDX provenance, and standalone packager gates.
- `packages/shared/src/local-residency-laws.ts`: single pure rule owner for AE18 working-set reduction invariants and K13 / FM #70 Apple Silicon unified-memory residency guards.
- `packages/shared/test/council-seat3-training-residency.test.ts`: deterministic pure-CPU positive and adversarial negative unit test suite.

Mutable session, training job, and engine residency state continues to be owned exclusively by Local Host services (`packages/services`) and Main's training supervisor/runner (`packages/desktop/src/main/training`); those layers consume these pure contracts without maintaining duplicate validation caches:

- **Gemma 4 Studio & Training Runner wiring (`#3414`, `#3415`):**
  - `packages/shared/src/train-and-export/gemma4RecipeConfig.ts` extends `trainingHyperparametersSchema` with optional `gemma4Recipe` and `dpoLdAlpha` fields backed strictly by `gemma4-studio-recipes.ts`.
  - `packages/desktop/src/main/training/gemma4TrainingRecipeGate.ts` runs fail-closed pre-spawn admission in both `TrainingSupervisor` (`startTraining`) and `TrainingRunner` (`runTraining`), reads optional `tokenizer.json` to bind real `<unused*>` slot token IDs via `resolveUnusedSlotTokenIds`, emits the validated `gemma4Recipe` + `dpoLdAlpha` plan into `job.json`, and wires Vision/Audio LoRA guards into `visionLanguagePreflight.ts` and `audioAdapterTrainingV153Row1558.ts`.
  - `packages/ui/src/studio/studioRecipes.ts`, `StudioFineTuneFlow.tsx`, and `StudioFineTuneStepOne.tsx` consume `routeGemma4TrainerSkill` and `planGemma4MoeExpertLora` to route Gemma 4 variants (`e2b`, `e4b`, `12b`, `26b-a4b`, `27b`), check Apple Silicon unified RAM adequacy, configure `ld_alpha = 0.1` DPO and Gemma 4 recipes, and submit validated hyperparameters over IPC.
- **Model Factory Gates wiring (`#3419`):**
  - `packages/services/src/model-foundry/` (`posttrainRlvr.ts`, `quantExportRuntime.ts`, `index.ts`) and `packages/desktop/src/main/training/modelFactoryPipelineGates.ts` (`trainingExports.ts`, `trainingRecipeQuantize.ts`, `trainingNativeLoraMerge.ts`) enforce `model-factory-gates.ts` (`FM #52/#54/#59b/#60d/#66/#72/#75/#76/#77`, `FT07`) fail-closed before quantization, merge, or export promotion.

## Invariants and failure semantics

1. **Fail-closed admission:** Every invalid, ambiguous, non-finite, or policy-violating input returns `ok: false` with a deterministic machine-readable `code` and plain-English diagnostic reason (or throws only on programmer schema misuse when explicitly calling `.parse`).
2. **Router and PLE immutability:** Trainable router tensors in MoE LoRA/QLoRA (`#3414`, `FM #72`) and trainable Per-Layer Embeddings on Gemma 4 E2B/E4B adapters always fail closed (`0` trainable router parameters).
3. **Loss mask hygiene:** Supervised labels use `-100` (`IGNORE_INDEX`) for every prompt, `<pad>`, `<|image|>`/`<image|>`, `<|audio|>`/`<audio|>` (`256000`, `258881`, `258883`), and `<|tool_response|>` token; sequences with zero remaining supervised tokens fail closed.
4. **Verbatim license verification:** Declared SPDX strings (`"MIT"`, `"Apache-2.0"`, `"BSD-3-Clause"`) are never trusted without verbatim license-text inspection; Modified-MIT (`Devstral-2`), `Qwen Community License 1.0` Clause 2, `OpenMDW-1.1`, and GPL/AGPL/LGPL copyleft notices fail closed.
5. **Apple Silicon UMA wire safety:** Residency budgets never rely on static ratios or PCIe split assumptions, preserve `keep` sinks + scalar integer `offset` across `offset > maxSize` KV cache rotations, and enforce `<= 25 GB` single-agent / `<= 59 GB` serialized council / `<= 70.2 GB` total wired caps on `96 GB` Metal wired ceiling hosts.

## Migration and verification boundary

- **Pure-CPU verification (this change):** Executed via `tsx --test`, `tsc -b packages/shared`, `oxlint`, `architecture-check.mjs check --changed`, and `pnpm run spec:lint` with zero GPU or Electron invocation.
- **Deferred live hardware verification (not run in pure-CPU mode):** End-to-end MLX grouped-GEMM 3D expert LoRA training steps, 1-epoch Vision/Audio LoRA smoke runs, `.litertlm` converter binary execution, `SpecOPD` refit wall-clock runs, and live Metal wired-memory co-residency benchmarks on Apple Silicon hardware.
