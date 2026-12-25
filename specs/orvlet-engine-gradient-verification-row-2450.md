# Engine attention and gated-delta gradient verification (row 2450)

The retained criterion requires backpropagation through scaled-dot-product
attention and gated delta net in a fine-tune step on a Qwen3.8-class checkpoint,
with finite differences agreeing within tolerance. Primitive-only algebra or a
decrease in loss alone does not establish the whole-model gradient check.

The native fine-tune test owns its disposable in-memory model and parameter
perturbations. It must preserve an evaluated, independent array context for
every baseline parameter that it later restores. `Module.update(parameters:)`
mutates existing `MLXArray` objects; retaining those objects as the baseline is
not a snapshot. Positive and negative perturbations must both start from the
same saved values, and subset checks must restore every changed tensor before
the next check. No checkpoint files are rewritten.

Whole-model directional checks use central differences at epsilon 0.01, 0.003,
and 0.001. At least two must agree with the analytic derivative within the
larger of 0.001 absolute error and 3% relative error, for each layer kind. The
multi-epsilon requirement avoids accepting an isolated coincidental agreement;
the explicit float32 tolerance is recorded with every receipt.

The full-precision check uses the core QKV projection of gated delta and the
query projection of full attention. Earlier low-gradient decay-gate diagnostics
remain retained, including mismatches; this does not claim agreement for every
parameter. A named larger quantized checkpoint may use parameter-efficient
fine-tuning of the first pre-gated-delta normalization and first attention
query normalization. Gradients to those parameters must traverse the recurrent
layer and scaled-dot-product attention respectively. The receipt names exactly
which parameters are trained. Packed integer weights stay frozen and retain
their integer type; only floating-point parameters are promoted for numerical
checking. This is a subset training step, not full-weight training of a large
quantized checkpoint, and it must be reported as such.

If the normalization subset has insufficient derivative magnitude for stable
float32 finite differences, retain that failure. A separate projection-subset
check may dequantize just the core QKV and query projection weights in memory
and train those two weights with the rest of the base frozen. This uses the
same parameter kinds as the full-precision check and records both converted
module paths. Subset first-order diagnostics choose a learning rate targeting
a 0.005 loss drop while bounding the parameter-direction displacement to 0.01;
the original 10% agreement tolerance remains unchanged. Numerical conditioning
and representative checks do not establish all-parameter gradient correctness.

The receipt records the loaded checkpoint, layer kinds, analytic gradients,
finite-difference values and tolerances, and loss before/after the training
step. A within-tolerance assertion must cover both attention and gated delta;
recording a mismatch as diagnostic output cannot pass the criterion. A scalar
regression should first distinguish stable baseline values from mutable
parameter aliases. Existing source and runtime evidence, including failed
checks, remain retained. This verification does not qualify training quality,
performance, packaged applications, or unrelated model architectures.
