// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// AX-9: MoE-CORE (arXiv:2610.01950) nonuniform layer-wise expert residency, frequency-recency
// replacement and a cross-layer transition prefetcher (specs/routed-expert-paging-prefetch-row-2293.md).
//
// These upgrade the row-2293 routed-expert paging without touching its I/O: `NativeMoECoreReplacementPolicy`
// replaces flat uniform LRU with a frequency-recency (LFU+LRU) order plus a coding-domain warm pin
// list; `NativeMoECoreNonuniformAllocator` splits the global resident expert budget across MoE layers
// by routing demand; `NativeCrossLayerExpertPredictor` learns `P(expert_{l+1} | expert_l)` online and
// feeds `prefetchNextLayer`; `NativeMoECoreDoubleBufferPlan` stages multi-token prefill in two
// alternating buffers so peak resident staging bytes stay bounded.

import CryptoKit
import Darwin
import Foundation

// MARK: - Frequency-recency replacement policy

/// LFU+LRU replacement for the resident expert cache. Eviction order: warm-pinned entries last; then
/// least frequently used; ties by oldest touch; final tie by insertion order. The policy is a value
/// type so tests assert the exact eviction sequence.
struct NativeMoECoreReplacementPolicy: Equatable, Sendable {
  /// The layout's own `(layer, expert)` identity, so the policy and the pager cannot disagree.
  typealias Key = NativeRoutedExpertLayout.Expert

  let capacity: Int
  /// A coding-domain warm list that is never evicted while any unpinned entry remains. Must be a
  /// subset of what the cache can hold.
  var warmPins: Set<Key>
  private(set) var order: [Key] = []
  private var frequencies: [Key: Int] = [:]
  private var stamps: [Key: Int] = [:]
  private var tick = 0

  init(capacity: Int, warmPins: Set<Key> = []) {
    self.capacity = max(0, capacity)
    self.warmPins = warmPins
  }

  var count: Int { order.count }
  var resident: [Key] { order }

  func contains(_ key: Key) -> Bool { order.contains(key) }

  func frequency(_ key: Key) -> Int { frequencies[key, default: 0] }

  /// Inserts or refreshes `key`, returning the evicted keys in eviction order. The cache never holds
  /// more than `capacity` entries: the true minimum is always evicted, so a fresh low-frequency key
  /// can itself be the victim rather than pushing the cache over budget.
  @discardableResult
  mutating func insert(_ key: Key) -> [Key] {
    if !order.contains(key) { order.append(key) }
    touch(key)
    var evicted: [Key] = []
    while order.count > capacity, let victim = evictionCandidate {
      remove(victim)
      evicted.append(victim)
    }
    return evicted
  }

  /// Records one more use of `key`, moving it to the front of recency and raising its frequency.
  mutating func touch(_ key: Key) {
    guard order.contains(key) else { return }
    frequencies[key, default: 0] += 1
    tick += 1
    stamps[key] = tick
  }

  /// Warm-pinned entries are exempt while any unpinned entry exists; otherwise the least frequently
  /// used entry, ties broken by oldest touch, then by insertion order.
  var evictionCandidate: Key? {
    guard !order.isEmpty else { return nil }
    let unpinned = order.filter { !warmPins.contains($0) }
    let pool = unpinned.isEmpty ? order : unpinned
    return pool.min { lhs, rhs in
      let lf = frequencies[lhs, default: 0]
      let rf = frequencies[rhs, default: 0]
      if lf != rf { return lf < rf }
      let ls = stamps[lhs, default: 0]
      let rs = stamps[rhs, default: 0]
      if ls != rs { return ls < rs }
      return (order.firstIndex(of: lhs) ?? 0) < (order.firstIndex(of: rhs) ?? 0)
    }
  }

  private mutating func remove(_ key: Key) {
    order.removeAll { $0 == key }
    frequencies.removeValue(forKey: key)
    stamps.removeValue(forKey: key)
  }
}

// MARK: - Nonuniform layer-wise slot allocator

/// Splits a global resident expert slot budget across MoE layers in proportion to a per-layer demand
/// signal (routing entropy, skew or miss penalty). Higher signal earns more resident slots while the
/// sum of per-layer caps never exceeds the total.
enum NativeMoECoreNonuniformAllocator {
  struct Allocation: Equatable, Sendable {
    let slotsPerLayer: [Int: Int]
    let totalSlots: Int
    let consumedSlots: Int
  }

