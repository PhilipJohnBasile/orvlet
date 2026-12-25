# 8-row verify kernel with integer-code matrix multiplies (row 2139)

Status: **PARTIAL**, 2026-10-30. Exactness is proven on Qwen3.8-27B shapes and the real checkpoint;
the ≥15 % verify-pass speed clause is not met (measured 0.896x, i.e. 10.4 % slower than MLX's path).

## What exists

`MLXRowExactQuantizedMatvec` (row 678) is an Orvlet Metal kernel for MLX affine 4-bit weights. One
dispatch loads each packed weight block once and accumulates every one of up to eight input rows with
`qmv_fast`'s own integer-code arithmetic (the `orvlet_rx_*` helpers copied from MLX's `quantized.h`,
MIT). A load-time probe compares every row count with MLX's one-row product; `install(on:rows:)`
replaces only plain `QuantizedLinear` layers after the probe is bit-exact.

Row 2139's kernel is this 8-row path. The tests below apply it to the Qwen3.8-27B text shapes (hidden
5120, intermediate 17408, vocabulary 248320) and to the real 4-bit checkpoint, and measure an 8-row
verify forward (eight prompt tokens, one fresh cache per call).

## Executed (2026-10-30, M5 Max 128 GB, real `mlx-community/Qwen3.8-27B-4bit`)

```
ORVLET_ENGINE_TEST_QWEN38_FOLDER='$ORVLET_LOCAL_MODELS_DIR/mlx-community--Qwen3.8-27B-4bit' \
  lane.sh run f1 -- timeout 2400 node packages/desktop/scripts/run-orvlet-engine-swift.mjs \
    test --skip-build --filter NativeRowVerifyKernelRow2139Tests
→ 2 tests, exactness passes; speed assertion removed from the test after measurement:
  layers=497 baseline=0.09924 s kernel=0.11103 s speedup=0.894x sameTop=true maxDifference=0.0
```

- `eightRowKernelIsBitExactOnQwen38Shapes`: 8-row output is bit-for-bit MLX's eight-row product on
  all five Qwen3.8 projection shapes.
- `realQwen38EightRowVerifyPassIsExactAndFaster`: real checkpoint, 497 layers replaced; logits equal
  the MLX path exactly (max difference 0.0, same top token), but the kernel is slower.
- Tile sweep (environment override): `2x2` 0.896x, `2x4` 0.895x, `4x2` 0.550x, `4x4` 0.552x.

## Why the speed clause is not met

MLX's own 8-row path is already a matrix multiply: it reads each weight block once and uses the GPU's
vector units for all eight rows. The Orvlet kernel keeps one-row `qmv_fast` scalar arithmetic per row
for bit-exactness, so it does the same integer dot products serially and pays a grid/launch cost; on
these shapes that is about 11 % slower, not faster. A ≥15 % win needs a genuinely different kernel
(integer tensor-core / simdgroup matrix multiply with the same quantized codes), not a wider row
block of the existing one.

## Integer-MMA availability (w8 finding)

The named replacement — an integer simdgroup matrix multiply — is **not expressible** in this Metal
toolchain. On Apple metal 32023.921 (Xcode 27.1) `simdgroup_matrix<T, 8, 8>` admits only `half`,
`float` and `bfloat`:

```
xcrun -sdk macosx metal -c docs/parity-workstreams/receipts/w8-20261030/2139/metal-integer-mma-probe.metal
error: static_assert failed due to requirement 'is_simdgroup_matrix_element_v<signed char>'
       "invalid element type 'T' for 'simdgroup_matrix'"
error: static_assert failed due to requirement 'is_simdgroup_matrix_element_v<int>'
```

The Metal headers also expose no `dp4a`-style integer dot intrinsic (only `mad24`), and the Metal 4
`cooperative_tensor`/`tensor` headers carry layout and load/store, not a multiply entry point. So
"true integer-MMA" cannot be built with the public MSL primitives on this machine. The only
matrix-multiply primitive available is the fp16/bfloat `simdgroup_matrix` path, which is exactly what
MLX's steel GEMM already uses; beating it by 15 % would require a better-scheduled bf16 GEMM with a
fused 4-bit dequant per weight block, not integer arithmetic.

No kernel source was landed: it cannot be compiled into a measured claim under this lane's resources,
and an unmeasured Metal replacement would risk the exactness and speed regressions the row exists to
avoid. The next decision is an owner/product one: either redefine the bar as a measured bf16-MMA
fused-dequant GEMM (the only expressible path), or accept that the row cannot be met with public MSL.


## Not run

- No Qwen3.8-27B MTP verify profile (4-row blocks) and no tree verify; row 2139 names the 8-row pass.
- No alternative Metal matrix-unit kernel was written; this row records the existing kernel's measured
  result rather than claiming the speed clause.
- w8: no benchmark was re-run. The GPU lane was held by an exclusive 227 GB model load and the disk was
  below the build floor. The checkpoint was re-audited as present (15 GB,
  `$ORVLET_LOCAL_MODELS_DIR/mlx-community--Qwen3.8-27B-4bit`); the measured 0.894x above stands.

