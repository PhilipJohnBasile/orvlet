---
id: ernie55-moe-architecture
title: Baidu ERNIE 5.5 Flash (ernie5_5_moe) native MLX Swift decoder (Row 3368)
type: architecture-design
status: active
---

# Baidu ERNIE 5.5 Flash (`ernie5_5_moe`) native MLX Swift decoder (Row 3368)

## Ownership and boundaries

- **Single model owner:** `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeErnie55MoeModel.swift` owns configuration validation (`NativeErnie55MoeConfiguration`), pure math primitives (`NativeErnie55MoeMath`), HCA and MLA-DSA attention blocks, 4-stream Sinkhorn mHC residual mixing and final contraction, SiTU-GLU dense and split-feature latent MoE layers, `multimax` logit post-processing, weight sanitization, and `NativeErnie55DSACache`.
- **Registry & fit owners:** `NativePopularModelFamiliesRegistration` registers `"ernie5_5_moe"` in `LLMTypeRegistry.shared`; `ModelFit.swift` registers `"ernie5_5_moe"` in `NativeModelFamilies.language` and prices hybrid HCA + MLA-DSA + Lightning Indexer caches in `KVCacheGeometry(config:)`.
- **Rollback cache owner:** HCA layers reuse `NativeDeepseekV4Cache` (`.snapshot` leaf); MLA-DSA layers own `NativeErnie55DSACache` (`.appendOnly` `TransactionalPromptLeaf` registered in `NativeUniversalPromptCheckpoints.swift`), supporting exact O(1) prefix trim and `NativeUniversalPromptCheckpoints` rollback.
- **Boundary:** This specification covers native autoregressive base-model execution on MLX Swift (`Ernie5_5_MoeForCausalLM`). Bundled `model.mtp.*` DSpark draft weights are stripped during target-model sanitization; speculative DSpark draft execution, blockwise FP8/MXFP4/JANGHT weight loaders, and chatv2p3 prompt framing remain owned by their separate modules (`ChatV2P3Sub4BitRow3367.swift`, `NativeDSpark*.swift`).
- **Verification boundary:** Pure-CPU unit and miniature-model parity tests certify every mathematical operator, cache rollback invariant, config admission/refusal, weight sanitization rule, and `KVCacheGeometry` byte calculation against the authoritative upstream reference (`baidu/ERNIE-5.5-Flash-Preview` `config.json` + BF16 safetensors headers + `baidu/vLLM-ERNIE` `Apache-2.0` implementation). Full 280B checkpoint loading and Apple Silicon GPU throughput qualification require real weights on dedicated hardware and are reported separately as unrun.

## Authoritative reference schema (`baidu/ERNIE-5.5-Flash-Preview`)

Grounded directly in `baidu/ERNIE-5.5-Flash-Preview` (`config.json` and `baidu/ERNIE-5.5-Flash-Preview-BF16` safetensors headers) and `baidu/vLLM-ERNIE` (`src/vllm_ernie/models/ernie5_5/{config.py,mhc.py,nvidia/{model.py,attention.py,moe.py}}`):

- `model_type`: `"ernie5_5_moe"`, `num_hidden_layers`: `43` (`first_k_dense_replace`: `1` dense + `42` latent MoE), `hidden_size`: `4096`, `vocab_size`: `201216`, `max_position_embeddings`: `1048576`, `rms_norm_eps`: `1e-6`.
- `compress_ratios`: length `num_hidden_layers`. `ratio > 0` selects an **HCA** layer (37 layers with ratio `128`); `ratio <= 0` (checkpoint value `-2` at layers `7, 14, 21, 28, 35, 42`) selects an **MLA-DSA** layer (6 layers).
- **Fail-closed config validation:** rejects non-positive hidden/vocab/layer/head dimensions, `compress_ratios` lengths shorter than `num_hidden_layers`, unsupported `hidden_act != "situ"`, non-positive `activation_situ_beta` or `activation_situ_linear_beta`, `hc_mult < 1`, `hc_sinkhorn_iters < 1`, non-divisible `o_groups` (`(num_attention_heads * head_dim) % o_groups != 0`), invalid `qk_rope_head_dim` (must be even and `<= head_dim` / `index_head_dim`), `scoring_func != "sigmoid"`, `n_group != 1` or `topk_group != 1`, or `num_experts_per_tok > n_routed_experts`.

## Architecture semantics

### 1. Manifold-Constrained Hyper-Connections (mHC)

