# DSpark confidence-scheduled speculative decoding (row 1583)

Status: core decode loop, Markov head, confidence head and verification scheduler (verified with tiny
synthetic models), plus a checkpoint loader for the published `Qwen3DSparkModel` layout, request routing
through the `draftModel` load field, a measured step-rate profile and acceptance statistics in each
response and in the engine status. The real-pair run is recorded under
`docs/parity-workstreams/receipts/1583-dspark-serving-20261024/`; it was re-run on 2026-10-30 after
the seeded-sequential fix (`docs/parity-workstreams/receipts/w31-20261030/1583/`): 24/24 greedy
answers identical, acceptance 0.5635 (643/1141), seeded sampled output repeats and equals plain
seeded decoding 4/4, and throughput is 76.91 vs 76.94 tok/s — no gain at 64 tokens on this pair.

## Source

- "DSpark: Confidence-Scheduled Speculative Decoding with Semi-Autoregressive Generation",
  arXiv 2607.05147 (CC BY 4.0), July 2026. Orvlet re-implements the algorithm from the paper's
  description; it copies no code. The checkpoint layout follows DeepSpec's MIT-licensed `Qwen3DSparkModel`
  (see "Checkpoint loader"). The real pair used on this Mac is `Dogacel/Qwen3-8B-DSpark` (Apache-2.0,
  TorchSpec export, revision `d095ede9b78a7652e0b2d553f206ca6c1a199e04`) with `mlx-community/Qwen3-8B-4bit`;
  `deepseek-ai/dspark_qwen3_*_block7` declare no license and are not used.
- The row's trigger was a LithosAI announcement (lithos-metal, Qwen3.8-27B NVFP4 + DSpark, 200 tok/s
  peak on M5 Max). That is a vendor claim; neither the repository nor the number was inspected or
  measured.

## Algorithm as implemented

1. **Parallel backbone** (`NativeDSparkBackbone`). One forward pass over the block `[anchor, mask...]`
   returns hidden rows `h_1..h_g` and base logits `U_1..U_g`. `NativeDSparkDFlashBackbone` adapts the
   existing DFlash 2 runtime (`NativeDFlashDraftRuntime`), reading logits through the target's head.
2. **Markov sequential head** (`NativeDSparkHead`). A prefix-dependent bias
   `B(x_{k-1}, .) = W1[x_{k-1}] W2` (low rank r) is added to `U_k`. The block is then produced left to
   right: `x_k = argmax(U_k + B(x_{k-1}, .))` for greedy requests. The anchor is `x_0`.