  /// `weights[layer]` is the layer's demand signal. Every layer keeps one slot when slots allow;
  /// the remainder is apportioned by the largest-remainder (Hamilton) method, which is deterministic.
  static func allocate(totalSlots: Int, moeLayers: [Int], weights: [Int: Double]) -> Allocation {
    let layers = moeLayers.filter { weights[$0] != nil && weights[$0]! > 0 }.sorted()
    guard totalSlots > 0, !layers.isEmpty else {
      return Allocation(slotsPerLayer: [:], totalSlots: totalSlots, consumedSlots: 0)
    }

    // Fewer slots than layers: the highest-weight layers get one slot each.
    if totalSlots < layers.count {
      let chosen = layers.sorted {
        let lw = weights[$0] ?? 0
        let rw = weights[$1] ?? 0
        return lw != rw ? lw > rw : $0 < $1
      }.prefix(totalSlots)
      var slots: [Int: Int] = [:]
      for layer in chosen { slots[layer] = 1 }
      return Allocation(slotsPerLayer: slots, totalSlots: totalSlots, consumedSlots: totalSlots)
    }

    // A floor of one slot per layer, then largest remainder on the rest.
    let sumWeight = layers.reduce(0.0) { $0 + (weights[$1] ?? 0) }
    let remainder = totalSlots - layers.count
    var floors: [Int: Int] = [:]
    var fractions: [Int: Double] = [:]
    var assigned = 0
    for layer in layers {
      let ideal = (weights[layer] ?? 0) / sumWeight * Double(remainder)
      let floor = Int(ideal)
      floors[layer] = 1 + floor
      fractions[layer] = ideal - Double(floor)
      assigned += floor
    }
    let leftover = remainder - assigned
    let order = layers.sorted {
      let lf = fractions[$0] ?? 0
      let rf = fractions[$1] ?? 0
      if lf != rf { return lf > rf }
      let lw = weights[$0] ?? 0
      let rw = weights[$1] ?? 0
      if lw != rw { return lw > rw }
      return $0 < $1
    }
    for index in 0..<max(leftover, 0) {
      floors[order[index % order.count], default: 0] += 1
    }
    return Allocation(
      slotsPerLayer: floors, totalSlots: totalSlots,
      consumedSlots: floors.values.reduce(0, +))
  }
}

// MARK: - Cross-layer transition predictor

/// Learns `P(expert_{l+1} | expert_l)` from observed routing with exponential decay, and predicts the
/// top-K next-layer experts to feed `prefetchNextLayer(after:predicted:)`.
final class NativeCrossLayerExpertPredictor: @unchecked Sendable {
  private let lock = NSLock()
  /// `layer -> (fromExpert -> (toExpert -> weight))`. `layer` is the source layer; the predicted
  /// experts belong to `layer + 1`.
  private var table: [Int: [Int: [Int: Double]]] = [:]

  init() {}

  /// Records that routing to `fromExpert` in `layer` was followed by `toExpert` in `layer + 1`.
  /// `decay` in `(0, 1]`: 1.0 keeps pure counts; smaller values down-weight past observations so a
  /// recent routing regime dominates.
  func observe(layer: Int, fromExpert: Int, toExpert: Int, decay: Double = 1.0) {
    lock.withLock {
      var row = table[layer, default: [:]][fromExpert, default: [:]]
      if decay < 1.0 {
        for key in row.keys { row[key] = row[key, default: 0] * decay }
      }
      row[toExpert, default: 0] += 1.0
      table[layer, default: [:]][fromExpert] = row
    }
  }

  /// The top-K next-layer experts for `fromExpert` in `layer`, highest weight first, ties by expert id.
  func topK(layer: Int, fromExpert: Int, k: Int) -> [Int] {
    lock.withLock {
      let row = table[layer]?[fromExpert] ?? [:]
      return row.sorted {
        if $0.value != $1.value { return $0.value > $1.value }
        return $0.key < $1.key
      }.prefix(max(0, k)).map(\.key)
    }
  }

  /// The predicted experts for the layer after `layer`, the exact shape `prefetchNextLayer` consumes.
  func predictedNextLayer(after layer: Int, fromExpert: Int, k: Int) -> [Int] {
    topK(layer: layer, fromExpert: fromExpert, k: k)
  }

