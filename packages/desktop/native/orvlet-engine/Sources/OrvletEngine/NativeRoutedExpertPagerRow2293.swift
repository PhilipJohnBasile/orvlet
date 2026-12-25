// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2293: routed-expert paging beside the DeepSeek V4.1 Engram tables
// (specs/orvlet-engine-deepinfer-rows-1691-1694.md, specs/orvlet-engine-hybrid-moe-lookaside.md).
//
// The V4.1 adapter already memory-maps its Engram tables (`NativeEngramTable`) and prefetches their
// rows. The routed experts were still expected resident: a 510 GB checkpoint cannot be. This file
// adds the missing half — a bounded, file-backed routed-expert store with a read-ahead — plus the
// admission that says how many experts may stay resident and which layers page. Engram tables keep
// their mmap path; the two stores are reported together so a load never counts the same byte twice.
//
// The store is deliberately Foundation/Darwin only: it moves bytes, not tensors. The MLX adapter
// (`NativeRoutedExpertPager.tensor(layer:expert:shape:)`) wraps a fetched buffer as an array, so the
// policy and the I/O are testable without weights or a GPU.

import Darwin
import Foundation

/// One file-backed piece of an expert: a byte range in one opened file.
struct NativeRoutedExpertSegment: Sendable, Equatable {
  let fileIndex: Int
  let offset: Int64
  let length: Int
}

/// Every tensor file an expert is made of, keyed by layer and expert id.
struct NativeRoutedExpertLayout: Sendable, Equatable {
  struct Expert: Hashable, Sendable {
    let layer: Int
    let expert: Int
  }

  let segments: [Expert: [NativeRoutedExpertSegment]]
  let files: [URL]
  let expertBytes: Int

  enum LayoutError: Error, LocalizedError, Equatable {
    case noIndex
    case invalidShard(String)
    case truncatedHeader(String)
    case duplicateTensor(String)
    case noRoutedExperts
    case expertSizeMismatch(Expert, expected: Int, found: Int)
    case expertOutOfRange(layer: Int, expert: Int, count: Int)

    var errorDescription: String? {
      switch self {
      case .noIndex: return "Routed-expert paging needs model.safetensors.index.json."
      case .invalidShard(let name): return "The checkpoint names an invalid shard \(name)."
      case .truncatedHeader(let name): return "\(name) has a truncated safetensors header."
      case .duplicateTensor(let name): return "The checkpoint lists tensor \(name) twice."
      case .noRoutedExperts: return "The checkpoint has no routed-expert tensors to page."
      case .expertSizeMismatch(let key, let expected, let found):
        return "Expert \(key.layer).\(key.expert) is \(found) bytes; the layer's experts are \(expected)."
      case .expertOutOfRange(let layer, let expert, let count):
        return "Layer \(layer) has \(count) routed experts; expert \(expert) is out of range."
      }
    }
  }

  /// Builds the page map from a safetensors index and each shard's header. Only headers are read.
  static func read(directory: URL) throws -> NativeRoutedExpertLayout {
    let indexURL = directory.appendingPathComponent("model.safetensors.index.json")
    guard let data = try? Data(contentsOf: indexURL),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let map = root["weight_map"] as? [String: String], !map.isEmpty
    else { throw LayoutError.noIndex }
    let shardNames = Set(map.values).sorted()
    var files: [URL] = []
    var fileIndex: [String: Int] = [:]
    var headers: [String: [String: (offset: Int64, length: Int)]] = [:]
    for name in shardNames {
      guard !name.isEmpty, !name.contains("/"), !name.contains("\\"), name.hasSuffix(".safetensors")
      else { throw LayoutError.invalidShard(name) }
      let url = directory.appendingPathComponent(name)
      fileIndex[name] = files.count
      files.append(url)
      headers[name] = try header(url: url)
    }
    var segments: [Expert: [NativeRoutedExpertSegment]] = [:]
    var sizes: [Int: Int] = [:]
    var layers = Set<Int>()
    for (name, shard) in map.sorted(by: { $0.key < $1.key }) {
      guard let key = parse(name) else { continue }
      guard let header = headers[shard]?[name], let index = fileIndex[shard] else {
        throw LayoutError.truncatedHeader(shard)
      }
      segments[key, default: []].append(
        NativeRoutedExpertSegment(fileIndex: index, offset: header.offset, length: header.length))
      if let previous = sizes[key.layer] {
        guard previous == header.length else {
          throw LayoutError.expertSizeMismatch(key, expected: previous, found: header.length)
        }
      } else {
        sizes[key.layer] = header.length
      }
      layers.insert(key.layer)
    }
    guard !segments.isEmpty else { throw LayoutError.noRoutedExperts }
    let expertBytes = sizes.values.max() ?? 0
    guard expertBytes > 0 else { throw LayoutError.noRoutedExperts }
    return Self(segments: segments, files: files, expertBytes: expertBytes)
  }

