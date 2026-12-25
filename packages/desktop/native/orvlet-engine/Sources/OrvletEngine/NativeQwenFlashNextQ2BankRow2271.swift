// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2271: the Q2_0 routed-expert bank and the hybrid pack's working set
// (specs/qwen-flash-next-q2-bank-row-2271.md).
//
// `NativeQwenFlashNextQ2Pack.swift` decodes GGML type 42 blocks and validates a 4-bit-dense +
// Q2_0-expert pack. This file adds the consumer and the admission: a row-major Q2_0 bank that
// decodes and multiplies without materialising the whole expert set, a hybrid-pack admission that
// requires the 4-bit dense trunk, and a working set priced by `ModelFit.swift` / `KVCacheGeometry`
// that refuses a load the Mac's shared memory budget cannot hold.

import Foundation

/// A row-major Q2_0 matrix bank. Every row is padded to whole 18-byte blocks; `matvec` decodes each
/// block through the pack's exact Q2_0 decoder and accumulates in ascending column order.
struct NativeQ2ZeroMatrix: Sendable {
  let rows: Int
  let columns: Int
  let rowBytes: Int
  private let rowsData: [Data]

  private static let weightsPerBlock = NativeQwenFlashNextQ2Pack.weightsPerBlock
  private static let blockBytes = NativeQwenFlashNextQ2Pack.blockBytes

  init(rows: Int, columns: Int, data: Data) throws {
    guard rows > 0, columns > 0 else {
      throw Self.refusal("a Q2_0 bank needs positive rows and columns")
    }
    let rowBytes = ((columns + Self.weightsPerBlock - 1) / Self.weightsPerBlock) * Self.blockBytes
    let (rowCount, rowsOverflow) = rows.multipliedReportingOverflow(by: rowBytes)
    guard !rowsOverflow else { throw Self.refusal("the Q2_0 bank size overflows") }
    guard data.count == rowCount else {
      throw Self.refusal(
        "a \(rows)×\(columns) Q2_0 bank is \(rowCount) bytes; this buffer has \(data.count)")
    }
    var rowsData: [Data] = []
    rowsData.reserveCapacity(rows)
    for row in 0..<rows {
      let start = row * rowBytes
      rowsData.append(data.subdata(in: start..<(start + rowBytes)))
    }
    self.rows = rows
    self.columns = columns
    self.rowBytes = rowBytes
    self.rowsData = rowsData
  }

  static func read(rows: Int, columns: Int, data: Data) throws -> Self {
    try Self(rows: rows, columns: columns, data: data)
  }

  /// The exact dense matrix the bank encodes, for a reference comparison.
  func dequantized() throws -> [Float] {
    var output: [Float] = []
    output.reserveCapacity(rows * columns)
    for row in rowsData {
      output += try NativeQwenFlashNextQ2Pack.dequantize(row, weights: columns)
    }
    return output
  }

  /// `bank × vector`, decoded per block and accumulated in ascending column order. The same order
  /// and the same decoder as `dequantized()` make the two agree bit for bit.
  func matvec(_ vector: [Float]) throws -> [Float] {
    guard vector.count == columns else {
      throw Self.refusal(
        "this Q2_0 bank is \(columns) wide; the vector has \(vector.count) elements")
    }
    var output: [Float] = []
    output.reserveCapacity(rows)
    for row in rowsData {
      let weights = try NativeQwenFlashNextQ2Pack.dequantize(row, weights: columns)
      var sum: Float = 0
      for column in 0..<columns {
        sum += weights[column] * vector[column]
      }
      output.append(sum)
    }
    return output
  }

  private static func refusal(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}

// MARK: - Hybrid pack admission

/// The admitted hybrid pack: the existing byte import plus what the admission had to see to accept
/// it as 4-bit dense + Q2_0 experts.
enum NativeQwenFlashNextHybridAdmission {
  struct Pack: Equatable, Sendable {
    let imported: NativeQwenFlashNextQ2Pack.Import
    let dense4BitTensors: Int
    let denseHighPrecisionTensors: Int
    let expertTensors: Int
    let ngramTensors: Int
  }

  /// Runs the pack validation, then requires at least one 4-bit affine group-64 dense tensor. A
  /// BF16-only dense trunk beside Q2_0 experts is a different artifact and is refused here.
  static func admit(
    configuration: [String: Any], entries: [NativeQwenFlashNextQ2Pack.Entry]
  ) throws -> Pack {
    let imported = try NativeQwenFlashNextQ2Pack.validate(
      configuration: configuration, entries: entries)
    var dense4Bit = 0, denseHigh = 0, experts = 0, ngram = 0
    for entry in entries {
      if isNgram(entry.name) {
        ngram += 1
      } else if NativeQwenFlashNextQ2Pack.isRoutedExpert(entry.name) {
        experts += 1
      } else if entry.format == .affine4 {
        dense4Bit += 1
      } else if entry.format == .bf16 || entry.format == .fp32 {
        denseHigh += 1
      } else {
        throw refusal(
          "dense tensor `\(entry.name)` is \(entry.format.rawValue); the hybrid pack takes 4-bit affine or BF16/FP32 norms")
      }
    }
    guard dense4Bit > 0 else {
      throw refusal("the hybrid pack has no 4-bit affine group-64 dense tensor")
    }
    return Pack(
      imported: imported, dense4BitTensors: dense4Bit,
      denseHighPrecisionTensors: denseHigh, expertTensors: experts, ngramTensors: ngram)
  }

  static func isNgram(_ name: String) -> Bool {
    let lowered = name.lowercased()
    return lowered.contains("ngram") || lowered.contains("ple_table")
  }

