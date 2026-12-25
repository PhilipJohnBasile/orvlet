# Native Dream / DiffuCoder Iterative Denoising Diffusion Adapter (Row #2988)

## Scope

Implement native iterative denoising diffusion language-model support in `orvlet-engine` for the
Dream / DiffuCoder-7B family (`apple/DiffuCoder-7B-cpGRPO`, `mlx-community/DiffuCoder-7B-cpGRPO-8bit`),
honest readiness and fit verdicts across diffusion language models (including Diffusion Gemma 4
26B-A4B), and status reporting of diffusion denoising metadata (`denoisingSteps` /
`denoisingThreshold`).

Upstream references (inspected read-only from the local checkpoint metadata and Python reference
modules; no weights downloaded or modified):

- `apple/DiffuCoder-7B-cpGRPO` / `mlx-community/DiffuCoder-7B-cpGRPO-8bit`:
  `config.json`, `generation_config.json`, `tokenizer_config.json`, `model.safetensors.index.json`,
  `configuration_dream.py`, `modeling_dream.py`, `generation_utils.py`, `tokenization_dream.py`
  (Apache-2.0, Copyright 2024 The Dream team, HKUNLP Group and the HuggingFace Inc. team).

## 1. Discovery, Tokenizer, and Admission

### Configuration contract (`NativeDreamDiffusionContract`)

- Validates flat `config.json` (no nested `text_config`) declaring `model_type` equal to `"Dream"`
  or `"dream"` (case-insensitive) and, when `architectures` is present, containing `"DreamModel"`.
- Validated geometry fields (all checked strictly before layer allocation):
  - `hidden_size` (3584 on DiffuCoder-7B), `intermediate_size` (18944), `num_hidden_layers` (28),
    `num_attention_heads` (28), `num_key_value_heads` (4, defaults to `num_attention_heads`),
    `head_dim` (optional; defaults to `hidden_size / num_attention_heads` = 128).
  - `hidden_act`: `"silu"` only.
  - `rms_norm_eps`: positive finite float (`1e-6`).
  - `rope_theta`: positive finite float (`1_000_000.0`; `rope_scaling` must be absent or `null`).
  - `vocab_size` (152064), `max_position_embeddings` (131072), `tie_word_embeddings` (`false` on
    DiffuCoder-7B; `true` supported via tied output projection).
  - `mask_token_id`: required integer in `0..<vocab_size` (`151666`, `<|mask|>`).
  - `bos_token_id` (151643), `eos_token_id` (151643), `pad_token_id` (151643).
  - `use_sliding_window`: must be `false` (sliding-window Dream variants are unreviewed and refused).
- Quantization metadata: DiffuCoder-7B MLX 8-bit stores MLX affine quantization (`bits: 8`,
  `group_size: 64`) with per-layer booleans (`true` for quantized projections/embeddings/`lm_head`,
  `false` for norms and rope). The pinned `BaseConfiguration` parses boolean per-layer entries
  (`false` -> `.skip`, `true` -> default quantization) directly.
- `NativeDreamDiffusionArchitectureRegistration` registers both `"Dream"` and `"dream"` in
  `LLMTypeRegistry.shared` and `NativeModelFamilies.language`. Every loader entry point
  (`NativeModelReadiness`, `EngineVisionLoader`, `EngineBenchmark`) runs registration before
  querying the registry.

### Slow Byte-Level BPE Tokenizer (`NativeDreamByteBPETokenizer`)

`mlx-community/DiffuCoder-7B-cpGRPO-8bit` ships `vocab.json`, `merges.txt`, `added_tokens.json`,
`special_tokens_map.json`, and `tokenizer_config.json` (`tokenizer_class: "DreamTokenizer"`) without
a fast `tokenizer.json`.