  /// `...layers.<n>.experts.<m>.<role>` -> (layer, expert), or nil for a non-expert tensor.
  static func parse(_ name: String) -> Expert? {
    guard let layers = name.range(of: #"(?:^|\.)layers\.(\d+)\."#, options: .regularExpression) else {
      return nil
    }
    let layerToken = name[layers].dropFirst(name[layers].hasPrefix(".") ? 8 : 7)
    guard let layer = Int(layerToken.prefix { $0.isNumber }) else { return nil }
    guard let experts = name.range(of: ".experts.") else { return nil }
    let rest = name[experts.upperBound...]
    guard let dot = rest.firstIndex(of: "."), let expert = Int(rest[..<dot]) else { return nil }
    return Expert(layer: layer, expert: expert)
  }

  /// Bounded header read: the eight-byte length, the JSON header, and each tensor's data range.
  private static func header(url: URL) throws -> [String: (offset: Int64, length: Int)] {
    let handle: FileHandle
    do { handle = try FileHandle(forReadingFrom: url) } catch {
      throw LayoutError.invalidShard(url.lastPathComponent)
    }
    defer { try? handle.close() }
    let prefix = handle.readData(ofLength: 8)
    guard prefix.count == 8 else { throw LayoutError.truncatedHeader(url.lastPathComponent) }
    var length: UInt64 = 0
    for (index, byte) in prefix.enumerated() { length |= UInt64(byte) << (8 * UInt64(index)) }
    guard length > 0, length <= 100_000_000,
      let json = try? handle.read(upToCount: Int(length)), json.count == Int(length),
      let root = try? JSONSerialization.jsonObject(with: json) as? [String: Any]
    else { throw LayoutError.truncatedHeader(url.lastPathComponent) }
    var output: [String: (offset: Int64, length: Int)] = [:]
    for (name, value) in root where name != "__metadata__" {
      guard let tensor = value as? [String: Any],
        let offsets = tensor["data_offsets"] as? [Int], offsets.count == 2,
        offsets[0] >= 0, offsets[1] >= offsets[0]
      else { continue }
      let start = Int64(8) + Int64(length) + Int64(offsets[0])
      output[name] = (start, offsets[1] - offsets[0])
    }
    return output
  }

  func expertCount(layer: Int) -> Int {
    Set(segments.keys.filter { $0.layer == layer }.map(\.expert)).count
  }

  /// The routed-expert bytes one layer holds, from the headers only.
  func layerBytes(_ layer: Int) -> UInt64 {
    segments.filter { $0.key.layer == layer }
      .values.reduce(0) { $0 + UInt64($1.reduce(0) { $0 + $1.length }) }
  }
}

/// A bounded, file-backed routed-expert store. Each expert's segments are read with `pread` into a
/// cached buffer; the cache is bounded by whole experts, evicts least-recently-used entries, and
/// counts hits, misses, bytes, evictions and read-ahead hits. An expert is never replaced by zeros:
/// a read failure throws and the caller falls back to ordinary error handling.
final class NativeRoutedExpertPager: @unchecked Sendable {
  struct Telemetry: Equatable, Sendable {
    var hits = 0
    var misses = 0
    var bytesRead: UInt64 = 0
    var evictions = 0
    var prefetched = 0
    var prefetchHits = 0
    var stalls = 0
    var stallSeconds = 0.0
  }

