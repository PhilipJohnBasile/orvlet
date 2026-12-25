// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon
import MLXNN

struct SamplingDTypeBytes: Codable, Sendable, Equatable {
  var arrays = 0
  var bytes = 0
}
struct SamplingParameterInventory: Codable, Sendable {
  let byDType: [String: SamplingDTypeBytes]
  let totalBytes: Int
  let packedBytes: Int
  let packedSHA256: String
  let quantizedModules: Int

  static func capture(_ model: any LanguageModel) -> Self {
    var bins: [String: SamplingDTypeBytes] = [:]
    var packedBytes = 0
    var digest = SHA256()
    for (name, value) in model.parameters().flattened().sorted(by: { $0.0 < $1.0 }) {
      let dtype = String(describing: value.dtype)
      bins[dtype, default: .init()].arrays += 1
      bins[dtype, default: .init()].bytes += value.nbytes
      if !value.dtype.isFloatingPoint {
        packedBytes += value.nbytes
        digest.update(data: Data((name + "\0" + dtype + "\0" + String(describing: value.shape) + "\0").utf8))
        digest.update(data: value.asData(access: .copy).data)
      }
    }
    return .init(byDType: bins, totalBytes: bins.values.reduce(0) { $0 + $1.bytes },
      packedBytes: packedBytes, packedSHA256: digest.finalize().map { String(format: "%02x", $0) }.joined(),
      quantizedModules: model.leafModules().flattened().filter { $0.1 is any Quantized }.count)
  }
}
struct SamplingComputeProfile: Codable, Sendable {
  let name: String
  let before: SamplingParameterInventory
  let after: SamplingParameterInventory
  let castMilliseconds: Double
  let memoryBefore: Memory.Snapshot
  let memoryAfter: Memory.Snapshot
}
