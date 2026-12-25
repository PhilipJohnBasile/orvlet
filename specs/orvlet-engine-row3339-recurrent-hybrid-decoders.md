---
id: orvlet-engine-row3339-recurrent-hybrid-decoders
title: Row 3339 native MLX Swift recurrent and hybrid decoders (mamba, olmo_hybrid, recurrent_gemma, rwkv7)
type: architecture-design
status: active
---

# Row 3339 native MLX Swift recurrent and hybrid decoders

## Ownership and boundaries

This specification defines Orvlet's native MLX Swift decoders, transactional rollback cache contracts, `ModelFit` memory accounting, and `LLMTypeRegistry` registration for four recurrent/hybrid state-space and linear-attention families (`mamba` / `falcon_mamba`, `olmo_hybrid`, `recurrent_gemma`, `rwkv7`), grounded strictly in the checked-out on-disk `state-spaces--mamba-130m-hf` checkpoint and the installed `mlx_lm 0.32.2` reference implementations:

- **Single decoder owners:**
  - `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeMambaModel.swift`: `mamba` and `falcon_mamba` (grounded in local `state-spaces/mamba-130m-hf` weights and `mlx_lm/models/mamba.py`).
  - `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeOlmoHybridModel.swift`: `olmo_hybrid` (grounded in `mlx_lm/models/olmo_hybrid.py` and `mlx_lm/models/gated_delta.py`).
  - `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeRecurrentGemmaModel.swift`: `recurrent_gemma` (grounded in `mlx_lm/models/recurrent_gemma.py`).
  - `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeRwkv7Model.swift`: `rwkv7` (grounded in `mlx_lm/models/rwkv7.py`).
- **Rollback cache owners:**
  - `mamba`, `falcon_mamba`, and `recurrent_gemma` recurrent layers use `MambaCache` (2 slots, already a `.snapshot` `TransactionalPromptLeaf`).
  - `olmo_hybrid` linear layers (4 state slots: `q_conv`, `k_conv`, `v_conv`, GDN recurrent matrix) and `rwkv7` layers (3 state slots: `time_shift`, WKV-7 state matrix, `channel_shift`) use `NativeRecurrentArraysCache` (a fixed-slot `KVCache` conforming to `TransactionalPromptLeaf` in `NativeUniversalPromptCheckpoints.swift` with `.recurrentArrays` independent contiguous snapshot capture and atomic restore).
  - `olmo_hybrid` full-attention layers use `KVCacheSimple` (`.appendOnly`), and `recurrent_gemma` local-attention layers use `RotatingKVCache(maxSize: attention_window_size)` (`.snapshot`).
- **Registry & fit owners:**
  - `NativePopularModelFamiliesRegistration` registers `"mamba"`, `"falcon_mamba"`, `"olmo_hybrid"`, `"recurrent_gemma"`, and `"rwkv7"` in `LLMTypeRegistry.shared`.
  - `ModelFit.swift` adds all five identifiers to `NativeModelFamilies.language` and adds exact recurrent/hybrid state byte accounting in `KVCacheGeometry(config:)` without requiring attention-only fields (`num_attention_heads`, `max_position_embeddings`) on pure recurrent checkpoints (`mamba`, `falcon_mamba`, `rwkv7`).
- **Verification boundary:** Pure-CPU Swift tests certify real-checkpoint forward parity on a local `state-spaces/mamba-130m-hf` checkpoint (prefill, single-token decode, full-sequence vs cached continuation, and `NativeUniversalPromptCheckpoints` bit-exact rollback against `mlx_lm 0.32.2` on CPU) plus deterministic `mlx_lm 0.32.2` CPU logit parity, cache rollback, config admission/refusal, weight sanitization, and `KVCacheGeometry` pricing for `falcon_mamba`, `olmo_hybrid`, `recurrent_gemma`, and `rwkv7`. Real large-checkpoint GPU throughput runs for `olmo_hybrid`, `recurrent_gemma`, and `rwkv7` are unrun (weights not on disk).

## Architecture contracts

### 1. `mamba` and `falcon_mamba` (`NativeMambaModel`)