  enum PagerError: Error, LocalizedError, Equatable {
    case capacityBelowOneExpert(capacity: UInt64, expert: Int)
    case segmentOutOfRange(expert: NativeRoutedExpertLayout.Expert, file: String)
    case expertNotFound(layer: Int, expert: Int)

    var errorDescription: String? {
      switch self {
      case .capacityBelowOneExpert(let capacity, let expert):
        return "A routed-expert cache of \(capacity) bytes cannot hold one \(expert)-byte expert."
      case .segmentOutOfRange(let expert, let file):
        return "Expert \(expert.layer).\(expert.expert) names bytes outside \(file)."
      case .expertNotFound(let layer, let expert):
        return "The checkpoint has no routed expert \(layer).\(expert)."
      }
    }
  }

  let layout: NativeRoutedExpertLayout
  let capacityBytes: UInt64
  let prefetchDepth: Int
  private let descriptors: [Int32]
  private let lock = NSLock()
  private var cache: [NativeRoutedExpertLayout.Expert: Data] = [:]
  private var policy: NativeExpertLRUPolicy
  private var pending: [NativeRoutedExpertLayout.Expert: DispatchGroup] = [:]
  private var prefetched: Set<NativeRoutedExpertLayout.Expert> = []
  private var telemetryValue = Telemetry()
  private let queue = DispatchQueue(label: "orvlet.routed-expert.prefetch", qos: .userInitiated,
    attributes: .concurrent)

  /// Opens every shard once. `capacityBytes` is rounded down to whole experts.
  init(layout: NativeRoutedExpertLayout, capacityBytes: UInt64, prefetchDepth: Int = 1) throws {
    guard capacityBytes >= UInt64(layout.expertBytes) else {
      throw PagerError.capacityBelowOneExpert(capacity: capacityBytes, expert: layout.expertBytes)
    }
    var opened: [Int32] = []
    for file in layout.files {
      let descriptor = open(file.path, O_RDONLY)
      guard descriptor >= 0 else {
        for descriptor in opened { close(descriptor) }
        throw NativeRoutedExpertLayout.LayoutError.invalidShard(file.lastPathComponent)
      }
      var info = stat()
      guard fstat(descriptor, &info) == 0, info.st_size > 0 else {
        close(descriptor)
        for descriptor in opened { close(descriptor) }
        throw NativeRoutedExpertLayout.LayoutError.invalidShard(file.lastPathComponent)
      }
      opened.append(descriptor)
    }
    descriptors = opened
    self.layout = layout
    self.capacityBytes = capacityBytes / UInt64(layout.expertBytes) * UInt64(layout.expertBytes)
    self.prefetchDepth = max(1, min(prefetchDepth, 8))
    self.policy = NativeExpertLRUPolicy(
      capacity: Int(self.capacityBytes / UInt64(layout.expertBytes)))
  }

  deinit { for descriptor in descriptors { close(descriptor) } }

  var telemetry: Telemetry { lock.withLock { telemetryValue } }
  var residentExperts: Int { lock.withLock { cache.count } }
  var slots: Int { Int(capacityBytes / UInt64(layout.expertBytes)) }

  /// Starts reading `experts` in the background, capped by the prefetch depth. A prefetch that the
  /// forward does not use is simply evicted first; it never changes the bytes a routed call reads.
  func prefetch(layer: Int, experts: [Int]) {
    let keys = experts.prefix(prefetchDepth).compactMap { expert -> NativeRoutedExpertLayout.Expert? in
      let key = NativeRoutedExpertLayout.Expert(layer: layer, expert: expert)
      return layout.segments[key] == nil ? nil : key
    }
    for key in keys {
      if lock.withLock({ cache[key] != nil || pending[key] != nil }) { continue }
      let group = DispatchGroup()
      group.enter()
      lock.withLock { pending[key] = group }
      queue.async { [weak self] in
        defer { group.leave() }
        guard let self else { return }
        if let data = try? self.read(key) {
          self.lock.withLock {
            self.pending.removeValue(forKey: key)
            self.prefetched.insert(key)
            self.store(key, data, prefetched: true)
            self.telemetryValue.prefetched += 1
          }
        } else {
          _ = self.lock.withLock { self.pending.removeValue(forKey: key) }
        }
      }
    }
  }

