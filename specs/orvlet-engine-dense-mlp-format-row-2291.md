# Dense MLP quantization formats refused at load (row 2291)

## Problem

An MLX checkpoint can declare a per-module quantization override. When a dense block's
`mlp.gate_proj` and `mlp.up_proj` resolve to different formats (bits, group size or mode), the two
halves of its SwiGLU no longer share geometry. The engine's fused paths assume one format: the fused
decode kernel generates one group/width for the block, the fused DFlash 2 and DSpark draft packages
join gate and up into a single projection, and conversion recipes write one width per projection
role. A mixed pack could therefore load and only fail (or produce garbage) on the first request, after
the user paid for the load.

## Behaviour

`NativeDenseMLPFormatPreflight` reads only `config.json` during `LocalMLXModel.inspect`, before any
weight byte reaches the model factory:

- It finds the quantization section at the root or under `text_config` (VLMs).
- The top-level `bits`, `group_size` and `mode` (default `affine`) are the default format.
- Every key ending in `.mlp.gate_proj` or `.mlp.up_proj` (and the `shared_expert` variants) is paired
  with its sibling. A projection without its own entry inherits the default; an entry may override
  any of bits, group size or mode.
- If the two effective formats differ, inspection throws `invalid_model`:

  `model.layers.3.mlp.gate_proj is 8-bit group 64 affine but model.layers.3.mlp.up_proj is
  4-bit group 64 affine. Orvlet Engine requires one quantization format for a dense MLP's gate and
  up projections, so this checkpoint is refused at load; re-quantize both alike or use the 16-bit
  source.`

A checkpoint without per-module overrides has one format everywhere and is never refused. Routed
`switch_mlp` banks are a separate contract (JANGH, or MLX expert stacks) and are not part of this
check. The same preflight runs for draft packages.

## Acceptance

A checkpoint whose dense MLP gate and up projections use different quantization formats is refused
at load with an error naming the layer, not on the first request.

Executed: `NativeDenseMLPFormatRow2291Tests` (8) — a synthetic inspectable checkpoint is refused by
`LocalMLXModel.inspect` with `model.layers.1.mlp.gate_proj` and `...up_proj` in the message; the
other cases cover a gate-only override, an up-only override, a mode change, shared experts, a VLM
`text_config`, an unquantized checkpoint, unrelated overrides, and one uniform format loading.

## Limits

- The check reads MLX `quantization`/`quantization_config` metadata only. GGUF per-tensor types are
  llama.cpp's own contract, and the GGUF→MLX converter writes one format per checkpoint.
- A fused `gate_up_proj` tensor is not paired; it has one storage by construction.
- Row 3358 LayerFit exception: non-draft `qwen3_5` / `qwen3_5_text` dense MLP layers run unfused
  `downProj(silu(gateProj(x)) * upProj(x))` with separate `QuantizedLinear` projections. When a
  non-draft `qwen3_5` / `qwen3_5_text` checkpoint pairs non-shared dense `mlp.gate_proj` and
  `mlp.up_proj` under uniform `mode: "affine"` and identical `group_size` with valid MLX affine bit
  widths (`{2, 3, 4, 5, 6, 8}`), the pair is admitted (covering LayerFit mixed-precision recipes such
  as `netprojects/Qwen3.8-27B-think-pi-adapted-LayerFit-MLX-4bit`). Draft packages, `shared_expert`
  projections, all other architectures (`qwen3`, etc.), and any mode or group-size mismatch remain
  strictly refused at load.
- This is a policy refusal: MLX's plain path can run some mixed affine blocks, but the engine cannot
  promise its fused paths will, and a refused load is better than a first-request failure.
