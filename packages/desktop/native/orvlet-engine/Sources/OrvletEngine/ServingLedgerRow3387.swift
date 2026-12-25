// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the row 3387 ServingMemoryLedger and the row
// 3383 reasoning-floor translation / sampling clamp in
// `packages/shared/src/wave-a/concurrency-ledger-and-floor-translation.ts`.
// No networking or I/O.

import Foundation

private func fail3387(_ code: String, _ message: String) -> CoreFailure {
  CoreFailure(code: code, message: message)
}

private func integer3387(_ value: Int, _ minimum: Int = 0) throws -> Int {
  guard value >= minimum else {
    throw fail3387("invalid_integer", "Invalid integer quantity.")
  }
  return value
}

private func identifier3387(_ value: String) throws -> String {
  guard !value.isEmpty, value == value.trimmingCharacters(in: .whitespacesAndNewlines) else {
    throw fail3387("invalid_identifier", "Invalid resource identity.")
  }
  return value
}

enum MediaKind3387: String, Equatable, Sendable {
  case image, video
}

final class TurnRequest3387: Equatable, Sendable {
  let id: String
  let engine: String
  let model: String
  let weights: Int
  let working: Int
  let media: MediaKind3387?

  init(id: String, engine: String, model: String, weights: Int, working: Int, media: MediaKind3387? = nil) {
    self.id = id
    self.engine = engine
    self.model = model
    self.weights = weights
    self.working = working
    self.media = media
  }

  static func == (lhs: TurnRequest3387, rhs: TurnRequest3387) -> Bool { lhs === rhs }
}

final class TurnLease3387: Equatable, Sendable {
  let request: TurnRequest3387
  let generation: Int

  init(request: TurnRequest3387, generation: Int) {
    self.request = request
    self.generation = generation
  }

  var id: String { request.id }
  var engine: String { request.engine }
  var model: String { request.model }
  var media: MediaKind3387? { request.media }

  static func == (lhs: TurnLease3387, rhs: TurnLease3387) -> Bool { lhs === rhs }
}

struct EvictedEngine3387: Equatable, Sendable {
  let engine: String
  let generation: Int
}

struct ShrunkEngine3387: Equatable, Sendable {
  let engine: String
  let generation: Int
  let bytes: Int
}

struct AdmitResult3387: Equatable, Sendable {
  let lease: TurnLease3387
  let evicted: [EvictedEngine3387]
  let shrunk: [ShrunkEngine3387]
}

private final class Residency3387 {
  let generation: Int
  let model: String
  let weights: Int
  var offload: Int
  var active: Int
  var ready: Set<MediaKind3387>

  init(generation: Int, model: String, weights: Int) {
    self.generation = generation
    self.model = model
    self.weights = weights
    self.offload = 0
    self.active = 0
    self.ready = []
  }
}

final class ServingMemoryLedger3387 {
  private let capacity: Int
  private let maxBypass: Int
  private var engines: [String: Residency3387] = [:]
  private var engineOrder: [String] = []
  private var running: [String: TurnLease3387] = [:]
  private var queue: [(request: TurnRequest3387, bypassed: Int)] = []
  private var nextGeneration = 1

  init(capacityBytes: Int, maxBypass: Int = 3) throws {
    self.capacity = try integer3387(capacityBytes, 1)
    self.maxBypass = try integer3387(maxBypass)
  }

  var usedBytes: Int {
    var bytes = 0
    for resident in engines.values { bytes += resident.weights + resident.offload }
    for turn in running.values { bytes += turn.request.working }
    return bytes
  }

  @discardableResult
  func enqueue(_ request: TurnRequest3387) throws -> TurnRequest3387 {
    _ = try identifier3387(request.id)
    _ = try identifier3387(request.engine)
    _ = try identifier3387(request.model)
    _ = try integer3387(request.weights, 1)
    _ = try integer3387(request.working)
    guard request.weights <= capacity - request.working else {
      throw fail3387("turn_exceeds_capacity", "Turn exceeds the available capacity.")
    }
    guard running[request.id] == nil, !queue.contains(where: { $0.request.id == request.id }) else {
      throw fail3387("duplicate_turn", "Duplicate turn.")
    }
    let resident = engines[request.engine]
    if (resident?.model == request.model && resident?.weights != request.weights) ||
      queue.contains(where: { $0.request.engine == request.engine && $0.request.model == request.model && $0.request.weights != request.weights }) {
      throw fail3387("inconsistent_weight_estimate", "Inconsistent resident weight estimate.")
    }
    queue.append((request, 0))
    return request
  }

  private func plan(_ request: TurnRequest3387) -> (evict: Set<String>, shrink: [String: Int])? {
    let current = engines[request.engine]
    let conflict = current != nil && current!.model != request.model
    if current?.active ?? 0 > 0 && conflict { return nil }
    var evict = Set<String>()
    var free = capacity - usedBytes
    if let current, conflict {
      evict.insert(request.engine)
      free += current.weights + current.offload
    }
    let required = request.working + (current != nil && !conflict ? 0 : request.weights)
    var shrink: [String: Int] = [:]
    for id in engineOrder {
      if required <= free { break }
      guard let resident = engines[id], resident.active == 0, resident.offload > 0, !evict.contains(id) else { continue }
      let bytes = min(required - free, resident.offload)
      shrink[id] = bytes
      free += bytes
    }
    for id in engineOrder {
      if required <= free { break }
      guard let resident = engines[id], id != request.engine, resident.active == 0 else { continue }
      evict.insert(id)
      free += resident.weights + resident.offload - (shrink[id] ?? 0)
      shrink.removeValue(forKey: id)
    }
    return free >= required ? (evict, shrink) : nil
  }