  var snapshot: [Int: [Int: [Int: Double]]] { lock.withLock { table } }
}

// MARK: - Alternating double-buffered prefill stager

/// Two alternating staging buffers for multi-token prefill: while one buffer's experts are consumed by
/// the forward, the next buffer is staged, so the peak resident staging bytes never exceed two buffers.
struct NativeMoECoreDoubleBufferPlan: Equatable, Sendable {
  let tokensPerBuffer: Int
  let expertBytesPerToken: UInt64

  var bufferCount: Int { 2 }
  var bufferBytes: UInt64 { UInt64(tokensPerBuffer) * expertBytesPerToken }
  /// Worst-case resident staging bytes with both buffers full.
  var peakBytes: UInt64 { bufferBytes * UInt64(bufferCount) }

  /// Splits `tokens` into chunks no larger than `tokensPerBuffer`.
  func chunks(for tokens: Int) -> [Int] {
    var remaining = max(0, tokens)
    var out: [Int] = []
    while remaining > 0 {
      let chunk = min(tokensPerBuffer, remaining)
      out.append(chunk)
      remaining -= chunk
    }
    return out
  }
}

/// Executes the alternating double-buffered prefill and reports the peak resident staging bytes and
/// how many stage/consume pairs overlapped (never serialized).
final class NativeMoECoreDoubleBufferStager: @unchecked Sendable {
  let plan: NativeMoECoreDoubleBufferPlan
  private let lock = NSLock()
  private var inFlight: UInt64 = 0
  private var peak: UInt64 = 0
  private var overlaps = 0

  init(plan: NativeMoECoreDoubleBufferPlan) {
    self.plan = plan
  }

  var peakBytes: UInt64 { lock.withLock { peak } }
  var overlapCount: Int { lock.withLock { overlaps } }

  /// Replays an alternating double-buffered prefill over `chunks` (token counts per chunk). Stage
  /// chunk `i+1` while chunk `i` is consumed, so consecutive buffers overlap and the peak is
  /// `≤ 2 × bufferBytes`. Returns the peak resident staging bytes.
  @discardableResult
  func runPrefill(chunks: [Int]) -> UInt64 {
    lock.withLock {
      inFlight = 0
      peak = 0
      overlaps = 0
      guard !chunks.isEmpty else { return peak }
      inFlight = bytes(chunks[0])
      peak = inFlight
      var index = 1
      while index < chunks.count {
        inFlight += bytes(chunks[index])
        peak = max(peak, inFlight)
        overlaps += 1
        inFlight -= bytes(chunks[index - 1])
        index += 1
      }
      inFlight -= bytes(chunks[chunks.count - 1])
      return peak
    }
  }

  private func bytes(_ tokens: Int) -> UInt64 { UInt64(tokens) * plan.expertBytesPerToken }
}

// MARK: - Two-Part Static-Hot + Admission-Controlled Dynamic Hybrid Cache

/// Partitions a layer's resident expert slots into a pinned static-hot core (never evicted) and a
/// dynamic capacity pool guarded by burst admission control (`admissionMinHits` touches within the
/// recent miss window before displacing a resident dynamic entry; `specs/routed-expert-paging-prefetch-row-2293.md`).
struct NativeMoECoreHybridCache: Equatable, Sendable {
  typealias Key = NativeRoutedExpertLayout.Expert

  let staticHot: Set<Key>
  let dynamicCapacity: Int
  let admissionMinHits: Int
  let recentWindowSize: Int

  private var dynamicOrder: [Key] = []
  private var dynamicFrequency: [Key: Int] = [:]
  private var dynamicStamp: [Key: Int] = [:]
  private var recentMisses: [Key] = []
  private var tick: Int = 0

  init(
    staticHot: Set<Key>,
    dynamicCapacity: Int,
    admissionMinHits: Int = 2,
    recentWindowSize: Int = 64
  ) {
    self.staticHot = staticHot
    self.dynamicCapacity = max(0, dynamicCapacity)
    self.admissionMinHits = max(1, admissionMinHits)
    self.recentWindowSize = max(1, recentWindowSize)
  }

  var residentCount: Int { staticHot.count + dynamicOrder.count }
  var dynamicResident: [Key] { dynamicOrder }

  func isResident(_ key: Key) -> Bool {
    staticHot.contains(key) || dynamicOrder.contains(key)
  }

