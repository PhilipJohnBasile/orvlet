// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Opt-in float16 attention and feed-forward compute (specs/image-fp16-compute-row2631.md). Only the
// linear layers inside attention and feed-forward blocks switch precision; convolutions, norms,
// embeddings, the scheduler and the VAE keep the model's own precision. A run that turns it on can
// also generate the same seed at the default precision and report the speed and pixel difference.

import Foundation
import MLX
import MLXNN

/// `compute_precision` of an image request.
enum ImageComputePrecision: String, Sendable, Equatable {
  case `default` = "default"
  case float16AttentionFeedForward = "float16_attention_ffn"

  var computeDType: DType? { self == .default ? nil : .float16 }
}

/// The float16 copy of one linear layer's parameters, built on first use and dropped when the mode
/// goes back to the default.
final class ComputeLinearCache {
  var weight: MLXArray?
  var bias: MLXArray?
}

/// A `Linear` of an attention or feed-forward block. With `computeDType` set it multiplies in that
/// precision (casting the input, using a cached cast copy of the parameters) and returns the input's
/// own dtype, so the residual stream and every other layer keep their precision.
class ComputeLinear: Linear {
  var computeDType: DType?
  private let cache = ComputeLinearCache()

  /// True when the float16 mode changes this layer's arithmetic (its weights are not float16 already).
  var computeChangesNumerics: Bool { computeDType.map { $0 != weight.dtype } ?? false }

  func setCompute(_ dtype: DType?) {
    computeDType = dtype
    if dtype == nil || dtype == weight.dtype { cache.weight = nil; cache.bias = nil }
  }

  override func callAsFunction(_ x: MLXArray) -> MLXArray {
    guard let dtype = computeDType, dtype != weight.dtype || x.dtype != dtype else { return super.callAsFunction(x) }
    if cache.weight == nil { cache.weight = weight.asType(dtype); cache.bias = bias?.asType(dtype) }
    let input = x.asType(dtype)
    let result: MLXArray
    if let bias = cache.bias { result = addMM(bias, input, cache.weight!.T) } else { result = matmul(input, cache.weight!.T) }
    return result.asType(x.dtype)
  }
}

extension ImageComputePrecision {
  struct Applied: Equatable, Sendable {
    /// Attention and feed-forward layers that switched.
    var layers: Int
    /// Layers whose arithmetic really changed (not float16 already).
    var changed: Int
    /// Parameter dtype of the denoiser's attention and feed-forward layers.
    var baseDType: String
  }

  /// Switches every attention and feed-forward linear layer of `module`.
  @discardableResult
  static func apply(_ mode: ImageComputePrecision, to module: Module) -> Applied {
    var layers = 0, changed = 0
    var base = "float32"
    for (_, child) in module.namedModules() {
      guard let linear = child as? ComputeLinear else { continue }
      if layers == 0 { base = "\(linear.weight.dtype)" }
      linear.setCompute(mode.computeDType)
      layers += 1
      if linear.computeChangesNumerics { changed += 1 }
    }
    return Applied(layers: layers, changed: changed, baseDType: base)
  }

  /// Pixel difference of two RGB byte images of the same size.
  struct PixelDifference: Equatable, Sendable {
    var psnr: Double?  // nil when identical
    var maxAbs: Int
    var meanAbs: Double
    var identical: Bool { maxAbs == 0 }

    init(reference: [UInt8], candidate: [UInt8]) {
      precondition(reference.count == candidate.count && !reference.isEmpty, "images differ in size")
      var squared: Double = 0, absolute: Double = 0, peak = 0
      for index in reference.indices {
        let delta = abs(Int(reference[index]) - Int(candidate[index]))
        squared += Double(delta * delta)
        absolute += Double(delta)
        peak = max(peak, delta)
      }
      let count = Double(reference.count)
      maxAbs = peak
      meanAbs = absolute / count
      psnr = squared == 0 ? nil : 10 * log10(255 * 255 / (squared / count))
    }
  }
}

/// Run metadata for `compute_precision` (`compute_precision` object of the image response).
struct ImageComputePrecisionReport: Sendable, Equatable {
  var mode: ImageComputePrecision
  var applied: ImageComputePrecision.Applied
  /// Seconds of the image generated with the option on (first image).
  var seconds: Double
  /// The default-precision run of the same seed, when `compare_precision` was set.
  var reference: (seconds: Double, difference: ImageComputePrecision.PixelDifference)?

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.mode == rhs.mode && lhs.applied == rhs.applied && lhs.seconds == rhs.seconds
      && lhs.reference?.seconds == rhs.reference?.seconds && lhs.reference?.difference == rhs.reference?.difference
  }

  var json: [String: Any] {
    var value: [String: Any] = [
      "mode": mode.rawValue, "base_dtype": applied.baseDType, "compute_dtype": "float16",
      "layers": applied.layers, "layers_changed": applied.changed, "changes_numerics": applied.changed > 0,
      "seconds": seconds,
    ]
    if let reference {
      value["reference"] = [
        "seconds": reference.seconds, "speedup": reference.seconds / max(seconds, 1e-9),
        "psnr_db": reference.difference.psnr.map { $0 as Any } ?? NSNull(), "max_abs": reference.difference.maxAbs,
        "mean_abs": reference.difference.meanAbs, "identical": reference.difference.identical,
      ] as [String: Any]
    }
    return value
  }
}
