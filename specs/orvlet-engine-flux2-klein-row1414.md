# FLUX.2 Klein in the Orvlet Engine

This is the focused behavior contract for parity row 1414 and a companion to
[`orvlet-engine-images.md`](orvlet-engine-images.md). It covers local FLUX.2 Klein 4B and 9B
text-to-image generation through the existing Orvlet Engine image-model setting and API.

## Discovery and ownership

- Discover a local diffusers folder only when `model_index.json` declares `Flux2KleinPipeline` and
  the model's component set is complete: `transformer`, `text_encoder`, `vae`, `tokenizer` and
  `scheduler`. Read only from the existing Hugging Face cache or Orvlet model folders; never fetch
  or modify a model.
- Accept safetensors files only, using the engine's bounded shard-index rules. Reject PyTorch pickle
  weights, missing files, malformed configs, unsafe shard names and unsupported architecture sizes
  as an unsupported image model with a reason.
- Keep `EngineImageHost` as the single owner of the selected and resident image pipeline. The new
  family loads only after the selected image model receives an image request. Existing model choice,
  queue, identity recheck, memory admission, cancellation, output confinement and loopback
  authorization rules remain in force.

## Pipeline contract

- FLUX.2 Klein uses `Flux2Transformer2DModel`, `AutoencoderKLFlux2`, and a Qwen3 causal text
  encoder with a Qwen2 tokenizer. It does not use FLUX.1's CLIP + T5 encoders, `FluxTransformer`,
  or `AutoencoderKL` latent scaling convention as a substitute.
- Validate the transformer and text-encoder configs together. For 4B, the Qwen hidden width is
  2,560, the three selected text states concatenate to 7,680, and the transformer uses 24 heads ×
  128 channels, 5 dual-stream layers and 20 single-stream layers. For 9B, those values are 4,096,
  12,288, 32 heads × 128 channels, 8 dual-stream layers and 24 single-stream layers. Refuse an
  internally mismatched or unknown configuration rather than inferring the size from a repository
  name.
- Attention width (heads × head dimension) and the concatenated text-context width are distinct. Validate each against the capacity-specific dimensions; do not require them to be equal.
- Encode prompts with the model's user/assistant generation template in non-thinking mode, padded
  or truncated to 512 tokens. Concatenate Qwen3 hidden states 9, 18 and 27 in the order the
  reference pipeline uses. Keep any prompt text, token IDs and intermediate arrays in memory only.
- The transformer receives 128-channel 2×2-patch latent tokens, the concatenated Qwen context, and
  four-axis text/image position IDs. Its timestep embedding, dual-stream and single-stream blocks,
  final projection, and parameter names follow the diffusers `Flux2Transformer2DModel` config.
- Decode with the Klein VAE's 32 latent channels, learned BatchNorm running statistics, 2×2
  patchification inverse, post-quant convolution and decoder. The FLUX.2 VAE has distinct latent
  normalization; FLUX.1 scaling/shift must not be applied.
- Use the checkpoint's FlowMatch Euler configuration and FLUX.2's empirical image-token/step shift
  to build the schedule. Text-to-image defaults to 1,024 × 1,024 and requires each dimension to be a
  multiple of 16. Read `is_distilled` from `model_index.json`; the upstream pipeline defaults an
  omitted flag to `false`, so base variants do not depend on repository naming. Distilled Klein
  defaults to 4 steps and does not accept guidance. Base Klein defaults to 50 steps and uses
  classifier-free guidance with an empty negative prompt by default and a guidance scale of 4; the
  shared request limit remains 50 steps maximum for the pipeline. Each Euler update applies
  `latents += (nextSigma - sigma) * prediction`; when guidance is active, combine the empty-prompt
  and conditional predictions as `unconditional + scale * (conditional - unconditional)`. Check
  cancellation at step boundaries and report each completed denoising step.
