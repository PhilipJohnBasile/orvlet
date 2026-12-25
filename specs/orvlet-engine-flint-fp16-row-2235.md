# Orvlet Engine: fp16 activation overflow guard for Flint (row 2235)

Flint's expert products grow far past float16's range (omlx reports about 3e6 at layer 46 against 65,504). A build whose
half-precision tensors are float16 (scales, biases, norms, sinks) would run float16 activations and overflow. `NativeFlintModel.sanitize`
therefore loads every float16 tensor as bfloat16 (sinks as float32), so activations are bfloat16, which has float32's range. The published
build is already bfloat16, so nothing changes for it. `castsHalfPrecisionWeights = false` is a test switch for the unguarded baseline.

Executed (2026-10-26): `NativeFlintHalfPrecisionRow2235Tests`, 2 passed. Dtype cast checks; real weights with every bfloat16 tensor
converted to float16: guarded, 7 of 7 prompts give finite last-position logits; unguarded float16, 2 of 7 (an English summary prompt and a
code snippet) give non-finite logits. The layer at which the unguarded run overflows was not instrumented, so "layer 46" is the
source's figure, not ours. Not run: speed cost of bfloat16 against float16 (none expected), GGUF.
