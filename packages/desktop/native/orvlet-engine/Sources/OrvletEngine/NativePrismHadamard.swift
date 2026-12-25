// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN

/// The version-1 Prism Hadamard transform contract (`hadamard.json`), decoded strictly
/// (specs/orvlet-engine-prism-hadamard-qwen35.md, "Transform contract"). This is the engine's own
/// equivalent of the configuration MLX Swift forks call `PrismHadamardConfiguration`; it maps no
/// names to modules by itself. Every value outside the reviewed contract is refused.
struct NativePrismHadamardManifest: Sendable, Equatable {
  static let version = 1
  static let transform = "normalized-sylvester-walsh-hadamard"
  static let axis = "input-last-dimension"
  static let signMode = "explicit"
  static let maximumBlock = 8192
  static let keys: Set<String> = [
    "prism.hadamard.version", "prism.hadamard.block_size", "prism.hadamard.transform",
    "prism.hadamard.axis", "prism.hadamard.sign_mode", "prism.hadamard.weight_names",
    "prism.hadamard.inverse_weight_names", "prism.hadamard.sign_widths",
    "prism.hadamard.sign_values", "prism.hadamard.gdn_v_grouped",
  ]

  /// Power-of-two block of the input axis that one Sylvester transform covers.
  let blockSize: Int
  /// Tensor names (saved namespace) whose packed weights expect the forward activation rotation.
  let weightNames: Set<String>
  /// Tensor names whose rows are stored rotated and are rotated back after lookup (embeddings).
  let inverseWeightNames: Set<String>
  /// Sign widths in file order, and one ±1 vector per width.
  let signWidths: [Int]
  let signs: [Int: [Float]]
  /// The GDN value heads in the folded weights are in grouped (key-head-major) order.
  let gdnValueGrouped: Bool