- **Image editing & multi-reference conditioning (row #2591)**:
  - `ImageModelFiles.flux2KleinVAECanEncode(at:)` inspects `vae/` safetensors headers (read-only) for
    `encoder.*` and `quant_conv.*` weights. When present, `ImagePipelineLoader` loads
    `Flux2KleinVAERow1414` with `supportsEncoding: true`, `Flux2KleinImagePipelineRow1414` reports
    `supportsImageEditing == true`, and `ImageModelOptions.read` agrees (`editing: true`). Decode-only
    checkpoints retain `supportsImageEditing == false` and refuse edit/reference requests honestly.
  - **Reference images (`references`)**: each supplied PNG reference is resized to `(width, height)`,
    encoded deterministically with `Flux2KleinVAERow1414.encode`, and concatenated onto the image token
    stream inside `Flux2KleinTransformerRow1414` with FLUX.2's 4D RoPE time-axis offsets
    `[10 + 10 * i, row, col, 0]` (`i = 0, 1, ...`, matching diffusers `Flux2KleinPipeline`). Only the
    target image tokens (`T = 0`) are projected out of the single-stream blocks and denoised.
  - **Image-to-image & masked edits (`image`, optional `mask`, `strength`)**: the source image is
    encoded with `Flux2KleinVAERow1414.encode`, supplied as reference context (`T = 10`), and mixed
    onto the FlowMatch schedule at `startIndex` (`(1 - sigma_start) * source + sigma_start * noise`).
    When `mask` is supplied, unmasked latent tokens are re-anchored onto
    `(1 - nextSigma) * source + nextSigma * noise` after each Euler step and unmasked output pixels are
    preserved via `ImageMaskCompositor.composite`.

## Engine integration

- `ImageModelFamily.flux2Klein` (`flux2-klein`, display name "FLUX.2 Klein") is a third image family.
  `ImageModelFiles.inspect` admits a `Flux2KleinPipeline` folder only when it has the component
  folders, safetensors weights, `tokenizer/tokenizer.json` and `tokenizer_config.json`, and when the
  transformer, Qwen3 encoder, VAE and scheduler configurations validate together. Any failure
  becomes the catalog entry's `unsupported` reason.
- `ImagePipelineLoader` builds `Flux2KleinImagePipelineRow1414`, which loads the transformer, Qwen3
  encoder and decode-only VAE in bfloat16. Its defaults come from `is_distilled`: distilled models
  use 4 steps and refuse `guidance_scale` and `negative_prompt`; base models use 50 steps and
  guidance 4. Sides must be multiples of 16. The default size is 1,024 × 1,024.
- Transformer projections are plain `Linear` calls. Under MLX Swift 0.31.6 the projections with a
  reduction width of at least 10,240 were split into float32-summed chunks, because that MLX's NAX
  split-K kernel returned inf/NaN on M5-class GPUs and made 512 x 512 images noise. MLX Swift
  0.32.3 fixed the kernel, and the workaround was removed with that bump
  (specs/orvlet-engine-mlx-nax-splitk-guard.md). `MLXNAXSplitKGEMMRegressionTests` keeps the Klein
  shapes on the plain path so a later MLX regression fails a test, not an image.
- Image LoRAs (row 1559): selected Diffusers-PEFT or Kohya attention LoRA pairs for the
  transformer are merged into the bfloat16 weights at load by `DiffusionLoRAsV153.merge`
  (`specs/diffusion-adapter-training-row-1559.md`, "Second supported base"). Every tensor must map to a
  transformer weight; an unmatched tensor refuses the request. Source and mask images keep the
  existing text-to-image-only refusal.
- Memory admission uses the FLUX working-memory estimate per pixel. The real acceptance test
  measures the warm generation's peak against that allowance.

## Verification contract

- Unit tests exercise discovery for valid 4B and 9B component layouts, sharded safetensors, family
  defaults, distilled/base guidance rules, image-size multiples, malformed or mismatched configs,
  missing Qwen tokenizer data and pickle-weight refusal.
- Schedule and tensor-layout tests use published diffusers outputs and small synthetic arrays; they
  do not claim model-weight parity.
- The synthetic VAE denormalization test constructs its normalized values, running mean and
  variance from explicit Float32 arrays before any MLX reshape or GPU operation. Preserve the
  original mathematical values and `1e-5` accuracy assertions; this fixture rule does not change
  production precision or the default device.
- The reference script writes every array C-contiguous: `safetensors.numpy` stores an array's
  memory buffer as is, so a permuted view would be saved in a different element order than its
  shape claims.
- A parity test compares Qwen selected-layer embeddings, Flux2 transformer output, the Klein VAE
  decode, and final latents/image to a diffusers 0.37+ reference made from the same local fixture,
  on MLX CPU and GPU where available. It is conditional on `ORVLET_ENGINE_TEST_FLUX2_KLEIN`; no
  weights are downloaded by the test.
- `Flux2KleinRealGenerationRow1414Tests` is skipped unless `ORVLET_ENGINE_TEST_FLUX2_KLEIN_MODELS`
  (an Orvlet models folder) and `ORVLET_ENGINE_TEST_FLUX2_KLEIN_MODEL` (the catalog id) are set.
  With them set, it requires MLX GPU. It sends two seeded requests through
  `POST /v1/images/generations` and checks size, PNG decode and non-flat pixels. It measures the
  warm request's working memory against the admission allowance. It then cancels a generation after
  its first denoising step and verifies that the resident pipeline serves the next request without
  reloading.
- A real 4B or 9B generation is reported separately and only when the exact safetensors weights are
  already present locally. Discovery, configuration validity and synthetic parity never count as a
  real-weight generation.

## Upstream references

- [Black Forest Labs FLUX.2 Klein 4B model files and pipeline configuration](https://huggingface.co/black-forest-labs/FLUX.2-klein-4B)
- [Diffusers Flux2KleinPipeline](https://github.com/huggingface/diffusers/blob/main/src/diffusers/pipelines/flux2/pipeline_flux2_klein.py)
- [Diffusers Flux2Transformer2DModel](https://github.com/huggingface/diffusers/blob/main/src/diffusers/models/transformers/transformer_flux2.py)
- [Diffusers AutoencoderKLFlux2](https://github.com/huggingface/diffusers/blob/main/src/diffusers/models/autoencoders/autoencoder_kl_flux2.py)
- [MFLUX FLUX.2 implementation documentation](https://github.com/mflux-community/mflux/blob/main/src/mflux/models/flux2/README.md) was consulted as a feature reference only; its implementation is not used or copied.
