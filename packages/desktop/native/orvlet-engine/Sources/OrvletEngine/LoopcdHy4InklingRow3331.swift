// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of rows 3331/3333/3334 (LoopCD pass-contrastive
// decoding, Hy4 BF16 Engram admission, and Inkling batch pricing) in
// `packages/shared/src/wave-a4/loopcd-hy4-and-inkling-schedulers.ts`.
// No networking or I/O.

import Foundation

private func fail3331(_ message: String) -> CoreFailure {
  CoreFailure(code: "invalid_loopcd_hy4_inkling", message: message)
}

private func integer3331(_ value: Int, _ minimum: Int, _ maximum: Int = Int.max) throws -> Int {
  guard value >= minimum, value <= maximum else { throw fail3331("Integer outside admitted bounds") }
  return value
}

private func integerHalf3331(_ value: Int, _ minimum: Int) throws -> Int {
  guard value % 2 == 0 else { throw fail3331("Integer outside admitted bounds") }
  return try integer3331(value / 2, minimum)
}

struct LoopCDSchedule3331: Equatable, Sendable {
  var earlyLoop: Int
  var finalLoop: Int
  var maxLoops: Int
  var enabled: Bool
  var strength: Double
  var maxStrength: Double
  var plausibility: Double
  var temperature: Double
}

func loopContrastiveLogits3331(_ early: [Double], _ final: [Double],
                               _ schedule: LoopCDSchedule3331) throws -> [Double] {
  _ = try integer3331(schedule.maxLoops, 2)
  _ = try integer3331(schedule.finalLoop, 2, schedule.maxLoops)
  _ = try integer3331(schedule.earlyLoop, 1, schedule.finalLoop - 1)
  let enabled = schedule.enabled
  let strength = schedule.strength
  let maxStrength = schedule.maxStrength
  let plausibility = schedule.plausibility
  let temperature = schedule.temperature
  guard [strength, maxStrength, plausibility, temperature].allSatisfy({ $0.isFinite }),
        strength >= 0, strength <= maxStrength, plausibility >= 0, plausibility <= 1,
        temperature > 0, !final.isEmpty, early.count == final.count else {
    throw fail3331("Invalid LoopCD request")
  }
  var maximum = -Double.infinity
  for value in final {
    guard value.isFinite else { throw fail3331("Non-finite final-pass logit") }
    maximum = max(maximum, value)
  }
  return try final.enumerated().map { index, value in
    guard index < early.count, early[index].isFinite else {
      throw fail3331("Invalid early-pass logit")
    }
    let prior = early[index]
    let contrasted = enabled ? (1 + strength) * value - strength * prior : value
    let scaled = contrasted / temperature
    guard scaled.isFinite else { throw fail3331("LoopCD logit overflow") }
    return enabled && plausibility > 0 && value - maximum < log(plausibility) ? -Double.infinity : scaled
  }
}

struct Hy4Shard3331: Equatable, Sendable {
  let id: String
  let bytes: Int
  let sha256: String
}

struct Hy4EngramEntry3331: Equatable, Sendable {
  let tokens: [Int]
  let shard: String
  let offset: Int
  let bytes: Int
}

struct Hy4Manifest3331: Equatable, Sendable {
  var quantization: String
  var engram: String
  var drafter: String
  var contextLimit: Int
  var draftWindow: Int
  var weights: [Hy4Shard3331]
  var engramShards: [Hy4Shard3331]
  var entries: [Hy4EngramEntry3331]
}

struct Hy4Block3331: Equatable, Sendable {
  let shard: String
  let offset: Int
  let bytes: Int
}

struct Hy4Plan3331: Equatable, Sendable {
  let blocks: [Hy4Block3331]
  let bytesUsed: Int
}

private func ngramKey3331(_ tokens: [Int]) throws -> String {
  for token in tokens { _ = try integer3331(token, 0) }
  return tokens.map(String.init).joined(separator: ",")
}