  struct AccessResult: Equatable, Sendable {
    let hit: Bool
    let admittedToDynamic: Bool
    let evicted: Key?
  }

  /// Records a demand access to `key`. Static-hot entries always hit without touching dynamic
  /// slots. Cold misses are admitted to the dynamic pool only once their touch count in the recent
  /// window reaches `admissionMinHits` (or while dynamic slots are not yet full).
  @discardableResult
  mutating func access(_ key: Key) -> AccessResult {
    tick += 1
    if staticHot.contains(key) {
      return AccessResult(hit: true, admittedToDynamic: false, evicted: nil)
    }
    if dynamicOrder.contains(key) {
      dynamicFrequency[key, default: 0] += 1
      dynamicStamp[key] = tick
      return AccessResult(hit: true, admittedToDynamic: false, evicted: nil)
    }
    guard dynamicCapacity > 0 else {
      return AccessResult(hit: false, admittedToDynamic: false, evicted: nil)
    }

    recentMisses.append(key)
    if recentMisses.count > recentWindowSize {
      recentMisses.removeFirst(recentMisses.count - recentWindowSize)
    }
    let recentCount = recentMisses.filter { $0 == key }.count
    let hasFreeSlot = dynamicOrder.count < dynamicCapacity
    guard hasFreeSlot || recentCount >= admissionMinHits else {
      // Burst admission control: do not evict established working set for a one-off cold miss.
      return AccessResult(hit: false, admittedToDynamic: false, evicted: nil)
    }

    var evicted: Key? = nil
    if !hasFreeSlot {
      if let victim = dynamicOrder.min(by: { lhs, rhs in
        let lf = dynamicFrequency[lhs, default: 0]
        let rf = dynamicFrequency[rhs, default: 0]
        if lf != rf { return lf < rf }
        let ls = dynamicStamp[lhs, default: 0]
        let rs = dynamicStamp[rhs, default: 0]
        if ls != rs { return ls < rs }
        return (dynamicOrder.firstIndex(of: lhs) ?? 0) < (dynamicOrder.firstIndex(of: rhs) ?? 0)
      }) {
        dynamicOrder.removeAll { $0 == victim }
        dynamicFrequency.removeValue(forKey: victim)
        dynamicStamp.removeValue(forKey: victim)
        evicted = victim
      }
    }
    dynamicOrder.append(key)
    dynamicFrequency[key] = recentCount
    dynamicStamp[key] = tick
    return AccessResult(hit: false, admittedToDynamic: true, evicted: evicted)
  }
}

// MARK: - Pre-Offload Routing-Trace Simulator (AE18)

/// Replays recorded `[layer: [expertIDs]]` per-token routing traces across candidate residency
/// ratios and cache policies before writing offload runtime plumbing
/// (`specs/routed-expert-paging-prefetch-row-2293.md`).
enum NativeMoERoutingTraceSimulator {
  enum PolicyMode: String, Codable, Equatable, Sendable {
    case staticHotOnly
    case staticHotPlusLRU
    case staticHotPlusFrequencyDecayAndPrefetch
  }

  struct TokenTrace: Equatable, Sendable {
    /// Selected routed expert IDs per MoE layer for one generated token.
    let expertsByLayer: [Int: [Int]]
  }

  struct SimulationReport: Codable, Equatable, Sendable {
    let policy: String
    let residentPerLayer: Int
    let totalExpertsPerLayer: Int
    let layerCount: Int
    let tokenCount: Int
    let residentBytesSaved: UInt64
    let totalAccesses: Int
    let hits: Int
    let misses: Int
    let hitRate: Double
    let coldMissesPerToken: Double
    let uniqueExpertsPerLayer: [Int: Int]
    let reuseDistanceP50: Int
    let reuseDistanceP90: Int
    let reuseDistanceP99: Int
    let ssdBytesPerToken: Double
    let prefetchIssued: Int
    let prefetchHits: Int
    let prefetchPrecision: Double
    let prefetchRecall: Double
    let predictedStallMsPerToken: Double
    let worstLayer: Int?
    let worstLayerMissConcentration: Double
    let justifiedForDailyUse: Bool
  }

