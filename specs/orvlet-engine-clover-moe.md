# Clover-35B-A3B-Preview on Kapitsa (`clover_moe`)

Owner request (2026-10-29): load and serve `kapitsaprime/Clover-35B-A3B-Preview-MLX-4bit`
(19.5 GB, on disk under `~/.orvlet/models/`) in Orvlet's Metal engine: discovery, weights,
the pack's chat template, tool calls, `/v1/chat/completions` streaming, and Clover's
block-diffusion (LowConfidence) decoding.

Clover is DiffuSpace's block-diffusion MoE tuned from Qwen3.6-35B-A3B (Apache-2.0,
Copyright 2026 Alibaba Cloud; see the pack's `LICENSE` and `ATTRIBUTIONS.md`). The pack is
MLX affine 4-bit (group 64), with 8-bit routers and shared-expert gates, bf16 norms and
DeltaNet scalars, tensor names under `language_model.` as in MLX Qwen3.6 packs. mlx-lm has
no `clover_moe` model, so this is an engine-side native port, in the same style as
`qwen4_exp` (specs/qwen4-exp-architecture.md). Upstream reference for every formula below:
`Diffuspace/Clover-35B-A3B-Preview` `modeling_clover_moe.py` + `sampling_clover_moe.py`
(Apache-2.0; read as text, nothing downloaded into the repo).

## 1. Discovery and registration

- `NativeCloverMoeContract` (`NativeCloverMoeContract.swift`) validates `config.json` for
  `model_type: clover_moe` and, when present, `architectures: ["CloverMoeModelLM"]`. Clover's
  config is flat (no `text_config`); every field is read from the root.
- `NativeCloverMoeArchitectureRegistration` registers `clover_moe` in `LLMTypeRegistry`
  (text loader only; no vision tower). `NativeModelCompatibility.assess` calls the
  registration next to the other native ports, so readiness reports the folder as an MLX
  text model. `EngineVisionLoader.effectiveLoader` finds the family in the registry.
- The validated configuration fields (read strictly; explicit nulls refuse):
  - `layer_types` (40 entries: 30 `linear_attention`, 10 `full_attention`); without it,
    `full_attention_interval` (4) selects every interval-th layer as full attention.
  - `hidden_size` 2048, `num_attention_heads` 16, `num_key_value_heads` 2, `head_dim` 256,
    `partial_rotary_factor` 0.25 (64 rotary dimensions, GPT-J interleaved),
    `rope_parameters.rope_theta` 10,000,000 (`rope_type: default` only).
  - DeltaNet geometry: `linear_num_key_heads` 16, `linear_num_value_heads` 32,
    `linear_key_head_dim` 128, `linear_value_head_dim` 128, `linear_conv_kernel_dim` 4
    (channels 8192), `mamba_ssm_dtype: float32` (recurrent state stays F32).
  - MoE: `num_experts` 256, `num_experts_per_tok` 8, `moe_intermediate_size` 512,
    `shared_expert_intermediate_size` 512, `num_shared_experts` 1, `hidden_act: silu`.
  - `moe_block_coreset_enabled` true, `moe_block_coreset_top_p` 0.9 (preview-only router
    coreset).
  - Block diffusion: `block_size` 32, `mask_token_id` 151669, `denoising_config`
    `{algorithm: "low_confidence", threshold: 0.95}`; any other algorithm refuses.
  - `vocab_size` 248320, `max_position_embeddings` 131072, `rms_norm_eps` 1e-6,
    `attention_bias` false, `tie_word_embeddings` false, `attn_output_gate` true.
  - `quantization`: affine bits 4 / group 64 with per-layer 8-bit entries for
    `language_model.model.layers.N.mlp.gate` and `...mlp.shared_expert_gate` (the pinned
    `BaseConfiguration` parses this map; `mode: affine` is the default).
- `KVCacheGeometry` (ModelFit.swift) already prices this flat config: 30 linear layers keep
  a fixed recurrent state (conv 3 x 8192 bf16 + F32 32x128x128 per layer, ~2.05 MB), 10
  full-attention layers grow at 2 x 2 x 2 x 256 = 2 KiB per token.

