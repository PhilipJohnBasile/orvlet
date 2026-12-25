# Nanbeige 4.3-33B as a DFlash 2 target (row 2156)

## Problem

`NativeDFlashMLXTarget` accepted only Qwen2, Qwen3, Qwen3-MoE and Qwen3.5/3.6 hybrids. Nanbeige is a
dense Llama that the pinned runtime already runs, but a correct Nanbeige pack and its DFlash 2
drafter were refused at load because of the target type check. There was also no admission that
compared a Nanbeige config with the draft's shape.

## Behaviour

- `NativeNanbeigeDFlashAdmission.targetFamily` names the DFlash 2 target families: dense Llama
  (`nanbeige`, `llama`, `mistral`, or any `Nanbeige*` architecture), Qwen and Qwen hybrid.
- `Configuration.parse` refuses a checkpoint that declares routed experts (Nanbeige is dense),
  refuses a non-Llama family, validates grouped-query heads and derives `head_dim` from
  `hidden_size / heads` when absent, and exposes `shape` as `NativeDFlashTargetShape`.
- `admit(target:draft:)` compares hidden size, vocabulary, target layer count and capture layer
  ids, and bounds a dense-Llama verify block at 2...8 rows.
- `NativeDFlashMLXTarget` now accepts `LlamaModel` as a DFlash 2 target. The existing capture path
  (`model.embed_tokens`, `model.layers.N.input_layernorm`, shared `lm_head`) and the trimmable
  16-bit attention-cache check are unchanged; a layout that does not match fails with the existing
  named refusal rather than silently.

## Admission test (synthetic)

`NativeNanbeigeDFlashRow2156Tests` proves: a synthetic Nanbeige config and a matching draft admit;
the family probe distinguishes Nanbeige/Llama, Qwen, Qwen hybrid and an unrelated family; an MoE
key, a non-Llama model type, an inconsistent head dimension, a draft of another width/layer
count/vocabulary and a capture layer outside the target are refused; a 16-row block is refused for
a dense Llama target.

## Limits (not run)

- No `Nanbeige/Nanbeige4.3-33B` (66.3 GB) or `kapitsaprime/Nanbeige4.3-33B-DFlash2` (2.0 GB) is on
  disk, so no real target capture, no draft acceptance and no 1.5x measurement.
- The `LlamaModel` acceptance is a one-line verifier change plus admission; it was type-checked in
  isolation, not compiled against the package (no `.build`, disk floor unmet). If the pinned
  runtime's Llama module names differ, the existing "no token embedding"/"no layer" refusal fires.
- Token identity and speed remain unmeasured.

## Executed

Standalone `swiftc` typecheck plus harness (see
`docs/parity-workstreams/receipts/w10-20261030/2156/README.md`). Package tests not built.

## Verification (2026-10-30)