  /// Simulates candidate residency (`residentPerLayer` out of `totalExpertsPerLayer`, e.g. 224/256,
  /// 208/256, 192/256) over `traces`, returning full locality, reuse-distance, prefetch, and stall
  /// metrics.
  static func simulate(
    traces: [TokenTrace],
    totalExpertsPerLayer: Int,
    residentPerLayer: Int,
    staticHotFraction: Double = 0.75,
    expertBytes: UInt64,
    policy: PolicyMode,
    nvmeBandwidthGBPerSec: Double = 6.0,
    perMissLatencyMs: Double = 0.08,
    minHitRate: Double = 0.97
  ) -> SimulationReport {
    let layers = Set(traces.flatMap { $0.expertsByLayer.keys }).sorted()
    let clampedResident = max(0, min(residentPerLayer, totalExpertsPerLayer))
    let coldSlotsPerLayer = max(0, totalExpertsPerLayer - clampedResident)
    let savedBytes = UInt64(layers.count) * UInt64(coldSlotsPerLayer) * expertBytes

    // Count long-run frequencies and unique experts per layer.
    var freqByLayer: [Int: [Int: Int]] = [:]
    var uniqueByLayer: [Int: Int] = [:]
    var lastSeenPos: [NativeRoutedExpertLayout.Expert: Int] = [:]
    var reuseDistances: [Int] = []
    var globalAccessPos = 0

    for token in traces {
      for layer in layers {
        for exp in token.expertsByLayer[layer] ?? [] {
          freqByLayer[layer, default: [:]][exp, default: 0] += 1
          let key = NativeRoutedExpertLayout.Expert(layer: layer, expert: exp)
          if let prev = lastSeenPos[key] {
            reuseDistances.append(globalAccessPos - prev)
          }
          lastSeenPos[key] = globalAccessPos
          globalAccessPos += 1
        }
      }
    }
    for layer in layers {
      uniqueByLayer[layer] = freqByLayer[layer]?.count ?? 0
    }

    // Build per-layer static hot sets and dynamic caches according to policy.
    var staticHotCount: Int
    var dynamicCount: Int
    switch policy {
    case .staticHotOnly:
      staticHotCount = clampedResident
      dynamicCount = 0
    case .staticHotPlusLRU, .staticHotPlusFrequencyDecayAndPrefetch:
      staticHotCount = min(clampedResident, max(0, Int((Double(clampedResident) * staticHotFraction).rounded(.down))))
      dynamicCount = clampedResident - staticHotCount
    }

    var hybridCaches: [Int: NativeMoECoreHybridCache] = [:]
    var lruCaches: [Int: (staticHot: Set<NativeRoutedExpertLayout.Expert>, lru: NativeExpertLRUPolicy)] = [:]
    for layer in layers {
      let ranked = (freqByLayer[layer] ?? [:]).sorted {
        if $0.value != $1.value { return $0.value > $1.value }
        return $0.key < $1.key
      }.prefix(staticHotCount).map { NativeRoutedExpertLayout.Expert(layer: layer, expert: $0.key) }
      let hotSet = Set(ranked)
      hybridCaches[layer] = NativeMoECoreHybridCache(
        staticHot: hotSet, dynamicCapacity: dynamicCount, admissionMinHits: 2, recentWindowSize: 64)
      lruCaches[layer] = (hotSet, NativeExpertLRUPolicy(capacity: dynamicCount))
    }

    let predictor = NativeCrossLayerExpertPredictor()
    var pendingPrefetchByLayer: [Int: Set<Int>] = [:]
    var hits = 0
    var misses = 0
    var missesByLayer: [Int: Int] = [:]
    var prefetchIssued = 0
    var prefetchHits = 0

    for token in traces {
      pendingPrefetchByLayer.removeAll(keepingCapacity: true)
      for (layerIdx, layer) in layers.enumerated() {
        let selected = token.expertsByLayer[layer] ?? []
        let prefetchedHere = pendingPrefetchByLayer[layer] ?? []
        for exp in selected {
          let key = NativeRoutedExpertLayout.Expert(layer: layer, expert: exp)
          let isHit: Bool
          switch policy {
          case .staticHotOnly:
            isHit = hybridCaches[layer]!.isResident(key)
          case .staticHotPlusLRU:
            var entry = lruCaches[layer]!
            if entry.staticHot.contains(key) {
              isHit = true
            } else if entry.lru.contains(key) {
              entry.lru.touch(key)
              isHit = true
            } else {
              _ = entry.lru.insert(key, prefetched: false)
              isHit = false
            }
            lruCaches[layer] = entry
          case .staticHotPlusFrequencyDecayAndPrefetch:
            var cache = hybridCaches[layer]!
            if cache.isResident(key) {
              _ = cache.access(key)
              isHit = true
            } else if prefetchedHere.contains(exp) {
              prefetchHits += 1
              _ = cache.access(key)
              isHit = true
            } else {
              _ = cache.access(key)
              isHit = false
            }
            hybridCaches[layer] = cache
          }
          if isHit {
            hits += 1
          } else {
            misses += 1
            missesByLayer[layer, default: 0] += 1
          }
        }

        // Cross-layer transition learning & next-layer prefetch prediction.
        if policy == .staticHotPlusFrequencyDecayAndPrefetch, layerIdx + 1 < layers.count {
          let nextLayer = layers[layerIdx + 1]
          let nextCache = hybridCaches[nextLayer]!
          var predictedSet = Set<Int>()
          for fromExp in selected {
            for cand in predictor.predictedNextLayer(after: layer, fromExpert: fromExp, k: 2) {
              let candKey = NativeRoutedExpertLayout.Expert(layer: nextLayer, expert: cand)
              if !nextCache.isResident(candKey) {
                predictedSet.insert(cand)
              }
            }
          }
          if !predictedSet.isEmpty {
            pendingPrefetchByLayer[nextLayer] = predictedSet
            prefetchIssued += predictedSet.count
          }
          let actualNext = token.expertsByLayer[nextLayer] ?? []
          for fromExp in selected {
            for toExp in actualNext {
              predictor.observe(layer: layer, fromExpert: fromExp, toExpert: toExp, decay: 0.98)
            }
          }
        }
      }
    }

    let totalAccesses = hits + misses
    let hitRate = totalAccesses == 0 ? 1.0 : Double(hits) / Double(totalAccesses)
    let tokCount = max(1, traces.count)
    let coldMissesPerTok = Double(misses) / Double(tokCount)
    let ssdBytesPerTok = coldMissesPerTok * Double(expertBytes)
    let bandwidthBytesPerMs = max(1.0, nvmeBandwidthGBPerSec * 1_000_000.0)
    let predictedStallMsPerTok = coldMissesPerTok * perMissLatencyMs + (ssdBytesPerTok / bandwidthBytesPerMs)
    let sortedDist = reuseDistances.sorted()
    func quantile(_ q: Double) -> Int {
      guard !sortedDist.isEmpty else { return 0 }
      let idx = min(sortedDist.count - 1, max(0, Int(ceil(Double(sortedDist.count) * q)) - 1))
      return sortedDist[idx]
    }
    let worstEntry = missesByLayer.max { lhs, rhs in
      if lhs.value != rhs.value { return lhs.value < rhs.value }
      return lhs.key > rhs.key
    }
    let worstConcentration = misses == 0 ? 0.0 : Double(worstEntry?.value ?? 0) / Double(misses)
    let pPrecision = prefetchIssued == 0 ? 0.0 : Double(prefetchHits) / Double(prefetchIssued)
    let totalColdOpportunities = misses + prefetchHits
    let pRecall = totalColdOpportunities == 0 ? 0.0 : Double(prefetchHits) / Double(totalColdOpportunities)

    return SimulationReport(
      policy: policy.rawValue,
      residentPerLayer: clampedResident,
      totalExpertsPerLayer: totalExpertsPerLayer,
      layerCount: layers.count,
      tokenCount: traces.count,
      residentBytesSaved: savedBytes,
      totalAccesses: totalAccesses,
      hits: hits,
      misses: misses,
      hitRate: hitRate,
      coldMissesPerToken: coldMissesPerTok,
      uniqueExpertsPerLayer: uniqueByLayer,
      reuseDistanceP50: quantile(0.50),
      reuseDistanceP90: quantile(0.90),
      reuseDistanceP99: quantile(0.99),
      ssdBytesPerToken: ssdBytesPerTok,
      prefetchIssued: prefetchIssued,
      prefetchHits: prefetchHits,
      prefetchPrecision: pPrecision,
      prefetchRecall: pRecall,
      predictedStallMsPerToken: predictedStallMsPerTok,
      worstLayer: worstEntry?.key,
      worstLayerMissConcentration: worstConcentration,
      justifiedForDailyUse: hitRate >= minHitRate)
  }
}