- **Config aliases:** supports Hugging Face canonical and legacy keys (`hidden_size`/`d_model`, `intermediate_size`/`d_inner`, `state_size`/`d_state`, `num_hidden_layers`/`n_layer`/`n_layers`, `conv_kernel`/`d_conv`, `use_bias`/`bias`, `use_conv_bias`/`conv_bias`, `time_step_rank` integer or `"auto"` = `ceil(hidden_size / 16)`, `layer_norm_epsilon`/`rms_norm_eps`, `tie_word_embeddings` default `true`, `use_bcdt_rms` forced `true` for `model_type == "falcon_mamba"`, `mixer_rms_eps` default `1e-6`).
- **Weights (`backbone.*`):** `backbone.embeddings`, `backbone.layers.N.{norm, mixer.{in_proj, conv1d, x_proj, dt_proj, A_log, D, out_proj}}`, `backbone.norm_f`, optional `lm_head` when `!tie_word_embeddings`.
- **Sanitization:** transposes `conv1d.weight` from PyTorch `[C, 1, K]` to MLX `[C, K, 1]` when `ndim == 3 && shape[2] != 1`; drops `lm_head.weight` when `tie_word_embeddings == true`.
- **Forward:** pre-norm residual block `x + mixer(norm(x))`; `in_proj` splits `(x, z)`; causal depthwise `conv1d` padded with `(conv_kernel - 1)` left state (zero on fresh call, `cache[0]` on continuation) followed by `silu`; selective scan `delta, B, C = split(x_proj(x))`, optional weightless RMSNorm on `(delta, B, C)` for `falcon_mamba`, `delta = softplus(dt_proj(delta))`, `A = -exp(A_log)`, sequential recurrence `state = state * exp(delta[..., None] * A) + (delta * x)[..., None] * B[:, None, :]`, `y = (state @ C[..., None]).squeeze(-1) + D * x`, gated output `out_proj(silu(z) * y)`.
- **Cache (`MambaCache`):** slot 0 = conv tail `[B, conv_kernel - 1, intermediate_size]`, slot 1 = SSM state `[B, intermediate_size, state_size]`, `offset += T`.
- **Memory pricing:** `fullAttentionLayers = 0`, `stateLayers = num_hidden_layers`, `stateBytesPerLayer = (conv_kernel - 1) * intermediate_size * elementBytes + intermediate_size * state_size * 4`.

### 2. `olmo_hybrid` (`NativeOlmoHybridModel`)

- **Config:** `hidden_size`, `intermediate_size`, `num_hidden_layers`, `num_attention_heads`, `num_key_value_heads`, `head_dim`, `rms_norm_eps`, `layer_norm_epsilon` (default `1e-5`), `vocab_size`, `max_position_embeddings`, `linear_num_key_heads`, `linear_num_value_heads`, `linear_key_head_dim`, `linear_value_head_dim`, `linear_conv_kernel_dim`, `linear_allow_neg_eigval`, `tie_word_embeddings`, `attention_bias`, `rope_parameters`/`rope_theta`, `layer_types` (default `"full_attention"` when `i % 4 == 3`, else `"linear_attention"`).
- **Linear attention layer (`LinearAttentionDecoderLayer`):** pre-norm `input_layernorm` -> `linear_attn` (separate `q_proj`/`k_proj`/`v_proj` + separate depthwise `q_conv1d`/`k_conv1d`/`v_conv1d` with `silu` and `NativeRecurrentArraysCache(size: 4)` slots 0, 1, 2; L2-normalized Q/K with `head_k_dim^-0.5` folded into Q; gated delta rule in FP32 state with `g = exp(-exp(A_log) * softplus(a + dt_bias))` and `beta = sigmoid(b) * (linear_allow_neg_eigval ? 2.0 : 1.0)` stored in slot 3; `o_norm` gated RMSNorm `silu(gate) * rms_norm(out)` computed in FP32 via `precise_swiglu` semantics -> `o_proj`) -> residual -> `post_attention_layernorm` -> SwiGLU `mlp` -> residual.
- **Full attention layer (`FullAttentionDecoderLayer`):** **post-norm** residual `h = x + post_attention_layernorm(self_attn(x))` and `out = h + post_feedforward_layernorm(mlp(h))`; `self_attn` applies flat RMSNorm `q_norm(q_proj(x))` and `k_norm(k_proj(x))` before head reshape and standard RoPE (`traditional: false`), backed by `KVCacheSimple`.
- **Sanitization:** transposes `conv1d.weight` (`q_conv1d`, `k_conv1d`, `v_conv1d`) from `[C, 1, K]` to `[C, K, 1]`; drops `lm_head.weight` when `tie_word_embeddings == true`.
- **Memory pricing:** `fullAttentionLayers` from `"full_attention"`, `stateLayers` from `"linear_attention"`, `stateBytesPerLayer = (linear_conv_kernel_dim - 1) * (2 * linear_num_key_heads * linear_key_head_dim + linear_num_value_heads * linear_value_head_dim) * 2 + linear_num_value_heads * linear_value_head_dim * linear_key_head_dim * 4`.

