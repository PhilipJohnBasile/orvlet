<!-- SPDX-License-Identifier: Apache-2.0 -->
# LoopCD logit contract (row 3331)

The model defaults to `loopcd=false` and `loopcd_max_strength=0.5`. Request settings override each model setting independently. Reject nonfinite strengths and values outside 0…2. Enabled schedules require at least two recurrent passes. The reference is the first completed pass, scored at the same token position with the final pass's output head, family softcap and vocabulary. Both projections use existing weights.

For each finite, unpadded vocabulary row, compute the top-two probability margin m from the unguided final softmax. Return final + maxStrength × (1 − m) × (final − reference) before sampling. Disabled or zero-strength guidance returns the final row exactly. Vocabulary/control-token and thinking policy belong to the family adapter. The CPU reference covers the numerical transform for a guidance-eligible row. [oMLX Inkling guide](https://github.com/jundot/omlx/blob/v0.8.4/omlx/patches/inkling2/loopcd.py)

Plain target decoding and every MTP/DSpark target verification row (including bonus/correction) use the same resolved policy. The draft probability remains the probability that actually proposed the token. Prefix keys bind schedule and guidance policy; exact hits must retain or reconstruct both aligned rows before sampling. Each request owns its row pair and policy during continuous batching and reordering. Missing verified-row, paired-prefix or row-isolation support rejects composition.
