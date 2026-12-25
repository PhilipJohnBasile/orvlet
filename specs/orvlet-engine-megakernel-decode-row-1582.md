# Generated fused decode kernels for dense Qwen3 (ledger row 1582)

## Behavior and owner

The Orvlet Engine can run one-token decode of a dense Qwen3 text model through a fused step instead of the pinned `mlx-swift-lm` graph. `MegakernelDecodeModel` (in `NativeMegakernelDecode.swift`) owns the fused step. It decorates the loaded model, reads weights in place through the model's public module tree and generates Metal Shading Language source from the loaded model's geometry (hidden size, head count, head dimension, intermediate size, RMSNorm epsilon, RoPE base, quantization group size). It owns no cache, request, prompt or persisted state, and it copies or concatenates no weights: the caller's `KVCacheSimple` instances stay the single owner of keys and values, and the fused step writes them through the pinned `attentionWithCacheUpdate`.

Generated kernels, run through the public `MLXFast.metalKernel` API of the pinned MLX Swift 0.31.6 package (the same mechanism as `specs/orvlet-engine-hand-tuned-metal-kernels-v153-row-1212.md`). Each contains its own 4-bit affine quantized matrix-vector product, so the matrix multiplications are inside the generated kernels rather than separate MLX dispatches:

1. `orvlet_mk_norm_qkv_rope`: the input RMSNorm of the residual row, the Q, K and V projections, per-head QK RMSNorm and non-traditional unscaled RoPE with MLX's frequency formula, and the value copy. One threadgroup per head; one dispatch.
2. `orvlet_mk_o_proj_add` and `orvlet_mk_down_proj_add`: a quantized projection whose epilogue adds the residual (the product is rounded to the activation dtype first, as the unfused graph stores it).
3. `orvlet_mk_norm_gate_up_swiglu`: the post-attention RMSNorm, the gate and up projections and `silu(gate) * up` with MLX's sigmoid expression and per-operation dtype rounding.

A layer therefore dispatches seven kernels: the four above, the key and value cache updates and the attention (the last three stay on pinned MLX operations because MLX owns the cache buffers). The pinned graph dispatches about twenty-five per layer. The count is measured, not read from source: the test suite counts the compute dispatches the process issues at the Metal compute encoder (`dispatchThreads` and `dispatchThreadgroups`, replaced on the system encoder class) and sums the GPU busy time of each committed command buffer (`gpuEndTime - gpuStartTime`). Metal GPU trace documents remain unsupported in the SwiftPM test helper (row 1212). This is a segment fuser. It is not a single-dispatch whole-step megakernel (Metal offers no cross-threadgroup barrier for the dependencies between a projection and the norm that follows it), and the row must not be described as one.

## Supported models and fallback

The fused step is used only when all hold: the loaded model's type is exactly `Qwen3Model`; every layer's q/k/v/o/gate/up/down is a 4-bit affine `QuantizedLinear` without bias, with one group size that divides 256 or is a multiple of 256; RoPE is the plain `RoPE` with `traditional == false` and `scale == 1`; head dimension is a multiple of 64 and at most 256; hidden size, query width and intermediate size are multiples of 256 and the hidden size is at most 4096; scales, biases, norms and the embedding output share one floating dtype; a GPU is the default device. The call is one row of one token over `KVCacheSimple` caches, one per layer. Anything else (prefill chunks, several rows, several tokens, other cache classes, a missing or short cache list, other families, unquantized, 8-bit or scaled-RoPE variants) forwards to the base model unchanged and is counted in `baseForwards`; the test suite exercises each of those paths against a real checkpoint and requires the base graph's exact output, except a cache list shorter than the layers: the pinned graph indexes one cache per layer and traps on it (an earlier version of the test called it and crashed the test process), so that case is guarded but not executed.

## Activation

Off by default. `ORVLET_ENGINE_MEGAKERNEL_DECODE=1` in the Engine's environment at model load installs the decorator, only for a plain single-slot MLX load with a full-precision key/value cache, no adapter, no draft model, no paged cache, no layer-device split and float16 precision. When the model is unsupported the load continues on the unfused graph with no other change; `MegakernelDecodeModel.make` returns the reason to tests and callers. The decorator is read-only to prompt/cache persistence: `newCache`, `prepare` and every non-decode call forward to the base. `NativePromptSchedule`, phase pricing and the batch qualifier see through the decorator via `MegakernelDecodeModel.unwrapped`.

## Load option and kernel sources (row 1627, 2026-10-24)

A control `load` may also ask for the fused step explicitly with `fusedDecode`, an object with the
threadgroup tuning: `{headSimdgroups?, projectionSimdgroups?, projectionRows?, ffnSimdgroups?,
ffnRows?}` (`{}` is the default tuning 8/4/2/8/1). `headSimdgroups` is 2, 4, 8 or 16 and must divide
the head dimension; the other simdgroup counts are 1, 2, 4, 8 or 16; rows are 1 to 8. Any other value
is refused (`invalid_input`). Unlike the environment switch, an explicit `fusedDecode` never falls
back silently: when the load is not a plain single-slot MLX load with a full-precision key/value cache
(no adapter, draft model, paged cache, layer split, TurboQuant or quantized KV), or the model is not
supported, the load fails (`unavailable_capability`, with the reason) instead of loading the unfused
graph. Agent-built engine candidates (specs/agent-built-inference-engines.md) use this option.