3. **Confidence head.** `c_k = sigmoid(w . [h_k ; W1[x_{k-1}]] + b)`. The survival probability of a
   prefix of length j is `a_j = prod_{i<=j} c_i`. Optional per-position calibration scalars
   (`NativeDSparkCalibration`, the paper's STS output) scale the logit before the sigmoid.
4. **Verification scheduler** (`NativeDSparkScheduler`, paper Algorithm 1). Candidate (request,
   position) pairs are admitted in descending survival order. With `B = sum(1 + l_r)` and
   `tau = sum(1 + sum_j a_rj)`, the objective is `Theta = tau * SPS(B)`; admission stops at the first
   decrease (early stopping, which keeps the decision independent of future draft tokens, so the
   output distribution is untouched). `SPS` is a monotone piecewise-linear step-rate profile supplied
   by the caller (measured once per engine). A steeply falling profile shortens the verified block.
5. **Verification.** The target verifies `[anchor, d_1..d_l]` in one forward and accepts the longest
   prefix equal to its own argmax, then emits its own correction or bonus token. Output is therefore
   token-identical to plain greedy decoding. Only temperature 0 is served; sampled requests are not
   routed to DSpark and fall back to the existing paths.

## Statistics

`NativeDSparkStatistics` (exposed through the iterator beside `SpeculativeDecodingTelemetry`):
rounds, drafted/accepted tokens, accepted length histogram, per-position acceptance, scheduled length
histogram, mean predicted survival and the realised acceptance for calibration inspection, and the
mean emitted tokens per target call.

## Cancellation and cleanup

Cancellation is checked before each round and before verification. A rejection rolls the target cache
back to the verified rows (`NativeDFlashTarget.rollback`); the backbone only ever receives verified
features. Nothing is retained after the iterator is released.

## Checkpoint loader

A DSpark package is a folder with `config.json` (`architectures: ["Qwen3DSparkModel"]`, `model_type: qwen3`)
and safetensors weights, the layout DeepSpec (github.com/deepseek-ai/DeepSpec, MIT; its modeling code was
read for the architecture, nothing copied) and TorchSpec exports publish. Detection
(`NativeDSparkDraftConfiguration.isPackage`) never loads such a folder as a chat model; it drafts only
through `draftModel` on an MLX load.

- Admission (`NativeDSparkDraftConfiguration.parse`) refuses, with a reason, anything this runtime does not
  implement exactly: other architectures, speculators-format exports (reduced draft vocabulary), sliding or
  non-default-RoPE layers, attention bias, tied embeddings, a gated or RNN Markov head, a disabled confidence
  head or one that does not read the Markov embedding, a hidden size, vocabulary or layer count that differs
  from the target, and `target_layer_ids` that do not increase or name the target's last layer. A checkpoint
  without `block_size` (TorchSpec omits it) needs the load's `draftTokens` to state the trained block, and a
  stated `block_size` must equal any `draftTokens`.
- Tensors (`NativeDSparkDraftWeights`): exactly `embed_tokens`, `fc` (`[H, n·H]`), `hidden_norm`, per layer
  the Qwen3 attention (`q/k/v/o_proj`, `q_norm`, `k_norm`) and MLP, `norm`, `markov_head.markov_w1`
  (`[V, r]`), `markov_head.markov_w2` (`[V, r]`, the weight of a rank-to-vocabulary projection) and
  `confidence_head.proj` (`[1, H + r]` and bias). No `lm_head` is stored: the target's head is used.
  Missing, extra or mis-shaped tensors refuse the load.
- Target: a local Qwen3 MLX text model with the full-precision upstream cache. Memory for the weights and
  the draft's context keys and values (all verified positions, sized to the served context) is reserved.

## Backbone (`NativeDSparkQwen3Backbone`)

Context: each verified target position contributes its `target_layer_ids` outputs, concatenated, through
`fc` and `hidden_norm`; every draft layer projects them with its own `k_proj`/`v_proj`, `k_norm` and RoPE at
the position, and keeps them. A block is `[anchor, mask × (B−1)]` embedded with the draft's `embed_tokens` at
positions `n … n+B−1` (`n` = verified length). Each layer attends from the block to every context entry and
the whole block (no mask), with the usual residual Qwen3 layer, then `norm`. Every block row k proposes the
token at `n+k+1` through the target's head, so a block proposes `B` tokens (`draftTokens` may lower it).
The Markov bias is `W1[x_{k−1}] · W2ᵀ`; the confidence logit reads `[h_k ; W1[x_{k−1}]]`.

## Serving

- `MLXEngine.replaceDraft` loads the package, then measures SPS(B) once on the loaded target (median of five
  verify forwards of width 1…B+1 after a 256-token context) and seeds the running-median estimator with it.
- Every request on such a load goes through `NativeDSparkGeneration`: greedy requests verify by argmax;
  sampled requests (temperature, top-k, top-p) use row 1693's lossless sampled verification, and seeded
  requests the seeded-sequential rule; unseeded requests get a fresh counter key per request.
- Requests the route cannot serve (logprobs, structured output, thinking, raw prompts, DRY or logit
  controls, min-p or penalties when sampling, image/audio input, Harmony or progress streams) are refused
  with `unavailable_capability` naming the DSpark route; the user changes route by reloading without the
  draft. Nothing falls back silently.
- Statistics: `usage.speculative_decoding` reports `method: "dspark"` with the request's rounds,
  proposed/accepted tokens, accepted- and scheduled-length histograms, per-position acceptance, mean
  predicted versus realised acceptance and tokens per target call; the engine status (`model.dspark`)
  carries the cumulative summary, and `draftModel`/`draftTokens`/`draftAcceptance` as for other drafts.

## Open gates

- Continuous-batch DSpark (row 1693's multi-row scheduling in one verify forward) is implemented only as a
  scheduler over several rows; a load with `parallel > 1` and a draft is still refused by MLX decode batching.
- Grammar-constrained verification exists in the verifier but structured-output requests are refused on
  this route (no matcher adapter yet).

## Context-Depth & MoE `u(M)` Break-Even Curve, Semantic Witnesses & Co-Calibration

Speculative decoding is only faster than serial decode while `expectedAcceptedTokens(M) / verifyAndDraftTime(M, contextDepth) > 1 / serialTime(contextDepth)`. At deep contexts (growing KV-read cost) or on MoE targets (where verifying `M` tokens activates `u(M) = E * (1 - (1 - K/E)^M)` unique experts, approaching `M * K` when `E >> K`), drafting crosses below serial break-even.

1. **Break-even policy curve (`NativeSpeculativeBreakEvenPolicy`)**:
   - Models `expectedUniqueExperts(totalExperts: E, activeExperts: K, blockWidth: M)` and evaluates
     serial vs drafted throughput across `(contextDepth, blockWidth, acceptanceRate, draftOverheadMs,
     kvBytesPerToken, activeWeightBytes, bandwidthGBPerSec)`.
   - Computes the exact **break-even context depth** (`breakEvenContextDepth`) and optimal width
     `recommendedDraftCount(atContextDepth:expectedAcceptance:)`, returning `0` (automatic serial
     fallback) whenever no drafted width beats serial decode.
   - Wired into `NativeDSparkAdaptiveDepth` and `Inkling2AdaptiveWidthController` so deep-context
     turns fall back to plain serial decoding automatically without changing greedy outputs.
2. **Degenerate-lane semantic witnesses (`NativeSpeculativeSemanticWitness`)**:
   - Verifies degenerate speculative lanes (zero acceptance, partial acceptance, full acceptance,
     and post-wrap SWA rollback) on non-sentinel inputs against serial decode by comparing **both**
     emitted token/logit values **and** internal target cache tensor contents (KV keys/values and
     conv/recurrent states), not merely shapes or offset counters.
3. **Target-drafter co-calibration check (`NativeDrafterCoCalibrationCheck`)**:
   - Verifies target-to-drafter revision and tokenizer digest binding (refusing shape-only matches
     with mismatched tokenizers/revisions) and checks quantized-target acceptance retention against
     a reference-target baseline (`minRetentionRatio`, `maxCalibrationECE`) before promoting a
     quantized target + drafter pair.
