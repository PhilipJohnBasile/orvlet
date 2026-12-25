// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// AX-5: Leyline (arXiv:2606.01065) in-place KV cache splice with a closed-form inverse RoPE delta
// rotation (specs/context-shift-kv.md).
//
// `LeylineKVDirective` is a declarative 4-tuple; `NativeLeylineKVSplicer.spliceInPlace` deletes the
// named interior span from every `KVCacheSimple` layer and shifts the trailing keys left without
// re-prefilling the suffix. The surviving trailing keys are rotated by `R(-delta · θ)`, the inverse
// RoPE rotation, so the relative attention dot products `q_{t-Δ}ᵀ k_{j-Δ}` are unchanged to fp32
// rounding. Both NeoX half-split and traditional interleaved RoPE are supported.

import Foundation
import MLX
import MLXLMCommon

// MARK: - Declarative directive

/// A declarative KV splice/trim directive: `kind`, the `[startToken, endToken)` token span to remove,
/// and a human-readable `reason`. The span is a half-open range over absolute token positions.
struct LeylineKVDirective: Equatable, Sendable, Codable {
  enum Kind: String, Equatable, Sendable, Codable {
    /// Delete an interior span `[startToken, endToken)`.
    case spliceDelete
    /// Trim a leading span `[0, endToken)` (the classic context shift).
    case prefixTrim
  }

  let kind: Kind
  let startToken: Int
  let endToken: Int
  let reason: String

  var delta: Int { endToken - startToken }
}

/// What one splice call removed.
struct LeylineSpliceSummary: Equatable, Sendable {
  let totalRemovedTokens: Int
  let finalOffset: Int
  let perDirective: [LeylineSpliceReport]
}

struct LeylineSpliceReport: Equatable, Sendable {
  let directive: LeylineKVDirective
  let delta: Int
  let offsetAfter: Int
}

// MARK: - The splicer

/// In-place, multi-layer KV splice. Foundation/MLX only; the RoPE correction is a vectorized MLX op,
/// so the exactness holds on CPU and GPU alike and the tests run without a Metal device.
enum NativeLeylineKVSplicer {
  enum SpliceError: Error, LocalizedError, Equatable {
    case emptyDirectives
    case invalidSpan(directive: LeylineKVDirective)
    case prefixTrimNotAtZero(directive: LeylineKVDirective)
    case unsortedDirectives
    case overlappingDirectives
    case outOfBounds(directive: LeylineKVDirective, offset: Int)
    case inconsistentOffsets
    case missingState(layer: Int)
    case headDimMismatch(layer: Int, expected: Int, found: Int)
    case oddHeadDim(Int)

    var errorDescription: String? {
      switch self {
      case .emptyDirectives:
        return "A Leyline splice needs at least one directive."
      case .invalidSpan(let directive):
        return "Leyline directive \(directive.kind.rawValue) has an empty or negative span [\(directive.startToken), \(directive.endToken))."
      case .prefixTrimNotAtZero(let directive):
        return "Leyline prefixTrim directive must start at token 0, not \(directive.startToken)."
      case .unsortedDirectives:
        return "Leyline directives must be sorted by start token."
      case .overlappingDirectives:
        return "Leyline directives must not overlap."
      case .outOfBounds(let directive, let offset):
        return "Leyline directive [\(directive.startToken), \(directive.endToken)) lies outside the cache of \(offset) tokens."
      case .inconsistentOffsets:
        return "Leyline splice requires every layer to hold the same token count."
      case .missingState(let layer):
        return "KV layer \(layer) has no keys/values to splice."
      case .headDimMismatch(let layer, let expected, let found):
        return "KV layer \(layer) has head dim \(found); the splice expects \(expected)."
      case .oddHeadDim(let dim):
        return "RoPE requires an even head dimension; got \(dim)."
      }
    }
  }

