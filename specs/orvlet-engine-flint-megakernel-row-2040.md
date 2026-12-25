# Orvlet Engine: resident Flint decode kernel (row 2040)

rec decodes a whole Flint token (49 layers and the output layer) in one persistent Metal dispatch. The Engine reuses that kernel
(Apache-2.0, notices recorded): `NativeFlintMegakernelSource` holds the exact kernel text rec compiles for the Apple M5 Max (`flint_decode_fast_activation`,
after rec's own source transforms, 76 workers) and `flint_write_kv`; `NativeFlintMegakernel` is the Swift host: weights packed into 13 banks of
four layers in rec's layout with the model's parameters re-pointed at views of them (weights held once), 50 descriptor rows, bank KV storage
(global layers in blocks of 65,536 tokens, sliding layers a 513-token ring), one dispatch per token.
`NativeFlintModel.enableMegakernel()` turns it on; single-token steps on caches the prefill filled then adopt them into the banks (global
layers as bfloat16, sliding layers' last 513 positions in time order) and run the kernel. Only `Apple M5 Max` on `applegpu_g17s` is accepted;
anything else throws and the native path stays.

## Step 1 result (2026-10-26)
`NativeFlintMegakernelRow2040Tests`: on the real weights, teacher-forced on rec's tokens (5 prompts x 24 steps) the kernel's top-1 agrees
with rec's greedy token on 116 of 120 steps, and no step's leading logits differ from the native path's by more than 25 % of scale.
Speed and the remaining steps are recorded below as they are done.

## 2026-11-09

Parity re-run on the current tree: 115/120 top-1 agreement (test passed). The earlier
hypothesis for the ~87K kernel gap — rec's `compile_options={"math_mode": "safe"}` not being
exposed by MLX-Swift — does not hold for the pinned MLX: the C++ `CompileOptions` default is
`MathMode::Safe` (`mlx/backend/common/metal_kernel.h`), the primitive's serialized default is
0 (`Safe`), and the Swift `metalKernel` path never overrides it, so the ported kernel already
compiles in safe mode. The long-context gap therefore needs a different explanation (bank/KV
layout or MLX's kernel preamble codegen); it is measured, not speculated, in the row 2040
receipt for this lane.

## Extended-context admission

The resident kernel has four fixed 65,536-token storage banks. A load with a larger admitted
context uses the original native cache path for its entire lifetime. The standard-window kernel
policy is unchanged. Cache adoption also refuses a position without room for the next token
before allocating storage; it must not call the bank-growth precondition on oversized history.
