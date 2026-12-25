# Orvlet Engine: MLX core's fused gated-delta kernel where it is supported (row 2448)

Scope: the repository-local `mlx-swift-lm` patch on `Libraries/MLXLMCommon/GatedDelta.swift`
(`patches/mlx-swift-lm-fast-gated-delta-row-2448.patch`), the
`orvletFastGatedDeltaRevision` marker in `NativeQwenArchitectureRegistration.register()`, and the
row-2448 test suite. The Qwen3.5/3.6/3.8 and Qwen3-Next model files are unchanged: they already call
`gatedDeltaUpdate`, and the patch chooses the kernel behind that entry.

## Acceptance (row 2448)

> Gated-delta layers use the MLX core's fused kernel when available and fall back to the Orvlet
> kernel otherwise, with a parity test and a measured decode comparison.

## Design

- **Availability.** `hasFastGatedDelta` mirrors mlx core's `GatedDeltaUpdate::use_fallback`
  admission: no mask, key and value head dim 128, and a supported `(Hk, Hv)` pair
  `(16,16) (16,32) (16,48) (16,64) (24,24) (32,32)`. That covers every shipped Qwen3.5-family and
  Qwen3-Next head layout; the Qwen3.6-35B-A3B GDN geometry is `(Hk, Hv, Dk, Dv) = (16, 32, 128, 128)`.
- **Admitted inputs** call `MLXFast.gatedDeltaUpdate` (the mlx core primitive, chunked over time)
  with `q` and `k` cast to float32 so core's cast of `g` and `beta` to the query dtype cannot round
  a decay just below 1 to 1 (ml-explore/mlx#4725). The output is cast back to the model dtype.
- **Fallbacks stay Orvlet's own pinned kernel**: a masked step and any other head layout.
- **Speculative verification on an admitted layout** (rows 2166/2225, 2026-11-09): mlx core emits
  only the final state, and past eight steps it switches to a chunked recurrence, so a
  `snapshots > 0` request, a verify block marked `OrvletGatedDeltaKernel.sequentialSteps` and a
  tree of slots run a core-order variant of the Orvlet kernel instead: the statements of core's
  `gated_delta_seq`, one launch, with the prefix states. Until then a `snapshots > 0` request ran
  the compensated-sum Orvlet kernel, whose bits differ from the fused decode step (the first test
  below proves that difference), so a verify row was not bit-identical to plain decoding on any
  shipped Qwen3.5-class checkpoint. See
  specs/orvlet-engine-hybrid-row-exact-verify-row-2225.md, "Exact speculative recurrence".
- **A/B switch.** `OrvletGatedDeltaKernel.useOrvletKernel` is a task-local override and
  `ORVLET_GDN_ORVLET_KERNEL=1` is the process-wide equivalent; both force the Orvlet kernel on
  admitted inputs for one measurement. Neither changes values.
- **Compile-time binding.** `orvletFastGatedDeltaRevision == 1` is checked by
  `NativeQwenArchitectureRegistration.register()`, so an unpatched checkout fails instead of
  silently decoding on the slower kernel. The patch set is recorded in
  `third-party/orvlet-engine/sources.json` and reviewed in `embedding-runtime-identity.json`.

## Tests

- `NativeFastGatedDeltaRow2448Tests.fusedRouteMatchesTheOrvletKernelAndKeepsSnapshotRequestsOnOrvlet`
  - synthetic `(B,T,Hk,Hv,Dk,Dv) = (1,8,16,32,128,128)` bf16 inputs;
  - proves the two routes produce different bits (the fused route really ran), then that the
    output and state agree within rounding;
  - a `snapshots: 3` call still returns three prefix states, bit-equal to the split recurrence.
- `NativeFastGatedDeltaRow2448Tests.realQwen36GDNDecodeParityAndRate` — real
  Qwen3.6-35B-A3B-4bit weights: one 256-token prompt, 32 greedy tokens per arm, three alternating
  repetitions, token identity and median decode rate. Gated by
  `ORVLET_ENGINE_TEST_QWEN36_FOLDER`.

## Executed

(recorded in `docs/parity-workstreams/receipts/w53-20261030/2448/`)

## Not run

- M1-family hardware: the core primitive's NAX path is not exercised on this Mac; the admission
  fallback is the same Orvlet kernel, so older chips cannot decode differently.
- Training gradients through either kernel (Orvlet does not train GDN layers).
