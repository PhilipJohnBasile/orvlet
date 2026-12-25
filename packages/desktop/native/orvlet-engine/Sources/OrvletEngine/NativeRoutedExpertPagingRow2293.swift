// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2293: routed-expert paging and next-layer prefetch beside the Engram tables
// (specs/routed-expert-paging-prefetch-row-2293.md).
//
// `NativeRoutedExpertPagerRow2293.swift` already moves expert bytes from shards into a bounded cache.
// This file adds the admission and the coordination the row needs: one budget that holds the mapped
// Engram tables and their staging buffer apart from the paged experts, a deterministic read-ahead for
// the next MoE layer, a fail-closed integrity check over a sidecar manifest, a stated LRU eviction
// order, and a routed MoE step that proves resident and paged execution agree bit for bit.

import CryptoKit
import Foundation

// MARK: - Engram co-budget

/// One budget for a DeepSeek V4.1 load: the Engram tables stay memory-mapped, their prefetch staging
/// buffer and the routed-expert cache are resident and bounded, and the dense trunk + cache +
/// working memory are already reserved. Every routed expert is counted once.
struct NativeRoutedExpertPagingBudget: Sendable, Equatable {
  let totalBytes: UInt64
  let engramMappedBytes: UInt64
  let engramStagingBytes: UInt64
  let denseAndWorkingBytes: UInt64
  let expertBytes: UInt64
  /// Whole experts the remaining budget can hold.
  let routedCapacityBytes: UInt64
  let residentSlots: Int

  enum BudgetError: Error, LocalizedError, Equatable {
    case overflow(String)
    case engramExceedsBudget(total: UInt64, engram: UInt64)
    case workingSetExceedsBudget(required: UInt64, total: UInt64)
    case capacityBelowOneExpert(capacity: UInt64, expert: UInt64)

    var errorDescription: String? {
      switch self {
      case .overflow(let what):
        return "The routed-expert budget overflows while adding \(what)."
      case .engramExceedsBudget(let total, let engram):
        return "The Engram tables and staging need \(engram) bytes, more than the \(total)-byte budget."
      case .workingSetExceedsBudget(let required, let total):
        return "The Engram tables, dense trunk, cache and working memory need \(required) bytes, more than the \(total)-byte budget."
      case .capacityBelowOneExpert(let capacity, let expert):
        return "The budget leaves \(capacity) bytes for routed experts; one expert is \(expert) bytes."
      }
    }
  }

  /// `engramStagingRows` × `engramRowBytes` is the buffer `NativeEngramPrefetcher` gathers rows into.
  /// The routed cache takes only what remains after that, the mapped tables and `denseAndWorkingBytes`.
  static func read(
    totalBytes: UInt64, engramMappedBytes: UInt64, engramStagingRows: Int,
    engramRowBytes: Int, denseAndWorkingBytes: UInt64, expertBytes: UInt64
  ) throws -> Self {
    guard engramStagingRows >= 0, engramRowBytes >= 0 else {
      throw BudgetError.overflow("a negative Engram staging size")
    }
    let staging = try multiplied(
      UInt64(engramStagingRows), UInt64(engramRowBytes), "Engram staging bytes")
    let engram = try added(engramMappedBytes, staging, "Engram mapped and staging bytes")
    guard engram <= totalBytes else {
      throw BudgetError.engramExceedsBudget(total: totalBytes, engram: engram)
    }
    let reserved = try added(engram, denseAndWorkingBytes, "Engram and working-set bytes")
    guard reserved <= totalBytes else {
      throw BudgetError.workingSetExceedsBudget(required: reserved, total: totalBytes)
    }
    guard expertBytes > 0 else {
      throw BudgetError.capacityBelowOneExpert(capacity: totalBytes - reserved, expert: expertBytes)
    }
    let spare = totalBytes - reserved
    let slots = Int(spare / expertBytes)
    guard slots > 0 else {
      throw BudgetError.capacityBelowOneExpert(capacity: spare, expert: expertBytes)
    }
    return Self(
      totalBytes: totalBytes, engramMappedBytes: engramMappedBytes,
      engramStagingBytes: staging, denseAndWorkingBytes: denseAndWorkingBytes,
      expertBytes: expertBytes, routedCapacityBytes: UInt64(slots) * expertBytes,
      residentSlots: slots)
  }

  /// Bytes no routed expert may take.
  var reservedBytes: UInt64 {
    engramMappedBytes + engramStagingBytes + denseAndWorkingBytes
  }

  private static func added(_ left: UInt64, _ right: UInt64, _ what: String) throws -> UInt64 {
    let sum = left.addingReportingOverflow(right)
    guard !sum.overflow else { throw BudgetError.overflow(what) }
    return sum.partialValue
  }

