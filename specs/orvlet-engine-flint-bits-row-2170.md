# Orvlet Engine: mixed per-module bit loader for Flint INT4 (row 2170)

The pinned loader applies one global bit width to every quantized module. The published `RecursiveSI/flint-int4` mixes
widths (8-bit embeddings, 4-bit projections, routed experts and output layer, group 64). `NativeFlintModel.sanitize` now infers
each module's width from its own tensors (`inferredBits`: packed words per row times 32 over groups per row times the group
size) and quantizes that module at that width, before the loader's global pass (which then finds nothing left to quantize).
A module whose width is not what the build declares (`embedding_bits`, `routed_expert_bits`, `quantization.bits`) is left
unquantized, so loading stops with the loader's shape error, which carries the tensor path (for example
`path: ["model","layers","1","self_attn","q_proj","weight"]`, expected and actual shape) instead of reading the words wrongly.

Executed (2026-10-26): `NativeFlintBitsRow2170Tests`, 4 passed: width inference arithmetic; a small Flint built with the
published mix loads, runs and reports 8 bits for the embedding and 4 for the output layer, a projection and a routed expert; 8-bit
`q_proj`, 8-bit `lm_head`, 8-bit routed `up_proj` and a 4-bit embedding each stop the load with that tensor named; the real
checkpoint loads with 485 modules at 4 bits and 1 (the embedding) at 8. Not run: a 3-bit routed-expert build (refused by the
configuration check, row 2220's tier).