// MARK: - Contiguous Page-Aligned Cold-Expert Triplet Store (AE18)

/// Packs cold `(gate / w1, up / w3, down / w2)` expert weight triplets into a single immutable
/// 4096-byte page-aligned file with SHA-256 verification and a bounded pool of reusable staging
/// buffers (zero per-miss heap churn; `specs/routed-expert-paging-prefetch-row-2293.md`).
final class NativeColdExpertTripletStore: @unchecked Sendable {
  static let pageAlignment = 4096
  static let packFileName = "cold_experts.triplets.bin"
  static let manifestFileName = "cold_experts.triplets.json"

  struct TripletInput: Sendable {
    let layer: Int
    let expert: Int
    let gate: Data
    let up: Data
    let down: Data
  }

  struct ManifestEntry: Codable, Equatable, Sendable {
    let layer: Int
    let expert: Int
    let offset: Int64
    let length: Int
    let gateBytes: Int
    let upBytes: Int
    let downBytes: Int
    let sha256: String
  }

  struct Manifest: Codable, Equatable, Sendable {
    let version: Int
    let pageAlignment: Int
    let entries: [ManifestEntry]
  }

  struct LoadedTriplet: Equatable, Sendable {
    let gate: Data
    let up: Data
    let down: Data
  }

  enum StoreError: Error, LocalizedError, Equatable {
    case emptyPack
    case duplicateExpert(layer: Int, expert: Int)
    case expertNotFound(layer: Int, expert: Int)
    case unalignedOffset(layer: Int, expert: Int, offset: Int64)
    case ioFailure(String)
    case digestMismatch(layer: Int, expert: Int)

