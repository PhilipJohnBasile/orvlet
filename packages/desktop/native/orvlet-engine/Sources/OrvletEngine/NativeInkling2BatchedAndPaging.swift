// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/// A page slot holds one packed expert page. The final partial page also occupies a complete slot.
struct Inkling2ExpertPaging {
  let expertBytes: UInt64
  let pageBytes: UInt64
  let hotPages: UInt64
  let stagingPages: UInt64

  func warmBytes() throws -> UInt64 {
    guard expertBytes > 0, pageBytes > 0, pageBytes.nonzeroBitCount == 1,
      hotPages > 0, stagingPages > 0, hotPages <= 1 + (expertBytes - 1) / pageBytes else {
      throw CoreFailure(code: "invalid_input", message: "Invalid Inkling SSD expert page reservation.")
    }
    let hot = try LocalMLXModel.checkedProduct([pageBytes, hotPages])
    let staging = try LocalMLXModel.checkedProduct([pageBytes, stagingPages])
    return try NativeWarmMemoryReservation.admit([hot, staging], limit: .max)
  }
}

struct NativeInkling2BatchedLayout {
  struct Sequence: Hashable {
    let id: Int
    let context: Int
  }

  let schedule: LoopedExecutionSchedule
  let sequences: [Sequence]
  let warmBytes: UInt64

  init(schedule: LoopedExecutionSchedule, sequences: [Sequence], cache: KVCacheCost,
    nonExpertBytes: UInt64, expertBytes: UInt64, paging: Inkling2ExpertPaging?, limit: UInt64) throws {
    guard NativeInklingArchitectureRegistration.supportedModelTypes.contains(schedule.modelFamily),
      schedule.visits.count == 48, schedule.owners.count == 96,
      schedule.boundedWindowOwners.count == 40, schedule.appendOnlyOwners.count == 8,
      !sequences.isEmpty, Set(sequences.map(\.id)).count == sequences.count,
      cache.bytesPerToken > 0, cache.windowBytesPerToken > 0, cache.windowTokens > 0,
      cache.fixedBytes > 0, expertBytes > 0 else {
      throw CoreFailure(code: "invalid_input", message: "Invalid Inkling Mini batch geometry.")
    }
    for visit in schedule.visits {
      let first = 2 * visit.visitIndex
      let kv = schedule.owners[first]
      let conv = schedule.owners[first + 1]
      guard visit.writeOwnerIndices == [first, first + 1],
        kv.physicalLayer == visit.physicalLayer, conv.physicalLayer == visit.physicalLayer,
        kv.passIndex == visit.passIndex, conv.passIndex == visit.passIndex,
        kv.kind.isAppendOnly || kv.kind.isBoundedWindow,
        case .recurrentState(let streams, let kernel) = conv.kind, streams == 4, kernel == 4 else {
        throw CoreFailure(code: "invalid_input", message: "Inkling visit requires independent KV and four convolution streams.")
      }
      if case .boundedWindow(let window, let slack) = kv.kind {
        guard window > 0, slack >= 0, window <= cache.windowTokens,
          slack <= cache.windowTokens - window else {
          throw CoreFailure(code: "invalid_input", message: "Inkling rotating KV exceeds its priced window.")
        }
      }
    }
    if let paging, paging.expertBytes != expertBytes {
      throw CoreFailure(code: "invalid_input", message: "Paged expert byte count differs from the model.")
    }
    var charges = [nonExpertBytes, try paging?.warmBytes() ?? expertBytes]
    for sequence in sequences {
      guard sequence.id >= 0, (128_000...262_144).contains(sequence.context) else {
        throw CoreFailure(code: "invalid_input", message: "Inkling sequence ID or long-context capacity is invalid.")
      }
      charges.append(try cache.bytes(tokens: sequence.context))
    }
    self.schedule = schedule
    self.sequences = sequences
    self.warmBytes = try NativeWarmMemoryReservation.admit(charges, limit: limit)
  }
}
