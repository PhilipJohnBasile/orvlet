// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Each fused decode kernel of `NativePrismHadamardKernels` against the MLX operation chain it
/// replaces in the pinned decode, at the real pack's shapes, on deterministic inputs. No model needed.
@Suite(.serialized) struct NativePrismHadamardKernelTests {
  init() { MetalLibraryAnchor.register }

  static func values(_ count: Int, seed: UInt64, scale: Float = 1) -> MLXArray {
    var generator = NativePrismHadamardTests.Generator(state: seed)
    return MLXArray((0..<count).map { _ in generator.normal(scale) })
  }

  static func signs(_ count: Int, seed: UInt64) -> MLXArray {
    var generator = NativePrismHadamardTests.Generator(state: seed)
    return MLXArray((0..<count).map { _ in generator.next() & 1 == 0 ? Float(1) : -1 })
  }

  static func rotate(_ x: MLXArray) -> MLXArray {
    hadamardTransform(x.reshaped(-1, 1024), scale: NativePrismHadamardTransform.scale(block: 1024)).reshaped(x.shape)
  }

  /// Max |a - b|, and whether the two are equal bit for bit.
  static func compare(_ a: MLXArray, _ b: MLXArray) -> (Float, Bool) {
    let a = a.asType(.float32).flattened(), b = b.asType(.float32).flattened()
    return (abs(a - b).max().item(Float.self), arrayEqual(a, b).item(Bool.self))
  }

  static func check(_ label: String, _ a: MLXArray, _ b: MLXArray) {
    let (difference, identical) = compare(a, b)
    print("[prism-kernels] \(label): max difference \(difference), bit-identical \(identical)")
    #expect(identical, "\(label): differs from the operation chain by \(difference)")
  }

  @Test func normRotateMatchesNormThenHadamard() {
    let width = 5120, eps: Float = 1e-6
    let gamma = Self.values(width, seed: 3, scale: 0.3) + 1
    let x = Self.values(width, seed: 1, scale: 2).reshaped(1, 1, width)
    let r = Self.values(width, seed: 2, scale: 0.7).reshaped(1, 1, width)
    for (add, normOut) in [(false, false), (true, false), (false, true), (true, true)] {
      let kernel = NativePrismHadamardKernels.NormRotate(width: width, add: add, normOut: normOut, eps: eps)
      for input in [x, x.asType(.float16)] {
        let (rotated, sum, normed) = kernel(input, residual: add ? r : nil, gamma: gamma)
        let h = add ? input + r : input
        let expectedNorm = MLXFast.rmsNorm(h, weight: gamma, eps: eps)
        let label = "norm add \(add) out \(normOut) \(input.dtype)"
        Self.check(label + " rotated", rotated, Self.rotate(expectedNorm))
        if let sum { Self.check(label + " sum", sum, h) }
        if let normed { Self.check(label + " normed", normed, expectedNorm) }
        #expect((sum != nil) == add && (normed != nil) == normOut)
      }
    }
  }