  private static func multiplied(_ left: UInt64, _ right: UInt64, _ what: String) throws -> UInt64 {
    let product = left.multipliedReportingOverflow(by: right)
    guard !product.overflow else { throw BudgetError.overflow(what) }
    return product.partialValue
  }
}

// MARK: - Integrity manifest

/// The optional `routed_experts.integrity.json` sidecar a pack build writes beside the safetensors
/// index. A verified pager refuses to serve an expert the manifest does not describe exactly.
struct NativeRoutedExpertIntegrityManifest: Codable, Equatable, Sendable {
  static let fileName = "routed_experts.integrity.json"
  static let maximumBytes = 32 * 1024 * 1024
  static let algorithm = "sha256"
  static let version = 1

  struct Record: Codable, Equatable, Sendable {
    var layer: Int
    var expert: Int
    var bytes: Int
    var digest: String
  }

  var version: Int
  var algorithm: String
  var experts: [Record]

  static func read(directory: URL) throws -> Self {
    let url = directory.appendingPathComponent(fileName)
    guard let data = try? Data(contentsOf: url) else {
      throw NativeRoutedExpertIntegrity.IntegrityError.malformedManifest(
        "the checkpoint has no \(fileName)")
    }
    guard data.count <= maximumBytes else {
      throw NativeRoutedExpertIntegrity.IntegrityError.malformedManifest(
        "\(fileName) is larger than \(maximumBytes) bytes")
    }
    do {
      return try JSONDecoder().decode(Self.self, from: data)
    } catch {
      throw NativeRoutedExpertIntegrity.IntegrityError.malformedManifest(
        "\(fileName) is not a valid integrity manifest")
    }
  }
}

/// Fail-closed integrity for routed experts. The manifest must cover exactly the experts the
/// safetensors layout names; every fetch is checked for byte length and SHA-256 before use.
struct NativeRoutedExpertIntegrity: Sendable {
  struct Entry: Equatable, Sendable {
    let bytes: Int
    let digest: String
  }

  enum IntegrityError: Error, LocalizedError, Equatable {
    case malformedManifest(String)
    case duplicateRecord(layer: Int, expert: Int)
    case unknownRecord(layer: Int, expert: Int)
    case missingRecord(layer: Int, expert: Int)
    case recordSizeMismatch(layer: Int, expert: Int, expected: Int, found: Int)
    case sizeMismatch(layer: Int, expert: Int, expected: Int, found: Int)
    case digestMismatch(layer: Int, expert: Int)

    var errorDescription: String? {
      switch self {
      case .malformedManifest(let reason): return "The routed-expert integrity manifest is invalid: \(reason)."
      case .duplicateRecord(let layer, let expert):
        return "The integrity manifest lists expert \(layer).\(expert) twice."
      case .unknownRecord(let layer, let expert):
        return "The integrity manifest names expert \(layer).\(expert), which the checkpoint does not have."
      case .missingRecord(let layer, let expert):
        return "The integrity manifest does not cover expert \(layer).\(expert)."
      case .recordSizeMismatch(let layer, let expert, let expected, let found):
        return "The integrity manifest records \(found) bytes for expert \(layer).\(expert); the checkpoint has \(expected)."
      case .sizeMismatch(let layer, let expert, let expected, let found):
        return "Expert \(layer).\(expert) was read as \(found) bytes; the manifest records \(expected)."
      case .digestMismatch(let layer, let expert):
        return "Expert \(layer).\(expert) does not match its recorded SHA-256; the checkpoint changed or is corrupt."
      }
    }
  }

  let entries: [NativeRoutedExpertLayout.Expert: Entry]

  init(manifest: NativeRoutedExpertIntegrityManifest, layout: NativeRoutedExpertLayout) throws {
    guard manifest.version == NativeRoutedExpertIntegrityManifest.version,
      manifest.algorithm.lowercased() == NativeRoutedExpertIntegrityManifest.algorithm
    else {
      throw IntegrityError.malformedManifest("it must be version 1 with the sha256 algorithm")
    }
    guard !manifest.experts.isEmpty else {
      throw IntegrityError.malformedManifest("it names no experts")
    }
    var entries: [NativeRoutedExpertLayout.Expert: Entry] = [:]
    for record in manifest.experts {
      let key = NativeRoutedExpertLayout.Expert(layer: record.layer, expert: record.expert)
      guard let segments = layout.segments[key] else {
        throw IntegrityError.unknownRecord(layer: record.layer, expert: record.expert)
      }
      guard Self.isDigest(record.digest) else {
        throw IntegrityError.malformedManifest(
          "expert \(record.layer).\(record.expert) has no 64-hex-digit SHA-256")
      }
      let expected = segments.reduce(0) { $0 + $1.length }
      guard record.bytes == expected else {
        throw IntegrityError.recordSizeMismatch(
          layer: record.layer, expert: record.expert, expected: expected, found: record.bytes)
      }
      guard entries.updateValue(Entry(bytes: record.bytes, digest: record.digest.lowercased()), forKey: key) == nil else {
        throw IntegrityError.duplicateRecord(layer: record.layer, expert: record.expert)
      }
    }
    for key in layout.segments.keys where entries[key] == nil {
      throw IntegrityError.missingRecord(layer: key.layer, expert: key.expert)
    }
    self.entries = entries
  }