- `NativeDreamByteBPETokenizer` implements `Tokenizers.Tokenizer` matching `tokenization_dream.py`:
  1. Unicode NFC normalization (`precomposedStringWithCanonicalMapping`).
  2. Longest-first splitting on `added_tokens_decoder` / `added_tokens.json` respecting `lstrip`,
     `rstrip`, and `special`.
  3. Exact Qwen2 / Dream pre-tokenization regex:
     `(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+`.
  4. Reversible GPT-2 byte-to-unicode mapping (`bytes_to_unicode`) and priority-queue BPE merge
     application using `merges.txt` ranks with leftmost tie-breaking.
  5. Decoding via `byte_decoder` with UTF-8 replacement (`errors="replace"`), skipping special tokens
     when `skipSpecialTokens == true`, and `spaces_between_special_tokens = false`.
  6. Chat template compilation and rendering via `Jinja` with `specialTokenContext`.
- `HubModelFiles.complete`, `HubCatalog.mlxProblem`, `LocalMLXModel.inspect`, `LocalMLXModel.artifacts`,
  `EngineChatTemplateBase.read`, and `NativeMLXTokenizerLoader.upstream` admit Dream slow byte-level
  BPE folders (`vocab.json` + `merges.txt` + `tokenizer_config.json`) while keeping unrelated
  tokenizer-less families (such as `qwen3_tts`) on the existing `weightsOnly` path.

### Honest Readiness & Fit Verdicts (Including Diffusion Gemma 4 26B-A4B)

- `NativeModelReadiness.assess`:
  - Admits valid `Dream` / `dream` checkpoints on `.language` after validating
    `NativeDreamDiffusionContract`.
  - Explicitly detects Diffusion Gemma 4 checkpoints (`model_type` in
    `diffusiongemma`, `diffusion_gemma`, `diffusion_gemma4`, `gemma4_diffusion`; `architectures`
    mentioning `DiffusionGemma` or `Gemma4Diffusion`; or `gemma4*` configs carrying diffusion
    markers `denoising_config` / `diffusion_config` / `mask_token_id`) and refuses autoregressive
    loading with an actionable message stating that Diffusion Gemma 4 requires its own iterative
    denoising adapter rather than the autoregressive Gemma 4 decoder.
- `KVCacheGeometry` sets `refusesQuantizedKV = true` for `Dream` / `dream` because bidirectional
  diffusion keeps no autoregressive quantized KV cache.
- `NativeModelFitVerdict` (Foundation-only, in `ModelFit.swift`) evaluates any model checkpoint
  (including DiffuCoder-7B and Diffusion Gemma 4 26B-A4B) against a Mac's `NativeMemoryBudget` and,
  when a variant is too large to fit, names the largest quantization/variant that fits with exact
  memory numbers (e.g., Diffusion Gemma 4 26B-A4B BF16 51.6 GB fits on 128 GB Macs; on 64 GB Macs
  BF16 is too large and 8-bit is the largest fitting quant; on 32 GB Macs 4-bit is the largest
  fitting quant).

### Denoising Status Exposure

- `LocalMLXModel.inspect` populates `denoisingSteps` (from `generation_config.json` `steps`,
  defaulting to `512` per `DreamGenerationConfig`, bounded `1...4096`) and `denoisingThreshold`
  (present only when the checkpoint explicitly declares a `[0, 1]` threshold; `nil` for scheduled
  Dream/DiffuCoder top-k denoising).
- `EngineModelHost.status()` projects `denoisingSteps` and `denoisingThreshold` on
  `EngineStatus.LoadedModel`.
- `packages/shared/src/orvlet-engine.ts` permits `denoisingSteps` up to `4096`, and
  `packages/ui/src/settings/local-models/engineRuntimeShared.ts` formats threshold-free diffusion
  models as `text diffusion: <N> denoising steps` while keeping Clover's block-diffusion wording
  unchanged when `denoisingThreshold != null`.

## 2. Model Forward Pass & Weight Mapping (`NativeDreamDiffusionModel`)

Tensor names in `mlx-community/DiffuCoder-7B-cpGRPO-8bit` map 1:1 onto the Swift module tree:

