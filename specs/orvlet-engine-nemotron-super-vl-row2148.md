# Orvlet Engine: Nemotron 3.5 Super-VL (`nemotron_h_omni`) + C-RADIO ViT-H/16 + NVFP4 & Library Fit Verdicts (Rows #2148, #2669, #2914)

## Scope

This specification governs native Orvlet Engine support for the **NVIDIA Nemotron 3.5 Super-VL** (`nemotron_h_omni` / `NemotronH_Omni_Reasoning_V3`) multimodal hybrid Mamba-2 + LatentMoE + grouped-query-attention family and its **C-RADIO ViT-H/16** (`model_type: "radio"`) vision encoder, dynamic-resolution image processor, **ModelOpt NVFP4 + FP8** checkpoint recognition and dequantization, and library memory fit verdicts:

- **Row #2148** (`engine.arch.vision.super_vl_radio`): Native C-RADIO ViT-H/16 vision encoder (`vision_model.radio_model.*`), `vision_final_layernorm`, 2x2 `ps_version: "v2"` pixel-shuffle adapter, and `mlp1` (`RMSNorm -> Linear -> ReLU² -> Linear`) multimodal projector into `nemotron_h_omni`, together with dynamic aspect-preserving image tiling (`image_processing_nemotron_h_omni.py`) and OpenAI `image_url` + Anthropic base64 `image` wire routing.
- **Row #2669**: `nemotron_h_omni` registration across catalog discovery, `ModelFit` hybrid KV + Mamba-2 + vision footprint pricing (`llm_config` / `text_config` resolution and `layers_block_type` layer-count inference), LatentMoE (`moe_latent_size`, `fc1_latent_proj`, `fc2_latent_proj`) backbone execution, reasoning (`<think>...</think>`) and `.xmlFunction` tool parsers, and `NativeModelFitVerdict` variant tables for Nemotron 3.5 Super-VL 120B-A12B and Nemotron 3.5 Lightning 30B-A3B.
- **Row #2914**: ModelOpt NVFP4 (`hf_quant_config.json`, packed `U8` FP4 E2M1 + `F8_E4M3` per-16 block scale + `F32` global `weight_scale_2`) and FP8 (`F8_E4M3` + `F32` `weight_scale`) checkpoint recognition, large config/index admission (`8.67 MB` `config.json` and `19.52 MB` `model.safetensors.index.json` with `169,505` tensors), and exact unit-tested numerical dequantization and forward pass on synthetic weights for `nemotron_h_omni` and `nemotron_h`.

## Single-Source Ownership