### 3. `recurrent_gemma` (`NativeRecurrentGemmaModel`)

- **Config:** `hidden_size`, `intermediate_size`, `num_hidden_layers`, `num_attention_heads`, `num_key_value_heads`, `conv1d_width`, `rms_norm_eps`, `rope_theta`, `attention_window_size`, `logits_soft_cap`, `vocab_size`, `embeddings_scale_by_sqrt_dim` (default `true`), `block_types` / `_block_types` (`"recurrent"` / `"attention"`).
- **Norm & embeddings:** Gemma-style `RMSNorm` scaling by `(1.0 + weight)`; token embeddings scaled by `sqrt(hidden_size)` when `embeddings_scale_by_sqrt_dim == true`; optional final logit softcap `tanh(logits / c) * c` when `logits_soft_cap > 0`.
- **Recurrent block (`"recurrent"`):** `temporal_pre_norm` -> `temporal_block`: `y = gelu_approx(linear_y(x))`, `x_b = linear_x(x)` -> causal depthwise `conv_1d` (`bias = true`, cached in `MambaCache` slot 0) -> `rg_lru` (block-diagonal per-head input & recurrent gates, `log_a = -8 * gate_a * softplus(recurrent_param)`, `a = exp(log_a)`, `multiplier = sqrt(1 - exp(2 * log_a))` with `multiplier[:, 0, :] = 1.0` on fresh prefill `cache[1] == nil`, linear scan `h_t = a_t * h_{t-1} + (x * gate_x * multiplier)_t`, state cached in `MambaCache` slot 1) -> `linear_out(x_b * y)` -> residual -> `channel_pre_norm` -> `mlp_block` (`down_proj(gelu_approx(gate_proj(x)) * up_proj(x))`, hidden `intermediate_size / 2`, bias `true`) -> residual.
- **Local attention block (`"attention"`):** MQA (`1` KV head, `q_proj`/`k_proj`/`v_proj` bias `false`, `o_proj` bias `true`), partial RoPE on `head_dim / 2` (`traditional: false`), backed by `RotatingKVCache(maxSize: attention_window_size)`.
- **Memory pricing:** `slidingLayers` for `"attention"` blocks (`kvHeads = 1`, `slidingWindow = attention_window_size`), `stateLayers` for `"recurrent"` blocks (`stateBytesPerLayer = (conv1d_width - 1) * hidden_size * 2 + hidden_size * 4`).

### 4. `rwkv7` (`NativeRwkv7Model`)

- **Config:** `vocab_size`, `hidden_size`, `intermediate_size`, `norm_eps`, `head_dim`, `num_hidden_layers`, `a_low_rank_dim`, `v_low_rank_dim`, `gate_low_rank_dim`, `decay_low_rank_dim`, `tie_word_embeddings` (default `false`).
- **Layer structure:** layer 0 applies `pre_norm` (`LayerNorm`); every layer applies `attn_norm` -> `Rwkv7TimeMixing` -> residual -> `ffn_norm` -> `Rwkv7ChannelMixing` (`TokenShift` cached in slot 2, `value(relu2(key(x + (x_prev - x) * x_k)))`) -> residual.
- **Time mixing (`Rwkv7TimeMixing`):** `TokenShift` (slot 0) feeds `x_{r,w,k,v,a,g}` mixing; linear `r/k/v` projections + LoRA blocks (`w_lora` tanh, `v_lora` linear on layers `> 0` mixing against `v_first` from layer 0, `a_lora` linear -> sigmoid `iclr`, `g_lora` sigmoid bias-free); `decay = exp(-0.606531 * sigmoid(w_lora(xw)))`; L2-normalized `kk = l2_norm(k * k_k)`, `key = k * (1 + (iclr - 1) * k_a)`, `a = -kk`, `b = kk * iclr`; WKV-7 recurrence `state = state * w[..., None, :] + v[..., None] @ k[..., None, :] + (state @ a[..., None]) @ b[..., None, :]`, `y = state @ r[..., None]` (state `[B, H, D, D]` cached in slot 1); `LayerNormPerHead(eps: 64e-5)` + bonus `(r * k * r_k).sum(-1, keepdims=true) * v` -> `o_proj(out * gate)`.
- **Sanitization:** reshapes `k_k`, `k_a`, and `g_norm.{weight,bias}` to `[num_heads, head_dim]`.
- **Memory pricing:** `fullAttentionLayers = 0`, `stateLayers = num_hidden_layers`, `stateBytesPerLayer = 2 * hidden_size * elementBytes + num_heads * head_dim * head_dim * elementBytes`.
