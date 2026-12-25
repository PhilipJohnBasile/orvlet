# Qwen text architecture compatibility

The native engine owns local Qwen inference. Its existing MLX model factory remains the only
loading path; additional architectures register with the public `LLMTypeRegistry` before model
readiness or load. Registration completes once per process. It does not rewrite model types,
download code, create another model owner, or bypass file, quantization, memory and tokenizer
validation.

## Qwen 2 mixture of experts

`qwen2_moe` uses grouped query attention with Q/K/V biases, ordinary rotary position embedding,
and the checkpoint's mixture of experts. Routed experts are selected from a float32 softmax;
selected scores remain unnormalized unless `norm_topk_prob` requests normalization. A separate
shared expert contributes its output multiplied by its sigmoid gate. Sparse layer cadence and
explicit dense-only layers are respected. Word embeddings may be tied. This is a distinct
architecture from Qwen 3 MoE, which has different attention normalization and shared-expert
behavior.

The adapter accepts existing MLX stacked expert weights and canonical Hugging Face per-expert
tensors. It stacks complete per-expert weight/scales/biases sets and preserves incomplete or
conflicting sets so the normal strict weight loader rejects them. Canonical fused gate/up expert
tensors are split only when their declared dimensions match. Rotary frequency tables are derived
and ignored; trained parameters are never silently dropped. Unsupported rotary variants,
sliding-window configurations and malformed dimensions fail before allocation.

Every replaceable `Linear`, `Embedding` and expert projection is exposed through
MLX's `@ModuleInfo` ownership contract, including the sparse router at its canonical
`mlp.gate` path. The public quantization pass replaces those leaf modules in place;
immutable containers and non-quantizable normalization modules remain ordinary
owners. A regression fixture quantizes a model containing both dense and sparse
layers, verifies every quantizable leaf was replaced, converts quantized expert
weights/scales/biases to canonical per-expert names, and strictly reloads those
parameters into a second quantized model. Matching finite forward results verify
the replacement and loading path without claiming quantized checkpoint quality.

## Qwen 3.5 MoE text-only exports

`qwen3_5_moe_text` has the same text network as the pinned public `Qwen35MoEModel`. Register that
real implementation using its flat-configuration decoder and existing expert weight sanitizer.
The adapter preserves the original architecture label and validates the required text dimensions
before model construction. This path runs text inference; it does not advertise image, audio or
video processing for a text-only export. A nested vision model retains its existing VLM route.

The official Qwen3.8 text configuration declares `output_gate_type: "swish"`. This field describes
the Gated DeltaNet normalization output, where the pinned implementation already uses SiLU
(Swish). Full attention still uses a sigmoid output gate. Treating that field as a request to
change full-attention gating would change the model's math incorrectly. Admission accepts the
implemented GDN gate and rejects unknown gate kinds or incompatible layer schedules.

## Verification and limits

Small deterministic tensors verify expert routing, shared-expert output, dense/sparse layer
selection, weight conversion, cache continuation, and configuration rejection. This establishes
the math and loading contract without claiming acceptance for every downloaded checkpoint.
Real model qualification still requires loading the requested checkpoint through the engine,
producing useful output and exercising the task-specific user path. Original Qwen models with
their legacy tokenizer/context behavior, Omni, ASR, image generation and other task heads require
their own compatible implementations; they are never aliases to these text architectures.

The strict float32 numerical suite runs on the real GPU with `MLX_ENABLE_TF32=0`
set before process launch. The cached-continuation fixture installs explicitly
generated, ordered float32 weights independent of the global random state and
materializes its baseline before changing cache state. It compares all three
prefix/continuation splits of four tokens, checks both prefix and continuation
logits at the unchanged absolute threshold of `0.0002`, and verifies cache types,
offsets and float32 state. Multi-token continuation tests the nonzero causal-mask
offset as well as ordinary single-token decoding.

This precision setting follows the checked-out MLX source: `mlx/utils.h` enables
TF32 by default and caches that environment choice; Metal `matmul.cpp` selects
NAX/TF32 for eligible float32 matrix multiplication but a separate GEMV path for
a single row. On the M5 Max, this permits prefill and decode to use different
effective precision even though both arrays report float32. Upstream
`python/tests/mlx_tests.py` likewise disables TF32 for strict float32 tests. The
Qwen adapter's production attention, rotary offsets, expert routing and cache
math remain unchanged. The environment override belongs to numerical test
invocation only; shipped inference keeps its defaults and requires separate
real-checkpoint validation, including quantized/BF16 inference where applicable.

References: [MLX Qwen2 MoE implementation](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/models/qwen2_moe.py)
and [Transformers Qwen2 MoE implementation](https://github.com/huggingface/transformers/blob/main/src/transformers/models/qwen2_moe/modeling_qwen2_moe.py).
The local MLX Swift revision in `Package.resolved` is the API authority.