  private static func refusal(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}

// MARK: - Working set

/// The hybrid pack's resident working set, priced with the repository's shared memory model. The KV
/// cache is `KVCacheGeometry`'s own price at the chosen context and profile; the usable memory is
/// `NativeMemoryBudget.usableBytes`; the n-gram table stays memory-mapped and is reported apart from
/// the resident bytes. A load whose dense trunk, cache and working memory alone exceed the budget is
/// `fits == false`, and `admit` refuses it.
struct NativeQwenFlashNextWorkingSet: Equatable, Sendable {
  let usableBytes: UInt64
  let denseBytes: UInt64
  let kvBytes: UInt64
  let ngramBytes: UInt64
  let residentExpertBytes: UInt64
  let expertSlots: Int
  let requiredBytes: UInt64
  let streamedBytesPerToken: UInt64
  let estimatedTokensPerSecond: Double
  let ssdExpertBytes: UInt64
  let fits: Bool
  let reason: String

  enum WorkingSetError: Error, LocalizedError, Equatable {
    case overBudget(required: UInt64, usable: UInt64)

    var errorDescription: String? {
      switch self {
      case .overBudget(let required, let usable):
        return "The hybrid pack needs \(NativeMemoryShortfall.format(required)) resident but only \(NativeMemoryShortfall.format(usable)) is usable."
      }
    }
  }

  static func plan(
    pack: NativeQwenFlashNextHybridAdmission.Pack, geometry: KVCacheGeometry,
    contextTokens: Int, budget: NativeMemoryBudget,
    profile: NativeLoadProfile = NativeLoadProfile(),
    ssdBandwidthBytesPerSecond: Double = 14_000_000_000, hitRate: Double = 0
  ) throws -> Self {
    let imported = pack.imported
    let usable = budget.usableBytes
    let context = max(1, min(contextTokens, geometry.trainedContextTokens))
    let kv = try geometry.cost(profile: profile).bytes(tokens: context)
    let working = NativeTurnAdmissionPlan.workingBytes
    let base = try sum([imported.denseBytes, kv, working], "the dense trunk, cache and working memory")
    let hit = min(1, max(0, hitRate))
    let active = imported.activeExpertBytesPerToken
    let streamed = UInt64((Double(active) * (1 - hit)).rounded())
    let rate: Double
    if ssdBandwidthBytesPerSecond <= 0 {
      rate = 0
    } else if streamed == 0 {
      rate = ssdBandwidthBytesPerSecond / Double(max(1, active))
    } else {
      rate = ssdBandwidthBytesPerSecond / Double(streamed)
    }

    guard base < usable else {
      return Self(
        usableBytes: usable, denseBytes: imported.denseBytes, kvBytes: kv,
        ngramBytes: imported.ngramBytes, residentExpertBytes: 0, expertSlots: 0,
        requiredBytes: base, streamedBytesPerToken: streamed,
        estimatedTokensPerSecond: 0, ssdExpertBytes: imported.expertBytes, fits: false,
        reason:
          "the dense trunk, cache and working memory need \(NativeMemoryShortfall.format(base)) but only \(NativeMemoryShortfall.format(usable)) is usable")
    }

    let spare = usable - base
    let perExpert = max(1, imported.bytesPerExpert)
    let totalExperts = UInt64(imported.experts) * UInt64(max(1, imported.layerExpertBytes.count))
    let slots = Int(min(spare / perExpert, totalExperts))
    let resident = UInt64(slots) * perExpert
    let required = try sum([base, resident], "the resident working set")
    return Self(
      usableBytes: usable, denseBytes: imported.denseBytes, kvBytes: kv,
      ngramBytes: imported.ngramBytes, residentExpertBytes: resident, expertSlots: slots,
      requiredBytes: required, streamedBytesPerToken: streamed,
      estimatedTokensPerSecond: rate, ssdExpertBytes: imported.expertBytes, fits: true,
      reason:
        "\(slots) Q2_0 expert slots stay resident; one token streams \(NativeMemoryShortfall.format(streamed)) from SSD")
  }

  /// The same arithmetic, refusing instead of returning `fits == false`.
  static func admit(
    pack: NativeQwenFlashNextHybridAdmission.Pack, geometry: KVCacheGeometry,
    contextTokens: Int, budget: NativeMemoryBudget,
    profile: NativeLoadProfile = NativeLoadProfile(),
    ssdBandwidthBytesPerSecond: Double = 14_000_000_000, hitRate: Double = 0
  ) throws -> Self {
    let planned = try plan(
      pack: pack, geometry: geometry, contextTokens: contextTokens, budget: budget,
      profile: profile, ssdBandwidthBytesPerSecond: ssdBandwidthBytesPerSecond, hitRate: hitRate)
    guard planned.fits else {
      throw WorkingSetError.overBudget(required: planned.requiredBytes, usable: planned.usableBytes)
    }
    return planned
  }

  /// Whether the plan clears the row's 30 tok/s gate. Conditional on SSD bandwidth and routing
  /// locality, as the plan states.
  var meetsDecodeGate: Bool {
    fits && estimatedTokensPerSecond >= NativeQwenFlashNextQ2Pack.requiredTokensPerSecond
  }

  private static func sum(_ values: [UInt64], _ what: String) throws -> UInt64 {
    var total: UInt64 = 0
    for value in values {
      let next = total.addingReportingOverflow(value)
      guard !next.overflow else {
        throw CoreFailure(code: "invalid_input", message: "The hybrid pack's \(what) overflows.")
      }
      total = next.partialValue
    }
    return total
  }
}