private func isSha256Hex3331(_ value: String) -> Bool {
  value.count == 64 && value.allSatisfy { $0.isHexDigit && !$0.isUppercase }
}

final class Hy4EngramIndex3331 {
  private let contextLimit: Int
  private let draftWindow: Int
  private let index: [String: Hy4Block3331]

  init(contextLimit: Int, draftWindow: Int, index: [String: Hy4Block3331]) {
    self.contextLimit = contextLimit
    self.draftWindow = draftWindow
    self.index = index
  }

  func plan(contextTokens: Int, draft: [[Int]], byteBudget: Int) throws -> Hy4Plan3331 {
    _ = try integer3331(contextTokens, 0, contextLimit)
    _ = try integer3331(draft.count, 0, min(draftWindow, contextLimit - contextTokens))
    _ = try integer3331(byteBudget, 0)
    var blocks: [Hy4Block3331] = []
    var seen = Set<String>()
    var bytesUsed = 0
    for tokens in draft {
      _ = try integer3331(tokens.count, 1, contextLimit)
      guard let block = index[try ngramKey3331(tokens)] else { continue }
      let key = "\(block.shard)\u{1}\(block.offset)\u{1}\(block.bytes)"
      if seen.contains(key) || block.bytes > byteBudget - bytesUsed { continue }
      seen.insert(key)
      blocks.append(block)
      bytesUsed += block.bytes
    }
    return Hy4Plan3331(blocks: blocks, bytesUsed: bytesUsed)
  }
}

func admitHy4Engram3331(_ manifest: Hy4Manifest3331,
                        measuredDigests: [String: String]) throws -> Hy4EngramIndex3331 {
  guard manifest.quantization == "oQ4e", manifest.engram == "BF16",
        manifest.drafter == "Lightning MTP", !manifest.weights.isEmpty,
        !manifest.engramShards.isEmpty else {
    throw fail3331("Invalid Hy4 artifact formats")
  }
  let contextLimit = try integer3331(manifest.contextLimit, 200_000, 256_000)
  let draftWindow = try integer3331(manifest.draftWindow, 1, contextLimit)
  var shardIds = Set<String>()
  for shard in manifest.weights + manifest.engramShards {
    _ = try integer3331(shard.bytes, 1)
    guard !shard.id.isEmpty, !shardIds.contains(shard.id), isSha256Hex3331(shard.sha256),
          measuredDigests[shard.id] == shard.sha256 else {
      throw fail3331("Unverified or duplicate Hy4 shard")
    }
    shardIds.insert(shard.id)
  }
  var shards: [String: Int] = [:]
  for shard in manifest.engramShards {
    shards[shard.id] = try integerHalf3331(shard.bytes, 1) * 2
  }
  var index: [String: Hy4Block3331] = [:]
  for entry in manifest.entries {
    _ = try integer3331(entry.tokens.count, 1, contextLimit)
    _ = try integerHalf3331(entry.offset, 0)
    _ = try integerHalf3331(entry.bytes, 1)
    guard let size = shards[entry.shard] else {
      throw fail3331("Invalid or duplicate BF16 Engram block")
    }
    let key = try ngramKey3331(entry.tokens)
    guard entry.bytes <= size - entry.offset, index[key] == nil else {
      throw fail3331("Invalid or duplicate BF16 Engram block")
    }
    index[key] = Hy4Block3331(shard: entry.shard, offset: entry.offset, bytes: entry.bytes)
  }
  return Hy4EngramIndex3331(contextLimit: contextLimit, draftWindow: draftWindow, index: index)
}

struct InklingVisit3331: Equatable, Sendable {
  let kind: String
  let bytesPerToken: Int
  let window: Int?
}

struct InklingSSD3331: Equatable, Sendable {
  let residentExperts: Int
  let bytesPerSecond: Double
  let readLatencyMs: Double
}

