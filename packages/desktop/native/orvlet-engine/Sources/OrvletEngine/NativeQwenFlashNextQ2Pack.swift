// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The Qwen3.8-Flash-Next 4-bit-dense + Q2_0-expert pack (row 2271,
/// specs/orvlet-engine-flashnext-q2-pack-row-2271.md).
///
/// Q2_0 is GGML type 42: 64-weight blocks, one FP16 scale `d` and sixteen bytes of 2-bit codes in
/// MLX order, `w = (code - 1) * d`. That is 18 bytes per 64 weights, 2.25 bits per weight. A
/// Flash-Next pack keeps its dense trunk at 4-bit affine group 64 and its 512 routed experts at
/// Q2_0, so 66.4 GB of experts stream from SSD while the dense trunk stays resident on a 64 GB Mac.
///
/// This type decodes Q2_0 blocks, validates the pack's per-tensor formats and computes the SSD
/// budget and the decode rate the budget implies. It reads no shard; the import itself is the
/// real-weight step.
enum NativeQwenFlashNextQ2Pack {
  /// GGML's Q2_0 identifier, from the format note in docs/handoff/briefs/flashnext-2bit.md.
  static let ggmlType = 42
  static let weightsPerBlock = 64
  static let codesPerBlock = 16
  static let blockBytes = 18
  static let bitsPerWeight = Double(blockBytes * 8) / Double(weightsPerBlock)
  static let modelType = "qwen4_exp"

  enum TensorFormat: String, Sendable, Equatable {
    case q2_0
    case affine4 = "affine_4bit_g64"
    case bf16
    case fp32
  }

  /// One tensor in the pack's index.
  struct Entry: Sendable, Equatable {
    let name: String
    let format: TensorFormat
    let bytes: UInt64
    let layer: Int?

    init(_ name: String, _ format: TensorFormat, bytes: UInt64) {
      self.name = name
      self.format = format
      self.bytes = bytes
      let parts = name.split(separator: ".")
      if parts.count > 2, parts[0] == "model", parts[1] == "layers" {
        layer = Int(parts[2])
      } else {
        layer = nil
      }
    }
  }

  /// Decodes one Q2_0 block. `codes` are the 16 packed bytes; every byte holds four weights, the
  /// least significant pair first. A code's value is `(code - 1) * scale`.
  static func dequantizeBlock(codes: [UInt8], scale: Float) throws -> [Float] {
    guard codes.count == codesPerBlock else {
      throw refusal("a Q2_0 block carries \(codesPerBlock) code bytes; this has \(codes.count)")
    }
    var values: [Float] = []
    values.reserveCapacity(weightsPerBlock)
    for byte in codes {
      for shift in stride(from: 0, to: 8, by: 2) {
        let code = Float((byte >> UInt8(shift)) & 0x03)
        values.append((code - 1) * scale)
      }
    }
    guard values.count == weightsPerBlock else {
      throw refusal("a Q2_0 block decoded to \(values.count) weights, not \(weightsPerBlock)")
    }
    return values
  }

  /// Decodes `count` weights from raw block bytes: `d` (FP16, little-endian) then 16 code bytes.
  static func dequantize(_ data: Data, weights count: Int) throws -> [Float] {
    let blocks = (count + weightsPerBlock - 1) / weightsPerBlock
    guard data.count >= blocks * blockBytes else {
      throw refusal("\(count) weights need \(blocks * blockBytes) Q2_0 bytes; the buffer has \(data.count)")
    }
    let bytes = [UInt8](data)
    var values: [Float] = []
    values.reserveCapacity(blocks * weightsPerBlock)
    for block in 0 ..< blocks {
      let offset = block * blockBytes
      let bits = UInt16(bytes[offset]) | UInt16(bytes[offset + 1]) << 8
      let scale = Float(Float16(bitPattern: bits))
      values += try dequantizeBlock(codes: Array(bytes[(offset + 2) ..< (offset + blockBytes)]), scale: scale)
    }
    return Array(values.prefix(count))
  }

