# Per-shape kernel autotuner (row 2764)

Status: partially implemented; the complete row remains open as detailed below.

## Problem

Orvlet's own Metal kernels (`MLXFast.metalKernel` sources such as the row-exact quantized matvec,
the Flint resident decode kernel and the DFlash convolution) use fixed tile sizes, threadgroup
shapes and chunking chosen once on one chip. The load-time tuner of rows 2303/2304
(`specs/engine-model-tuning.md`) only searches existing load settings (prefill chunk, KV
precision, MTP depth); it does not change kernel launch geometry. MLX's own stock matmul and
attention kernels are not parameterizable from Swift and stay out of scope (no MLX pin bump).

## Behaviour

- A `KernelVariantSpace` per tunable Orvlet kernel lists legal variants: threadgroup size
  (multiples of the SIMD width, 32), rows or columns per threadgroup, K-loop unroll, and for
  prefill the query-chunk size. A variant is legal only for shapes it divides or guards.
- First load of a model enumerates the distinct (op, M/N/K or heads x head_dim, quant bits and
  group size, dtype) shapes the model uses. For each, the tuner times every legal variant on this
  chip (warm-up, then median of N runs, on a quiet machine in tests).
- A variant is kept only if its output equals the reference variant within the kernel's
  tolerance: bit-exact for integer or reduction-order-preserving variants, else a recorded
  max-abs/relative bound checked on random and real activations. Mismatching variants are
  discarded and counted in the receipt.
- The fastest passing variant per shape is cached at
  `<state dir>/tuning/kernels/<sha256 of chip,gpu-core-count,os,engine-version,op,quant,shape>.json`
  and reused on every later load without searching. Deleting the file reverts to the default
  variant; an unreadable or stale entry is ignored, never fatal.
- Search budget is bounded (default 20 s total, cancelable); on timeout the shapes searched so far
  are kept and the rest use the default. No network, no telemetry.
- The default variant is always candidate zero, so tuning never selects something slower than
  the untuned default (ties keep the default).

## Proof required for Have

Same-Mac A/B, untuned default vs tuned, on at least two architectures (a
dense GQA model and a different family, e.g. Qwen3-8B-4bit and Nanbeige4.3-33B-4bit or Flint),
greedy tokens identical, decode and prefill tok/s reported with the number of shapes tuned,
variants rejected, and search seconds. A tuned gain below measurement noise is reported as such.

## Limits

Only Orvlet-owned kernels are tuned. Stock MLX matmul/SDPA are untouched.

## Status (2026-11-02, worktree w152)

Implemented: `KernelShapeAutotuner` + the row-exact batched matvec tile variants and its cache keyed by
chip/GPU cores/OS/engine version/op/quant/shape; `MLXRowExactQuantizedMatvec.install` tunes each distinct
shape at load when a tuner is passed.

Measured (prior same-Mac receipt `docs/parity-workstreams/receipts/q4-engine-2764/ab.txt`): on Qwen3-8B-4bit
and Llama-3.2-3B-Instruct-4bit, a 4-row batched decode forward, tuned logits bit-identical but tuned
0.3-3 % **slower** than the untuned default (A 0.02307/0.02296 vs 0.02365/0.02372 s; B 0.01945/0.01939 vs
0.01957/0.01951 s). The tuner's 2 % margin is too narrow against in-situ noise, so a re-run of the same
search would keep flipping a sub-1 % "win" into a shipped regression.

Still missing for Have:

1. Variant space beyond the single row-exact matvec tile. Prefill chunking, an attention-shape kernel
   (for example `NativeNaiveN05PrefillAttention`'s 32-query block) and the `MegakernelDecode.Tuning`
   threadgroup shapes are not in the search; the spec's "each matmul and attention shape" is unmet.
2. Default-on. `KernelShapeAutotuner.fromEnvironment()` requires `ORVLET_ENGINE_KERNEL_AUTOTUNE=1` and an
   explicit `ORVLET_ENGINE_STATE_DIR`; the app's load passes no tuner, so nothing tunes at first load.
3. A same-Mac A/B after both: a tuned run that is **not slower** with bit-identical greedy tokens on two
   architectures. The only A/B on file is slower, so the acceptance clause is not met.

Next command (after 1 and 2): the row 2764 test with
`ORVLET_ENGINE_TEST_AUTOTUNE_MODEL_A=$ORVLET_LOCAL_MODELS_DIR/mlx-community--Qwen3-8B-4bit`,
`..._B=$ORVLET_LOCAL_MODELS_DIR/mlx-community--Llama-3.2-3B-Instruct-4bit`, with the
tuner constructed by the production default path, and a receipt line per model.

## Bounded search correction (2026-11-18)

The existing native tuner owns the deadline across all shapes. Check it before constructing each
reference/timing launch, before GPU evaluation, and between confirmation samples. A submitted
GPU batch cannot be preempted: at most the in-flight batch may finish after the deadline. Do not
start another batch after expiry. If baseline timing, candidate timing, or interleaved confirmation
is incomplete, retain the default, mark the receipt budget-exhausted, and publish no cache entry.
No partial median or unconfirmed candidate may become an accepted choice. Cached completed
searches remain reusable without timing. No model files or previously accepted cache files change.

The November 2 opt-in statement above is historical: current production configures the tuner
from the host state directory and enables it unless explicitly disabled. This correction does not
complete the missing attention/prefill variant spaces or the two-architecture speed acceptance.

## Runtime contract clarification

Confirmation timings for prefill tiles must beat both the configured minimum margin and the observed paired timing noise. Cache reuse must preserve the confirmation policy. Prefill tile choices belong to the measured query and history lengths as well as the head geometry. The prefill chunk search must check its shared deadline before each confirmation measurement and discard an incomplete confirmation.

A saved alternate goal may use a non-default prefill chunk only when the same complete confirmation measurements clear that goal's noise threshold. A chunk that reduces the median measured prefill rate at a probed context is ineligible, even when a faster decode improves the aggregate score.
Every confirmation must supply a positive, finite prefill timing for each of the same context lengths.

On November 23, the four-row decode forward returned bit-identical logits on both installed checkpoints. Each number below is the median milliseconds per forward from an independent repeat.

| Checkpoint | Default, ms | Tuned, ms | Shapes keeping default |
| --- | --- | --- | --- |
| Qwen3-8B-4bit | 33.88, 38.13 | 35.01, 26.83 | 4 of 5 |
| Llama-3.2-3B-Instruct-4bit | 19.94, 20.59 | 21.15, 19.40 | 4 of 4 |

The repeats overlap in both directions. Llama ran the same tiles in each condition. These timings establish output agreement and selected tiles for these forwards. End-to-end prefill speed across checkpoint families remains open.
