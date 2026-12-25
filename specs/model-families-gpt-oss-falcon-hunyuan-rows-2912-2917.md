# gpt-oss, Falcon-H and Hunyuan families in the Orvlet Engine (rows 2912, 2917)

Native MLX loading already covers `gpt_oss`, `falcon_h1` and `hunyuan_v1_dense` (ModelFit.swift). This change adds the GGUF side and the
missing family conventions, and records timed comparisons per family (`scripts/qualification/family-matrix-rows-29xx.mjs`,
`family-features-rows-29xx.mjs`).

- GGUF admission: `gpt-oss`, `hunyuan-dense` and `hunyuan-moe` join `GGUFModelMetadata.chatArchitectures`. Their key/value cache is estimated as
  full attention, which is an upper bound for gpt-oss (half its layers use a 128-token window), so admission never undercounts memory.
  Default Metal `mmap` `gpt-oss` GGUF loads (`mmap != .off`, `mlock != true`, `gpuLayers == nil`, `cpuLayers == nil`, `moeCacheBytes == nil`, `hostWeightBytes == 0`, non-clustered) share their resident weight lease via `NativeGGUFPerformance.sharesStepLoadMapping` (matching `step35` and `laguna`), avoiding a spurious 2× transient weight reservation that would otherwise reject the 59.0 GiB `gpt-oss-120b-MXFP4.gguf` checkpoint on a 128 GB Mac (112 GiB app budget).
  `falcon-h1` (attention and Mamba2 in every layer) and `kimi-linear` (linear attention plus MLA) are hybrid layouts that need their own
  adapters and stay refused as GGUF chat until that memory model exists.
- Hunyuan (`hunyuan_v1_dense`): thinking is a template flag (`enable_thinking`; the template appends an empty think block when it is false) and the
  model answers as `<think>...</think><answer>...</answer>`. A conventions resolver registered at engine start reports that reasoning protocol,
  so the engine splits reasoning from content instead of returning raw tags.
- MLX `gpt_oss` BF16 activation preservation & compiled decode (`GPTOSS.swift`): `swiglu` casts `limit`, `-limit`, `alpha`, and `1.0` to `xLinear.dtype` so BF16/FP16 checkpoints do not promote `down_proj` (MXFP4 `gatherQuantizedMM`) and the 24-layer residual stream to Float32. `MLPBlock` reduces experts through `weightedExpertSum`, and single-token unprobed decode (`x.dim(1) == 1 && OrvletForwardStageProbe.recording == nil`) runs `GPTOSSTransformerBlock` attention pre-RoPE and post-SDPA + MoE tails through `CompiledTrace<GPTOSSTransformerBlock>` while preserving exact stage-probe instrumentation whenever a probe is armed.
- Receipts are per family under `docs/parity-workstreams/receipts/row29xx-<date>-n7-family`; a HAVE verdict needs every clause of the row text.