  /// Deletes each directive's span from every layer and applies the closed-form inverse RoPE delta
  /// rotation to the surviving trailing keys. Directives are validated as sorted, non-overlapping,
  /// in-bounds interior spans; they are applied right-to-left so an earlier directive's positions are
  /// never disturbed by a later deletion. Returns a summary; on error nothing is mutated.
  static func spliceInPlace(
    caches: [KVCacheSimple], directives: [LeylineKVDirective],
    ropeTheta: Double, headDim: Int, traditional: Bool
  ) throws -> LeylineSpliceSummary {
    guard !directives.isEmpty else { throw SpliceError.emptyDirectives }
    guard headDim > 0, headDim.isMultiple(of: 2) else { throw SpliceError.oddHeadDim(headDim) }
    guard !caches.isEmpty else {
      let delta = directives.reduce(0) { $0 + $1.delta }
      return LeylineSpliceSummary(totalRemovedTokens: delta, finalOffset: 0, perDirective: [])
    }

    let offset = caches[0].offset
    for (layer, cache) in caches.enumerated() where cache.offset != offset {
      throw SpliceError.inconsistentOffsets
    }

    for directive in directives {
      guard directive.startToken >= 0, directive.endToken > directive.startToken else {
        throw SpliceError.invalidSpan(directive: directive)
      }
      if directive.kind == .prefixTrim, directive.startToken != 0 {
        throw SpliceError.prefixTrimNotAtZero(directive: directive)
      }
      guard directive.endToken <= offset else {
        throw SpliceError.outOfBounds(directive: directive, offset: offset)
      }
    }
    for (previous, next) in zip(directives, directives.dropFirst()) {
      guard previous.startToken < next.startToken else { throw SpliceError.unsortedDirectives }
      guard next.startToken >= previous.endToken else { throw SpliceError.overlappingDirectives }
    }

    var currentOffset = offset
    var reports: [LeylineSpliceReport] = []
    for directive in directives.reversed() {
      let delta = directive.delta
      for (layer, cache) in caches.enumerated() {
        let state = cache.state
        guard state.count == 2 else { throw SpliceError.missingState(layer: layer) }
        let keys = state[0]
        let values = state[1]
        guard keys.dim(3) == headDim else {
          throw SpliceError.headDimMismatch(layer: layer, expected: headDim, found: keys.dim(3))
        }
        let newKeys = spliceKeys(
          keys, start: directive.startToken, end: directive.endToken,
          delta: delta, theta: ropeTheta, dim: headDim, traditional: traditional)
        let newValues = spliceValues(
          values, start: directive.startToken, end: directive.endToken)
        cache.state = [newKeys, newValues]
      }
      currentOffset -= delta
      reports.append(
        LeylineSpliceReport(directive: directive, delta: delta, offsetAfter: currentOffset))
    }

    return LeylineSpliceSummary(
      totalRemovedTokens: offset - currentOffset, finalOffset: currentOffset,
      perDirective: reports.reversed())
  }

  /// Prefix `[0, start)` unchanged, trailing `[end, dim2)` shifted left and rotated by `-delta`.
  private static func spliceKeys(
    _ keys: MLXArray, start: Int, end: Int, delta: Int, theta: Double, dim: Int,
    traditional: Bool
  ) -> MLXArray {
    let length = keys.dim(2)
    var segments: [MLXArray] = []
    if start > 0 {
      segments.append(keys[.ellipsis, 0..<start, 0...])
    }
    if end < length {
      let tail = keys[.ellipsis, end..., 0...]
      segments.append(
        NativeLeylineRoPE.rotate(tail, shift: -delta, theta: theta, dim: dim, traditional: traditional))
    }
    return segments.count == 1 ? segments[0] : concatenated(segments, axis: 2)
  }