  /// Diagnostic: which float32 formula reproduces MLX's bundled RMSNorm kernels bit for bit (they are
  /// compiled ahead of time, possibly with fast math, unlike the JIT kernels). Prints every candidate's
  /// match for the single-row (128) and looped (5120) partitions, with and without a weight.
  @Test func rmsNormFormulaProbe() {
    let sums = [
      ("seq", "acc += xi * xi;"),
      ("fma", "acc = metal::fma(xi, xi, acc);"),
      ("nocontract", "{ _Pragma(\"clang fp contract(off)\") acc = acc + xi * xi; }"),
    ]
    let inverses = [
      ("div", "metal::precise::rsqrt(acc / uint(N) + EPS)"),
      ("recip", "metal::precise::rsqrt(acc * (1.0f / float(N)) + EPS)"),
      ("fmarecip", "metal::precise::rsqrt(metal::fma(acc, 1.0f / float(N), EPS))"),
      ("fastdiv", "metal::precise::rsqrt(metal::fast::divide(acc, float(N)) + EPS)"),
      ("fastrsqrt", "metal::fast::rsqrt(acc / uint(N) + EPS)"),
    ]
    let outputs = [("w(xi)", "w[e] * (xv * inv)"), ("(wx)i", "(w[e] * xv) * inv"), ("(wi)x", "(w[e] * inv) * xv")]
    let eps: Float = 1e-6
    for width in [128, 5120] {
      let threads = width <= 4096 ? ((width / 4 + 31) / 32) * 32 : 1024
      let x = Self.values(width, seed: 31, scale: 1.7).reshaped(1, width)
      let weight = Self.values(width, seed: 32, scale: 0.3) + 1
      let ones = MLXArray.ones([width])
      let withWeight = MLXFast.rmsNorm(x, weight: weight, eps: eps)
      let without = MLXFast.rmsNorm(x, weight: MLXArray.mlxNone, eps: eps)
      eval(withWeight, without)
      var matches: [String] = []
      for (si, (sumName, sum)) in sums.enumerated() {
        for (ii, (inverseName, inverse)) in inverses.enumerated() {
          for (oi, (outputName, output)) in outputs.enumerated() {
            let source = """
              const uint lid = thread_position_in_threadgroup.x;
              const uint lane = thread_index_in_simdgroup;
              const uint sg = simdgroup_index_in_threadgroup;
              threadgroup float local_sums[32];
              threadgroup float local_inv[1];
              constexpr float EPS = \(NativePrismHadamardKernels.floatLiteral(eps));
              float acc = 0.0f;
              for (uint r = 0; r < uint(N); r += uint(T) * 4) {
                for (int i = 0; i < 4; i++) {
                  const uint e = r + lid * 4 + i;
                  if (e < uint(N)) { const float xi = x[e]; \(sum) }
                }
              }
              acc = simd_sum(acc);
              if (sg == 0) { local_sums[lane] = 0; }
              threadgroup_barrier(mem_flags::mem_threadgroup);
              if (lane == 0) { local_sums[sg] = acc; }
              threadgroup_barrier(mem_flags::mem_threadgroup);
              if (sg == 0) {
                acc = simd_sum(local_sums[lane]);
                if (lane == 0) { local_inv[0] = \(inverse); }
              }
              threadgroup_barrier(mem_flags::mem_threadgroup);
              const float inv = local_inv[0];
              for (uint e = lid; e < uint(N); e += uint(T)) {
                const float xv = x[e];
                out[e] = \(output);
              }
              """
            let kernel = MLXFast.metalKernel(
              name: "orvlet_probe_rms_s\(si)_i\(ii)_o\(oi)",
              inputNames: ["x", "w"], outputNames: ["out"], source: source)
            for (label, w, expected) in [("weight", weight, withWeight), ("ones", ones, without)] {
              let got = kernel([x, w], template: [("N", width), ("T", threads)], grid: (threads, 1, 1),
                threadGroup: (threads, 1, 1), outputShapes: [[1, width]], outputDTypes: [.float32])[0]
              let (difference, identical) = Self.compare(got, expected)
              if identical { matches.append("\(label):\(sumName)/\(inverseName)/\(outputName)") }
              else if label == "weight" && outputName == "w(xi)" {
                print("[prism-rms-probe] width \(width) \(label) \(sumName)/\(inverseName)/\(outputName): max difference \(difference)")
              }
            }
          }
        }
      }
      print("[prism-rms-probe] width \(width): bit-identical candidates: \(matches.isEmpty ? "none" : matches.joined(separator: " "))")
    }
  }

  @Test func swigluRotateMatchesSiluProductThenHadamard() {
    let width = 17408
    let kernel = NativePrismHadamardKernels.SwiGLURotate(width: width)
    let joined = Self.values(2 * width, seed: 4, scale: 1.5).reshaped(1, 1, 2 * width)
    let gate = joined[.ellipsis, ..<width], up = joined[.ellipsis, width...]
    let expected = Self.rotate(silu(gate) * up)
    Self.check("swiglu joined", kernel(gate: joined, gateOffset: 0, up: joined, upOffset: width), expected)
    Self.check("swiglu separate", kernel(gate: contiguous(gate), gateOffset: 0, up: contiguous(up), upOffset: 0), expected)
  }

  @Test func gateRotateMatchesSigmoidGateThenHadamard() {
    let heads = 24, headDim = 256, width = heads * headDim
    let kernel = NativePrismHadamardKernels.GateRotate(heads: heads, headDim: headDim)
    let output = Self.values(width, seed: 5).reshaped(1, heads, 1, headDim)
    let projection = Self.values(2 * width + 2048, seed: 6, scale: 2).reshaped(1, 1, -1)
    let signs = Self.signs(width, seed: 7)
    let gate = projection[.ellipsis, ..<(2 * width)].reshaped(1, 1, heads, -1).split(parts: 2, axis: -1)[1].reshaped(1, 1, -1)
    let merged = output.transposed(0, 2, 1, 3).reshaped(1, 1, -1)
    Self.check("gate", kernel(output, q: projection, signs: signs), Self.rotate((merged * sigmoid(gate)) * signs))
  }