While a fused model is loaded, its status model entry carries `fusedDecode: {tuning, kernels: [{name,
sha256, bytes}], fusedForwards, baseForwards}`: the SHA-256 of each generated kernel's exact Metal
source (header plus body, UTF-8), the one-token decode steps the fused path served and the calls it
forwarded to the base graph. The control command `fusedDecodeSources` returns the same kernels with
their full `source` text (`unavailable_capability` when no fused model is loaded). The source is a
pure function of the engine build, the loaded checkpoint's geometry and the tuning.

## Boundaries

No Python, subprocess, network, downloaded code, setting, telemetry or persisted state. The generated source is built only from integers and floats of the loaded model; no request content reaches it. Failure of MSL compilation surfaces as an MLX error at first evaluation exactly as for row 1212; the focused tests force evaluation.

## Qualification

`NativeMegakernelDecodeTests` compares each generated kernel with the unfused MLX expression for bfloat16, float16 and float32, at three geometries (head dimensions 64, 128 and 256; group sizes 32, 64 and 128; RoPE offsets 0, 1, 37 and 4096). The post-attention norm, gate/up and SwiGLU kernel is bounded by a reference rather than by a fixed number: both it and the pinned unfused expression are compared with a float32 evaluation of the same rounded inputs, and in bfloat16 and float16 the fused kernel may be no further from that reference than the pinned expression is, plus one unit in the last place of the output dtype at the output's largest magnitude (in float32 the pinned expression is the reference, so the two differ only by dot-product summation order, bounded by 2e-3). The fixed absolute bound used before (0.24 in bfloat16) failed at 0.3125 for the hidden-2048 geometry, whose outputs reach about 36 (one bfloat16 unit there is 0.25); measured on 2026-10-18 the fused kernel was closer to float32 than the pinned expression in every bfloat16 and float16 case (bfloat16: 0.082 vs 0.122, 0.038 vs 0.071, 0.176 vs 0.271). With local checkpoints it then runs Qwen3-0.6B-4bit and Qwen3-1.7B-4bit through teacher-forced greedy decode on separate caches for the pinned graph and the fused step: three prompts of 200 steps and one long prompt of 420 steps that crosses the key/value buffer growth at positions 256 and 512. Equal argmax tokens are required at every step; a disagreement is tolerated only where the pinned graph's own top-two logit margin is below 0.25, such flips are counted and reported, and more than one in fifty fails the test. Logits are bounded the same way as the kernels: the same checkpoint with every floating-point parameter and activation in float32 is decoded over the same forced tokens, and at every step the fused step's largest logit distance from it may exceed the pinned graph's own largest distance by at most one bfloat16 logit step (0.125). The raw fused-versus-pinned maximum is still reported (2.85 on the long prompt on 2026-10-18, where the old absolute bound of 2.0 failed although every argmax agreed). Numerical parity is bounded by float rounding: reduction order differs from MLX's kernels, so logits are not bitwise equal. The suite also measures dispatches and GPU time per decode step for both paths and requires the fused path to use at most 45 percent of the base dispatches, and it measures tokens per second with alternating repetitions.

`EngineMegakernelDecodeRow1582Tests` drives the real engine HTTP server in process (`LocalModelServer` with `EngineModelHost`) with the flag set: prefill to decode, streamed and non-streamed greedy requests that must match the flag-off output, a chunked long prompt, a mid-stream cancellation followed by a request on the same loaded model, a shutdown and restart of the host, a batched (two-slot) load that must not install the decorator, and an unquantized checkpoint that must refuse and still serve.

Measured 2026-10-18 (release build, Qwen3-0.6B-4bit, M5 Max shared with other workers; receipt
`docs/parity-workstreams/receipts/ledger-close-20261017/row1582.md`): 204 compute dispatches per token
fused against 568 for the pinned graph (7.29 against 20.29 per layer) and 1.53 against 3.40 ms GPU busy
time per token; the fused step was closer to the float32 reference than the pinned graph on all four
parity prompts. Served through the release engine binary (streamed greedy chat, 256 tokens, 7
alternating repetitions per mode, a fresh engine per repetition) the median decode rate was 690.2 tok/s
with `ORVLET_ENGINE_MEGAKERNEL_DECODE=1` against 571.7 tok/s without (1.21x). The served greedy text is
**not** identical: on the bench prompt the two paths first choose different tokens at generated token 33,
where the pinned graph's own lead is 0.125 (a near tie) and the float32 reference of the same checkpoint
prefers the fused step's token. Because the fused step changes greedy text at such near ties, it stays
opt-in; making it the default for supported loads is an owner decision on whether rounding-bounded
parity of this kind counts as original-graph parity.

Not established by this spec: any speed claim for other models or hardware, the LithosAI vendor numbers (Qwen3.8 NVFP4, DSpark, 200 tok/s, M5 Max; not independently measured here), NVFP4/MXFP4 or MoE decode, speculative-decoding interaction, or a single-dispatch megakernel.