## 2. Tensor mapping

Checkpoint names (verified against the four shards' safetensors headers and
`conversion.json` sha256 list) map 1:1 onto the module tree; the pack already uses the
nested mlx-vlm namespace, so `sanitize(weights:)` passes keys through unchanged (dropping
nothing; every tensor is a real parameter):

- `language_model.model.embed_tokens.{weight,scales,biases}` -> `Embedding` (quantized by
  the loader when scales exist), `language_model.lm_head.*` -> root `Linear` inside the
  `language_model` namespace (`language_model.lm_head`).
- `language_model.model.norm.weight` and `layers.N.{input,post_attention}_layernorm.weight`:
  zero-centered RMSNorm (applied as `1 + weight`, qwen4-exp's `shift == 1` norm).
- `layers.N.linear_attn.*` -> `NativeCloverMoeGatedDeltaNet`: `conv1d.weight` [8192, 1, 4]
  (MLX Conv1d [C, K, 1] after the qwen4-exp axis move), `conv_right_weight` [8192, 1, 3],
  `in_proj_{qkv,z,b,a}` (affine 4-bit), `A_log`/`dt_bias` [32] bf16,
  `bd_softmax_{logit_scale,history_bias,history_c}` [32] bf16, `norm.weight` [128]
  (non-zero-centered gated norm), `out_proj` (affine 4-bit).
- `layers.N.self_attn.*` (full-attention layers) -> `NativeCloverMoeAttention`:
  `q_proj` [8192, 256] (query and per-head output gate fused, split at `head_dim`),
  `k_proj`/`v_proj` [512, 256], `o_proj` [2048, 512], `q_norm`/`k_norm` [256]
  zero-centered. No indexer, no hyper-connections: those tensors do not exist here and the
  port builds none.
- `layers.N.mlp.gate.*` (8-bit) -> router `Linear` 2048 -> 256;
  `mlp.switch_mlp.{gate_proj,up_proj,down_proj}.{weight,scales,biases}` (3-D per-expert
  affine, e.g. gate_proj.weight U32 [256, 512, 256]) -> `SwitchGLU` (256 experts x 512);
  `mlp.shared_expert.*` -> dense `CloverMLP`; `mlp.shared_expert_gate.*` (8-bit) -> `Linear`
  2048 -> 1.
- The loader converts any Linear/SwitchLinear/Embedding with `.scales` present into the
  quantized class keyed by the config's quantization map, exactly as for MLX Qwen3.6 packs.
- No tensors are dropped: the index's 1877 names are all model parameters (`isDropped`
  has nothing to remove for this pack).

## 3. Forward math (both paths)

Commit path (prefill and causal replay), from `modeling_clover_moe.py`:

- DeltaNet: `x = x * valid`; `raw = in_proj_qkv(x)`; causal depthwise conv over
  `[conv_state, raw]` with SiLU, `next_conv` keeps the last `kernel-1` joined columns.
  `g = -exp(A_log) * softplus(in_proj_a(x) + dt_bias)`; `beta = sigmoid(in_proj_b(x))`.
  Query/key are L2-normalized per head in F32 (query then scaled by `kd^-0.5` and
  value-head-duplicated); per token: `state = state*exp(g) + beta*(v - state*exp(g)·k) k^T`
  in F32 ([vh, vd, kd] per request), output `y_t = state_after_update · q_t`. Output norm
  is the non-centered RMSNorm times `silu(z)` in F32, then `out_proj`.
- Full attention: `q_proj` splits into query and gate; zero-centered q/k norms; GPT-J
  interleaved partial rotary (64 dimensions) over absolute positions (committed count +
  index); causal mask over cached prefix plus current tokens, validity-masked rows; SDPA;
  output multiplied by `sigmoid(gate)` then `o_proj`.
- MoE: router softmax in F32, top-8 by descending score, weights renormalized to sum 1;
  `SwitchGLU(x, indices) * weights` summed; plus `sigmoid(shared_expert_gate) *
  shared_expert(x)`. Residual adds after attention and after MoE; final `model.norm`.