  @Test func gatedNormRotateMatchesGatedNormThenHadamard() {
    let heads = 48, headDim = 128, width = heads * headDim, eps: Float = 1e-6
    let kernel = NativePrismHadamardKernels.GatedNormRotate(heads: heads, headDim: headDim, eps: eps)
    let y = Self.values(width, seed: 8, scale: 0.2).reshaped(1, 1, heads, headDim)
    let projection = Self.values(10_240 + width, seed: 9, scale: 1.5).reshaped(1, 1, -1)
    let weight = Self.values(headDim, seed: 10, scale: 0.2) + 1
    let signs = Self.signs(width, seed: 11)
    let z = projection[.ellipsis, 10_240...].reshaped(1, 1, heads, headDim)
    let normed = MLXFast.rmsNorm(y, weight: weight, eps: eps)
    let expected = Self.rotate(((silu(z.asType(.float32)) * normed.asType(.float32)).reshaped(1, 1, -1)) * signs)
    Self.check("gated norm joined", kernel(y, z: projection, zOffset: 10_240, weight: weight, signs: signs), expected)
    Self.check("gated norm separate", kernel(y, z: contiguous(z.reshaped(1, 1, -1)), zOffset: 0, weight: weight, signs: signs), expected)
  }

  @Test func gatedDeltaStepMatchesThePinnedOperations() {
    let (hk, hv, dk, dv, ks) = (16, 48, 128, 128, 4)
    let channels = 2 * hk * dk + hv * dv
    let invScale = pow(Float(dk), -0.5)
    let (queryScale, keyScale) = (pow(invScale, 2), invScale)
    let projection = Self.values(channels + hv * dv, seed: 12, scale: 1.2).reshaped(1, 1, -1)
    let qkv = projection[.ellipsis, ..<channels]
    let convState = Self.values((ks - 1) * channels, seed: 13).reshaped(1, ks - 1, channels)
    let convWeight = Self.values(channels * ks, seed: 14, scale: 0.5).reshaped(channels, ks, 1)
    let a = Self.values(hv, seed: 15, scale: 2).reshaped(1, 1, hv)
    let b = Self.values(hv, seed: 16, scale: 2).reshaped(1, 1, hv)
    let aLog = log(abs(Self.values(hv, seed: 17, scale: 4)) + 0.5)
    let dtBias = Self.values(hv, seed: 18)
    let state = Self.values(hv * dv * dk, seed: 19, scale: 0.05).reshaped(1, hv, dv, dk)

    // The pinned decode's operations (Qwen35GatedDeltaNet.forward, float32 path).
    let convInput = concatenated([convState, qkv], axis: 1)
    let convolved = silu(conv1d(convInput, convWeight, stride: 1, padding: 0, dilation: 1, groups: channels))
    let expectedConv = contiguous(convInput[0..., (-(ks - 1))..., 0...])
    let pieces = split(convolved, indices: [hk * dk, 2 * hk * dk], axis: -1)
    let q = MLXArray(queryScale) * MLXFast.rmsNorm(pieces[0].reshaped(1, 1, hk, dk), weight: MLXArray.mlxNone, eps: 1e-6)
    let k = MLXArray(keyScale) * MLXFast.rmsNorm(pieces[1].reshaped(1, 1, hk, dk), weight: MLXArray.mlxNone, eps: 1e-6)
    let v = pieces[2].reshaped(1, 1, hv, dv)
    let (expectedY, expectedState, _) = gatedDeltaUpdate(q: q, k: k, v: v, a: a, b: b, aLog: aLog, dtBias: dtBias,
      state: state, mask: nil, useKernel: true)

    for rows in [4, 8, 32] {
      let kernel = NativePrismHadamardKernels.GatedDeltaStep(keyHeads: hk, valueHeads: hv, keyDim: dk, valueDim: dv,
        kernelSize: ks, rows: rows, queryScale: queryScale, keyScale: keyScale)
      let (y, newState, newConv) = kernel(qkv: projection, convState: convState, convWeight: convWeight, a: a, b: b,
        aLog: aLog, dtBias: dtBias, state: state)
      Self.check("gdn rows \(rows) y", y, expectedY)
      Self.check("gdn rows \(rows) state", newState, expectedState)
      Self.check("gdn rows \(rows) conv", newConv, expectedConv)
    }
  }
}
