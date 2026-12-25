// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The loader-facing adapter for a Nemotron 3.5 Bolt 74B-A9B pack (row 2146,
/// specs/orvlet-engine-nemotron-bolt-row-2146.md).
///
/// A future real loader calls `loadPlan` before mapping any weight: it runs the admission
/// (`NativeNemotronBoltAdmission`) and then checks every IQ2_XXS routed-expert tensor and every
/// NVFP4 Mamba projection against its block layout, so a tensor whose stored bytes disagree with its
/// declared shape at the quantized width is refused by name. It reads no weight byte and needs no
/// GPU, so the rule is checked with synthetic inventories.
enum NativeNemotronBoltLoaderAdapter {
  /// One tensor from the checkpoint's index with its declared shape, so the layout can cross-check
  /// the stored byte count against the weight count the shape implies.
  struct TensorDescriptor: Sendable, Equatable {
    let name: String
    let quantization: NativeNemotronBoltAdmission.Quantization
    let shape: [Int]
    let bytes: UInt64

    init(_ name: String, _ quantization: NativeNemotronBoltAdmission.Quantization, shape: [Int], bytes: UInt64) {
      self.name = name
      self.quantization = quantization
      self.shape = shape
      self.bytes = bytes
    }

    /// The weight count the shape declares, or nil when the shape is empty, has a non-positive
    /// dimension, or overflows. A shape comes from the checkpoint's own header, so it is untrusted
    /// and never traps.
    var weights: UInt64? {
      guard !shape.isEmpty, shape.allSatisfy({ $0 > 0 }) else { return nil }
      var total = UInt64(1)
      for dimension in shape {
        let product = total.multipliedReportingOverflow(by: UInt64(dimension))
        guard !product.overflow else { return nil }
        total = product.partialValue
      }
      return total
    }
  }

  /// The admitted plan plus the block-level accounting of the two quantized formats.
  struct LoadPlan: Sendable, Equatable {
    let admission: NativeNemotronBoltAdmission.Plan
    /// Routed-expert weights and their IQ2_XXS super-blocks.
    let expertWeights: UInt64
    let expertBlocks: UInt64
    /// NVFP4 Mamba projection weights and their groups. A Q8_0 repack contributes nothing here
    /// (its layout is not the NVFP4 block format).
    let mambaWeights: UInt64
    let mambaGroups: UInt64
  }

  /// Runs the admission and the block-layout checks. `contextTokens` overrides the config's own
  /// maximum, as in `NativeNemotronBoltAdmission.admit`.
  static func loadPlan(
    configuration: NativeNemotronBoltAdmission.Configuration,
    tensors: [TensorDescriptor],
    budget: NativeNemotronBoltAdmission.MemoryBudget,
    bandwidthBytesPerSecond: Double,
    contextTokens: Int? = nil
  ) throws -> LoadPlan {
    let admission = try NativeNemotronBoltAdmission.admit(
      configuration: configuration,
      tensors: tensors.map { .init($0.name, $0.quantization, bytes: $0.bytes) },
      budget: budget, bandwidthBytesPerSecond: bandwidthBytesPerSecond, contextTokens: contextTokens)

    var expertWeights: UInt64 = 0, expertBlocks: UInt64 = 0
    var mambaWeights: UInt64 = 0, mambaGroups: UInt64 = 0
    for tensor in tensors {
      switch NativeNemotronBoltAdmission.role(of: tensor.name) {
      case .routedExpert:
        guard let weights = tensor.weights else {
          throw refusal("IQ2_XXS expert `\(tensor.name)` has an unpriceable shape \(tensor.shape)")
        }
        try NativeNemotronBoltLayout.IQ2XXS.validate(
          stored: tensor.bytes, weights: weights, tensor: tensor.name)
        expertWeights = try adding(expertWeights, weights, "expert weights")
        expertBlocks = try adding(expertBlocks, NativeNemotronBoltLayout.IQ2XXS.blocks(weights), "expert blocks")
      case .mamba:
        // A Q8_0 repack is admitted by the format check but priced at Q8_0's own layout, not NVFP4's.
        guard tensor.quantization == .nvfp4 else { continue }
        guard let weights = tensor.weights else {
          throw refusal("NVFP4 Mamba tensor `\(tensor.name)` has an unpriceable shape \(tensor.shape)")
        }
        try NativeNemotronBoltLayout.NVFP4.validate(
          stored: tensor.bytes, weights: weights, tensor: tensor.name)
        mambaWeights = try adding(mambaWeights, weights, "Mamba weights")
        mambaGroups = try adding(mambaGroups, NativeNemotronBoltLayout.NVFP4.groups(weights), "Mamba groups")
      default:
        break
      }
    }
    return LoadPlan(
      admission: admission, expertWeights: expertWeights, expertBlocks: expertBlocks,
      mambaWeights: mambaWeights, mambaGroups: mambaGroups)
  }

  /// Reads a folder's `config.json` and parses it as a Bolt configuration. The tensor inventory
  /// comes from the caller (a real loader has it from the GGUF header), so this returns only the
  /// configuration half.
  static func configuration(in directory: URL) throws -> NativeNemotronBoltAdmission.Configuration {
    let url = directory.appendingPathComponent("config.json")
    guard let data = try? Data(contentsOf: url),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else {
      throw CoreFailure(code: "model_not_found", message: "\(directory.path) has no readable config.json.")
    }
    return try NativeNemotronBoltAdmission.Configuration.parse(object)
  }

  private static func adding(_ left: UInt64, _ right: UInt64, _ what: String) throws -> UInt64 {
    let sum = left.addingReportingOverflow(right)
    guard !sum.overflow else { throw CoreFailure(code: "invalid_model", message: "\(what) overflow") }
    return sum.partialValue
  }

  private static func refusal(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}