- `model.embed_tokens` -> `Embedding(vocab_size, hidden_size)`
- `model.layers.{i}.input_layernorm` -> `RMSNorm(hidden_size, eps: rms_norm_eps)` (standard, not zero-centered)
- `model.layers.{i}.self_attn.{q_proj, k_proj, v_proj}` -> `Linear(..., bias: true)`
- `model.layers.{i}.self_attn.o_proj` -> `Linear(..., bias: false)`
- `model.layers.{i}.post_attention_layernorm` -> `RMSNorm(hidden_size, eps: rms_norm_eps)`
- `model.layers.{i}.mlp.{gate_proj, up_proj, down_proj}` -> `Linear(..., bias: false)` with `silu(gate) * up`
- `model.norm` -> `RMSNorm(hidden_size, eps: rms_norm_eps)`
- `lm_head` -> `Linear(hidden_size, vocab_size, bias: false)` (omitted when `tie_word_embeddings == true`)

Forward math (matching `modeling_dream.py`):

- Full bidirectional self-attention (`is_causal = False`): `MLXFast.scaledDotProductAttention` with
  `mask: .none` so every token in `[prompt..., canvas...]` attends to every other token (both left
  and right context).
- Standard NeoX RoPE (`traditional: false`, `base: rope_theta`, `offset: 0`) applied to queries and
  keys on every denoising forward pass over the full canvas.
- `newCache(parameters:)` returns `[]` (no KV cache is persisted across diffusion steps or across
  turns; prompt-prefix cache reuse is never claimed).
- `sanitize(weights:)` drops `rotary_emb.inv_freq` (and `lm_head.*` only when tied) and passes all
  other tensors through unchanged so strict loading (`verify: [.all]`) fails loudly on any
  unmapped or missing tensor.

## 3. Shifted-Logit Iterative Mask-Unmask Denoising (`NativeDreamDiffusionDecode`)

Ownership: one `NativeDreamDiffusionMachine` / `NativeDreamDiffusionIterator` owns each active
request's mutable canvas `[Int32]` and mask state; no state outlives the request.

1. **Canvas initialization**:
   - Canvas length `genLen` is the requested `max_tokens` (clamped to `contextLimit - promptLen`),
     or `min(contextLimit - promptLen, defaultSteps)` (`512` on DiffuCoder-7B) when the client omits
     `max_tokens`, preventing full-context 131K mask canvas allocation.
   - `canvas = promptTokens + [maskTokenID] * genLen`.
2. **Step schedule (`generation_utils.py`)**:
   - Linear timesteps `t_i = 1 - (1 - eps) * i / steps` for `i = 0...steps` (`eps = 1e-12`).
   - On step `i`, `transferCount = (i < steps - 1) ? Int(Double(remainingMasks) * (1 - s / t)) : remainingMasks`.
   - Zero-transfer steps (`transferCount == 0 && i < steps - 1`) mutate nothing in `generation_utils.py`
     and are skipped without invoking redundant forward passes, preserving exact mathematical parity
     with the full `steps` schedule.
3. **Shifted-logit alignment (`generation_utils.py:411`)**:
   - Each active step evaluates `rawLogits = model.forwardBidirectional(canvas)` (`[1, L, V]`) and
     shifts right by one position: `shifted = cat([rawLogits[:, :1, :], rawLogits[:, :-1, :]], axis: 1)`.
   - Position `p` (`p >= 1`) is predicted by `rawLogits[0, p - 1, :]`.
   - `maskTokenID` logits are set to `-Float.infinity` so `<|mask|>` is never predicted or emitted.
4. **Confidence scoring and unmasking**:
   - Algorithms:
     - `.entropy`: negative Shannon entropy `sum_v p_v * log(p_v + 1e-10)` (DiffuCoder-7B-cpGRPO's
       canonical algorithm).
     - `.maskgitPlus`: top-1 / sampled probability `p[x0]`.
     - `.topkMargin`: `top1_prob - top2_prob`.
     - `.origin`: stochastic transfer with probability `1 - s / t`.
   - When `temperature == 0` (deterministic greedy):
     - Token prediction is `argmax` over shifted logits (tie-broken by lowest vocab ID).
     - Unconfigured `"origin"` from the base Dream `generation_config.json` resolves to
       deterministic confidence-ordered `.entropy` with `alg_temp = 0` (top-`k` confidence selection,
       tie-broken by lowest canvas position index).
   - When `temperature > 0`: applies temperature, `top_k`, `top_p`, and seeded sampling matching
     `sample_tokens` in `generation_utils.py`.
