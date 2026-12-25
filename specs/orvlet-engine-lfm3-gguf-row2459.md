# LFM3 text and vision GGUF admission (row 2459)

Row 2459: the engine loads a pinned 8-bit LFM3 1.7B text model and an LFM3-VL 2B image model and answers a
text prompt and an image question greedily, with a recorded decode speed.

## Route

- **GGUF**: runs through the pinned llama.cpp (architecture `lfm3`, `src/models/lfm3.cpp`) from the Q4_0 / Q6_K / Q8_0 GGUF. LFM3-VL uses the same text GGUF plus its `mmproj` projector.
- **Native MLX (`NativeLfm3Model.swift`)**: `lfm3` is also implemented natively in Swift on MLX (`NativeModelFamilies.language` + `LLMTypeRegistry.shared`) for MLX safetensors checkpoints such as `LiquidAI--LFM3-1.7B-MLX-8bit`. It implements the 24-layer hybrid ShortConv (`conv_L_cache = 7`) + head-gated global attention (`full_attention`, partial RoPE over the first `partial_rotary_factor` of frequencies with full-head frequency spacing via fused `MLXFast.RoPE` periods) + head-gated sliding-window attention (`sliding_attention`, `sliding_window = 256`, `rope_theta = 10_000`) + optional sandwich RMSNorm (`post_operator_norm`, `post_ffn_norm`), unwraps `language_model.` tensor prefixes, and binds `.qwen35` XML tool calls, `.thinkTagsWithEnableThinking` reasoning, and `<|im_end|>` EOT stops. `KVCacheGeometry` prices `conv` layers as exact `(conv_L_cache - 1) * hidden_size` recurrent states.

## Admission (`GGUFModelMetadata`)

`lfm3` joins `shortConvArchitectures`. Memory is estimated without reading a weight:

- `lfm3.attention.head_count_kv` is a per-layer array; a zero marks a short-convolution layer. The array must have
  one entry per block and at least one non-zero entry, otherwise the file is refused.
- Convolution layers hold a float32 state of `(shortconv.l_cache - 1) x embedding_length` values; this is counted as
  recurrent state, so prompt-cache and speculation paths that refuse recurrent models refuse LFM3 too.
- Attention layers use the standard key/value estimate with the largest head count. Sliding-window layers keep
  fewer cells than that, so the estimate is an upper bound (admission never undercounts).

Other unknown architectures keep the existing refusal.

## Embedded sampling defaults

The LFM3 GGUF files publish `general.sampling.top_k = 50`, `general.sampling.temp = 0.1` and
`general.sampling.penalty_repeat = 1.1`. llama.cpp applies these to every request field the caller leaves out, so a
request that says only `temperature: 0` is answered by llama.cpp greedily over logits with a 1.1 repetition penalty
(window 64, prompt included), not by the plain argmax.

The engine applies the same keys as model-card defaults (`GGUFSamplingDefaults`, `EngineModelHost.resolvePreset`;
`specs/engine-model-tuning.md`, "Model-card defaults"): request value, then preset, then the file's value, then the
engine default. Before this the engine ignored them, and its temperature-0 LFM3 replies left llama.cpp's on 8 of 8
prompts within 48 tokens while every single-step score agreed. To get the plain argmax, send
`repetition_penalty: 1` (llama.cpp: `repeat_penalty: 1`). Raw completions take no model-card value, on GGUF as on MLX.

## Vision

`orvlet-engine vision-ask --model <gguf> --projector <mmproj gguf> --image <png|jpg> --question <text>
[--max-tokens N] [--output <json>]` loads LFM3-VL with its projector through llama.cpp's `libmtmd`
(`lab_gguf_vision_load` / `lab_gguf_vision_answer`), answers one image question greedily (plain argmax) and prints
the answer with prompt and output token counts and the decode speed. Image input on the chat route for GGUF models
is not part of this row.

## Parity measurement

- `scripts/family-eval/raw-parity.mjs`: the same rendered prompt string to `llama-server /completion` and the engine's
  `/v1/completions`, temperature 0, the same explicit repetition penalty on both arms (default 1, plain greedy), with
  token log-probabilities from both. A prompt counts only when the text and every token match; the receipt keeps the
  largest log-probability difference and both arms' alternatives at a first divergence.
  `--engine-repeat-penalty <n>` gives the engine arm a different penalty, for diagnosis only:
  `--repeat-penalty 1.1 --engine-repeat-penalty 1` is what the two arms did before the engine applied the file's
  penalty, and shows the first token where that alone parts them.
- `scripts/family-eval/run.mjs --steps parity`: the chat route with both arms' own defaults, which exercises the
  model-card step above. The receipt records the reference server's effective defaults (`/props`) and the engine's
  sampling sources (`samplingDefaults`).
- Both arms must load the same file. A GGUF folder can hold several quantizations and the engine lists each one; the
  harness selects the engine model by the configured file name and fails when it is not listed exactly once
  (`selectListedModel`, `tests/family-eval-parity.test.mjs`). The reference is a `llama-server` built from the
  engine's pinned llama.cpp source archive.
- Template step: the engine's `/apply-template` renders the prompt with thinking off and takes no template options
  (`specs/orvlet-engine-runtime-parity.md`). The LFM3 family's parity options turn thinking on, so its entries name
  `templateKwargs: {"enable_thinking": false}` and the reference template is rendered with those
  (`templateReferenceKwargs`, `tests/family-eval-parity.test.mjs`); without the field a family keeps its own options.
- The engine refuses `logprobs` while thinking on the chat route (`specs/orvlet-engine-structured-output.md`); the
  harness records that refusal and compares the chat route by text. Token-level comparison uses the raw route, where
  GGUF completions report log-probabilities (`specs/orvlet-engine-runtime-parity.md`).

## Measured (2026-11-10, Apple M5 Max, release engine)

Receipts: `docs/parity-workstreams/receipts/row2459-20261110-fable-lfm/`. Reference: `llama-server` built from the
pinned llama.cpp source; both arms on `LFM3-1.7B-Q8_0.gguf`.

- Raw route, 8 prompts x 48 tokens: 8 of 8 identical in text and in every token with plain greedy, and 8 of 8 with
  the file's repetition penalty 1.1 on both arms. Largest log-probability difference 0.0047 nats.
- Chat route with both arms' own defaults: 8 of 8 identical text with thinking on; 8 of 8 token by token with
  thinking off.
- The state before the model-card step (`--repeat-penalty 1.1 --engine-repeat-penalty 1`): 0 of 8. At every first
  divergent token both arms report the same distribution, and the reference emits a lower-ranked token because the
  penalty lowers a repeated one. The earlier 0 of 8 was this plus the Q6_K file in the engine arm, not LFM3 numerics.
- Decode 203 tok/s at a 141-token prompt (195 at 6,786); the 31K needle is found; the tool round trip completes.
- `vision-ask` on LFM3-VL-2B Q8_0: two correct greedy answers at 196 and 170 tok/s decode.

Known difference, not part of this row: with tools the engine renders the tool schema with keys in alphabetical
order, llama.cpp and the Hugging Face template in request order, so that template case differs (73 vs 74 tokens).