    var errorDescription: String? {
      switch self {
      case .emptyPack: return "Cold-expert triplet pack requires at least one expert."
      case .duplicateExpert(let l, let e): return "Duplicate cold expert triplet \(l).\(e)."
      case .expertNotFound(let l, let e): return "Cold expert triplet \(l).\(e) is not in the pack."
      case .unalignedOffset(let l, let e, let off): return "Cold expert triplet \(l).\(e) offset \(off) is not \(pageAlignment)-byte aligned."
      case .ioFailure(let msg): return msg
      case .digestMismatch(let l, let e): return "Cold expert triplet \(l).\(e) failed SHA-256 verification."
      }
    }
  }

  let manifest: Manifest
  private let entriesByKey: [NativeRoutedExpertLayout.Expert: ManifestEntry]
  private let fd: Int32
  private let lock = NSLock()
  /// Bounded reusable staging pool so cold misses reuse pre-allocated buffers instead of
  /// allocating/freeing fresh buffers on every miss.
  private var stagingPool: [Data]
  private(set) var coldReads: Int = 0
  private(set) var bufferReuses: Int = 0
  private(set) var bytesRead: UInt64 = 0

  /// Writes an immutable 4096-byte page-aligned cold-expert triplet pack and JSON manifest into
  /// `directory`.
  @discardableResult
  static func writePack(triplets: [TripletInput], to directory: URL) throws -> Manifest {
    guard !triplets.isEmpty else { throw StoreError.emptyPack }
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let packURL = directory.appendingPathComponent(packFileName)
    let manifestURL = directory.appendingPathComponent(manifestFileName)

    var blob = Data()
    var entries: [ManifestEntry] = []
    var seen = Set<NativeRoutedExpertLayout.Expert>()
    let sorted = triplets.sorted { ($0.layer, $0.expert) < ($1.layer, $1.expert) }

    for item in sorted {
      let key = NativeRoutedExpertLayout.Expert(layer: item.layer, expert: item.expert)
      guard seen.insert(key).inserted else {
        throw StoreError.duplicateExpert(layer: item.layer, expert: item.expert)
      }
      let rem = blob.count % pageAlignment
      if rem != 0 {
        blob.append(Data(repeating: 0, count: pageAlignment - rem))
      }
      let offset = Int64(blob.count)
      var combined = Data()
      combined.reserveCapacity(item.gate.count + item.up.count + item.down.count)
      combined.append(item.gate)
      combined.append(item.up)
      combined.append(item.down)
      let digest = SHA256.hash(data: combined).map { String(format: "%02x", $0) }.joined()
      blob.append(combined)
      entries.append(ManifestEntry(
        layer: item.layer,
        expert: item.expert,
        offset: offset,
        length: combined.count,
        gateBytes: item.gate.count,
        upBytes: item.up.count,
        downBytes: item.down.count,
        sha256: digest))
    }

    let manifest = Manifest(version: 1, pageAlignment: pageAlignment, entries: entries)
    try blob.write(to: packURL, options: .atomic)
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    try encoder.encode(manifest).write(to: manifestURL, options: .atomic)
    return manifest
  }