5. **Monotonic prefix emission, lossless EOS early-stop, cancellation, and timing**:
   - Already-unmasked positions are never re-masked or overwritten in Dream diffusion.
   - `NativeDreamDiffusionIterator` emits contiguous unmasked leading tokens as soon as they become
     final and stops denoising immediately once the contiguous unmasked prefix reaches any EOS token
     (`<|endoftext|>` 151643, `<|im_end|>` 151645, or configured stop IDs). Because unmasked prefix
     tokens are immutable, stopping at the first finalized prefix EOS is token-for-token identical
     to running every remaining step and trimming afterward.
   - `Task.checkCancellation()` / `Task.isCancelled` is checked before every denoising forward pass.
   - Step 0's bidirectional forward pass is recorded in `promptPrefillTime`; subsequent denoising
     steps accrue to generation/decode time and accurate `prompt_tokens` / `completion_tokens` usage.

## 4. Chat Template, Stop Markers, and Tool Support

- `NativeDreamDiffusionModel.toolCallFormat` is `.json`, matching DiffuCoder-7B's Qwen2.5 ChatML
  template (`<tools>...</tools>` and `<tool_call>\n{"name": ..., "arguments": ...}\n</tool_call>`).
- `ArchitectureModelPatches` registers `"dream": ["<|im_end|>", "<|endoftext|>"]` so `<|im_end|>`
  (151645) and `<|endoftext|>` (151643) terminate turns cleanly.
- `supportsTools` follows the engine's single template rule (`NativeModelLoadConfiguration.supportsTools`):
  `true` when the installed or custom template references `tools`, `false` when it does not.
- Tool-protocol requests route through `NativeGuardedToolStreamTask` without attaching an
  autoregressive `toolOpenerCounter` logit processor (whose count would stay 0 on a diffusion
  iterator and drop tool calls).

## 5. Refusals (Explicit `unavailable_capability`)

- Requests on `NativeDreamDiffusionModel` with `logit_bias`, `banned_strings`, `token_healing`,
  `response_format`, `logprobs`, `prompt_logprobs`, `prediction` (prompt-lookup), `thinkingBudget`,
  `thinkingReserve`, `loopGuard`, `reasoningLoop != .off`, or DRY sampling are refused before
  generation with `unavailable_capability`.
- Quantized KV caches (`int8` / `int4`), TurboQuant, paged KV caches, continuous batching
  (`parallel > 1`), fused one-token decode, and prompt-prefix KV reuse are refused or disabled.

## 6. Verification Boundary

- **Executed in unit/CI checks (CPU-only, fast synthetic tensors + real checkpoint metadata)**:
  - `NativeDreamDiffusionContract` admission, rejection, and `denoisingSteps`/`denoisingThreshold`
    exposure against real `$ORVLET_LOCAL_MODELS_DIR/mlx-community--DiffuCoder-7B-cpGRPO-8bit/`
    metadata and synthetic configs.
  - `NativeDreamByteBPETokenizer` token-for-token parity against `tokenization_dream.py` golden IDs
    and Qwen2.5 chat template + tool rendering + `supportsTools`.
  - Bidirectional vs causal attention parity check (proving later tokens influence earlier positions
    with `mask: .none`).
  - Shifted-logit alignment, deterministic `temperature == 0` multi-step confidence/entropy unmasking
    order, lossless EOS early-stop trimming, cancellation mid-denoising, and timing/usage stats.
  - Honest fit verdicts for DiffuCoder-7B and Diffusion Gemma 4 26B-A4B across 16/32/64/128 GB Macs,
    plus Diffusion Gemma 4 autoregressive refusal.
- **Not run in this lane (deferred to serialized M5 Max GPU verification)**:
  - Loading the 8.09 GB DiffuCoder-7B-cpGRPO-8bit safetensors weights onto Metal GPU, measuring live
    prefill/decode throughput, and comparing full-weight temperature-0 output against PyTorch
    `transformers` `DreamModel.diffusion_generate`.