- Input token embeddings `[B, L, H]` are broadcast across `hc_mult` (`4`) parallel residual streams `[B, L, hc_mult, H]`.
- For each sublayer (`self_attention_hyper_connection`, `mlp_hyper_connection`), `mapping_proj` has canonical transposed weight `[mix_hc, hc_mult * H]` where `mix_hc = (2 + hc_mult) * hc_mult` (`24`), `bias` has shape `[mix_hc]`, and `scale = [alpha_pre, alpha_post, alpha_res]` has shape `[3]`.
- **Exact ERNIE 5.5 RMS normalization:** `rms_eps` is added **outside** the square root, matching `baidu/vLLM-ERNIE` `test_mhc.py`:
  - `x_flat = residual.reshape(B, L, hc_mult * H).float32`
  - `inv_rms = 1.0 / (sqrt(mean(x_flat^2, axis=-1, keepdims=True)) + rms_eps)`
  - `mixes = (x_flat @ fn.T) * inv_rms`
  - `pre = sigmoid(mixes[..., :hc] * scale[0] + bias[:hc]) + hc_eps`
  - `post = 2.0 * sigmoid(mixes[..., hc:2*hc] * scale[1] + bias[hc:2*hc])`
  - `comb = softmax((mixes[..., 2*hc:] * scale[2] + bias[2*hc:]).reshape(..., hc, hc), axis=-1) + hc_eps`
  - Sinkhorn-Knopp in FP32: initial column normalization `comb /= sum(comb, axis=-2) + hc_eps`, then `hc_sinkhorn_iters - 1` iterations of row normalization followed by column normalization (each adding `hc_eps`).
  - Collapse: `sublayer_in = sum(pre[..., None] * residual.float32, axis=-2)` cast to model dtype, then passed to `input_layernorm` / `post_attention_layernorm`.
  - Expand: `residual_next = (post[..., None] * sublayer_out[..., None, :] + comb^T @ residual).to(dtype)`.
- **Final contraction (`model.mhc_contract`):** `hc_head_fn` (`[hc_mult, hc_mult * H]` after transpose from checkpoint `[hc_mult * H, hc_mult]`), `hc_head_base` (`[hc_mult]`), `hc_head_scale` (`[1]`):
  - Uses the same `inv_rms = 1.0 / (sqrt(mean(x_flat^2)) + rms_eps)`.
  - `coef = sigmoid((x_flat @ hc_head_fn.T) * inv_rms * hc_head_scale + hc_head_base) + hc_eps`.
  - `hidden = sum(coef[..., None] * residual.float32, axis=-2).to(dtype)`, followed by `model.norm`.

### 2. HCA layers (`compress_ratios[i] > 0`)

- Low-rank Q (`linear_q_down_proj`: `H -> q_lora_rank`, `q_layernorm`: `RMSNorm(q_lora_rank)`, `linear_q_up_proj`: `q_lora_rank -> num_attention_heads * head_dim`) with **weightless per-head RMSNorm** (`qk_norm_type == "per_head"`, `rsqrt(mean(q^2) + rms_norm_eps)`) before partial interleaved RoPE on trailing `qk_rope_head_dim` (`64`) using YaRN (`compress_rope_theta = 160000`, `rope_scaling`, `mscale = 1.0`).
- Single latent KV head (`linear_kv_proj`: `H -> head_dim`, `kv_layernorm`: `RMSNorm(head_dim)`) with the same trailing partial interleaved YaRN RoPE; stored in `NativeDeepseekV4Cache`'s `RotatingKVCache(maxSize: sliding_window)`.
- 128:1 compressor (`core_attention.compressor`: `linear_wkv`, `linear_wgate`, `ape` `[ratio, head_dim]`, `norm` `RMSNorm(head_dim)`) pools every completed `ratio`-token chunk in FP32 with softmax-weighted sum and applies YaRN RoPE at chunk start position `chunk_idx * ratio`, appending to `NativeDeepseekV4Cache`'s compressor pool.
- Attention: `scale = head_dim^-0.5`, causal sliding-window + block-causal compressed-pool visibility (`(k + 1) * ratio <= q_pos + 1`), per-head `core_attention.attn_sink` logits folded pre-softmax.
- **VHA PostMix:** `M = I + V @ U^T` (`U, V: [num_heads, rank]`, `rank = 16`), applied along the head axis (`o_mix[h] = sum_g M[h, g] * o[g]`), followed by inverse partial interleaved YaRN RoPE on trailing `qk_rope_head_dim`.
- **Gated grouped output projection:** reshape to `[B, L, o_groups, group_feat]`, multiply per-group `linear_o_group_proj` (`[o_groups, o_lora_rank, group_feat]`), gate by `sigmoid(gate_proj(q_r))` (`q_r` is post-`q_layernorm` low-rank Q, shape `[B, L, o_groups * o_lora_rank]`), and project via `o_proj` (`o_groups * o_lora_rank -> H`).

### 3. MLA-DSA layers (`compress_ratios[i] <= 0`)