  init(directory: URL, stagingPoolSlots: Int = 4) throws {
    let packURL = directory.appendingPathComponent(Self.packFileName)
    let manifestURL = directory.appendingPathComponent(Self.manifestFileName)
    guard let data = try? Data(contentsOf: manifestURL),
      let decoded = try? JSONDecoder().decode(Manifest.self, from: data),
      decoded.version == 1, !decoded.entries.isEmpty
    else {
      throw StoreError.ioFailure("Missing or unreadable \(Self.manifestFileName).")
    }
    var map: [NativeRoutedExpertLayout.Expert: ManifestEntry] = [:]
    var maxLen = 0
    for entry in decoded.entries {
      guard entry.offset >= 0, entry.offset % Int64(Self.pageAlignment) == 0 else {
        throw StoreError.unalignedOffset(layer: entry.layer, expert: entry.expert, offset: entry.offset)
      }
      let key = NativeRoutedExpertLayout.Expert(layer: entry.layer, expert: entry.expert)
      guard map.updateValue(entry, forKey: key) == nil else {
        throw StoreError.duplicateExpert(layer: entry.layer, expert: entry.expert)
      }
      maxLen = max(maxLen, entry.length)
    }
    let descriptor = open(packURL.path, O_RDONLY)
    guard descriptor >= 0 else {
      throw StoreError.ioFailure("Could not open \(packURL.path) for reading.")
    }
    self.fd = descriptor
    self.manifest = decoded
    self.entriesByKey = map
    let slots = max(1, stagingPoolSlots)
    self.stagingPool = (0 ..< slots).map { _ in Data(count: maxLen) }
  }

  deinit {
    close(fd)
  }

  func contains(layer: Int, expert: Int) -> Bool {
    entriesByKey[NativeRoutedExpertLayout.Expert(layer: layer, expert: expert)] != nil
  }

  /// Reads one contiguous cold `(gate, up, down)` triplet in a single `pread` into a recycled
  /// staging buffer and verifies its SHA-256 fail-closed before slicing out the 3 tensors.
  func loadTriplet(layer: Int, expert: Int) throws -> LoadedTriplet {
    let key = NativeRoutedExpertLayout.Expert(layer: layer, expert: expert)
    guard let entry = entriesByKey[key] else {
      throw StoreError.expertNotFound(layer: layer, expert: expert)
    }

    var buffer: Data = lock.withLock {
      if let reused = stagingPool.popLast() {
        bufferReuses += 1
        return reused
      }
      return Data(count: entry.length)
    }
    defer {
      lock.withLock {
        if stagingPool.count < 16 {
          stagingPool.append(buffer)
        }
      }
    }
    if buffer.count < entry.length {
      buffer.count = entry.length
    }
    let nread = buffer.withUnsafeMutableBytes { raw in
      pread(fd, raw.baseAddress, entry.length, off_t(entry.offset))
    }
    guard nread == entry.length else {
      throw StoreError.ioFailure("Short pread on cold expert \(layer).\(expert): got \(nread), expected \(entry.length).")
    }
    let slice = buffer.prefix(entry.length)
    let actualDigest = SHA256.hash(data: slice).map { String(format: "%02x", $0) }.joined()
    guard actualDigest == entry.sha256 else {
      throw StoreError.digestMismatch(layer: layer, expert: expert)
    }

    lock.withLock {
      coldReads += 1
      bytesRead += UInt64(entry.length)
    }
    let gEnd = entry.gateBytes
    let uEnd = gEnd + entry.upBytes
    let dEnd = uEnd + entry.downBytes
    return LoadedTriplet(
      gate: Data(slice[0 ..< gEnd]),
      up: Data(slice[gEnd ..< uEnd]),
      down: Data(slice[uEnd ..< dEnd]))
  }
}