  /// Values carry no RoPE; the trailing values are only shifted left.
  private static func spliceValues(_ values: MLXArray, start: Int, end: Int) -> MLXArray {
    let length = values.dim(2)
    var segments: [MLXArray] = []
    if start > 0 {
      segments.append(values[.ellipsis, 0..<start, 0...])
    }
    if end < length {
      segments.append(values[.ellipsis, end..., 0...])
    }
    return segments.count == 1 ? segments[0] : concatenated(segments, axis: 2)
  }
}

// MARK: - Closed-form RoPE delta rotation

/// The inverse RoPE rotation used by the splice, plus the position-aware forward used by tests to
/// prove the identity `R(jθ) · R(-Δθ) == R((j-Δ)θ)`. Both paths share `rotateCore`, so the closed-form
/// correction and the fresh re-encode agree to fp32 rounding.
enum NativeLeylineRoPE {
  /// `invFreq[i] = θ^(-2i/dim)` for `i in 0..<dim/2`, the standard RoPE inverse-frequency table.
  static func invFreq(dim: Int, theta: Double) -> [Double] {
    let half = dim / 2
    var out = [Double]()
    out.reserveCapacity(half)
    for i in 0..<half {
      let exponent = Double(2 * i) / Double(dim)
      out.append(1.0 / pow(theta, exponent))
    }
    return out
  }

  /// Rotates every token of `x` by the single angle `shift · invFreq`. A negative `shift` is the
  /// inverse rotation the splice applies to the surviving trailing keys.
  static func rotate(
    _ x: MLXArray, shift: Int, theta: Double, dim: Int, traditional: Bool
  ) -> MLXArray {
    let half = dim / 2
    let angles = MLXArray(invFreq(dim: dim, theta: theta).map { Float(Double(shift) * $0) })
    let cosines = cos(angles).asType(x.dtype)
    let sines = sin(angles).asType(x.dtype)
    return rotateCore(x, cosines: cosines, sines: sines, half: half, traditional: traditional)
  }

  /// Applies per-position RoPE: `positions[t]` is the absolute position of token `t`. This is the
  /// "fresh RoPE" reference the splice's delta rotation is proven against.
  static func forward(
    _ x: MLXArray, positions: [Int], theta: Double, dim: Int, traditional: Bool
  ) -> MLXArray {
    let half = dim / 2
    let invFreq = invFreq(dim: dim, theta: theta)
    var flat: [Float] = []
    flat.reserveCapacity(positions.count * half)
    for position in positions {
      for frequency in invFreq { flat.append(Float(Double(position) * frequency)) }
    }
    let angles = MLXArray(flat).reshaped([positions.count, half])
    let cosines = cos(angles).asType(x.dtype)
    let sines = sin(angles).asType(x.dtype)
    return rotateCore(x, cosines: cosines, sines: sines, half: half, traditional: traditional)
  }

  /// The shared rotation body. `cosines`/`sines` broadcast over the leading axes: shape `[half]` for a
  /// single shift, or `[L, half]` for per-position forward RoPE.
  private static func rotateCore(
    _ x: MLXArray, cosines: MLXArray, sines: MLXArray, half: Int, traditional: Bool
  ) -> MLXArray {
    if traditional {
      // Interleaved: adjacent pairs `(x[2i], x[2i+1])`.
      let paired = x.reshaped(Array(x.shape.dropLast()) + [half, 2])
      let x0 = paired[.ellipsis, 0]
      let x1 = paired[.ellipsis, 1]
      let r0 = x0 * cosines - x1 * sines
      let r1 = x0 * sines + x1 * cosines
      return stacked([r0, r1], axis: -1).reshaped(x.shape)
    } else {
      // NeoX half-split: pairs `(x[i], x[i + half])`.
      let x1 = x[.ellipsis, 0..<half]
      let x2 = x[.ellipsis, half...]
      let r1 = x1 * cosines - x2 * sines
      let r2 = x2 * cosines + x1 * sines
      return concatenated([r1, r2], axis: -1)
    }
  }
}
