// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 504 / MLX 0.32.3 sampled-MTP divergence probe (spec Integration status in
/// specs/orvlet-engine-mtp-speculation.md): NativeMTPHybridRewindRow504Tests'
/// seededSampledRequestsDrawTheTargetSamplerOncePerEmittedToken diverges on 6 of 9
/// seed/depth cases while every greedy test passes. The working hypothesis is that
/// the small-M dense GEMM route used by the MTP verify forward (one block of
/// depth + 1 rows, M = 2...4) rounds differently from serial M = 1 decode, flipping
/// categorical draws at near-tie logits. The quantized route is already pinned by
/// MLXBatchLogitProbeTests and patches/mlx-swift-quantized-kernel-parity-rows-1120-1280.patch;
/// this probe covers the dense (non-quantized) route at the exact Row504 fixture
/// shapes, so a failure localizes the dense kernel instead of the sampler, the
/// rollback, or a quantized route.
///
/// Fixture shapes come from Row504Fixture.configuration (hidden 64, intermediate 128,
/// attention heads 2 x head_dim 32, kv heads 1, linear heads 2 x 32, vocab 96) mapped
/// through the pinned Qwen35TextModel / Qwen35MTPDraftModel Linear layers. Each Linear
/// computes matmul(x, weight.T) with weight stored [N, K] and no bias (the fixture
/// config leaves attention_bias false; the other layers are bias-free), so the probe
/// runs exactly that expression. The fixture model is randomly initialised with no
/// dtype cast, so its Linears run in MLX's default float32; real checkpoints run the
/// verify forward in bfloat16. Both dtypes are probed: float32 is the diverging
/// sampled test's actual route, bfloat16 is the shipped-checkpoint route.
///
/// The model feeds Linears a [1, M, K] activation (batch 1, M sequence rows), so both
/// the 3-D form the model uses and the flattened 2-D [M, K] form are probed; their
/// dispatch may differ. Every row of each M = 2...4 result is compared bit-exactly
/// (by Float bit pattern, so -0/+0 and NaN payloads count) against that same row
/// computed alone at M = 1. Printed lines carry the mismatch count, max absolute
/// delta, and max ulp delta (in units of the probed dtype) per shape/dtype/form/M.
@Suite(.serialized) struct MLXDenseSmallMProbeRow504Tests {
  init() { MetalLibraryAnchor.register }

  @Test func denseMatmulRowsDoNotDependOnSmallMAtMTPFixtureShapes() {
    // (K, N, fixture layers) for every distinct dense projection in the tiny
    // Qwen3.5 target plus the MTP head's fc projection (128 -> 64, same shape as
    // mlp.down_proj). keyDim = valueDim = 2 * 32 = 64 in the GatedDeltaNet layers.
    let shapes: [(k: Int, n: Int, layers: String)] = [
      (64, 192, "linear_attn.in_proj_qkv"),  // 64 -> keyDim*2 + valueDim
      (64, 64, "linear_attn.in_proj_z,out_proj; self_attn.o_proj"),
      (64, 2, "linear_attn.in_proj_b,in_proj_a"),  // 64 -> numVHeads
      (64, 128, "self_attn.q_proj; mlp.gate_proj,up_proj"),  // 64 -> heads*headDim*2 / intermediate
      (64, 32, "self_attn.k_proj,v_proj"),  // 64 -> kvHeads*headDim
      (128, 64, "mlp.down_proj; mtp.fc"),  // intermediate -> 64 / hidden*2 -> hidden
      (64, 96, "lm_head"),  // 64 -> vocab
    ]
    let trials = 4

    func orderedBits(_ value: Float) -> Int64 {
      let signed = Int64(Int32(bitPattern: value.bitPattern))
      return signed >= 0 ? signed : Int64(Int32.min) - signed
    }

    for dtype in [DType.float32, DType.bfloat16] {
      // bf16 values widened to Float keep their low 16 bits zero, so one bf16 ulp
      // is 2^16 steps in the ordered Float bit space.
      let ulpDivisor: Int64 = dtype == .bfloat16 ? 65_536 : 1
      for shape in shapes {
        for form3D in [true, false] {
          for m in [2, 3, 4] {
            MLXRandom.seed(504)
            var mismatches = 0
            var compared = 0
            var maxAbsDelta: Float = 0
            var maxUlp: Int64 = 0
            var firstMismatch = "none"
            for _ in 0 ..< trials {
              // Weight scale mirrors MLXNN Linear's sqrt(1/K) uniform init bound;
              // activations are unit normals, like MLXBatchLogitProbeTests.
              let bound = Float(1.0 / Double(shape.k)).squareRoot()
              let weight = MLXRandom.uniform(low: -bound, high: bound, [shape.n, shape.k]).asType(dtype)
              let x = MLXRandom.normal([m, shape.k]).asType(dtype)
              func project(_ rows: MLXArray) -> [Float] {
                let input = form3D ? rows.reshaped(1, rows.dim(0), shape.k) : rows
                let y = matmul(input, weight.T).reshaped(rows.dim(0), shape.n).asType(.float32)
                eval([y])
                return y.asArray(Float.self)
              }
              let batched = project(x)
              for row in 0 ..< m {
                let single = project(x[row ..< (row + 1), .ellipsis])
                for column in 0 ..< shape.n {
                  let batchedValue = batched[row * shape.n + column]
                  let singleValue = single[column]
                  compared += 1
                  if batchedValue.bitPattern != singleValue.bitPattern {
                    mismatches += 1
                    maxAbsDelta = max(maxAbsDelta, abs(batchedValue - singleValue))
                    let ulp = abs(orderedBits(batchedValue) - orderedBits(singleValue)) / ulpDivisor
                    maxUlp = max(maxUlp, ulp)
                    if firstMismatch == "none" {
                      firstMismatch = "row=\(row) col=\(column) batched=\(batchedValue) single=\(singleValue)"
                    }
                  }
                }
              }
            }
            print(
              "[dense-smallm-probe] dtype=\(dtype) form=\(form3D ? "3d[1,M,K]" : "2d[M,K]") "
                + "layers=\(shape.layers) k=\(shape.k) n=\(shape.n) M=\(m) trials=\(trials) "
                + "mismatches=\(mismatches)/\(compared) maxAbsDelta=\(maxAbsDelta) maxUlp=\(maxUlp) "
                + "firstMismatch=\(firstMismatch)")
            // The exactness contract is the shipped dtype: bfloat16 rows are
            // bit-identical across M (measured 2026-10-18 on MLX 0.32.3, M5 Max:
            // 0 mismatches in all 42 shape/form/M combinations). The float32
            // route is NOT M-invariant here (every element differed, ~1e-3
            // absolute) — it takes a reduced-precision GEMM path for M >= 2 —
            // so float32 lines stay printed evidence, not an expectation; the
            // Row504 fixture therefore runs bfloat16.
            if dtype == .bfloat16 {
              #expect(
                mismatches == 0,
                "dense \(dtype) matmul row must not depend on M (layers=\(shape.layers) k=\(shape.k) n=\(shape.n) M=\(m) form3D=\(form3D) mismatches=\(mismatches)/\(compared) maxUlp=\(maxUlp))")
            }
          }
        }
      }
    }
  }
}