  /// The bytes of one expert. A prefetch in flight is waited for; a miss reads the segments
  /// synchronously and counts a stall.
  func expert(layer: Int, expert: Int) throws -> Data {
    let key = NativeRoutedExpertLayout.Expert(layer: layer, expert: expert)
    guard layout.segments[key] != nil else {
      throw PagerError.expertNotFound(layer: layer, expert: expert)
    }
    if let ready = lock.withLock({ cache[key] }) {
      lock.withLock {
        telemetryValue.hits += 1
        if prefetched.remove(key) != nil { telemetryValue.prefetchHits += 1 }
        policy.promote(key)
      }
      return ready
    }
    if let group = lock.withLock({ pending[key] }) {
      group.wait()
      if let ready = lock.withLock({ cache[key] }) {
        lock.withLock {
          telemetryValue.hits += 1
          if prefetched.remove(key) != nil { telemetryValue.prefetchHits += 1 }
          policy.promote(key)
        }
        return ready
      }
    }
    let started = Date()
    let data = try read(key)
    lock.withLock {
      telemetryValue.misses += 1
      telemetryValue.stalls += 1
      telemetryValue.stallSeconds += Date().timeIntervalSince(started)
      telemetryValue.bytesRead += UInt64(data.count)
      store(key, data)
    }
    return data
  }

  /// Reads an expert's segments into one buffer, verifying every range against the file.
  private func read(_ key: NativeRoutedExpertLayout.Expert) throws -> Data {
    guard let segments = layout.segments[key] else {
      throw PagerError.expertNotFound(layer: key.layer, expert: key.expert)
    }
    var output = Data()
    output.reserveCapacity(layout.expertBytes)
    for segment in segments {
      var bytes = [UInt8](repeating: 0, count: segment.length)
      let descriptor = descriptors[segment.fileIndex]
      let file = layout.files[segment.fileIndex]
      var info = stat()
      guard fstat(descriptor, &info) == 0,
        segment.offset >= 0, Int64(segment.length) <= info.st_size - segment.offset
      else { throw PagerError.segmentOutOfRange(expert: key, file: file.lastPathComponent) }
      let read = bytes.withUnsafeMutableBytes { buffer in
        pread(descriptor, buffer.baseAddress, segment.length, off_t(segment.offset))
      }
      guard read == segment.length else {
        throw PagerError.segmentOutOfRange(expert: key, file: file.lastPathComponent)
      }
      output.append(contentsOf: bytes)
    }
    return output
  }

  /// Inserts under the lock. The shared policy decides eviction order: read-ahead entries leave
  /// before demand entries, then least recently used. The caller holds the lock.
  private func store(
    _ key: NativeRoutedExpertLayout.Expert, _ data: Data, prefetched: Bool = false
  ) {
    cache[key] = data
    for evicted in policy.insert(key, prefetched: prefetched) where evicted != key {
      cache.removeValue(forKey: evicted)
      self.prefetched.remove(evicted)
      telemetryValue.evictions += 1
    }
  }
}

// MARK: - DeepSeek V4.1 admission

/// How a DeepSeek V4.1 checkpoint splits between mapped Engram tables and paged routed experts.
/// Parsed from `config.json` before any weight is mapped; refuses a checkpoint that declares MoE
/// layers without an expert geometry, or a budget that cannot hold one expert.
struct NativeDeepseekRoutedExpertPagingPlan: Sendable, Equatable {
  let routedExperts: Int
  let topK: Int
  let moeLayers: [Int]
  let expertBytes: UInt64
  let capacityBytes: UInt64
  let residentSlots: Int
  let prefetchDepth: Int
  /// Engram tables stay memory-mapped; this is what they cost as table bytes (rows × heads × dim × 4).
  let engramMappedBytes: UInt64