  func admitNext() -> AdmitResult3387? {
    for index in queue.indices {
      let request = queue[index].request
      guard let plan = plan(request) else {
        if queue[index].bypassed >= maxBypass { break }
        continue
      }
      for i in 0..<index { queue[i].bypassed += 1 }
      queue.remove(at: index)
      let evicted = plan.evict.compactMap { engine in
        engines[engine].map { EvictedEngine3387(engine: engine, generation: $0.generation) }
      }
      for engine in plan.evict {
        engines.removeValue(forKey: engine)
        engineOrder.removeAll { $0 == engine }
      }
      var shrunk: [ShrunkEngine3387] = []
      for (engine, bytes) in plan.shrink {
        guard let resident = engines[engine] else { continue }
        resident.offload -= bytes
        shrunk.append(ShrunkEngine3387(engine: engine, generation: resident.generation, bytes: bytes))
      }
      let resident: Residency3387
      if let existing = engines[request.engine] {
        resident = existing
      } else {
        resident = Residency3387(generation: nextGeneration, model: request.model, weights: request.weights)
        nextGeneration += 1
        engines[request.engine] = resident
        engineOrder.append(request.engine)
      }
      resident.active += 1
      let lease = TurnLease3387(request: request, generation: resident.generation)
      running[lease.id] = lease
      return AdmitResult3387(lease: lease, evicted: evicted, shrunk: shrunk)
    }
    return nil
  }

  func cancelQueued(_ ticket: TurnRequest3387) -> Bool {
    guard let index = queue.firstIndex(where: { $0.request === ticket }) else { return false }
    queue.remove(at: index)
    return true
  }

  func resizeOffload(engine: String, generation: Int, bytes: Int) throws {
    _ = try integer3387(bytes)
    guard let resident = engines[engine], resident.generation == generation,
          bytes - resident.offload <= capacity - usedBytes else {
      throw fail3387("invalid_offload_reservation", "Invalid engine offload reservation.")
    }
    resident.offload = bytes
  }

  func markMediaReady(_ lease: TurnLease3387) throws {
    guard let media = lease.media, running[lease.id] === lease, let resident = engines[lease.engine] else {
      throw fail3387("stale_media_reload", "Stale media reload.")
    }
    resident.ready.insert(media)
  }

  func canDispatch(_ lease: TurnLease3387) -> Bool {
    guard running[lease.id] === lease, let resident = engines[lease.engine] else { return false }
    return lease.media.map { resident.ready.contains($0) } ?? true
  }

  func finish(_ lease: TurnLease3387) -> Bool {
    guard running[lease.id] === lease else { return false }
    running.removeValue(forKey: lease.id)
    guard let resident = engines[lease.engine] else { return false }
    resident.active -= 1
    if resident.active == 0 {
      // Least recently idled resident is evicted first on the next plan pass.
      engineOrder.removeAll { $0 == lease.engine }
      engineOrder.append(lease.engine)
    }
    return true
  }

  func releaseIdle(engine: String, generation: Int) -> Bool {
    guard let resident = engines[engine], resident.generation == generation, resident.active == 0 else { return false }
    engines.removeValue(forKey: engine)
    engineOrder.removeAll { $0 == engine }
    return true
  }
}

struct ClampedSampling3387: Equatable, Sendable {
  let topK: Int?
  let topP: Double?
  let temperature: Double?
}

func clampSampling3387(topK: Int? = nil, topP: Double? = nil, temperature: Double? = nil, vocabSize: Int) throws -> ClampedSampling3387 {
  _ = try integer3387(vocabSize, 1)
  func clamp(_ value: Double, _ upper: Double) throws -> Double {
    guard value.isFinite else { throw fail3387("invalid_sampling", "Sampling parameters must be finite.") }
    return min(upper, max(0, value))
  }
  return ClampedSampling3387(
    topK: try topK.map { Int(try clamp(Double($0), Double(vocabSize))) },
    topP: try topP.map { try clamp($0, 1) },
    temperature: try temperature.map { try clamp($0, 2) })
}

struct CheckpointEstimate3387: Equatable, Sendable {
  let id: String
  let bytes: Int
}

func smallerModelSuggestions3387(requested: CheckpointEstimate3387, availableBytes: Int, catalog: [CheckpointEstimate3387]) throws -> [CheckpointEstimate3387] {
  _ = try integer3387(availableBytes)
  _ = try integer3387(requested.bytes, 1)
  _ = try identifier3387(requested.id)
  guard requested.bytes > availableBytes else { return [] }
  var ids = Set<String>()
  var result: [CheckpointEstimate3387] = []
  for item in catalog {
    _ = try identifier3387(item.id)
    guard ids.insert(item.id).inserted else {
      throw fail3387("duplicate_checkpoint_estimate", "Duplicate checkpoint estimate.")
    }
    _ = try integer3387(item.bytes, 1)
    if item.bytes <= availableBytes && item.id != requested.id { result.append(item) }
  }
  return result.sorted { $0.bytes != $1.bytes ? $0.bytes > $1.bytes : $0.id < $1.id }
}

func localModelConflicts3387(resident: String?, requested: String) throws -> Bool {
  _ = try identifier3387(requested)
  guard let resident else { return false }
  return try identifier3387(resident) != requested
}