  init(data: Data) throws {
    guard data.count <= 64 << 20,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw Self.invalid("hadamard.json is not a JSON object.")
    }
    if let unknown = root.keys.filter({ !Self.keys.contains($0) }).sorted().first {
      throw Self.invalid("hadamard.json has the unreviewed key \(unknown).")
    }
    guard Self.integer(root["prism.hadamard.version"]) == Self.version else {
      throw Self.invalid("Only version \(Self.version) of the Prism Hadamard contract is supported.")
    }
    guard root["prism.hadamard.transform"] as? String == Self.transform,
      root["prism.hadamard.axis"] as? String == Self.axis,
      root["prism.hadamard.sign_mode"] as? String == Self.signMode else {
      throw Self.invalid("The Prism Hadamard transform must be the normalized Sylvester transform on the input axis with explicit signs.")
    }
    guard let block = Self.integer(root["prism.hadamard.block_size"]), block >= 2, block <= Self.maximumBlock,
      block & (block - 1) == 0 else {
      throw Self.invalid("The Prism Hadamard block size must be a power of two from 2 to \(Self.maximumBlock).")
    }
    guard Self.boolean(root["prism.hadamard.gdn_v_grouped"]) == true else {
      throw Self.invalid("Only packs whose Gated DeltaNet values are folded in grouped order are supported (gdn_v_grouped: true).")
    }
    let forward = try Self.names(root["prism.hadamard.weight_names"], key: "weight_names")
    let inverse = try Self.names(root["prism.hadamard.inverse_weight_names"], key: "inverse_weight_names")
    guard forward.isDisjoint(with: inverse) else {
      throw Self.invalid("hadamard.json lists a tensor for both the forward and the inverse transform.")
    }
    guard let widthValues = root["prism.hadamard.sign_widths"] as? [Any], !widthValues.isEmpty else {
      throw Self.invalid("hadamard.json needs at least one sign width.")
    }
    var widths: [Int] = []
    for value in widthValues {
      guard let width = Self.integer(value), width > 0, width <= 1 << 20, width % block == 0,
        !widths.contains(width) else {
        throw Self.invalid("Each sign width must be a unique positive multiple of the block size.")
      }
      widths.append(width)
    }
    guard let values = root["prism.hadamard.sign_values"] as? [Any],
      values.count == widths.reduce(0, +) else {
      throw Self.invalid("hadamard.json must list exactly one sign value per element of every sign width.")
    }
    var signs: [Int: [Float]] = [:]
    var offset = 0
    for width in widths {
      var vector = [Float]()
      vector.reserveCapacity(width)
      for value in values[offset..<(offset + width)] {
        guard let number = value as? NSNumber, !Self.isBoolean(number),
          number.doubleValue == 1 || number.doubleValue == -1 else {
          throw Self.invalid("Every Prism Hadamard sign must be -1 or +1.")
        }
        vector.append(Float(number.doubleValue))
      }
      signs[width] = vector
      offset += width
    }
    blockSize = block
    weightNames = forward
    inverseWeightNames = inverse
    signWidths = widths
    self.signs = signs
    gdnValueGrouped = true
  }

  private static func names(_ value: Any?, key: String) throws -> Set<String> {
    guard let list = value as? [Any] else { throw invalid("hadamard.json needs the list \(key).") }
    var result = Set<String>()
    for item in list {
      guard let name = item as? String, !name.isEmpty, result.insert(name).inserted else {
        throw invalid("hadamard.json \(key) must hold unique, non-empty tensor names.")
      }
    }
    return result
  }

  static func isBoolean(_ number: NSNumber) -> Bool { CFGetTypeID(number) == CFBooleanGetTypeID() }

  /// A JSON integer (not a boolean, not a fraction), or nil.
  static func integer(_ value: Any?) -> Int? {
    guard let number = value as? NSNumber, !isBoolean(number) else { return nil }
    let double = number.doubleValue
    guard double.isFinite, double.rounded() == double, abs(double) <= Double(1 << 40) else { return nil }
    return Int(double)
  }

  /// A JSON boolean (not a number), or nil.
  static func boolean(_ value: Any?) -> Bool? {
    guard let number = value as? NSNumber, isBoolean(number) else { return nil }
    return number.boolValue
  }

  static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_model", message: message) }
}

/// The signed block Hadamard rotation of the version-1 contract, in the bundled runtime's op order
/// and dtypes: the activation is widened to float32, rotated, then cast back to its own dtype.
enum NativePrismHadamardTransform {
  /// `1/sqrt(block)`, rounded from double precision as the reference passes it to MLX.
  static func scale(block: Int) -> Float { Float(1.0 / Double(block).squareRoot()) }

  /// `(x ⊙ s) H` over each block of the last axis: what a packed linear applies to its input.
  static func forward(_ x: MLXArray, signs: MLXArray, block: Int) -> MLXArray {
    let shape = x.shape
    let rotated = hadamardTransform((x.asType(.float32) * signs).reshaped(-1, block), scale: scale(block: block))
    return rotated.reshaped(shape).asType(x.dtype)
  }

  /// `(x H) ⊙ s`, the inverse of `forward`: what a packed embedding applies to its looked-up rows.
  static func inverse(_ x: MLXArray, signs: MLXArray, block: Int) -> MLXArray {
    let shape = x.shape
    let rotated = hadamardTransform(x.asType(.float32).reshaped(-1, block), scale: scale(block: block))
    return (rotated.reshaped(shape) * signs).asType(x.dtype)
  }
}

/// A Prism packed linear: affine 2-bit, group-128 weights stored as `W · diag(s) · H`. Its input is
/// rotated by the same transform before the stock quantized matmul, so the product is `W x`.
/// The `signs` parameter is the module's own `<path>.signs` tensor from the pack.
final class NativePrismHadamardLinear: QuantizedLinear {
  static let packedGroupSize = 128
  static let packedBits = 2

  let block: Int
  let signs: MLXArray