  enum PlanError: Error, LocalizedError, Equatable {
    case notDeepseekV41
    case noRoutedExperts
    case expertOutOfRange(Int)
    case capacityBelowOneExpert(capacity: UInt64, expert: UInt64)

    var errorDescription: String? {
      switch self {
      case .notDeepseekV41: return "This configuration is not model_type deepseek_v41."
      case .noRoutedExperts: return "The DeepSeek V4.1 configuration declares no routed experts."
      case .expertOutOfRange(let layer):
        return "The DeepSeek V4.1 configuration names MoE layer \(layer), which is outside the model's layer range."
      case .capacityBelowOneExpert(let capacity, let expert):
        return "A \(capacity)-byte routed-expert budget cannot hold one \(expert)-byte expert."
      }
    }
  }

  /// `budgetBytes` is what the memory budget leaves after dense weights, KV and Engram tables. The
  /// plan takes whole experts only.
  static func read(configuration: Data, expertBytes: UInt64, budgetBytes: UInt64) throws
    -> NativeDeepseekRoutedExpertPagingPlan
  {
    guard let root = try? JSONSerialization.jsonObject(with: configuration) as? [String: Any],
      (root["model_type"] as? String) == "deepseek_v41"
    else { throw PlanError.notDeepseekV41 }
    let text = root["text_config"] as? [String: Any] ?? root
    func int(_ keys: [String]) -> Int? {
      for key in keys {
        if let value = text[key] as? Int, value > 0 { return value }
      }
      return nil
    }
    guard let experts = int(["n_routed_experts", "num_local_experts", "num_experts", "moe_num_experts"]),
      let topK = int(["num_experts_per_tok", "num_experts_per_token", "moe_top_k"]), topK <= experts
    else { throw PlanError.noRoutedExperts }
    let layers: [Int]
    if let ids = text["moe_layer_ids"] as? [Int] {
      layers = ids
    } else if let first = text["first_k_dense_replace"] as? Int {
      let total = (text["num_hidden_layers"] as? Int) ?? first
      // A dense prefix longer than the model would make an invalid range; refuse the declaration
      // instead of trapping on it.
      guard first >= 0, first <= total else { throw PlanError.noRoutedExperts }
      layers = Array(first..<total)
    } else {
      layers = Array(0..<(text["num_hidden_layers"] as? Int ?? 0))
    }
    guard !layers.isEmpty else { throw PlanError.noRoutedExperts }
    for layer in layers where layer < 0 || layer >= (text["num_hidden_layers"] as? Int ?? Int.max) {
      throw PlanError.expertOutOfRange(layer)
    }
    guard budgetBytes >= expertBytes, expertBytes > 0 else {
      throw PlanError.capacityBelowOneExpert(capacity: budgetBytes, expert: expertBytes)
    }
    var engram: UInt64 = 0
    if let ids = text["engram_layer_ids"] as? [Int], !ids.isEmpty,
      let heads = text["engram_n_heads"] as? Int,
      let dim = text["engram_head_dim"] as? Int
    {
      let rows: [Int]
      if let perLayer = text["engram_num_embeddings"] as? [Int] {
        rows = perLayer
      } else if let single = text["engram_num_embeddings"] as? Int {
        rows = [single]
      } else {
        rows = []
      }
      if rows.count == 1 {
        engram = UInt64(ids.count) &* UInt64(rows[0]) &* UInt64(heads) &* UInt64(dim) &* 4
      } else if rows.count == ids.count {
        engram = rows.reduce(UInt64(0)) { $0 &+ UInt64($1) } &* UInt64(heads) &* UInt64(dim) &* 4
      }
    }
    let slots = Int(budgetBytes / expertBytes)
    return Self(
      routedExperts: experts, topK: topK, moeLayers: layers.sorted(), expertBytes: expertBytes,
      capacityBytes: UInt64(slots) * expertBytes, residentSlots: slots,
      prefetchDepth: min(max(topK, 1), 4), engramMappedBytes: engram)
  }

  /// The layer's experts a prefill chunk may touch: every expert, because a chunk can route to all.
  func prefillExperts(layer: Int) -> [Int] { Array(0..<routedExperts) }
}