  /// The pack import: every tensor must be one of the three admitted formats, the dense trunk 4-bit
  /// affine group 64, the routed experts Q2_0 and the n-gram table present.
  struct Import: Sendable, Equatable {
    let denseBytes: UInt64
    let expertBytes: UInt64
    let ngramBytes: UInt64
    let layerExpertBytes: [UInt64]
    let experts: Int
    let expertsPerToken: Int

    var totalBytes: UInt64 { denseBytes + expertBytes + ngramBytes }
    var largestLayerExpertBytes: UInt64 { layerExpertBytes.max() ?? 0 }
    var bytesPerExpert: UInt64 {
      experts > 0 && !layerExpertBytes.isEmpty ? expertBytes / UInt64(experts * layerExpertBytes.count) : 0
    }
    var activeExpertBytesPerToken: UInt64 {
      bytesPerExpert * UInt64(expertsPerToken * layerExpertBytes.count)
    }
  }

  static func validate(
    configuration: [String: Any], entries: [Entry]
  ) throws -> Import {
    guard ((configuration["model_type"] as? String) ?? "").lowercased() == modelType else {
      throw refusal("model_type must be `\(modelType)`; this is not a Qwen3.8-Flash-Next pack")
    }
    guard ((configuration["num_hidden_layers"] as? NSNumber)?.intValue ?? 0) > 0 else {
      throw refusal("the configuration declares no layers")
    }
    guard let experts = (configuration["n_routed_experts"] as? NSNumber)?.intValue
      ?? (configuration["num_experts"] as? NSNumber)?.intValue, experts > 1
    else {
      throw refusal("the configuration declares no routed experts")
    }
    guard let perToken = (configuration["num_experts_per_tok"] as? NSNumber)?.intValue,
      perToken > 0, perToken <= experts
    else {
      throw refusal("num_experts_per_tok is missing or exceeds \(experts)")
    }
    guard !entries.isEmpty else { throw refusal("the pack index names no tensors") }

    var dense: UInt64 = 0, expert: UInt64 = 0, ngram: UInt64 = 0
    var layers: [Int: UInt64] = [:]
    var expertTensors = 0
    for entry in entries {
      guard entry.bytes > 0 else { throw refusal("tensor `\(entry.name)` has no bytes") }
      if entry.name.lowercased().contains("ngram") || entry.name.lowercased().contains("ple_table") {
        guard entry.format == .bf16 || entry.format == .fp32 else {
          throw refusal("the n-gram table `\(entry.name)` is \(entry.format.rawValue); it is mmapped at 16 or 32 bits")
        }
        ngram = try adding(ngram, entry.bytes, "n-gram bytes")
        continue
      }
      if isRoutedExpert(entry.name) {
        guard entry.format == .q2_0 else {
          throw refusal(
            "routed expert `\(entry.name)` is \(entry.format.rawValue); the Flash-Next 2-bit pack requires Q2_0 (ggml type \(ggmlType)) experts")
        }
        guard let layer = entry.layer else {
          throw refusal("expert tensor `\(entry.name)` names no layer")
        }
        expert = try adding(expert, entry.bytes, "expert bytes")
        layers[layer] = try adding(layers[layer] ?? 0, entry.bytes, "layer expert bytes")
        expertTensors += 1
        continue
      }
      if entry.format == .bf16 || entry.format == .fp32 {
        dense = try adding(dense, entry.bytes, "dense bytes")
        continue
      }
      guard entry.format == .affine4 else {
        throw refusal("dense tensor `\(entry.name)` is \(entry.format.rawValue); the dense trunk is 4-bit affine group 64")
      }
      dense = try adding(dense, entry.bytes, "dense bytes")
    }
    guard expertTensors > 0, expert > 0 else {
      throw refusal("the pack has no Q2_0 routed-expert tensors")
    }
    guard ngram > 0 else {
      throw refusal("the pack has no n-gram table; Flash-Next cannot answer without its PLE rows")
    }
    let imported = Import(
      denseBytes: dense, expertBytes: expert, ngramBytes: ngram,
      layerExpertBytes: layers.keys.sorted().map { layers[$0]! },
      experts: experts, expertsPerToken: perToken)
    return imported
  }