struct InklingBatch3331: Equatable, Sendable {
  var quantization: String
  var drafter: String
  var slots: [Int]
  var visits: [InklingVisit3331]
  var umaBytes: Int
  var wiredLimitBytes: Int
  var osHeadroomBytes: Int
  var trunkBytes: Int
  var scratchBytesPerSlot: Int
  var expertsTotal: Int
  var expertsActivePerSlot: Int
  var expertsBytesPerExpert: Int
  var ssd: InklingSSD3331?
}

struct InklingPlan3331: Equatable, Sendable {
  let slotBytes: [Int]
  let wiredBytes: Int
  let activeExperts: Int
  let residentExperts: Int
  let residentBytes: Int
  let offloadedExperts: Int
  let pagingBytes: Int
  let coldReads: Int
  let coldReadLatencyMs: Double
}

func planInklingBatch3331(_ input: InklingBatch3331) throws -> InklingPlan3331 {
  guard input.quantization == "oQ4e", input.drafter == "MTP" || input.drafter == "DSpark",
        input.visits.count == 48, !input.slots.isEmpty else {
    throw fail3331("Invalid Inkling batch geometry")
  }
  let kinds = Set(input.visits.map(\.kind))
  guard kinds.count == 3, ["swa", "global", "conv"].allSatisfy({ kinds.contains($0) }) else {
    throw fail3331("Inkling cache requires SWA, global and convolution visits")
  }
  let slotBytes = try input.slots.map { context in
    _ = try integer3331(context, 128_000, 256_000)
    var bytes = try integer3331(input.scratchBytesPerSlot, 0)
    for visit in input.visits {
      let tokens = visit.kind == "global" ? context : min(context, try integer3331(visit.window ?? 0, 1))
      bytes = try integer3331(bytes + tokens * integer3331(visit.bytesPerToken, 1), 1)
    }
    return bytes
  }
  let total = try integer3331(input.expertsTotal, 1)
  let activePerSlot = try integer3331(input.expertsActivePerSlot, 1, total)
  let activeExperts = min(total, activePerSlot * slotBytes.count)
  let bytesPerExpert = try integer3331(input.expertsBytesPerExpert, 1)
  let residentExperts: Int
  if let ssd = input.ssd {
    residentExperts = try integer3331(ssd.residentExperts, 0, total)
  } else {
    residentExperts = total
  }
  let offloadedExperts = total - residentExperts
  let coldReads = min(offloadedExperts, activeExperts)
  let residentBytes = try integer3331(residentExperts * bytesPerExpert, 0)
  let pagingBytes = try integer3331(coldReads * bytesPerExpert, 0)
  let wiredBytes = try integer3331(slotBytes.reduce(0, +) + integer3331(input.trunkBytes, 1)
                                   + residentBytes + pagingBytes, 1)
  let availableBytes = min(try integer3331(input.wiredLimitBytes, 1),
                          try integer3331(input.umaBytes, 1) - integer3331(input.osHeadroomBytes, 0))
  guard wiredBytes <= availableBytes else {
    throw fail3331("Inkling batch exceeds available wired memory")
  }
  var coldReadLatencyMs = 0.0
  if let ssd = input.ssd {
    guard ssd.bytesPerSecond.isFinite, ssd.bytesPerSecond > 0,
          ssd.readLatencyMs.isFinite, ssd.readLatencyMs >= 0 else {
      throw fail3331("Invalid SSD latency model")
    }
    coldReadLatencyMs = Double(coldReads) * ssd.readLatencyMs + Double(pagingBytes) / ssd.bytesPerSecond * 1000
    guard coldReadLatencyMs.isFinite else { throw fail3331("SSD latency overflow") }
  }
  return InklingPlan3331(slotBytes: slotBytes, wiredBytes: wiredBytes, activeExperts: activeExperts,
                         residentExperts: residentExperts, residentBytes: residentBytes,
                         offloadedExperts: offloadedExperts, pagingBytes: pagingBytes,
                         coldReads: coldReads, coldReadLatencyMs: coldReadLatencyMs)
}
