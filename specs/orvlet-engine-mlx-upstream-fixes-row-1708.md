# Upstream MLX fixes carried in the Engine pin (row 1708)

Status: dependency contract. The Orvlet Engine pins MLX v0.32.4 through mlx-swift revision
`dbce77f5973f9ac9a4039b18e437e9b6c35f8873` (the upstream "mlx v0.32.4" commit; owner-approved
2026-10-29). That tag `v0.32.4` (`36969c09`, 2026-10-14) **contains both fixes below** —
`d73eb752` (PR 3922) and `ae9df567` (PR 4453) are ancestors of it — so on 2026-10-29 the three
reviewed local patches that carried them were **retired** (this spec already required that outcome:
"a pin change must review and regenerate these patches (or drop them when the new pin contains the
fixes)"). The files were verified to contain the fixed code (`array::release` with the sibling-cycle
check in `array.cpp`/`array.h`; the `gather_qmm` row clamp computed in `int` in the regenerated
`quantized_nax.cpp`), the manifests are no longer declared in `third-party/orvlet-engine/sources.json`,
and the embedding runtime identity was rebound with the pin bump
(specs/orvlet-engine-embedding-runtime-identity.md). No other MLX change enters than the pin itself.

## Fixes

| Upstream | Defect at the former mlx-swift 0.32.3 pin | File (fixed upstream since MLX v0.32.4) |
| --- | --- | --- |
| ml-explore/mlx PR 3922 (merged 2026-08-26, `d73eb752`, MIT) | The sorted-RHS affine NAX `gather_qmm` kernel computed `short(max(0, M - (y_row + tm)))` before clamping to the tile height. With more than 32,768 rows the conversion wraps negative and early tiles leave output rows unwritten (allocator garbage). | `Source/Cmlx/mlx-generated/quantized_nax.cpp` (the JIT source MLX Swift compiles; the `kernels/` header is excluded from the Swift build) |
| ml-explore/mlx PR 4453 (merged 2026-09-11, `ae9df567`, MIT) | Only the array destructor broke the reference cycle between the outputs of a multi-output primitive. Copy/move assignment and `overwrite_descriptor` dropped the last outside reference without the check, so both outputs, their primitive and its inputs stayed alive. | `Source/Cmlx/mlx/mlx/array.cpp`, `array.h` |

MLX Swift reaches the assignment path through `mlx_array_set`, which `MLXArray._updateInternal`,
subscript assignment and in-place operators use. Model code that splits a projection (for example
fused QKV or gate/up) and then updates one output in place leaked each split pair.

## Behaviour

- A sorted `gather_qmm` over any number of rows matches a float32 `gather_mm` over the dequantized
  weights to the kernel's normal error (the regression bound is 0.05).
- Replacing every output of a `split` by assignment releases the pair and its input buffer.
- Loading, answering with and unloading a quantized MoE model repeatedly returns MLX active memory
  to its pre-load baseline (within 1%).
- Embedding numerics are unaffected by the retirement itself (neither fix touches the encoder,
  pooling or normalization paths), and the 2026-10-29 pin bump rebound the runtime identity, so
  stored vectors re-embed once regardless
  (specs/orvlet-engine-embedding-runtime-identity.md, "Reviewed patch sets").

## Verification

`Tests/OrvletEngineTests/MLXUpstreamFixesRow1708Tests.swift`:

- `sortedGatherQMMAbove32KRowsMatchesFloat32` (M = 32,767, 32,768, 32,769, 32,832; E 16, N = K =
  64, group 32, 4-bit, float16, poison values −31 and 47), the upstream regression in Swift.
- `assigningOverSplitOutputsReleasesTheirInput`: eight rounds of a 64 MB `split` whose outputs are
  replaced through `_updateInternal`; active memory must not grow by half a round.
- `loadUnloadCyclesReturnActiveMemoryToBaseline`: 20 cycles of load, one chat answer and unload of
  mlx-community/OLMoE-1B-7B-0125-Instruct-4bit through `EngineModelHost`, with the active memory
  after each unload (and a cache clear) within 1% of the pre-load baseline (or 1 MiB when the baseline is near zero).

The negative control is the same suite on the unpatched pin (same worktree, before the patches
were declared): it fails at exactly M = 32,769 and leaks the split inputs. Receipts:
`docs/parity-workstreams/receipts/1708-mlx-upstream-fixes-20261024/`.