  static func isRoutedExpert(_ name: String) -> Bool {
    let lowered = name.lowercased()
    guard !lowered.contains("shared") else { return false }
    return lowered.contains("experts") || lowered.contains("_exps") || lowered.contains("switch_mlp")
  }

  /// The 64 GB-Mac budget: what stays resident and what streams.
  struct Budget: Sendable, Equatable {
    let physicalBytes: UInt64
    let reserveBytes: UInt64
    let kvBytes: UInt64
    /// Bytes the SSD delivers per second.
    let ssdBandwidthBytesPerSecond: Double

    var usableBytes: UInt64 {
      physicalBytes > reserveBytes ? physicalBytes - reserveBytes : 0
    }
  }

  struct Plan: Sendable, Equatable {
    let residentBytes: UInt64
    let expertSlots: Int
    let streamedBytesPerToken: UInt64
    let estimatedTokensPerSecond: Double
    let fits: Bool
    let reason: String
  }

  /// Fits the dense trunk, the cache and as many whole expert slots as the Mac allows, then prices
  /// the experts one token still has to read from SSD. `hitRate` is the measured fraction of routed
  /// expert reads that find a resident slot; 0 is the conservative no-cache case, and the plan is
  /// honest that the 30 tok/s gate depends on it.
  static func plan(imported: Import, budget: Budget, hitRate: Double = 0) throws -> Plan {
    guard budget.usableBytes > 0 else { throw refusal("the Mac leaves no usable memory after its reserve") }
    let resident = try adding(imported.denseBytes, budget.kvBytes, "resident bytes")
    guard resident < budget.usableBytes else {
      return Plan(
        residentBytes: resident, expertSlots: 0, streamedBytesPerToken: imported.activeExpertBytesPerToken,
        estimatedTokensPerSecond: 0, fits: false,
        reason: "the dense trunk and cache need \(bytes(resident)) but only \(bytes(budget.usableBytes)) is available")
    }
    let spare = budget.usableBytes - resident
    let perExpert = max(1, imported.bytesPerExpert)
    let slots = Int(min(spare / perExpert, UInt64(imported.experts * imported.layerExpertBytes.count)))
    let hit = min(1, max(0, hitRate))
    let streamed = UInt64((Double(imported.activeExpertBytesPerToken) * (1 - hit)).rounded())
    let rate: Double
    if budget.ssdBandwidthBytesPerSecond <= 0 {
      rate = 0
    } else if streamed == 0 {
      // Every read hits a resident slot: the limit is memory bandwidth, not SSD.
      rate = budget.ssdBandwidthBytesPerSecond / Double(max(1, imported.activeExpertBytesPerToken))
    } else {
      rate = budget.ssdBandwidthBytesPerSecond / Double(streamed)
    }
    return Plan(
      residentBytes: resident, expertSlots: slots, streamedBytesPerToken: streamed,
      estimatedTokensPerSecond: rate, fits: true,
      reason: rate >= requiredTokensPerSecond
        ? "the budget streams \(bytes(streamed)) per token and clears the 30 tok/s gate"
        : "the budget streams \(bytes(streamed)) per token, below the 30 tok/s gate")
  }

  static let requiredTokensPerSecond = 30.0

  static func meetsDecodeGate(_ plan: Plan) -> Bool {
    plan.fits && plan.estimatedTokensPerSecond >= requiredTokensPerSecond
  }

  private static func adding(_ left: UInt64, _ right: UInt64, _ what: String) throws -> UInt64 {
    let sum = left.addingReportingOverflow(right)
    guard !sum.overflow else { throw refusal("\(what) overflow") }
    return sum.partialValue
  }

  static func bytes(_ value: UInt64) -> String {
    let formatter = ByteCountFormatter()
    formatter.countStyle = .memory
    return formatter.string(fromByteCount: Int64(min(value, UInt64(Int64.max))))
  }

  private static func refusal(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}