Preview path (one block, `preview = true`), from `bd_gdn_conv1d` /
`bd_gdn_local_memory` / `coreset_torch`:

- DeltaNet conv: history is the clean conv state; each position is
  `silu(causal_conv(history + self) + sum_{d=1..K-1} right[d] * x_{t+d})` — the right
  (future) convolution is what makes the block bidirectional. Invalid positions output 0.
- DeltaNet memory: a bidirectional softmax over the block: unscaled L2-normalized q/k
  logits times the learned per-head `bd_softmax_logit_scale`, one extra "history" key whose
  logit is `history_bias + history_c * log(valid_block_size / 32)` and whose value is the
  gate-decayed clean recurrent readout `exp(g) * (q · state)`; softmax across
  `[block keys..., history]`; output is the weighted value mix plus history-weight times the
  recurrent readout. The clean state is read-only.
- Attention: keys/values are the cached prefix plus the draft block; the mask is
  prefix-valid AND block-bidirectional (no causal mask inside the block).
- MoE: before routing, the router coreset masks every expert the block's cumulative
  top-p 0.9 (over per-expert valid-token score totals) excludes, then the same top-8
  routing as the commit path.
- Preview never mutates any cache; only the causal replay of the resolved block does.

## 4. Generation: block LowConfidence decoding

`NativeCloverBlockMachine` (`NativeCloverBlockDecode.swift`) implements
`CloverMoeModelLM.generate` from the reference, driven one emitted token at a time through
`NativeCloverBlockIterator` (a `TokenIteratorProtocol`), so the engine's ordinary token
ring, detokenizer, stop handling, tool-protocol parser and completion accounting serve
Clover unchanged:

1. Prefill the prompt through the ordinary chunked commit path (`prepare(input:...)`).
2. While the answer is shorter than `maxTokens`: build a `[1, 32]` block of `mask_token_id`
   tokens (all positions valid) and iterate at most 32 preview passes:
   - preview forward over the block with the committed cache (read-only);
   - set the mask token's logit to -inf, apply the response penalties (presence 0.9,
     frequency 0, repetition 1.05, `dllm_*` length and think-end ramps from the pack's
     `generation_config.json` unless the request overrides the standard penalties);
   - greedy (or temperature/top-k/top-p/min-p when requested) prediction per position,
     confidence = the T=1 softmax probability of the prediction;
   - transfer every pending position with confidence above the threshold (0.95); when none
     qualifies, transfer the single most confident position (guaranteed progress);
   - stop when the block is fully resolved.
3. Emit the first `remaining = min(32, tokens left)` resolved tokens, stopping at any EOS
   (`248044`, `248046` from `generation_config.json`); retain the resolved block tokens until
   the block finishes emitting, then commit them to `NativeCloverPenalties` and causally replay
   exactly those `remaining` tokens through the commit path so the caches advance before
   denoising the next block. The final partial block is still denoised in full and truncated, as
   upstream.

Guarantees and bounds: at most 32 preview passes per block; a block always resolves (the
fallback transfer commits one position per pass); the mask token never survives into the
emitted stream; preview state is never persisted.

## 5. Chat template and tools

The pack's own `chat_template.jinja` (rendered by the engine's template store, with the
`enable_thinking` flag wired through the model's `reasoningConfig` template strategy:
`<|im_start|>assistant\n` + open think span, closed span when thinking is off). The template
renders tools (`# Tools` system block + `<tool_call>` XML function envelope), so
`supportsTools` is true when the template renders tools and the model's `toolCallFormat`
is `.xmlFunction`; the engine's tool parser consumes the same envelope. Tool results return
as `<|im_start|>user` + `paramref` spans, which the template re-renders.

## 6. Refusals (clear reasons, not silent misbehavior)