  static func read(directory: URL, layout: NativeRoutedExpertLayout) throws -> Self {
    try Self(manifest: NativeRoutedExpertIntegrityManifest.read(directory: directory), layout: layout)
  }

  /// SHA-256 of one expert's bytes, lowercase hexadecimal.
  static func digestHex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", Int($0)) }.joined()
  }

  static func isDigest(_ value: String) -> Bool {
    let lowered = value.lowercased()
    return lowered.count == 64 && lowered.allSatisfy { $0.isHexDigit }
  }

  func verify(_ data: Data, layer: Int, expert: Int) throws {
    let key = NativeRoutedExpertLayout.Expert(layer: layer, expert: expert)
    guard let entry = entries[key] else {
      throw IntegrityError.missingRecord(layer: layer, expert: expert)
    }
    guard data.count == entry.bytes else {
      throw IntegrityError.sizeMismatch(
        layer: layer, expert: expert, expected: entry.bytes, found: data.count)
    }
    guard Self.digestHex(data) == entry.digest else {
      throw IntegrityError.digestMismatch(layer: layer, expert: expert)
    }
  }
}

/// A pager that refuses an expert whose bytes do not match the manifest. Reads go through the
/// existing bounded cache; a verification failure is never cached and never replaced by zeros.
final class NativeVerifiedRoutedExpertPager: @unchecked Sendable {
  struct Telemetry: Equatable, Sendable {
    var reads = 0
    var verified = 0
    var integrityFailures = 0
  }

  let pager: NativeRoutedExpertPager
  let integrity: NativeRoutedExpertIntegrity
  private let lock = NSLock()
  private var telemetryValue = Telemetry()

  init(
    layout: NativeRoutedExpertLayout, integrity: NativeRoutedExpertIntegrity,
    capacityBytes: UInt64, prefetchDepth: Int = 1
  ) throws {
    pager = try NativeRoutedExpertPager(
      layout: layout, capacityBytes: capacityBytes, prefetchDepth: prefetchDepth)
    self.integrity = integrity
  }

  var telemetry: Telemetry { lock.withLock { telemetryValue } }
  var capacityBytes: UInt64 { pager.capacityBytes }
  var slots: Int { pager.slots }

  func prefetch(layer: Int, experts: [Int]) {
    pager.prefetch(layer: layer, experts: experts)
  }

  func expert(layer: Int, expert: Int) throws -> Data {
    let data = try pager.expert(layer: layer, expert: expert)
    do {
      try integrity.verify(data, layer: layer, expert: expert)
    } catch {
      lock.withLock { telemetryValue.integrityFailures += 1 }
      throw error
    }
    lock.withLock {
      telemetryValue.reads += 1
      telemetryValue.verified += 1
    }
    return data
  }
}

// MARK: - Deterministic LRU and read-ahead eviction

/// The eviction order the routed-expert cache must follow. Demand entries are least-recently-used
/// first; an entry inserted by read-ahead leaves before any demand entry, even when it is newer.
/// The policy is a value type and its sequence is a pure function of calls, so tests can assert it.
struct NativeExpertLRUPolicy: Equatable, Sendable {
  /// The layout's own `(layer, expert)` identity, so the cache and the policy cannot disagree.
  typealias Key = NativeRoutedExpertLayout.Expert

  let capacity: Int
  private(set) var order: [Key] = []
  private var prefetched: Set<Key> = []

  init(capacity: Int) {
    self.capacity = max(0, capacity)
  }

  var count: Int { order.count }
  var resident: [Key] { order }

  func contains(_ key: Key) -> Bool { order.contains(key) }