The merged tree builds — including the `LlamaModel` DFlash 2 target change in
`NativeDFlashGeneration.swift`, which this lane could not compile — and
`NativeNanbeigeDFlashRow2156Tests` runs to **10/10 passing** under `swift test --skip-build` without
the stub types the lane used. Gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`,
`pnpm check:english`, runtime identity — pass. Still absent: Nanbeige weights, draft acceptance, the
token comparison and the 1.5x measurement.

## Row 2614: why acceptance is ~25%, and the depth policy (2026-10-31, Apple M5 Max)

**Acceptance is not a wiring fault.** The "29 of 125 drafted" figure is 1.6 accepted proposals per
round across 7 proposals per round, which is the drafter's published quality (upstream NVIDIA cards:
1.52 accepted per step on chat, 2.21 code, 2.64 agentic). Teacher-forced against plain greedy on the
real 4-bit target (`NativeNanbeigeDFlashRow2614DiagnosticTests`), the draft's own top-1 is right
65/49/33/25/16/12/12 percent at proposal positions 1..7 (chat; math 62/34/24/16/9/11/8, code
64/45/28/22/20/11/7) with the right token inside its top-32 for 93 to 59 percent, and the mean
accepted prefix is 1.52 (chat), 1.18 (math), 1.55 (code). The config matches the loader:
`target_layer_ids [1, 25, 49]` read at the output of those layers (the next layer's input norm),
`tap_shift 0`, `mask_token_id 0`, block 8, shared embedding and head, full-attention draft layers.

**The loss is the verify cost.** MLX serves a 2 to 12 row quantized matmul with the one-row
`qmv` kernel (batch limit 13 on this GPU), so extra rows are not free. Measured quiet, 33B 4-bit: forward of 1/2/3/4/5/6/7/8 rows = 42.6/45.1/53.6/64.3/78.7/90.1/102.3/
113.5 ms; draft propose 10.0 ms (block pass 4.5, vocabulary head 3.5, selector and syncs 2),
commit 1.0 ms. A full 7-proposal round costs about 124 ms for 2.5 tokens (plain: 42 ms per token),
so the fixed 7-proposal depth ran at 0.70x to 0.76x of plain decoding; fixed depths 1 to 3 ran at
1.08x to 1.27x.

**Depth policy.** `NativeDFlashDepthPolicy` (any dense `LlamaModel` target, Nanbeige included)
picks each round's depth to maximize expected tokens per second from that cost table and the
acceptance the request has shown (decayed counts over a prior; no clock, so seeded runs
reproduce; plain one-row rounds with a re-probe every 8th round when the draft does not pay). It
changes only how many proposals are verified; acceptance, rollback and the emitted tokens are
unchanged. `propose(anchor:target:positions:)` runs the vocabulary head and selector on those
positions only. `ORVLET_DFLASH_FIXED_DEPTH=1` restores the fixed depth for A/B runs.
Result, 96 greedy tokens per prompt, token-identical to plain greedy: adaptive 27.5 / 28.4 / 29.5
tok/s on chat / math / code against 24.2 / 23.7 / 23.9 plain (1.14x / 1.20x / 1.24x).

Plain 4-bit decode ceiling: about 18.5 GB read per token (19.17 GB resident minus the embedding
table) is 30 ms at 614 GB/s, so 33 tok/s is the hard ceiling; the measured 41.9 ms (23.9 tok/s) is
72% of peak bandwidth. Plain 27 tok/s needs 81% of peak, which per-layer kernels with about 900
dispatches per token do not reach; that clause needs fused decode kernels, not this change.

## Same-Mac emitted-token decode qualification (row2614)

The retained row2614 criterion is: "Orvlet decodes Nanbeige4.3-33B (4-bit) on this M5 Max at or above the reported 27-35 tok/s, with and without its DFlash2 drafter, token-identical to plain greedy, in a same-Mac receipt."

A dedicated local fixture measures streamed greedy replies on the existing engine stdio/load and loopback chat API. Every arm uses the same checkpoint, prompt, context and output limit, with a fresh owned process, a completed short warmup, and explicit shutdown before the next arm. Three serial repetitions retain all samples; rates are not selected from a best run. Decode rate uses emitted completion_tokens minus the first token over first-to-last content arrival, separately from whole-request throughput. API usage is mandatory; chunks are not counted as tokens. Native per-request metrics and speculation counters are retained as independent corroboration. HTTP errors, missing usage/timing, changed output, or no exercised speculative proposals/acceptance fail qualification. The forced DFlash diagnostic gate is explicitly recorded when used; this is not proof that default speed admission enables drafting.

SSE parsing buffers arbitrary transport chunks and handles usage-only events independently of text. Fixture input and output are disposable; it never writes model weights or real app settings. A missing decode-rate receipt or a rate below27 tok/s retains Partial. Row2156's separate1.5x speedup criterion is unchanged and cannot be inferred from absolute-rate acceptance. No physical memory-bandwidth or packaged-app claim follows.

## Row 2156 dense-Llama DFlash 2 target/verifier completion

The earlier Nanbeige DFlash 2 path left five concrete gaps between the dense-Llama target/verifier and the released `kapitsaprime/Nanbeige4.3-33B-DFlash2` checkpoint:

1. **Row-exact quantized projection coverage and `lm_head` binding.** Cold draft loads installed `MLXRowExactQuantizedMatvec` (reading each 4-bit weight once across 2–8 verify rows instead of repeating MLX's 1-row `qmv`), but hot-attaching a draft to an already-loaded target (`MLXEngine.load` fast path) and direct `NativeDFlashMLXTarget` construction (`NativeNanbeigeDFlashRow2156RealTests` / startup benchmark) did not install it for 8-row blocks (`blockSize <= 12`). `NativeDFlashMLXTarget` now ensures `MLXRowExactQuantizedMatvec` is installed for dense `LlamaModel` targets on GPU *before* capturing `lmHead` from `namedModules()`, and `MLXEngine` installs it on hot draft attachment too. Both the 52-layer target verify forward and the draft's 7-row `target.head(...)` call share the single-read multi-row kernel.
2. **Row-exact dense-Llama depth policy (`NativeDFlashDepthPolicy.denseLlamaRowExact`).** `NativeDFlashDepthPolicy.denseLlama` kept the Oct 31 unaccelerated per-row `qmv` cost table (`verifyCost` up to `2.66x` at 8 rows, `draftCost: 0.30`), which caused the policy to decline drafting on over 60% of rounds and cap widths at 1–2 even after `MLXRowExactQuantizedMatvec` and `NativeRowExactMultiQuerySDPA` made multi-row verify nearly flat in weight/KV reads. `NativeDFlashMLXTarget.depthPolicy` selects `NativeDFlashDepthPolicy.denseLlamaRowExact` (`verifyCost: [1.00, 1.03, 1.06, 1.09, 1.12, 1.15, 1.18, 1.22]`, `draftCost: 0.14`) when a dense `LlamaModel` has row-exact batched projections (or unquantized dense projections) active, while retaining `.denseLlama` for unaccelerated per-row `qmv` (`ORVLET_ENGINE_BATCH_ROW_KERNEL=0`) and hybrid targets, and keeping `ORVLET_DFLASH_FIXED_DEPTH=1` for fixed-depth A/B runs.
3. **Draft pass efficiency and Splash/Kapitsa-aligned `af4g64` quantize-on-load.**
   - `NativeDFlashDraftRuntime.blockHidden` passes `mask: .none` to `MLXFast.scaledDotProductAttention` whenever all context and block keys are visible (`full_attention` drafts such as Nanbeige, or `sliding_attention` drafts before the window wraps), avoiding per-round CPU mask allocation and masked-SDPA dispatch.
   - `NativeDFlashDraftRuntime.propose` partitions `argPartition(-rawLogits, ...)` in the head's native dtype, gathers only the selected candidate rows from `predecessor_codebook` and `successor_codebook` *before* casting to `float32` (eliminating ~256 MB/round of full-codebook copies on Nanbeige's 166,912-row codebooks), evaluates top-k and both selector edge tables in one GPU synchronization, and applies exact `(logit descending, token ID ascending)` tie-breaking on CPU.
   - `NativeDFlashDraftRuntime.commit` uses `asyncEval` so context KV updates overlap with CPU token delivery and next-round preparation.
   - `NativeDFlashDraftPackage.load` validates raw floating-point checkpoints strictly first, then quantizes GPU-eligible floating-point drafts whose fused projections all satisfy `MLXRowExactQuantizedMatvec.supports` to 4-bit affine `group_size: 64` (`af4g64`, matching Splash and Kapitsa's `kapitsaprime/Nanbeige4.3-33B-DFlash2` load contract; override with `ORVLET_DFLASH_DRAFT_QUANTIZE=4|8|off`), wrapping every quantized draft projection in `MLXRowExactQuantizedLinear` so 8-row block passes read quantized weights once. Tiny or unaligned floating-point drafts stay floating point.
4. **Exact `NativePromptBoundary` prefill parity and single-sync verify.**
   - When `NativeDFlashMLXTarget.configurePrefill` prepares a trimmable generic `LLMModel` (`NativePromptSchedule.preparesItself`, including `LlamaModel`), `prefill(_:)` applies the same `NativeShortPrefillPad` padding/trimming (`< 33` rows) that `NativePromptBoundary.resume` uses, keeping short prompts and `[..., 1]` final chunks bit-identical to production plain decoding while leaving direct unconfigured unit targets and hybrid caches unchanged.
   - `NativeDFlashTarget.forwardLazy` lets `NativeDFlashIterator.round()` fuse target verify evaluation with greedy `argMax` (or sampled probabilities) into a single GPU synchronization when profiling is off.
5. **Admission tightening, startup probe, and telemetry.**
   - `NativeNanbeigeDFlashAdmission.admit` refuses empty, non-increasing, or last-layer (`>= target.layers - 1`) `target_layer_ids` as well as `< 2`-layer targets and dimension/block mismatches.
   - `NativeDFlashStartupBenchmark.measure` accepts an optional `tokenizer` so production loads (`MLXEngine.dflashStartupGate`) and real-model benchmarks evaluate trained drafters on a deterministic built-in code probe (zero user text) rather than out-of-distribution arbitrary token IDs, while keeping the tokenizer-free probe fallback and matching `plainRun`'s forward count to `tokens` emitted tokens.
   - `MLXEngine` status reports `dflashDraft?.telemetry.latestVerification` and `dflashDraft?.telemetry.meanProposedTokens` alongside `draftModel`, `draftTokens`, `draftAcceptance`, and `dflashGate`.

### Round 5 speedup and acceptance root-cause fixes (row 2156)

Live M5 Max Round 4 diagnostics (`row2156-nanbeige-dflash2-followup.json`) confirmed 100% greedy token identity (`forcedIdentical: true`), validating `target_layer_ids: [1, 25, 49]` capture at `layers.{2, 26, 50}.input_layernorm`, `rope_theta: 120_000_000`, `rms_norm_eps: 1e-5`, `mask_token_id: 0`, dynamic convolutions, and shared quantized `embed_tokens`/`lm_head`, while exposing two distinct throughput and acceptance bottlenecks (`69 / 234 = 0.295` acceptance across 58 rounds capped at width 4; `27.47 tok/s` drafted vs `29.13 tok/s` plain = `0.94x`, `80.35 ms/round`, startup gate `1.00x`):

1. **Nanbeige 4.3 (`model_type: "llama"`) chat-template reasoning and XML tool conventions (`NativeModelLoadConfiguration`).** Unlike Nanbeige 4.2 (`model_type: "nanbeige"`, `NanbeigeModel`), Nanbeige 4.3 ships as `LlamaForCausalLM` (`model_type: "llama"`, `vocab_size: 166912`) while keeping Nanbeige's `<|im_start|>`/`<|im_end|>` chat template with `enable_thinking`-gated `<think>...</think>` and XML `<tool_call><function=...>` calls. Because `LlamaModel` left `reasoningConfig` nil and chose `.llama3` tool parsing, `NativeChatInput.thinkingContext` left `enable_thinking` undefined on non-thinking turns (`thinking: false` / `nil`), dropping every coding request into unsplit `<think>\n` chain-of-thought prose instead of `<think>\n\n</think>\n\n` + direct code. `NativeModelLoadConfiguration` now recognizes Nanbeige `llama` checkpoints from their installed chat template (or `nanbeige` label when no template is present) and assigns switchable `<think>...</think>` `ReasoningConfig` (`enable_thinking` template flag, `<tool_call>` implicit end) and `.xmlFunction` tool parsing without affecting ordinary Llama checkpoints.
2. **8-bit (`af8g64`) default on-load draft quantization and step-allocated full-attention draft KV buffers (`NativeDFlashDraft`).** Quantizing `kapitsaprime/Nanbeige4.3-33B-DFlash2` to 4-bit introduced ~25% relative hidden-state drift across the 6 multiplicative dynamic convolutions (versus ~2.2% at 8-bit). `NativeDFlashDraftWeights.quantizeOnLoadSpec` now defaults to 8-bit affine `group_size: 64` (`af8g64`, keeping `ORVLET_DFLASH_DRAFT_QUANTIZE=4|8|off` overrides), and `NativeDFlashDraftRuntime` maintains step-grown (`step = 256`) KV buffers on `full_attention` drafts so neither `commit` nor `blockHidden` copies the full KV history per round.
3. **Low-register threadgroup-shared `MLXRowExactQuantizedMatvec` and zero-copy row-exact KV cache reads (`MLXRowExactQuantizedMatvec`, `NativeRowExactAttentionCache`, `NativeDFlashMLXTarget`).** Synthetic M5 Max kernel timing (`ORVLET_ENGINE_ROW_KERNEL_BENCH=1`) showed the previous `orvlet_row_exact_qmv` spilled `thread float wv[RPS][16]` + `x_thread[16]` to device stack and reloaded `x` in every `2x2` simdgroup, taking `4,983 us` at 8 rows vs `598 us` at 1 row (`8.33x`) on `lm_head` and inflating 5-row Nanbeige verify + draft rounds to `80.35 ms` (`2.34x` of plain `34.33 ms`). The kernel (`orvlet_row_exact_qmv_v7`) cooperatively stages at most 4 input rows of pre-scaled `x` and per-lane sums at a time (`<= 8.5 KB` `threadgroup` memory even at `ROWS == 8`), holds packed weights in typed vector registers (`ushort4` for 4-bit, `uchar4` for 8-bit) across all `ROWS` with `#pragma clang loop unroll(full)` SROA promotion, selects `4x4` (`rows <= 5`, `n >= 1024`, `n % 16 == 0`) or `2x4` (`n >= 512`, `n % 8 == 0`) tiles by default, and fixes `MLXRowExactQuantizedLinear.callAsFunction` to chunk widths `> MLXRowExactQuantizedMatvec.maximumRows` (`8`). `NativeRowExactAttentionCache` and `NativeDFlashMLXTarget.forwardLazy` read `KVCacheSimple.innerState()` contiguous buffers directly, eliminating 104 non-contiguous slice copies per 52-layer verify forward.
4. **Full-block row-exact depth policy and decode-synchronized startup gate (`NativeDFlashDepthPolicy.denseLlamaRowExact`, `NativeDFlashStartupBenchmark`).** `NativeDFlashDepthPolicy.denseLlamaRowExact` is recalibrated to single-weight-read multi-row verify cost (`verifyCost: [1.00, 1.01, 1.02, 1.03, 1.04, 1.05, 1.055, 1.06]`, `draftCost: 0.12`, `prior: [0.70, 0.65, 0.60, 0.56, 0.52, 0.48, 0.45]`) so cold start verifies the full 7-proposal block instead of trapping at width 4, while adapting downward on shallow-acceptance inputs and falling back to plain rounds when acceptance collapses. `NativeDFlashStartupBenchmark` synchronizes prefill and first-token emission outside the timed decode loop on both paths (and synchronizes GPU completion at the end of each run) over `generatedTokens = 24`.

### Limits and verification boundary

Real M5 Max GPU inference and 1.5x throughput qualification on `$ORVLET_LOCAL_MODELS_DIR/Nanbeige--Nanbeige4.3-33B-4bit` + `$ORVLET_LOCAL_MODELS_DIR/kapitsaprime--Nanbeige4.3-33B-DFlash2` are owned by the serialized GPU verification lane; this slice validates all behavior with fast synthetic-tensor Swift unit tests (`LlamaModel` + full-attention `DFlash2DraftModel`), synthetic M5 Max projection microbenchmarks (`MLXRowExactQuantizedMatvecTests`), and read-only inspection of the real checkpoint configs and safetensors headers.
