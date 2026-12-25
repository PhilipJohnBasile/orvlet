# Local model quantization recommendations

## Behavior

Model library details recommend a quantization for this Mac from locally read physical memory,
the Mac's logical CPU count, the Orvlet Engine's current thermal state, and the selected model's
available metadata. This is a transparent rule-based heuristic, not a per-model benchmark or a
claim of globally optimal quality or speed.

Details shows a **Quantization for this Mac** box with the target (MLX `N-bit` / GGUF type) and the
inputs it used, or, when a required hardware fact is missing, that the recommendation is
unavailable and why.

For GGUF, evaluate each available variant at the context selected by **Estimate at**, using its
reported variant size and the model's KV-cache shape. Hugging Face's GGUF listing carries no layer
shape (the real-app run on 2026-10-14 showed Details never produced a recommendation for that
reason), so when the repository reports none, Details uses the shared typical-model KV-cache
estimate for the repository's parameter count (the same assumption Browse results use) and the box
says the KV cache is assumed. Without a parameter count and a shape there is still no estimate.
Recommend the highest recognized
quantization at or below the Mac profile's target that the shared memory estimator classifies as a
comfortable fit, and mark that row of the Variant list **Recommended for this Mac**. Until the user
picks a variant, the recommended variant is the dialog's default selection; once the user picks
one, a later recommendation (a refreshed reading or a different **Estimate at**) never replaces it.
Do not auto-select a variant when any required hardware fact is unavailable, no variant qualifies,
or the fit estimate is unknown (a shape-less repository with a parameter count counts as known,
but assumed): the existing default (Q4_K_M, else the first available variant)
stays. The user still starts a download explicitly; license acceptance, source identity, and
download validation remain unchanged.

For MLX, show a target bit width derived from the same Mac profile beside the quantization already
present in the selected repository. The recommendation is informational: it does not rewrite,
re-quantize, substitute, or download a different repository. If no hardware fact is available,
show that the recommendation is unavailable rather than guessing.

## Ownership and boundaries

- The existing local-runtime service owns reading this Mac's physical memory and logical CPU
  count. It performs no additional network or filesystem access.
- The Orvlet Engine's existing validated status owns thermal-state observations. Details uses the
  Model library's latest refreshed Engine status (the same reading as the Library's installed
  quantization advice, and only while the Engine is running); it adds no request, does not create a
  second thermal monitor and does not persist a cached profile.
- A pure model-library helper owns only the deterministic target-quant and GGUF candidate choice.
  It has no I/O, mutable state, or cross-module imports.
- Existing model detail/license/download services keep ownership of source identity, license
  acceptance, integrity checks, and the explicit download action.

## Heuristic and failure semantics

The target uses all three inputs: critical thermal state targets 3-bit; serious thermal state,
memory below 16 GiB, or at most four logical cores targets 4-bit; fair thermal state, memory below
32 GiB, or at most eight logical cores targets 5-bit; otherwise nominal thermal state with at least
32 GiB and more than eight logical cores targets 6-bit. Thermal state uses the existing Engine
values (0 nominal, 1 fair, 2 serious, 3 critical). GGUF maps those target widths to Q3_K_M, Q4_K_M,
Q5_K_M, and Q6_K respectively; MLX displays the corresponding `N-bit` target.

For GGUF, candidates above the target, unavailable candidates (or a repository Details reports as
unavailable), candidates without a recognized GGUF quantization type (an MLX-style `N-bit` label is
not one), and candidates whose current memory estimate is not a comfortable fit are excluded from
automatic recommendation. Ties prefer the smaller download, then the variant name. Missing RAM, logical core count,
or thermal state produces no target. Missing model shape and parameter count, or a missing size, produces no comfortable-fit
candidate. These cases remain visible in Details and never disable the existing manual variant
choice or mutate user data.

## Verification boundary

Focused tests cover the thresholds, missing inputs, available-variant selection, exact-fit gating,
and user selection remaining independent. Source-level tests do not establish a real Mac's
benchmark-optimal quantization; that would require model- and workload-specific measurements.