  /// Inserts or refreshes `key`. Read-ahead entries are marked so they evict first. Returns the keys
  /// evicted, in eviction order.
  @discardableResult
  mutating func insert(_ key: Key, prefetched: Bool) -> [Key] {
    order.removeAll { $0 == key }
    self.prefetched.remove(key)
    order.append(key)
    if prefetched { self.prefetched.insert(key) }
    var evicted: [Key] = []
    while order.count > capacity, let victim = evictionCandidate {
      order.removeAll { $0 == victim }
      self.prefetched.remove(victim)
      evicted.append(victim)
    }
    return evicted
  }

  mutating func touch(_ key: Key) {
    guard order.contains(key) else { return }
    order.removeAll { $0 == key }
    order.append(key)
  }

  /// A read-ahead entry the forward consumed becomes a demand entry: it no longer leaves first.
  mutating func promote(_ key: Key) {
    prefetched.remove(key)
    touch(key)
  }

  /// The oldest read-ahead entry, or else the oldest demand entry. Nil only for an empty cache.
  var evictionCandidate: Key? {
    if let oldestPrefetched = order.first(where: { prefetched.contains($0) }) {
      return oldestPrefetched
    }
    return order.first
  }
}

// MARK: - Next-layer prefetch coordinator

/// Ties read-ahead to the forward's layer schedule. The plan declares which layers are MoE layers;
/// the forward names the experts it routed to; the coordinator schedules the next layer's likely
/// experts under the plan's depth and the shared Engram budget. Scheduling never changes what a
/// demand read returns.
final class NativeRoutedExpertPrefetchCoordinator: @unchecked Sendable {
  struct Telemetry: Equatable, Sendable {
    var issued = 0
    var skipped = 0
    var nextLayerIssued = 0
  }

  enum CoordinatorError: Error, LocalizedError, Equatable {
    case capacityExceedsBudget(capacity: UInt64, budget: UInt64)

    var errorDescription: String? {
      switch self {
      case .capacityExceedsBudget(let capacity, let budget):
        return "The routed-expert cache is \(capacity) bytes; the Engram co-budget allows \(budget)."
      }
    }
  }

  let plan: NativeDeepseekRoutedExpertPagingPlan
  let budget: NativeRoutedExpertPagingBudget
  let pager: NativeRoutedExpertPager
  let prefetchDepth: Int
  private let lock = NSLock()
  private var telemetryValue = Telemetry()

  init(
    pager: NativeRoutedExpertPager, plan: NativeDeepseekRoutedExpertPagingPlan,
    budget: NativeRoutedExpertPagingBudget, prefetchDepth: Int? = nil
  ) throws {
    guard pager.capacityBytes <= budget.routedCapacityBytes else {
      throw CoordinatorError.capacityExceedsBudget(
        capacity: pager.capacityBytes, budget: budget.routedCapacityBytes)
    }
    self.pager = pager
    self.plan = plan
    self.budget = budget
    self.prefetchDepth = max(1, min(prefetchDepth ?? plan.prefetchDepth, 8))
  }

  var telemetry: Telemetry { lock.withLock { telemetryValue } }

  /// Filters out-of-range ids, removes duplicates keeping the first occurrence, and keeps at most
  /// `depth` ids. Same input, same output, regardless of read timing.
  static func normalized(experts: [Int], count: Int, depth: Int) -> [Int] {
    guard count > 0, depth > 0 else { return [] }
    var seen = Set<Int>()
    var output: [Int] = []
    for expert in experts
    where expert >= 0 && expert < count && seen.insert(expert).inserted {
      output.append(expert)
      if output.count == depth { break }
    }
    return output
  }

  /// Schedules `experts` of `layer` and returns what was actually scheduled.
  @discardableResult
  func prefetch(layer: Int, experts: [Int]) -> [Int] {
    let scheduled = Self.normalized(
      experts: experts, count: plan.routedExperts, depth: prefetchDepth)
    guard !scheduled.isEmpty else {
      lock.withLock { telemetryValue.skipped += 1 }
      return []
    }
    pager.prefetch(layer: layer, experts: scheduled)
    lock.withLock { telemetryValue.issued += scheduled.count }
    return scheduled
  }

  /// Schedules the next MoE layer after `layer`, using the experts the caller predicts it will route
  /// to (a prefill chunk's routing, the previous token's routing, or the plan's full layer set).
  @discardableResult
  func prefetchNextLayer(after layer: Int, predicted: [Int]) -> (layer: Int, experts: [Int])? {
    guard let next = plan.moeLayers.first(where: { $0 > layer }) else {
      lock.withLock { telemetryValue.skipped += 1 }
      return nil
    }
    let scheduled = Self.normalized(
      experts: predicted, count: plan.routedExperts, depth: prefetchDepth)
    guard !scheduled.isEmpty else {
      lock.withLock { telemetryValue.skipped += 1 }
      return nil
    }
    pager.prefetch(layer: next, experts: scheduled)
    lock.withLock {
      telemetryValue.issued += scheduled.count
      telemetryValue.nextLayerIssued += scheduled.count
    }
    return (next, scheduled)
  }

