// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing

@testable import OrvletEngine

/// Row 2450: the primitives a fine-tune step needs are differentiable — scaled dot-product
/// attention and the gated delta net update — checked against central finite differences.
@Suite(.serialized) struct GradientCheckRow2450Tests {
  init() { MetalLibraryAnchor.register }

  static func values(_ count: Int, seed: Int) -> [Float] {
    (0..<count).map { index in
      Float((index * seed) % 23) / 23 - 0.5
    }
  }

  /// Central finite differences of a scalar loss in the first element of `x`.
  static func finiteDifference(
    _ x: MLXArray, epsilon: Float = 1e-2,
    loss: (MLXArray) -> MLXArray
  ) -> Float {
    var values = x.asArray(Float.self)
    values[0] += epsilon
    let plus = MLXArray(values).reshaped(x.shape)
    values[0] -= 2 * epsilon
    let minus = MLXArray(values).reshaped(x.shape)
    let a = loss(plus).item(Float.self)
    let b = loss(minus).item(Float.self)
    return (a - b) / (2 * epsilon)
  }

  @Test func scaledDotProductAttentionGradientMatchesFiniteDifferences() {
    MLXRandom.seed(2450)
    let queries = MLXRandom.normal([1, 2, 3, 16])
    let keys = MLXRandom.normal([1, 2, 4, 16])
    let values = MLXRandom.normal([1, 2, 4, 16])
    let probe = MLXArray(Self.values(96, seed: 37)).reshaped([1, 2, 3, 16])
    func loss(_ q: MLXArray) -> MLXArray {
      let output = MLXFast.scaledDotProductAttention(
        queries: q, keys: keys, values: values, scale: 0.25, mask: .causal)
      return (output * probe).sum()
    }
    let step = valueAndGrad({ (arrays: [MLXArray]) -> [MLXArray] in [loss(arrays[0])] })
    let (_, gradients) = step([queries])
    let gradient = gradients[0].asArray(Float.self)
    let numeric = Self.finiteDifference(queries, loss: loss)
    #expect(
      abs(gradient[0] - numeric) <= max(2e-2, abs(numeric) * 2e-2),
      "SDPA d/dq: analytic \(gradient[0]) vs finite difference \(numeric)")
  }

  @Test func gatedDeltaUpdateGradientMatchesFiniteDifferences() {
    MLXRandom.seed(2451)
    let shape = [1, 3, 2, 8]
    var queries = MLXRandom.normal(shape)
    var keys = MLXRandom.normal(shape)
    var values = MLXRandom.normal(shape)
    queries = queries.asType(.float32) * 0.3
    keys = keys.asType(.float32) * 0.3
    values = values.asType(.float32) * 0.3
    let gamma = -MLXRandom.uniform(low: Float(0.1), high: Float(0.9), [1, 3, 2]).asType(.float32)
    let beta = MLXRandom.uniform(low: Float(0.1), high: Float(0.9), [1, 3, 2]).asType(.float32)
    let probe = MLXArray(Self.values(48, seed: 11)).reshaped([1, 3, 2, 8])
    func loss(_ k: MLXArray) -> MLXArray {
      let outputs = MLXFast.gatedDeltaUpdate(
        queries: queries, keys: k, values: values, gamma: gamma, beta: beta,
        initialState: nil, mask: nil)
      return (outputs.output * probe).sum()
    }
    let step = valueAndGrad({ (arrays: [MLXArray]) -> [MLXArray] in [loss(arrays[0])] })
    let (_, gradients) = step([keys])
    let gradient = gradients[0].asArray(Float.self)
    let numeric = Self.finiteDifference(keys, loss: loss)
    #expect(
      abs(gradient[0] - numeric) <= max(3e-2, abs(numeric) * 3e-2),
      "gated delta d/dk: analytic \(gradient[0]) vs finite difference \(numeric)")
  }
  /// Fast attention against a plain-op reference, grouped-query shape like Qwen3.5 (8 query heads,
  /// 2 key/value heads, head dim 64): the gradients for q, k and v must agree.
  @Test func groupedQueryAttentionGradientMatchesPlainOpsReference() {
    MLXRandom.seed(2452)
    let q = MLXRandom.normal([1, 8, 12, 64]) * 0.5
    let k = MLXRandom.normal([1, 2, 12, 64]) * 0.5
    let v = MLXRandom.normal([1, 2, 12, 64]) * 0.5
    let probe = MLXRandom.normal([1, 8, 12, 64])
    let scale: Float = 0.125
    func fast(_ a: [MLXArray]) -> [MLXArray] {
      let o = MLXFast.scaledDotProductAttention(
        queries: a[0], keys: a[1], values: a[2], scale: scale, mask: .causal)
      return [(o * probe).sum()]
    }
    func plain(_ a: [MLXArray]) -> [MLXArray] {
      let kk = repeated(a[1], count: 4, axis: 1), vv = repeated(a[2], count: 4, axis: 1)
      var scores = matmul(a[0], kk.transposed(0, 1, 3, 2)) * scale
      let causal = MLXArray.tri(12, m: 12, k: 0, type: Bool.self)
      scores = MLX.where(causal, scores, MLXArray(-Float.infinity))
      let o = matmul(softmax(scores, axis: -1), vv)
      return [(o * probe).sum()]
    }
    let (_, g1) = valueAndGrad(fast, argumentNumbers: [0, 1, 2])([q, k, v])
    let (_, g2) = valueAndGrad(plain, argumentNumbers: [0, 1, 2])([q, k, v])
    for (i, name) in ["q", "k", "v"].enumerated() {
      let diff = abs(g1[i] - g2[i]).max().item(Float.self)
      let ref = abs(g2[i]).max().item(Float.self)
      #expect(diff <= max(1e-3, ref * 1e-3), "GQA SDPA d/d\(name): max |fast - plain| = \(diff), reference max \(ref)")
    }
  }
  /// The fused norm and rotary ops in the attention block against plain-op references.
  @Test func fusedRmsNormAndRopeGradientsMatchPlainOpsReference() {
    MLXRandom.seed(2453)
    let x = MLXRandom.normal([1, 4, 12, 64])
    let weight = MLXRandom.normal([64]) * 0.3 + 1
    let probe = MLXRandom.normal([1, 4, 12, 64])
    func fusedNorm(_ a: [MLXArray]) -> [MLXArray] { [(MLXFast.rmsNorm(a[0], weight: a[1], eps: 1e-6) * probe).sum()] }
    func plainNorm(_ a: [MLXArray]) -> [MLXArray] {
      let normalized = a[0] * rsqrt(mean(a[0].square(), axis: -1, keepDims: true) + 1e-6)
      return [(normalized * a[1] * probe).sum()]
    }
    let (_, n1) = valueAndGrad(fusedNorm, argumentNumbers: [0, 1])([x, weight])
    let (_, n2) = valueAndGrad(plainNorm, argumentNumbers: [0, 1])([x, weight])
    for (i, name) in ["x", "weight"].enumerated() {
      let diff = abs(n1[i] - n2[i]).max().item(Float.self), ref = abs(n2[i]).max().item(Float.self)
      #expect(diff <= max(1e-3, ref * 1e-3), "rmsNorm d/d\(name): max |fused - plain| = \(diff), reference max \(ref)")
    }

    let dims = 16, base: Float = 100000
    func fusedRope(_ a: [MLXArray]) -> [MLXArray] {
      [(MLXFast.RoPE(a[0], dimensions: dims, traditional: false, base: base, scale: 1, offset: 0) * probe).sum()]
    }
    func plainRope(_ a: [MLXArray]) -> [MLXArray] {
      let half = dims / 2
      let positions = MLXArray(Array(0..<12).map { Float($0) }).reshaped([12, 1])
      let inverse = MLX.exp(-MLXArray(Array(0..<half).map { Float($0) }) * (log(base) * 2 / Float(dims))).reshaped([1, half])
      let angles = positions * inverse
      let c = cos(angles), s = sin(angles)
      let x1 = a[0][.ellipsis, ..<half], x2 = a[0][.ellipsis, half ..< dims], rest = a[0][.ellipsis, dims...]
      let rotated = concatenated([x1 * c - x2 * s, x1 * s + x2 * c, rest], axis: -1)
      return [(rotated * probe).sum()]
    }
    let (_, r1) = valueAndGrad(fusedRope, argumentNumbers: [0])([x])
    let (_, r2) = valueAndGrad(plainRope, argumentNumbers: [0])([x])
    let diff = abs(r1[0] - r2[0]).max().item(Float.self), ref = abs(r2[0]).max().item(Float.self)
    #expect(diff <= max(1e-3, ref * 1e-3), "RoPE d/dx: max |fused - plain| = \(diff), reference max \(ref)")
  }
}