  /// Placeholders with the pack's shapes and dtypes; the loader replaces every array.
  init(inputDimensions: Int, outputDimensions: Int, block: Int) {
    precondition(inputDimensions % block == 0 && inputDimensions % Self.packedGroupSize == 0)
    self.block = block
    signs = MLXArray.zeros([inputDimensions], dtype: .float32)
    let groups = inputDimensions / Self.packedGroupSize
    super.init(
      weight: MLXArray.zeros([outputDimensions, inputDimensions * Self.packedBits / 32], dtype: .uint32),
      bias: nil,
      scales: MLXArray.zeros([outputDimensions, groups], dtype: .float16),
      biases: MLXArray.zeros([outputDimensions, groups], dtype: .float16),
      groupSize: Self.packedGroupSize, bits: Self.packedBits, mode: .affine)
    freeze()
  }

  override func callAsFunction(_ x: MLXArray) -> MLXArray {
    quantizedMM(
      NativePrismHadamardTransform.forward(x, signs: signs, block: block), weight,
      scales: scales, biases: biases, transpose: true, groupSize: groupSize, bits: bits, mode: mode)
  }
}

/// A Prism packed embedding: rows stored rotated (`e · diag(s) · H`) as affine 2-bit, group 128.
/// Lookup dequantizes the selected rows to float16 and rotates them back.
final class NativePrismHadamardEmbedding: Embedding, Quantized {
  let groupSize = NativePrismHadamardLinear.packedGroupSize
  let bits = NativePrismHadamardLinear.packedBits
  let mode = QuantizationMode.affine
  let block: Int
  let scales: MLXArray
  let biases: MLXArray
  let signs: MLXArray

  init(embeddingCount: Int, dimensions: Int, block: Int) {
    precondition(dimensions % block == 0 && dimensions % NativePrismHadamardLinear.packedGroupSize == 0)
    self.block = block
    let groups = dimensions / NativePrismHadamardLinear.packedGroupSize
    scales = MLXArray.zeros([embeddingCount, groups], dtype: .float16)
    biases = MLXArray.zeros([embeddingCount, groups], dtype: .float16)
    signs = MLXArray.zeros([dimensions], dtype: .float32)
    super.init(weight: MLXArray.zeros(
      [embeddingCount, dimensions * NativePrismHadamardLinear.packedBits / 32], dtype: .uint32))
    freeze()
  }

  override var shape: (Int, Int) { (weight.dim(0), weight.dim(1) * 32 / bits) }

  override func callAsFunction(_ x: MLXArray) -> MLXArray {
    let shape = x.shape
    let indices = x.flattened()
    let rows = dequantized(
      weight[indices], scales: scales[indices], biases: biases[indices],
      groupSize: groupSize, bits: bits, mode: mode
    ).reshaped(shape + [-1]).asType(.float16)
    return NativePrismHadamardTransform.inverse(rows, signs: signs, block: block)
  }

  /// A tied head: `x · Eᵀ = rotate(x) · E'ᵀ`.
  override func asLinear(_ x: MLXArray) -> MLXArray {
    quantizedMM(
      NativePrismHadamardTransform.forward(x, signs: signs, block: block), weight,
      scales: scales, biases: biases, transpose: true, groupSize: groupSize, bits: bits, mode: mode)
  }
}

enum NativePrismHadamard {
  static let adapterRefusal =
    "Adapters are not supported for Prism Hadamard packs: their projections store rotated weights that an adapter layer would multiply by an unrotated input."
  /// Whether `model` holds rotated Prism projections, whose stored weights must never be wrapped
  /// or re-quantized as if they were ordinary affine weights.
  static func containsRotatedProjections(_ model: Module) -> Bool {
    model.leafModules().flattenedValues().contains {
      $0 is NativePrismHadamardLinear || $0 is NativePrismHadamardEmbedding
    }
  }
}