- [`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeSuperVLVision.swift`](../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeSuperVLVision.swift) owns:
  - `CRadioConfiguration` and `NativeSuperVLVision` configuration admission (supporting both standalone `admit(text:vision:)` and full root `nemotron_h_omni` `config.json` with `llm_config`, `vision_config`, `mlp_ratio`, `downsample_ratio`, `ps_version`, `projector_hidden_size`, and `img_context_token_id`).
  - `NativeCRadioVisionModel` (CPE `128x128` position embedding bilinear interpolation, 3 CLS + 7 register prefix tokens, `[B, 3, H, W]` -> `[B, rows * cols, 768]` patchifier, 32 pre-norm ViT-H/16 blocks with fused QKV weight sanitization, and prefix token stripping).
  - `NativeNemotronHOmniVisionProjector` (`vision_final_layernorm`, 2x2 pixel shuffle v1/v2 `1280 -> 5120`, and `mlp1` `RMSNorm(5120, eps=1e-5) -> Linear(5120 -> 20480) -> ReLU² -> Linear(20480 -> 4096)`).
  - `NativeNemotronHOmniImageProcessor` (dynamic patch grid calculation matching `_compute_target_patches`, single-pass sRGB `asMLXArray(colorSpace: sRGB)` clamped `[0, 1]` + MLX CLIP normalization `(x - mean) / std`, `<img><image>...<image></img>` prompt token expansion with checkpoint IDs `19`/`20`/`18`, and OpenAI `image_url` / Anthropic base64 `image` wire conversion).
  - `NativeNemotronHOmniVLM` (`VLMModel` + `LLMModel` + `KVCacheDimensionProvider` + `LoRAModel` implementing the active `LanguageModel.prepare(_:cache:state:prefill:)` protocol requirement so C-RADIO vision encoding and `input_ids == img_context_token_id` embedding scatter execute on every multimodal prefill rather than falling back to `LLMModel`'s text-only default `prepare`).
- [`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/ModelFit.swift`](../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/ModelFit.swift) owns `NativeModelFamilies` (`"nemotron_h_omni"` in both `language` and `vision`), `KVCacheGeometry` (`llm_config` lookup, `layers_block_type` layer count fallback, and Mamba-2 state + sparse attention KV pricing), and `NativeModelFitVerdict` variant tables for Nemotron 3.5 Super-VL 120B-A12B and Nemotron 3.5 Lightning 30B-A3B.
- [`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeModelOptImport.swift`](../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeModelOptImport.swift), [`NativeNVFP4Checkpoint.swift`](../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeNVFP4Checkpoint.swift), [`HubModelFiles.swift`](../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/HubModelFiles.swift), and [`LocalMLXModel.swift`](../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/LocalMLXModel.swift) own 16 MiB `config.json` and 64 MiB `model.safetensors.index.json` (`250,000` tensor map entries) admission and exact NVFP4/FP8 -> MLX tensor dequantization.
- [`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeQwenArchitectureRegistration.swift`](../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeQwenArchitectureRegistration.swift), [`EngineVisionLoader.swift`](../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineVisionLoader.swift), [`ModelLibrary.swift`](../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/ModelLibrary.swift), [`ModelDiscovery.swift`](../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/ModelDiscovery.swift), [`NativeModelCompatibility.swift`](../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeModelCompatibility.swift), [`EngineParsers.swift`](../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineParsers.swift), and [`ArchitectureModelPatches.swift`](../packages/desktop/native/orvlet-engine/Sources/OrvletEngine/ArchitectureModelPatches.swift) wire `nemotron_h_omni` registration, readiness, reasoning/tool parsing, and `<|im_end|>` EOT handling.

## Real Checkpoint Architecture (`NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4`)

Inspection of `$ORVLET_LOCAL_MODELS_DIR/nvidia--NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4` (88 safetensors shards, 75.1 GB total, `169,505` indexed tensors) establishes the authoritative on-disk layout:

1. **Top-Level Configuration (`config.json`, 8,668,620 bytes)**:
   - `"model_type": "nemotron_h_omni"`, `"architectures": ["NemotronH_Omni_Reasoning_V3"]`
   - `"downsample_ratio": 0.5`, `"force_image_size": 512`, `"patch_size": 16`, `"ps_version": "v2"`
   - `"vit_hidden_size": 1280`, `"projector_hidden_size": 20480`
   - `"img_context_token": "<image>"`, `"img_context_token_id": 18` (`<img>` = 16, `</img>` = 17, `<image>` = 18)
   - `"norm_mean": [0.48145466, 0.4578275, 0.40821073]`, `"norm_std": [0.26862954, 0.26130258, 0.27577711]`
   - Language backbone configuration is nested under `"llm_config"` (not `"text_config"`).
2. **Language Backbone (`llm_config`, 120B total / 12B active)**:
   - `"model_type": "nemotron_h"`, `"architectures": ["NemotronHForCausalLM"]`
   - `hidden_size = 4096`, `vocab_size = 131072`, `max_position_embeddings = 1048576` (1M context)
   - `layers_block_type`: **88 layers** (`num_hidden_layers` is omitted in `llm_config` and inferred from `layers_block_type.count == 88`):
     - 40 `"mamba"` layers
     - 40 `"moe"` layers
     - 8 `"attention"` layers (indices 7, 16, 25, 36, 47, 58, 69, 78)
   - Grouped-Query Attention: `num_attention_heads = 32`, `num_key_value_heads = 2`, `head_dim = 128`, `attention_bias = false`
   - Mamba-2: `mamba_num_heads = 128`, `mamba_head_dim = 64` (`intermediate = 8192`), `ssm_state_size = 128`, `conv_kernel = 4`, `n_groups = 8`, `mamba_ssm_cache_dtype = "float32"` (`conv_dim = 8192 + 2 * 8 * 128 = 10240`)
   - LatentMoE: `n_routed_experts = 512`, `num_experts_per_tok = 22`, `n_shared_experts = 1`, `moe_intermediate_size = 2688`, `moe_shared_expert_intermediate_size = 5376`, `moe_latent_size = 1024`, `routed_scaling_factor = 5.0`, `mlp_hidden_act = "relu2"`
     - Each MoE block projects hidden states `4096 -> 1024` via `fc1_latent_proj.weight` (`BF16 [1024, 4096]`), routes across 512 NVFP4 experts (`up_proj` unpacked `[2688, 1024]`, `down_proj` unpacked `[1024, 2688]`), projects back `1024 -> 4096` via `fc2_latent_proj.weight` (`BF16 [4096, 1024]`), and adds `shared_experts` (`4096 -> 5376 -> 4096`).
   - Embedded MTP Head: `"num_nextn_predict_layers": 1`, `"mtp_layers_block_type": ["attention", "moe"]`, stored under `language_model.mtp.layers.{0,1}.*` in shard 88.
3. **Vision Tower (`vision_config`, C-RADIO ViT-H/16, `model_type: "radio"`)**:
   - `hidden_size = 1280`, `num_hidden_layers = 32`, `num_attention_heads = 16` (`head_dim = 80`), `mlp_ratio = 4.0` (`intermediate_size = 5120`), `hidden_act = "gelu"`, `layer_norm_eps = 1e-6`, `qkv_bias = true`
   - `patch_size = 16`, `image_size = 224`, `max_img_size = 2048` (`128x128 = 16,384` CPE position grid)
   - `num_cls_tokens = 3`, `num_registers = 7` (`num_summary_tokens = 10` prefix tokens stripped before spatial projection)
   - `min_num_patches = 1024`, `max_num_patches = 13312`
   - Tensor keys in shard 1 (`model-00001-of-00088.safetensors`, all BF16 except F32 conditioner buffers):
     - `vision_model.radio_model.input_conditioner.{norm_mean,norm_std}`
     - `vision_model.radio_model.model.patch_generator.cls_token.token` (`[10, 1280]`)
     - `vision_model.radio_model.model.patch_generator.embedder.weight` (`[1280, 768]`)
     - `vision_model.radio_model.model.patch_generator.pos_embed` (`[1, 16384, 1280]`)
     - `vision_model.radio_model.model.blocks.<0..31>.{norm1,attn.qkv,attn.proj,norm2,mlp.fc1,mlp.fc2}.{weight,bias}`
     - `vision_projector.vision_final_layernorm.{weight,bias}` (`[1280]`)
     - `mlp1.0.weight` (`[5120]`, RMSNorm eps=1e-5)
     - `mlp1.1.weight` (`[20480, 5120]`, Linear1 bias=false)
     - `mlp1.3.weight` (`[4096, 20480]`, Linear2 bias=false after ReLU²)
4. **ModelOpt NVFP4 + FP8 Quantization (`hf_quant_config.json`)**:
   - `"producer": {"name": "modelopt", "version": "0.42.0"}`
   - `"quant_algo": "MIXED"`:
     - Routed MoE experts (`*experts*`) use **NVFP4** (`num_bits: (2, 1)`, `block_sizes: {-1: 16, "type": "dynamic", "scale_bits": (4, 3)}`), stored as packed `U8 [out, in / 2]`, `weight_scale` `F8_E4M3 [out, in / 16]`, and `weight_scale_2` `F32 []` (or `[1]`).
     - Mamba-2 and Attention projections (`in_proj`, `out_proj`, `q_proj`, `k_proj`, `v_proj`, `o_proj`) and shared experts use **FP8** (`num_bits: (4, 3)`), stored as `F8_E4M3 [out, in]` + `weight_scale` `F32 []`.
     - Vision tower (`vision_model.*`, `vision_projector.*`, `mlp1.*`), embeddings (`embed_tokens`), `lm_head`, norms, Mamba `conv1d`/`A_log`/`D`/`dt_bias`, router gates, and LatentMoE `fc1_latent_proj`/`fc2_latent_proj` remain unquantized BF16/F32.

## Hybrid Memory Pricing & Library Fit Verdicts

1. **Per-Token KV & Fixed Mamba-2 State**:
   - Only the 8 `"attention"` layers allocate token-growing KV cache:
     $$\text{kvBytesPerToken (FP16)} = 8 \times 2 \times 2 \times 128 \times 2 = 8{,}192\text{ B/tok}$$
   - Each of the 40 `"mamba"` layers allocates a fixed recurrent state independent of sequence length:
     $$\text{convBytes} = (4 - 1) \times (8192 + 2 \times 8 \times 128) \times 2 = 61{,}440\text{ B}$$
     $$\text{ssmBytes (float32)} = 128 \times 64 \times 128 \times 4 = 4{,}194{,}304\text{ B}$$
     $$\text{stateBytesPerLayer} = 4{,}255{,}744\text{ B}, \quad \text{totalFixedStateBytes} = 40 \times 4{,}255{,}744 = 170{,}229{,}760\text{ B}\ (\approx 162.3\text{ MiB})$$
   - The 40 `"moe"` layers allocate zero persistent KV or recurrent state.
2. **Fit Verdicts (`NativeModelFitVerdict`)**:
   - **Nemotron 3.5 Super-VL 120B-A12B**:
     - `NVFP4` (~75.1 GB on disk): Fits comfortably on 128 GB / 192 GB Macs (`fits`, recommended on 128 GB), fits tightly on 96 GB Macs (`tight`), and exceeds budget on <= 64 GB Macs (`tooLarge`).
     - `BF16` (~248.0 GB): Exceeds single-Mac unified memory up to 192 GB (`tooLarge`).
   - **Nemotron 3.5 Lightning 30B-A3B**:
     - `4-bit` (~17.0 GB) / `NVFP4` (~21.6 GB): Fits on >= 32 GB Macs (`fits`, tight on 24 GB for 4-bit), exceeds budget on 16 GB Macs (`tooLarge`).

## Validation

- Execute Swift unit tests via:
  - `node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --filter "NemotronSuperVL|Nemotron|CRadio|ModelOpt"`
- Execute workspace validation via:
  - `pnpm typecheck && pnpm lint && pnpm architecture:check`

## Direct ModelOpt load (rows #2148, #2549 and #2669)

The registered Omni vision loader accepts the local mixed FP8/NVFP4 export.
It reads the same validated tensor layout as import-modelopt. In the direct
path, weight_scale_2 is the ModelOpt reconstruction multiplier. A group of
16 low-nibble-first E2M1 weights shares one E4M3 block scale. Each expert
has its own global multiplier, including experts in the same routed bank.
The loader keeps routed up and down matrices packed during inference and
checks the expert count, dimensions and order against the language graph.
Shared NVFP4 projections also stay packed. The dense FP8 projections use
MXFP8 matmul with unit E8M0 block scales and the checkpoint's F32 multiplier. Installation verifies all language, C-RADIO and
projector parameters before decoding. A malformed bank fails the load.
The standalone BF16 import remains available as a separate conversion.
Synthetic numerical and multimodal tests and execution of the full checkpoint
are separate acceptance results.

The on-disk 120B index and all 88 shard headers yield 42,066 NVFP4
projections and 113 FP8 projections, including embedded MTP tensors.
The direct vision load omits the MTP head. The miniature hybrid fixture
exercises dense and routed packed weights, image embedding insertion,
and strict loading of a separately imported BF16 pack. It compares the
two sets of last-token logits. Full-model image quality, decode speed,
and peak residency require running the 120B checkpoint.

The raw mixed checkpoint uses the packed vision adapter even under
autoTightFit. The generic MLX language loader cannot install these weights.
It is ineligible for deferred vision residency, and requests that explicitly
require the language loader fail during loader selection. Converted BF16
checkpoints retain the ordinary loader-selection policy.

### Text-only `nemotron_h` direct packed ModelOpt NVFP4/FP8 (row #2549)

Text-only `nemotron_h` (`NemotronHForCausalLM`) mixed ModelOpt checkpoints such as
`nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4` (52 hybrid Mamba-2 + MoE + GQA layers,
128 routed NVFP4 experts per MoE layer, NVFP4 shared experts and NVFP4 `lm_head`, FP8 Mamba
`in_proj`/`out_proj`, BF16 attention projections, and `mtp.*` embedded head tensors) also load
natively without BF16 expansion via `NativeNemotronSuperVLModel.languageLayout(_:sidecar:)` and
`NativeNemotronSuperVLModel.loadLanguageIfApplicable(_:)`:

- `NativeModelReadiness` admits text-only `nemotron_h` checkpoints matching `languageLayout` as
  `.language`, bypassing the generic `import-modelopt` refusal.
- `EngineVisionLoader` dispatches `.language` loads of matching checkpoints to
  `NativeNemotronSuperVLModel.loadLanguageIfApplicable(_:)`, which constructs
  `NativeNemotronHOmniVLM(configurationData: data, includeVision: false)` and runs the shared
  `NativeNemotronSuperVLModel.install(directory:layout:into:)` installer.
- `install` accepts both `language_model.backbone.*` / `language_model.lm_head` (Super-VL Omni)
  and top-level `backbone.*` / `lm_head` (text-only `nemotron_h`), mapping top-level language
  modules into `language_model.*`, skipping `mtp.*` / `language_model.mtp.*`, packing routed
  experts into `NativeNVFP4ExpertProjection` (preserving per-expert F32 `weight_scale_2`),
  packing NVFP4/FP8 dense projections (including `lm_head` and `shared_experts`) into
  `NativeNemotronPackedLinear`, and verifying all parameters with `verify: .all`.
