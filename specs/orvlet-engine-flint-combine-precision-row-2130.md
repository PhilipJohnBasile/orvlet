# Orvlet Engine: Flint expert-combine precision parity (row 2130)

Rapid-MLX traced its divergence from an independent Flint reference to the precision of the MoE combine weights (float32
routing weights against weights rounded to bfloat16). rec rounds them to the activation type before the weighted sum; the
Engine does the same by default (`NativeFlintSparse.combineInFloat32 == false`). A float32 combine is kept as a test switch
(`NativeFlintModel.setExpertCombineInFloat32`).

Executed (2026-10-26): `NativeFlintCombinePrecisionRow2130Tests`, 2 passed. Unit: the two combines differ at rounding scale
only on a random block. Real checkpoint, teacher-forced agreement with rec's greedy tokens on 5 prompts x 48 steps with bf16
caches: rounded combine 231/240, float32 combine 232/240. On this set the choice is not distinguishable; the Engine keeps rec's
and the test fails if the rounded combine ever agrees with rec materially worse (more than 3 steps) than float32 or below 94 %.
Not run: Rapid-MLX's own reference, longer prompts, the effect on free-running divergence.