  /// Whether the Engram staging buffer can hold `rows` rows of `dimension` float32 values without
  /// exceeding the co-budget. Engram rows are never staged beyond these bytes.
  func canStageEngram(rows: Int, dimension: Int) -> Bool {
    guard rows > 0, dimension > 0 else { return true }
    let bytes = UInt64(rows).multipliedReportingOverflow(by: UInt64(dimension) * 4)
    guard !bytes.overflow else { return false }
    return bytes.partialValue <= budget.engramStagingBytes
  }
}

// MARK: - Routed forward parity

/// One routed mixture-of-experts step: gate/up/down projections, limited SwiGLU and a weighted sum in
/// routing order. The expert provider may read resident arrays or page the same bytes from a shard;
/// identical bytes and identical order make the output bit-identical.
enum NativeRoutedExpertForward {
  struct Routing: Equatable, Sendable {
    let expert: Int
    let weight: Float

    init(expert: Int, weight: Float) {
      self.expert = expert
      self.weight = weight
    }
  }

  enum ForwardError: Error, LocalizedError, Equatable {
    case emptyRouting
    case shapeMismatch(expected: Int, found: Int)
    case expertWeightsMismatch(expert: Int, expected: Int, found: Int)
    case overflow

    var errorDescription: String? {
      switch self {
      case .emptyRouting:
        return "A routed MoE step needs at least one routed expert."
      case .shapeMismatch(let expected, let found):
        return "The token has \(found) elements; the routed step expects \(expected)."
      case .expertWeightsMismatch(let expert, let expected, let found):
        return "Expert \(expert) has \(found) weights; the routed step expects \(expected)."
      case .overflow:
        return "The routed-expert geometry overflows."
      }
    }
  }

  /// Every expert is `[gate; up; down]`, gate and up `[intermediate, hidden]`, down
  /// `[hidden, intermediate]`.
  static func run(
    hidden: Int, intermediate: Int, token: [Float], routing: [Routing],
    expertWeights: (Int) throws -> [Float]
  ) throws -> [Float] {
    guard hidden > 0, intermediate > 0 else { throw ForwardError.overflow }
    guard token.count == hidden else {
      throw ForwardError.shapeMismatch(expected: hidden, found: token.count)
    }
    guard !routing.isEmpty else { throw ForwardError.emptyRouting }
    let projection = intermediate.multipliedReportingOverflow(by: hidden)
    guard !projection.overflow else { throw ForwardError.overflow }
    let expected = projection.partialValue.multipliedReportingOverflow(by: 3)
    guard !expected.overflow else { throw ForwardError.overflow }

    var output = [Float](repeating: 0, count: hidden)
    for route in routing {
      let weights = try expertWeights(route.expert)
      guard weights.count == expected.partialValue else {
        throw ForwardError.expertWeightsMismatch(
          expert: route.expert, expected: expected.partialValue, found: weights.count)
      }
      let count = projection.partialValue
      let gate = matvec(
        Array(weights[0..<count]), token, rows: intermediate, columns: hidden)
      let up = matvec(
        Array(weights[count..<(2 * count)]), token, rows: intermediate, columns: hidden)
      var activated = [Float](repeating: 0, count: intermediate)
      for index in 0..<intermediate {
        activated[index] = limitedSwiGLU(gate[index]) * up[index]
      }
      let down = matvec(
        Array(weights[(2 * count)...]), activated, rows: hidden, columns: intermediate)
      for index in 0..<hidden {
        output[index] += route.weight * down[index]
      }
    }
    return output
  }

  /// Row-major `[rows, columns]` times a `columns`-wide vector, accumulated in ascending order.
  static func matvec(
    _ weights: [Float], _ vector: [Float], rows: Int, columns: Int
  ) -> [Float] {
    var output = [Float](repeating: 0, count: rows)
    for row in 0..<rows {
      var sum: Float = 0
      let base = row * columns
      for column in 0..<columns {
        sum += weights[base + column] * vector[column]
      }
      output[row] = sum
    }
    return output
  }

  /// `x × sigmoid(x)` evaluated once in Float, so a resident and a paged run share the arithmetic.
  static func limitedSwiGLU(_ value: Float) -> Float {
    let gate = 1 / (1 + exp(-value))
    return value * gate
  }
}