- MLA projections: `q_a_proj` (`H -> hybrid_mla_q_lora_rank`) -> `q_a_layernorm` (`q_c`) -> `q_b_proj` (`hybrid_mla_num_attention_heads * (qk_nope + qk_rope)`); `kv_a_proj_with_mqa` (`H -> hybrid_mla_kv_lora_rank + hybrid_mla_qk_rope_head_dim`) -> split `(kv_c, k_pe)` -> `kv_a_layernorm(kv_c)`.
- Plain interleaved RoPE (`rope_theta = 8000000`, `scale = 1.0`, no YaRN) on trailing `hybrid_mla_qk_rope_head_dim` of `q` and on `k_pe`.
- **Lightning Indexer (`core_attention.indexer`):**
  - `q_idx = wq_b(q_c).reshape(B, L, index_n_heads, index_head_dim)`
  - `k_idx = k_norm(wk(x))` (`LayerNorm` with weight and bias, `eps = 1e-6`)
  - `weights = weights_proj(x).float32 * (index_head_dim * index_n_heads)^-0.5`
  - Partial **NeoX split-half** plain RoPE (`rope_theta`) on the **leading** `hybrid_mla_qk_rope_head_dim` (`64`) dimensions of `q_idx` and `k_idx`.
  - Orthonormal Walsh-Hadamard transform (`H_D / sqrt(D)`) along the last axis (`index_head_dim`) on both `q_idx` and `k_idx`.
  - Indexer key `k_idx` is appended to `NativeErnie55DSACache` alongside `kv_c` and `k_pe`.
  - For each query at absolute position `p` (`seq_len = p + 1`): tokens in the sliding window `[max(0, seq_len - sliding_window), seq_len)` are always attended; older tokens `[0, max(0, seq_len - sliding_window))` are scored by `sum_h weights[h] * relu(q_idx[h] · k_idx)` and the top `min(older_count, index_topk)` older positions are selected and unioned with the sliding window.
- Sparse MLA attention: expand cached `kv_c` via `kv_b_proj` (`[H, qk_nope + v_head_dim, kv_lora_rank]`) into `k_nope` and `v`, concatenate `k = [k_nope, k_pe]`, compute masked SDPA with `scale = (qk_nope + qk_rope)^-0.5` and per-head `core_attention.softmax_offset` attention sink.
- **VHA PostMix & output gate:** `o_mix = (I + V @ U^T) @ o` along the head axis, flatten `[B, L, H * v_head_dim]`, multiply by `sigmoid(gate_proj(q_c))`, and project via `o_proj`.

### 4. SiTU-GLU Dense MLP and Split-Feature Latent-MoE

- **SiTU-GLU (`hidden_act == "situ"`):** evaluated in FP32 and cast back:
  - `SiTU(g, u) = (beta * tanh(g / beta) * sigmoid(g)) * (linear_beta * tanh(u / linear_beta))` with `beta = 4.0`, `linear_beta = 25.0`.
- **Dense layers (`layer_idx < first_k_dense_replace`):** `down_proj(SiTU(gate_proj(x), up_proj(x)))`.
- **Latent MoE layers (`layer_idx >= first_k_dense_replace`, `block_sparse_moe`):**
  - Split-feature router in FP32: `scores = sigmoid(x @ gate.weight.T) + sigmoid(x @ gate.weight_1.T)`.
  - Selection uses `scores + e_score_correction_bias` for top-`num_experts_per_tok` indices (bias is selection-only).
  - Gather unbiased `weights = scores[ids]`, normalize `weights /= max(sum(weights), 1e-20)` when `norm_topk_prob == true`, and scale by per-expert `gate.routed_scaling_factor_param[ids]`.
  - Latent bottleneck: `latent = fc1_latent_proj(x)` (`H -> moe_latent_size`), run selected SiTU-GLU routed experts (`w1` gate, `w3` up, `w2` down in `moe_latent_size` space), weighted-sum in FP32, then apply `fc2_latent_proj(latent_norm(routed_sum))` (`moe_latent_size -> H`).
  - Add shared expert `shared_experts.w2(SiTU(shared_experts.w1(x), shared_experts.w3(x)))` computed directly on `hidden_size` in FP32 and cast to `x.dtype`.

### 5. LM Head and Multimax

- `lm_head` computes logits in FP32 (`NativeDeepseekV4Math.lmHeadFP32`).
- When `multimax == "lm_head"` and `multimax_ranges` / `multimax_ts` are loaded (or zero-initialized identity):
  - `y = logits + t[0]*relu(r[0] - logits) + t[1]*relu(logits - r[1]) + t[2]*relu(r[2] - logits)^2 + t[3]*relu(logits - r[3])^2`.

## Cache geometry and memory pricing (`ModelFit.swift`)

For `model_type == "ernie5_5_moe"`:
- HCA layers (`compress_ratios[i] > 0`): sliding-window cache (`sliding_window` tokens × `head_dim` × `2` bytes, single KV head `K ≡ V`) plus compressed pool (`head_dim * 2 / compress_ratio` bytes per token).
- MLA-DSA layers (`compress_ratios[i] <= 0`): full-history compressed MLA cache (`(hybrid_mla_kv_lora_rank + hybrid_mla_qk_rope_head_dim)` × `2` bytes per token, stored as `sharedLatent`) plus Lightning Indexer key cache (`index_head_dim` × `2` bytes per token in `poolBytes`).
- On the 43-layer ERNIE 5.5 Flash checkpoint (37 HCA @ ratio 128 + 6 MLA-DSA @ `kv_lora=512, k_pe=64, idx=128`), full-precision cache growth is `37 * (1024 / 128) + 6 * (576 + 128) * 2 = 296 + 8448 = 8744` bytes/token (~`8.54 KiB/tok`), plus fixed 37-layer sliding-window bytes (`37 * 128 * 1024` bytes).