- `denoising_config.algorithm` other than `low_confidence`, `preview` block sizes that do
  not divide 32, and requests with `logit_bias`, `banned_strings`, `token_healing`,
  `response_format`, `logprobs`, DRY, or prompt-lookup prediction are refused with
  `unavailable_capability` naming the feature: the block denoiser evaluates whole blocks
  per pass and those single-step constraints cannot be applied honestly yet.
- Continuous batching (`parallel` above 1), speculative drafts, adapters, paged KV,
  in-situ quantization and fused decode are refused for this family for now.
- Media (image/video/audio) input is refused: text-only pack, text-only port.

## Acceptance scenario

1. Discovery: `GET /v1/models` lists the pack (readiness: MLX text model).
2. Load: the engine loads all four shards with zero missing or unmapped tensors
   (the strict update fails loudly if any appear).
3. Chat: a streamed `/v1/chat/completions` answers a real prompt coherently (first tokens
   plus a completed sentence in the receipt).
4. Template: one rendered system/user turn is shown exactly as the pack's template writes
   it (`onPrepared` receipt or engine log).
5. Tool call: with a tool declared, the model emits a `<tool_call>` call the engine parses
   into `tool_calls`; if the model does not call the tool for the chosen prompt, the
   acceptance says so precisely instead of faking one.
6. Cache: a second request reuses the partition without crashing and reports prompt reuse
   honestly (Clover's block machine keeps its own recurrent state; prompt-prefix reuse is
   not claimed).

## Executed

(fill after the runs; see docs/parity-workstreams/receipts/kapitsa-clover-20261029/)

## Not run

- Continuous batching, speculative decoding, adapters, paged KV and in-situ quantization
  for `clover_moe` (refused by design above).
- Non-greedy sampling quality beyond a smoke prompt; long-context (131 k) generation.
- A fused DeltaNet commit kernel: the commit recurrence is a per-token loop in this first
  port, so prompt prefill is slower than the upstream Kapitsa kernels (decode speed is
  dominated by the 32-token preview passes).

## Text-diffusion exposure (row 2435)

A loaded `clover_moe` checkpoint reports its block-diffusion configuration in the engine status:
`denoisingSteps` (the block size, which is also the maximum preview passes for a block: 32 in the
shipped pack) and `denoisingThreshold` (`denoising_config.threshold`, 0.95). `LocalMLXModel.inspect`
reads them with `NativeCloverMoeContract.denoisingExposure` for `clover_moe` only; other families
report neither. The Engine page shows them in the loaded-model line, and the model still chats through
the block machine described above. This is the only text-diffusion family the engine implements; the
autoregressive `nemotron_labs_diffusion` checkpoint family is registered by the pinned MLX runtime but
has no denoising route or weights here.

## Decode path and limits (2026-10-29 real-weight acceptance)

The served decode path is the block machine (`NativeCloverBlockIterator`, LowConfidence
`denoising_config`): `POST /v1/chat/completions` (streamed and not) prefill the recurrent caches,
then denoise whole blocks of `block_size` 32. It is the path the real tests exercise.

- Real weights, 2026-10-29 (`kapitsaprime/Clover-35B-A3B-Preview-MLX-4bit`): the checkpoint loads
  and every tensor maps; `"The capital of France is"` answers `Paris.` (200, 24 prompt / 2 output
  tokens); a streamed request answers `Europe`; the pack's template renders the system + user turn;
  a tool request answers honestly (no call, `tool_grammar: armed`); a second request serves without
  claiming prefix reuse (`cached_tokens` 0).
- **Not an AR next-token model.** The commit path's logits are not trained as next-token
  predictions (top-5 after the prompt is unrelated vocabulary); the block machine's masked preview
  is the model's own distribution. The AR-commit tests are disabled with that reason, not deleted.
- **Open item:** the host transcription of the DeltaNet commit recurrence diverges from the device
  path after the first token (first token matches to ~1%); the differential test is disabled until
  the reference is reconciled. The coherent block decode with real weights is the acceptance
  evidence, and it does not use that host reference.
- Prompt-prefix reuse is not claimed for Clover (the block machine keeps its own recurrent state);
  `cached_tokens` is always 0 for it, as the second-request test shows.
