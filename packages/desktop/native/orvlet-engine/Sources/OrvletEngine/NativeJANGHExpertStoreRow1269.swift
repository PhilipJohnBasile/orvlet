// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Bounded routed-expert store for JANGH banks loaded beyond the resident budget (row 1269,
/// specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "Beyond the resident budget").
///
/// Memory-mapped banks cannot stream on their own: Metal keeps every page of a no-copy buffer
/// wired once a command buffer used it, so a model whose banks the GPU reads ends up wired in
/// full whatever the budget says. A streaming load therefore drops the mapped banks before the
/// first forward and serves each routed call from this store instead. The store reads one
/// expert's six bank rows (gate, up and down codes and scales) with `pread` from private APFS
/// clones of the shard files opened with `F_NOCACHE` directly into a slot of a preallocated pool
/// (one MLX array per bank row, `[slots] + row shape`, per group of layers whose banks share one
/// shape; mixed-precision packs have several), keeps slots in least-recently-used order
/// bounded by `capacityBytes`, and maps the call's expert ids onto slot ids (row 1547). The kernels
/// then run unchanged on the pool as their bank: nothing is copied or stacked per call.
final class NativeJANGHExpertStore: @unchecked Sendable {
  struct Statistics: Codable, Sendable, Equatable {
    var capacityBytes: UInt64
    var residentBytes: UInt64
    var residentExperts: Int
    var hits: UInt64
    var misses: UInt64
    var readBytes: UInt64
    var evictions: UInt64
    /// Experts read ahead from the next layer's router prediction (row 1547), and how many of them
    /// a routed call then used.
    var prefetchedExperts: UInt64? = nil
    var prefetchHits: UInt64? = nil
    /// Slots held as decode-hot (row 2249): experts that were hit at least once and are not
    /// evicted by a one-touch prompt sweep while unprotected slots exist.
    var protectedExperts: Int? = nil
    /// Experts held by the atlas pin plan (row 1726): resident and never evicted.
    var pinnedExperts: Int? = nil
    /// Row 2767: the learned plan in force, the pinned experts read before the first request and
    /// the experts that entered the cache as decode-hot because the plan ranks them next.
    var learnedPlan: String? = nil
    var prewarmedExperts: UInt64? = nil
    var learnedHotAdmissions: UInt64? = nil
  }

  /// How the slot pools choose a victim (row 2249, specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md,
  /// "Scan-resistant expert cache"). `scanResistant` is the default: an expert hit at least once is
  /// protected, new experts enter probation, and a miss evicts probation first. A prompt sweep reads
  /// every expert once, so it only churns probation and leaves the decode-hot set resident. `lru` is
  /// the earlier single-list policy, kept for comparison (`ORVLET_ENGINE_EXPERT_CACHE_POLICY=lru`).
  enum ReplacementPolicy: String, Sendable {
    case scanResistant = "scan-resistant"
    case lru

    static var fromEnvironment: ReplacementPolicy {
      ProcessInfo.processInfo.environment["ORVLET_ENGINE_EXPERT_CACHE_POLICY"] == "lru" ? .lru : .scanResistant
    }
  }

  /// Architectures whose routed experts are `NativeJANGHExperts` modules.
  static let supportedModelTypes: Set<String> = ["naive_n05_flash"]
  static let projectionNames = ["gate_proj", "up_proj", "down_proj"]

  private struct TensorLocation {
    let descriptor: Int32
    let offset: Int64
    let experts: Int
    let expertShape: [Int]
    let dtype: DType
    var expertBytes: Int { expertShape.reduce(1, *) * dtype.size }
    var fullShape: [Int] { [experts] + expertShape }
  }

  private struct Key: Hashable {
    let layer: Int
    let expert: UInt32
  }

  /// The slot pool of one group of layers whose six bank rows share shapes and types: one array per
  /// row and its base address, slots in least-recently-used order (an intrusive list, head oldest).
  /// Rows are written in place only while no GPU command uses the slot (see `fetch`).
  private final class SlotPool {
    let rowShapes: [[Int]]
    let rowTypes: [DType]
    let rowBytes: [Int]
    let expertBytes: Int
    /// Every routed-expert byte of the group's layers, and one layer's.
    var totalBytes: UInt64 = 0
    var layerBytes: UInt64 = 0
    var arrays: [MLXArray] = []
    var pointers: [UnsafeMutableRawPointer] = []
    var keys: [Key?] = []
    var use: [UInt64] = []
    var previous: [Int] = []
    var next: [Int] = []
    /// Decode-hot slots (row 2249). New experts enter probation (`false`); a hit promotes.
    var protected: [Bool] = []
    var protectedCount = 0
    /// Atlas pin plan (row 1726): the experts this pool never evicts, and which slots hold one.
    var pinKeys = Set<Key>()
    /// Learned plan (row 2767): experts that enter the cache as decode-hot instead of probation.
    var hotKeys = Set<Key>()
    var pinned: [Bool] = []
    var pinnedCount = 0
    var head = -1, tail = -1
    var slotOf: [Key: Int] = [:]
    var free: [Int] = []
    var slots: Int { keys.count }

    init(rowShapes: [[Int]], rowTypes: [DType], rowBytes: [Int]) {
      self.rowShapes = rowShapes; self.rowTypes = rowTypes; self.rowBytes = rowBytes
      expertBytes = rowBytes.reduce(0, +)
    }

    func allocate(slots: Int) {
      arrays = (0..<rowShapes.count).map { MLXArray.zeros([slots] + rowShapes[$0], dtype: rowTypes[$0]) }
      eval(arrays)
      pointers = arrays.map { array in
        UnsafeMutableRawPointer(mutating: array.asData(access: .noCopy).data.withUnsafeBytes { $0.baseAddress! })
      }
      keys = Array(repeating: nil, count: slots)
      use = Array(repeating: 0, count: slots)
      previous = Array(repeating: -1, count: slots)
      next = Array(repeating: -1, count: slots)
      protected = Array(repeating: false, count: slots)
      protectedCount = 0
      pinned = Array(repeating: false, count: slots)
      pinnedCount = 0
      free = Array((0..<slots).reversed())
    }

    /// The most slots that may stay protected: three quarters, so one quarter of the pool is
    /// always evictable probation and a fully hot cache still admits a new expert.
    var protectedLimit: Int { max(1, slots * 3 / 4) }

    /// Promotes a hit to protected, demoting the oldest protected slot when the limit is reached.
    /// Callers hold the store lock and have just unlinked/linked the slot at the tail.
    func protect(_ slot: Int) {
      if protected[slot] { return }
      if protectedCount >= protectedLimit {
        var candidate = head
        while candidate >= 0, !protected[candidate] { candidate = next[candidate] }
        if candidate >= 0, candidate != slot {
          protected[candidate] = false
          protectedCount -= 1
        }
      }
      protected[slot] = true
      protectedCount += 1
    }

    /// Clears the protected mark of a slot that is being reused or freed.
    func unprotect(_ slot: Int) {
      if protected[slot] {
        protected[slot] = false
        protectedCount -= 1
      }
    }

    func unlink(_ slot: Int) {
      let before = previous[slot], after = next[slot]
      if before >= 0 { next[before] = after } else { head = after }
      if after >= 0 { previous[after] = before } else { tail = before }
      previous[slot] = -1; next[slot] = -1
    }

    func append(_ slot: Int) {
      previous[slot] = tail; next[slot] = -1
      if tail >= 0 { next[tail] = slot } else { head = slot }
      tail = slot
    }

    /// Inserts at the cold end: a read-ahead the next call does not use is evicted first.
    func prepend(_ slot: Int) {
      next[slot] = head; previous[slot] = -1
      if head >= 0 { previous[head] = slot } else { tail = slot }
      head = slot
    }
  }

  private(set) var capacityBytes: UInt64
  /// The cache floor admission requires: one whole layer of every bank-shape group. A prefill
  /// call can route to all of a layer's experts, so a smaller cache cannot serve it.
  let minimumCapacityBytes: UInt64
  /// The largest single layer's six banks (all experts): a prefill call can route to every one.
  let maximumLayerBytes: UInt64
  /// Every routed-expert byte the store can read.
  let totalBytes: UInt64
  private let locations: [Int: [TensorLocation]]
  private let descriptors: [Int32]
  /// Each opened shard's file name and private clone, for integrity verification (row 1547).
  let shards: [NativeExpertShardVerification.Shard]
  /// Diagnostic routing trace (row 1547 profiling): only when `ORVLET_ENGINE_EXPERT_TRACE` names a
  /// file. Each routed call appends its layer, token count, host-sync and fetch time, misses and ids.
  private let trace = NativeExpertRoutingTrace.fromEnvironment()
  private let lock = NSLock()
  /// Row 2249: which slot a miss evicts. Fixed for the store's life.
  private let policy: ReplacementPolicy
  /// Layers grouped by bank shape; each group has its own slot pool.
  private let groups: [SlotPool]
  private let groupOf: [Int: Int]
  private var allocated = false
  /// Slot of each (layer, expert) on the GPU, `[layers, experts]`, so a call's ids are mapped onto
  /// pool slots by a gather instead of a host-built array (which costs a fresh buffer per call).
  /// Rows are written in place under the same rule as the pool.
  private var slotTable: MLXArray?
  private var slotTablePointer: UnsafeMutablePointer<UInt32>?
  private let tableExperts: Int
  /// Admission for cache beyond the streaming reservation (`expand`), held for the store's life.
  private var extraLease: NativeMemoryLease?
  private var clock: UInt64 = 0
  private var stats: Statistics
  /// Read-ahead (row 1547): each streamed layer's router, the reads in flight, and the read-ahead
  /// experts not yet used. `ORVLET_ENGINE_EXPERT_PREFETCH=0` turns it off for comparison.
  static let prefetchEnabled = ProcessInfo.processInfo.environment["ORVLET_ENGINE_EXPERT_PREFETCH"] != "0"
  /// This store's read-ahead switch. The production value is the environment's (row 1547); a store
  /// built for comparison or a test may pass `prefetch: false` (row 2151 A/B), and every read-ahead
  /// path then behaves exactly as if `ORVLET_ENGINE_EXPERT_PREFETCH=0` at launch.
  let prefetchEnabled: Bool
  /// How many streamed layers ahead one decode call predicts and reads (row 1547): each prediction
  /// applies that layer's router to this call's input, all in the call's one synchronization.
  /// `ORVLET_ENGINE_EXPERT_PREFETCH_DEPTH` (1-4) overrides the default.
  static let prefetchDepth: Int = {
    guard let value = ProcessInfo.processInfo.environment["ORVLET_ENGINE_EXPERT_PREFETCH_DEPTH"].flatMap(Int.init) else {
      return defaultPrefetchDepth
    }
    return min(max(value, 1), 4)
  }()
  static let defaultPrefetchDepth = 1
  private var routers: [Int: NativeNaiveN05Router] = [:]
  private var nextLayer: [Int: Int] = [:]
  private let prefetchQueue = DispatchQueue(label: "orvlet.expert-prefetch", qos: .userInitiated, attributes: .concurrent)
  /// Reads in flight per target layer: a call waits only for its own layer's read-ahead, so reads
  /// for later layers keep running behind its compute.
  private var prefetchReads: [Int: DispatchGroup] = [:]
  private var prefetchFailures = ParallelFailures()
  private var prefetchedKeys = Set<Key>()
  /// Row 2767: this load's learned-residency session (counts, and the plan when it is in force),
  /// the read-ahead depth in force and the pinned experts to read before the first request.
  private var learned: NativeLearnedResidency.Session?
  private var prefetchDepthInForce = NativeJANGHExpertStore.prefetchDepth
  private var prewarmOrder: [Key] = []
  /// Bytes of pinned experts read at load: `ORVLET_ENGINE_LEARNED_PREWARM_GB` (0 turns it off),
  /// else a quarter of the cache and at most 8 GiB.
  static let prewarmLimitBytes: UInt64? = ProcessInfo.processInfo.environment["ORVLET_ENGINE_LEARNED_PREWARM_GB"]
    .flatMap(Double.init).map { UInt64(max(0, min($0, 512)) * Double(1 << 30)) }

  /// Whether a decoded configuration is a JANGH streaming pack this store owns: a model type it
  /// serves whose quantization block declares the JANGH codebook format. The oQ and low-bit
  /// admissions use it to leave those packs to this store instead of judging their per-expert
  /// formats as MLX affine layouts (row 2658).
  static func admits(configuration: [String: Any]) -> Bool {
    guard let modelType = configuration["model_type"] as? String, supportedModelTypes.contains(modelType),
      let data = try? JSONSerialization.data(withJSONObject: configuration)
    else { return false }
    return NativeJANGHFormatContract.declaresCustomFormat(configuration: data, sidecar: nil)
  }

  /// Whether a model directory's routed experts can stream through this store: a supported
  /// architecture that declares JANGH banks. Other mixture-of-experts packs are refused when they
  /// do not fit, instead of being admitted on a promise the GPU would not keep.
  static func supports(directory: URL) -> Bool {
    guard let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let type = root["model_type"] as? String, supportedModelTypes.contains(type)
    else { return false }
    let sidecar = try? Data(contentsOf: directory.appendingPathComponent("jang_config.json"))
    return NativeJANGHFormatContract.declaresCustomFormat(configuration: data, sidecar: sidecar)
  }

  /// The cache a streaming load may hold: the routed-expert part of the streaming reservation
  /// (`NativeExpertStreaming.streamingWeightBytes`). The pool has no per-call compact banks, so
  /// nothing else is set aside; it must hold one whole layer, which a prefill call can route to.
  static func capacity(streamableBytes: UInt64, maximumLayerBytes: UInt64) -> UInt64 {
    let floor = streamableBytes / NativeExpertStreaming.workingSetFraction
    return floor >= maximumLayerBytes ? floor : 0
  }

  /// Opens private clones of the shards that hold `layers`' banks. Nothing is read beyond the
  /// safetensors headers.
  init(directory: URL, layers: [Int], streamableBytes: UInt64,
    policy: ReplacementPolicy = .fromEnvironment, prefetch: Bool? = nil) throws {
    prefetchEnabled = prefetch ?? Self.prefetchEnabled
    let index = directory.appendingPathComponent("model.safetensors.index.json")
    guard let data = try? Data(contentsOf: index),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let weightMap = root["weight_map"] as? [String: String]
    else { throw Self.invalid("Expert streaming needs model.safetensors.index.json.") }
    var opened: [String: (descriptor: Int32, dataStart: Int64, headers: [String: [String: Any]])] = [:]
    var descriptors: [Int32] = []
    var locations: [Int: [TensorLocation]] = [:]
    do {
      for layer in layers {
        var layerLocations: [TensorLocation] = []
        for projection in Self.projectionNames {
          let module = "model.layers.\(layer).mlp.switch_mlp.\(projection)"
          for suffix in [NativeJANGHFormatContract.packedSuffix, NativeJANGHFormatContract.scalesSuffix] {
            let name = module + suffix
            guard let file = weightMap[name], !file.contains("/"), file.hasSuffix(".safetensors") else {
              throw Self.invalid("The index does not name a shard for \(name).")
            }
            if opened[file] == nil {
              let shard = try Self.openClone(directory: directory, file: file)
              descriptors.append(shard.descriptor)
              opened[file] = shard
            }
            let shard = opened[file]!
            guard let entry = shard.headers[name], let dtypeName = entry["dtype"] as? String,
              let shape = entry["shape"] as? [Int], let offsets = entry["data_offsets"] as? [Int],
              offsets.count == 2, offsets[0] >= 0, offsets[1] > offsets[0], shape.count >= 2,
              shape.allSatisfy({ $0 > 0 })
            else { throw Self.invalid("Invalid safetensors entry for \(name).") }
            let dtype: DType
            switch dtypeName {
            case "U32": dtype = .uint32
            case "F16": dtype = .float16
            default: throw Self.invalid("Unexpected \(dtypeName) bank \(name).")
            }
            let location = TensorLocation(
              descriptor: shard.descriptor, offset: shard.dataStart + Int64(offsets[0]),
              experts: shape[0], expertShape: Array(shape.dropFirst()), dtype: dtype)
            guard location.expertBytes * location.experts == offsets[1] - offsets[0] else {
              throw Self.invalid("Bank \(name) bytes do not match its shape.")
            }
            layerLocations.append(location)
          }
        }
        guard Set(layerLocations.map(\.experts)).count == 1 else {
          throw Self.invalid("Layer \(layer) banks disagree on the expert count.")
        }
        locations[layer] = layerLocations
      }
    } catch {
      for descriptor in descriptors { close(descriptor) }
      throw error
    }
    // Layers whose six rows agree in shape and type share one slot pool.
    var pools: [SlotPool] = []
    var groupOf: [Int: Int] = [:]
    for layer in locations.keys.sorted() {
      let rows = locations[layer]!
      guard rows.count == 6 else {
        for descriptor in descriptors { close(descriptor) }
        throw Self.invalid("Layer \(layer) has no streamable banks.")
      }
      let shapes = rows.map(\.expertShape), types = rows.map(\.dtype)
      var index = pools.firstIndex { $0.rowShapes == shapes && $0.rowTypes == types } ?? -1
      if index < 0 {
        pools.append(SlotPool(rowShapes: shapes, rowTypes: types, rowBytes: rows.map(\.expertBytes)))
        index = pools.count - 1
      }
      let bytes = UInt64(rows.reduce(0) { $0 + $1.expertBytes * $1.experts })
      pools[index].totalBytes += bytes
      pools[index].layerBytes = max(pools[index].layerBytes, bytes)
      groupOf[layer] = index
    }
    groups = pools
    self.groupOf = groupOf
    self.policy = policy
    tableExperts = locations.values.first?.first?.experts ?? 0
    self.locations = locations
    self.descriptors = descriptors
    shards = opened.map { NativeExpertShardVerification.Shard(name: $0.key, descriptor: $0.value.descriptor) }
      .sorted { $0.name < $1.name }
    let layerBytes = locations.values.map { $0.reduce(UInt64(0)) { $0 + UInt64($1.expertBytes * $1.experts) } }
    maximumLayerBytes = layerBytes.max() ?? 0
    totalBytes = layerBytes.reduce(0, +)
    capacityBytes = Self.capacity(streamableBytes: streamableBytes, maximumLayerBytes: maximumLayerBytes)
    // Every group must hold one whole layer, which a prefill call can route to.
    let floor = pools.reduce(UInt64(0)) { $0 + $1.layerBytes }
    minimumCapacityBytes = floor
    if capacityBytes < floor { capacityBytes = 0 }
    stats = Statistics(
      capacityBytes: capacityBytes, residentBytes: 0, residentExperts: 0, hits: 0, misses: 0,
      readBytes: 0, evictions: 0)
    guard capacityBytes >= floor, capacityBytes > 0 else {
      for descriptor in descriptors { close(descriptor) }
      throw CoreFailure(
        code: "unavailable_capability",
        message: "The memory budget is too small to stream this model's experts: one layer of each bank shape needs \(NativeMemoryShortfall.format(floor)) of cache.")
    }
  }

  deinit {
    for descriptor in descriptors { close(descriptor) }
  }

  func statistics() -> Statistics { lock.withLock { stats } }

  /// Slots the pools hold together (whole experts); before allocation, what they would hold.
  var slotCount: Int { lock.withLock { allocated ? groups.reduce(0) { $0 + $1.slots } : plan().reduce(0, +) } }

  /// The largest expert of any group (the unit `expand` callers round to).
  var expertBytes: Int { groups.map(\.expertBytes).max() ?? 0 }

  /// Grows the cache by `bytes` before the pools exist, under `lease` (the governor's admission for
  /// those bytes), which the store holds until it is released.
  func expand(by bytes: UInt64, lease: NativeMemoryLease) {
    lock.withLock {
      precondition(!allocated, "The expert pools are already allocated.")
      capacityBytes += bytes
      stats.capacityBytes = capacityBytes
      extraLease = lease
    }
  }

  /// Each group's slots: one whole layer first, then the rest of the capacity in proportion to the
  /// group's remaining routed bytes, never more than all of its experts.
  private func plan() -> [Int] {
    let base = groups.map(\.layerBytes)
    let spare = capacityBytes > base.reduce(0, +) ? capacityBytes - base.reduce(0, +) : 0
    let rest = zip(groups, base).map { $0.totalBytes - $1 }
    let restTotal = rest.reduce(0, +)
    return groups.indices.map { index in
      let share = restTotal == 0 ? 0 : UInt64((Double(spare) * Double(rest[index]) / Double(restTotal)).rounded(.down))
      let bytes = min(base[index] + share, groups[index].totalBytes)
      return Int(bytes / UInt64(groups[index].expertBytes))
    }
  }

  /// Read-ahead routers by layer; each layer's successor is the next streamed layer.
  func attach(routers: [Int: NativeNaiveN05Router]) {
    lock.withLock {
      self.routers = routers
      let layers = groupOf.keys.sorted()
      for (layer, next) in zip(layers, layers.dropFirst()) { nextLayer[layer] = next }
    }
  }

  /// Allocates the slot pools. Called once before the first forward; a later routed call
  /// allocates them if nothing did.
  func allocatePool() {
    lock.withLock { ensurePool() }
    prewarmLearnedPins()
  }

  /// Row 2767: binds this load's learned-residency session before the pools exist. The session
  /// records every routed call; its plan is applied when the pools are allocated.
  func attach(learned session: NativeLearnedResidency.Session?) {
    lock.withLock {
      precondition(!allocated, "The expert pools are already allocated.")
      learned = session
    }
  }

  /// Reads the plan's pinned experts into free slots on the read-ahead queue, hottest first, up to
  /// the pre-warm budget. A routed call waits for its own layer's reads exactly as it waits for
  /// read-ahead; pinned slots are never chosen as victims, so no kernel reads a slot being written.
  private func prewarmLearnedPins() {
    var reads: [(layer: Int, slot: Int, expert: UInt32, group: SlotPool, reading: DispatchGroup)] = []
    lock.withLock {
      guard !prewarmOrder.isEmpty else { return }
      let limit = Self.prewarmLimitBytes ?? min(capacityBytes / 4, UInt64(8) << 30)
      var used: UInt64 = 0
      for key in prewarmOrder {
        guard let index = groupOf[key.layer] else { continue }
        let group = groups[index]
        guard used + UInt64(group.expertBytes) <= limit else { break }
        guard group.slotOf[key] == nil, let slot = group.free.popLast() else { continue }
        group.keys[slot] = key
        group.slotOf[key] = slot
        group.use[slot] = 0
        group.prepend(slot)
        group.pinned[slot] = true
        group.pinnedCount += 1
        used += UInt64(group.expertBytes)
        stats.residentBytes &+= UInt64(group.expertBytes)
        stats.readBytes &+= UInt64(group.expertBytes)
        stats.prewarmedExperts = (stats.prewarmedExperts ?? 0) &+ 1
        let reading = prefetchReads[key.layer] ?? DispatchGroup()
        prefetchReads[key.layer] = reading
        reads.append((key.layer, slot, key.expert, group, reading))
      }
      prewarmOrder = []
      stats.residentExperts = groups.reduce(0) { $0 + $1.slotOf.count }
      if hasPins { stats.pinnedExperts = groups.reduce(0) { $0 + $1.pinnedCount } }
    }
    let failures = prefetchFailures
    for read in reads {
      guard let layerLocations = locations[read.layer] else { continue }
      let pointers = read.group.pointers, rowBytes = read.group.rowBytes
      for (row, location) in layerLocations.enumerated() {
        prefetchQueue.async(group: read.reading) {
          do {
            try Self.read(location.descriptor, offset: location.offset + Int64(read.expert) * Int64(location.expertBytes),
              into: pointers[row] + read.slot * rowBytes[row], count: location.expertBytes)
          } catch {
            failures.fail(error)
          }
        }
      }
    }
  }

  private func ensurePool() {
    guard !allocated else { return }
    for (group, slots) in zip(groups, plan()) { group.allocate(slots: slots) }
    applyPinPlan()
    let table = MLXArray.zeros([(groupOf.keys.max() ?? 0) + 1, tableExperts], dtype: .uint32)
    eval(table)
    slotTablePointer = UnsafeMutableRawPointer(mutating: table.asData(access: .noCopy).data.withUnsafeBytes { $0.baseAddress! })
      .assumingMemoryBound(to: UInt32.self)
    slotTable = table
    allocated = true
    stats.capacityBytes = groups.reduce(UInt64(0)) { $0 + UInt64($1.slots * $1.expertBytes) }
  }

  /// Atlas warm-set admission (row 1726, specs/expert-warm-set-routing-atlas-row1726.md). With
  /// `ORVLET_ENGINE_EXPERT_PINS=<absolute file>` (`orvlet.expert-pin-order`: per layer the experts
  /// hottest first, from the user's own decode trace) each bank-shape group pins, per layer, the first
  /// `floor((slots - experts of one layer) * warmFraction / layers)` of them: the per-group capacity
  /// split, leaving one whole layer of unpinned slots so a prefill sweep is always served.
  private var hasPins = false
  private func applyPinPlan() {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_EXPERT_PINS"], path.hasPrefix("/"),
      let data = FileManager.default.contents(atPath: path),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      root["format"] as? String == "orvlet.expert-pin-order",
      let layers = root["layers"] as? [String: [Int]] else { applyLearnedPlan(); return }
    let fraction = min(max((root["warmFraction"] as? Double) ?? 0.75, 0), 1)
    for (index, group) in groups.enumerated() {
      let members = groupOf.filter { $0.value == index }.keys.sorted()
      let layerExperts = Int(group.layerBytes) / max(group.expertBytes, 1)
      let maxPins = group.slots - layerExperts
      guard maxPins > 0, !members.isEmpty else { continue }
      let quota = Int(Double(maxPins) * fraction / Double(members.count))
      for layer in members {
        for expert in (layers[String(layer)] ?? []).prefix(quota) { group.pinKeys.insert(Key(layer: layer, expert: UInt32(expert))) }
      }
    }
    hasPins = groups.contains { !$0.pinKeys.isEmpty }
  }

  /// Row 2767: the learned plan, when this load's session has one in force. An explicit pin file
  /// (row 1726) wins; without either, the pools keep the plain scan-resistant policy.
  private func applyLearnedPlan() {
    guard let learned else { return }
    let shapes = groups.enumerated().map { index, group in
      NativeLearnedResidency.Group(layers: groupOf.filter { $0.value == index }.keys.sorted(), slots: group.slots,
        layerExperts: Int(group.layerBytes) / max(group.expertBytes, 1))
    }
    guard let plan = learned.plan(groups: shapes) else { return }
    var ranked: [(uses: Int, key: Key)] = []
    for (layer, experts) in plan.pins {
      guard let index = groupOf[layer] else { continue }
      for expert in experts where expert >= 0 && expert < tableExperts {
        let key = Key(layer: layer, expert: UInt32(expert))
        groups[index].pinKeys.insert(key)
        ranked.append((learned.profile?.uses[layer]?[expert] ?? 0, key))
      }
    }
    for (layer, experts) in plan.hot {
      guard let index = groupOf[layer] else { continue }
      for expert in experts where expert >= 0 && expert < tableExperts {
        groups[index].hotKeys.insert(Key(layer: layer, expert: UInt32(expert)))
      }
    }
    ranked.sort { ($1.uses, $0.key.layer, $0.key.expert) < ($0.uses, $1.key.layer, $1.key.expert) }
    prewarmOrder = ranked.map(\.key)
    prefetchDepthInForce = min(max(plan.prefetchDepth, 1), 4)
    hasPins = groups.contains { !$0.pinKeys.isEmpty }
    stats.learnedPlan = plan.id
  }

  /// The slot pools as the learned plan sees them (row 2767): layers, slots and one layer's experts.
  var learnedGroups: [NativeLearnedResidency.Group] {
    lock.withLock {
      let slots = allocated ? groups.map(\.slots) : plan()
      return groups.enumerated().map { index, group in
        NativeLearnedResidency.Group(layers: groupOf.filter { $0.value == index }.keys.sorted(), slots: slots[index],
          layerExperts: Int(group.layerBytes) / max(group.expertBytes, 1))
      }
    }
  }

  /// The resident bank shapes of one layer must equal what the store will serve.
  func validate(layer: Int, shapes: [[[Int]]]) throws {
    guard let layerLocations = locations[layer], layerLocations.count == 6, shapes.count == 3 else {
      throw Self.invalid("Layer \(layer) has no streamable banks.")
    }
    for (index, projection) in shapes.enumerated() {
      guard projection.count == 2,
        projection[0] == layerLocations[index * 2].fullShape,
        projection[1] == layerLocations[index * 2 + 1].fullShape
      else { throw Self.invalid("Layer \(layer) bank shapes differ from the checkpoint.") }
    }
  }

  /// Maps a routed call's expert ids onto the slots of its group's pool, which is the bank the
  /// kernels read (row 1547; before it, a per-call compact bank was stacked).
  func compactBanks(
    layer: Int, indices: MLXArray, input: MLXArray? = nil
  ) throws -> (MLXArray, NativeJANGHRoutedBlock.Banks) {
    guard let layerLocations = locations[layer] else { throw Self.invalid("Layer \(layer) does not stream.") }
    let experts = layerLocations[0].experts
    let syncStarted = DispatchTime.now().uptimeNanoseconds
    // Decode only: the following layers' routers applied to this layer's input predict their
    // experts, evaluated with this call's ids in the same synchronization.
    var targets: [Int] = []
    var cursor = layer
    let depth = lock.withLock { prefetchDepthInForce }
    while input != nil, targets.count < depth, let next = nextLayer[cursor] {
      targets.append(next)
      cursor = next
    }
    let predictions: [(Int, MLXArray)] = input.map { input in
      targets.compactMap { target in predictedIndices(for: target, input: input).map { (target, $0) } }
    } ?? []
    if !predictions.isEmpty { eval([indices] + predictions.map(\.1)) }
    let host = indices.asArray(UInt32.self)
    let predicted = predictions.map { ($0.0, $0.1.asArray(UInt32.self)) }
    let syncEnded = DispatchTime.now().uptimeNanoseconds
    let recorder = lock.withLock { learned }
    let missesBefore = trace == nil && recorder == nil ? 0 : lock.withLock { stats.misses }
    defer {
      if let trace {
        let ended = DispatchTime.now().uptimeNanoseconds
        let misses = lock.withLock { stats.misses } - missesBefore
        trace.record(layer: layer, tokens: indices.dim(0), syncNs: syncEnded - syncStarted, fetchNs: ended - syncEnded,
          misses: misses, ids: host, started: syncStarted)
      }
    }
    var order: [UInt32] = []
    var seen = Set<UInt32>()
    for id in host where seen.insert(id).inserted {
      guard id < UInt32(experts) else { throw Self.invalid("Routed expert id \(id) is out of range.") }
      order.append(id)
    }
    guard !order.isEmpty else { throw Self.invalid("A routed call has no experts.") }
    let (slots, pool) = try fetch(layer: layer, experts: order, locations: layerLocations)
    if let recorder {
      let misses = lock.withLock { stats.misses } - missesBefore
      recorder.record(layer: layer, tokens: indices.dim(0), experts: order, misses: Int(misses))
    }
    for (target, ids) in predicted where !ids.isEmpty {
      prefetch(layer: target, experts: Array(Set(ids)).sorted())
    }
    let banks = NativeJANGHRoutedBlock.Banks(
      gatePacked: pool.arrays[0], gateScales: pool.arrays[1], upPacked: pool.arrays[2], upScales: pool.arrays[3],
      downPacked: pool.arrays[4], downScales: pool.arrays[5])
    // `fetch` wrote this call's (layer, expert) -> slot entries; the gather reads them on the GPU.
    guard let table = lock.withLock({ slotTable }) else { throw Self.invalid("The expert pool is unavailable.") }
    _ = slots
    let remapped = take(table[layer], indices.asType(.uint32), axis: 0).reshaped(indices.shape)
    return (remapped, banks)
  }

  /// The next streamed layer's top routes for a one-token input, from its router (the same sigmoid,
  /// correction bias and top-k selection), or nil when read-ahead does not apply.
  private func predictedIndices(for next: Int, input: MLXArray) -> MLXArray? {
    guard prefetchEnabled, input.ndim == 2, input.dim(0) == 1, let router = routers[next] else { return nil }
    let routes = router.config.routes
    let logits = matmul(input.asType(.float32), router.weight.asType(.float32).T)
    let ranked = sigmoid(logits) + router.correction.asType(.float32)
    return argPartition(-ranked, kth: routes - 1, axis: -1)[.ellipsis, ..<routes].asType(.uint32)
  }

  /// Row 2153: the experts read-ahead would fetch for `next` from this layer's input, for tests and
  /// diagnostics. Nil when read-ahead does not apply (not one token, prefetch off, no router).
  func predictedExperts(next: Int, input: MLXArray) -> [UInt32]? {
    lock.withLock { predictedIndices(for: next, input: input)?.asArray(UInt32.self) }
  }

  /// Starts reading `experts` of `layer` that are not cached into cold slots, on a background
  /// queue. Only slots no GPU command can be reading are chosen: the commands in flight read this
  /// call's experts, which carry the current clock and are skipped. The next `fetch` waits for the
  /// reads before any slot is handed to a kernel.
  private func prefetch(layer: Int, experts: [UInt32]) {
    guard let locations = locations[layer] else { return }
    let (reads, reading): ([(slot: Int, expert: UInt32)], DispatchGroup?) = lock.withLock {
      guard let group = groupOf[layer].map({ groups[$0] }) else { return ([], nil) }
      let now = clock
      let wanted = experts.filter { group.slotOf[Key(layer: layer, expert: $0)] == nil }
      // Victims first (free, then oldest not used by this call and not read ahead for another
      // layer still to run), so a slot filled here is never chosen again for the same read-ahead.
      var victims: [Int] = []
      while victims.count < wanted.count, let free = group.free.popLast() { victims.append(free) }
      // Probation first under the scan-resistant policy: a read-ahead must not evict a decode-hot
      // expert while an unprotected slot exists (row 2249).
      var candidate = group.head
      var allowProtected = policy == .lru
      while victims.count < wanted.count {
        if candidate < 0 {
          guard !allowProtected else { break }
          allowProtected = true
          candidate = group.head
          continue
        }
        let slot = candidate
        candidate = group.next[slot]
        if group.use[slot] == now || group.pinned[slot] || (!allowProtected && group.protected[slot]) { continue }
        if group.keys[slot].map({ prefetchedKeys.contains($0) }) == true { continue }
        if victims.contains(slot) { continue }
        victims.append(slot)
      }
      var planned: [(Int, UInt32)] = []
      for (slot, expert) in zip(victims, wanted) {
        if let old = group.keys[slot] {
          group.unlink(slot)
          group.unprotect(slot)
          group.slotOf[old] = nil
          prefetchedKeys.remove(old)
          stats.evictions &+= 1
          stats.residentBytes -= UInt64(group.expertBytes)
        }
        let key = Key(layer: layer, expert: expert)
        group.keys[slot] = key
        group.slotOf[key] = slot
        group.use[slot] = 0
        group.prepend(slot)
        if group.pinKeys.contains(key) { group.pinned[slot] = true; group.pinnedCount += 1 }
        prefetchedKeys.insert(key)
        stats.residentBytes &+= UInt64(group.expertBytes)
        stats.readBytes &+= UInt64(group.expertBytes)
        stats.prefetchedExperts = (stats.prefetchedExperts ?? 0) &+ 1
        planned.append((slot, expert))
      }
      if planned.isEmpty { return ([], nil) }
      let reading = prefetchReads[layer] ?? DispatchGroup()
      prefetchReads[layer] = reading
      return (planned.map { (slot: $0.0, expert: $0.1) }, reading)
    }
    guard !reads.isEmpty, let reading, let group = groupOf[layer].map({ groups[$0] }) else { return }
    let pointers = group.pointers, rowBytes = group.rowBytes, failures = prefetchFailures
    for read in reads {
      for (row, location) in locations.enumerated() {
        prefetchQueue.async(group: reading) {
          do {
            try Self.read(location.descriptor, offset: location.offset + Int64(read.expert) * Int64(location.expertBytes),
              into: pointers[row] + read.slot * rowBytes[row], count: location.expertBytes)
          } catch {
            failures.fail(error)
          }
        }
      }
    }
  }

  /// The pool slot of each expert, reading the missing ones into slots that no expert of this call
  /// holds (free first, then least recently used). The caller has just read this call's ids on the
  /// host, which waited for every GPU command that could read the pool, so a slot written here is in
  /// no command in flight; the commands built after this call read it.
  private func fetch(
    layer: Int, experts: [UInt32], locations layerLocations: [TensorLocation]
  ) throws -> ([Int], SlotPool) {
    // This layer's read-ahead writes must land before any of its slots goes to a kernel. Reads for
    // later layers write only slots no command references (they are in no slot-table row a
    // command reads until their own call), so they keep running.
    if let reading = lock.withLock({ prefetchReads[layer] }) { reading.wait() }
    return try lock.withLock {
      if let failure = prefetchFailures.failure { throw failure }
      ensurePool()
      guard let group = groupOf[layer].map({ groups[$0] }) else { throw Self.invalid("Layer \(layer) does not stream.") }
      guard experts.count <= group.slots else { throw Self.invalid("A routed call needs more experts than the cache holds.") }
      clock &+= 1
      let now = clock
      var slots = Array(repeating: -1, count: experts.count)
      var missing: [Int] = []
      for (position, expert) in experts.enumerated() {
        if let slot = group.slotOf[Key(layer: layer, expert: expert)] {
          slots[position] = slot
          group.use[slot] = now
          group.unlink(slot); group.append(slot)
          // A pinned slot needs no decode-hot mark (row 2767): it is never a victim.
          if policy == .scanResistant, !group.pinned[slot] { group.protect(slot) }
          stats.hits &+= 1
          if prefetchedKeys.remove(Key(layer: layer, expert: expert)) != nil {
            stats.prefetchHits = (stats.prefetchHits ?? 0) &+ 1
          }
        } else {
          missing.append(position)
        }
      }
      if !missing.isEmpty {
        // Victims: free slots, then the least recently used. Under the scan-resistant policy a
        // probation slot goes before any protected (decode-hot) one (row 2249); this call's hits
        // were just moved to the tail, so the head holds older slots first.
        var victims: [Int] = []
        while victims.count < missing.count, let free = group.free.popLast() { victims.append(free) }
        // Read-ahead for later layers is kept unless nothing else can be evicted.
        func chooseVictim(includingProtected: Bool) -> Int? {
          var candidate = group.head
          while candidate >= 0 {
            let slot = candidate
            candidate = group.next[slot]
            if group.use[slot] == now || group.pinned[slot] || victims.contains(slot) { continue }
            if !includingProtected && group.protected[slot] { continue }
            if isPending(group.keys[slot], except: layer) {
              if !includingProtected { continue }
              // A read for that layer may still be writing this slot.
              prefetchReads[group.keys[slot]!.layer]?.wait()
            }
            return slot
          }
          return nil
        }
        while victims.count < missing.count {
          guard let slot = chooseVictim(includingProtected: false)
            ?? chooseVictim(includingProtected: true) else { break }
          group.unlink(slot)
          group.unprotect(slot)
          group.slotOf[group.keys[slot]!] = nil
          prefetchedKeys.remove(group.keys[slot]!)
          group.keys[slot] = nil
          stats.evictions &+= 1
          stats.residentBytes -= UInt64(group.expertBytes)
          victims.append(slot)
        }
        guard victims.count == missing.count else {
          group.free.append(contentsOf: victims)
          throw Self.invalid("The expert cache has no slot to evict.")
        }
        // Reads run in parallel, straight into the pool: each expert's six rows are contiguous
        // ranges of their banks and land in the same slot of the six pool rows.
        let rows = layerLocations.count
        let failures = ParallelFailures()
        let pointers = group.pointers, rowBytes = group.rowBytes
        DispatchQueue.concurrentPerform(iterations: missing.count * rows) { item in
          let row = item % rows, position = missing[item / rows]
          let location = layerLocations[row]
          let destination = pointers[row] + victims[item / rows] * rowBytes[row]
          do {
            try Self.read(location.descriptor, offset: location.offset + Int64(experts[position]) * Int64(location.expertBytes),
              into: destination, count: location.expertBytes)
          } catch {
            failures.fail(error)
          }
        }
        if let failure = failures.failure {
          group.free.append(contentsOf: victims)
          throw failure
        }
        for (index, position) in missing.enumerated() {
          let slot = victims[index], key = Key(layer: layer, expert: experts[position])
          group.keys[slot] = key
          group.slotOf[key] = slot
          group.use[slot] = now
          group.append(slot)
          if group.pinKeys.contains(key) { group.pinned[slot] = true; group.pinnedCount += 1 }
          // Row 2767: an expert the learned plan ranks next enters as decode-hot, not probation.
          if policy == .scanResistant, group.hotKeys.contains(key), !group.protected[slot] {
            group.protect(slot)
            stats.learnedHotAdmissions = (stats.learnedHotAdmissions ?? 0) &+ 1
          }
          slots[position] = slot
          stats.misses &+= 1
          stats.readBytes &+= UInt64(group.expertBytes)
          stats.residentBytes &+= UInt64(group.expertBytes)
        }
      }
      // Read-ahead for this layer that the call did not use is an ordinary cold slot from now on.
      prefetchedKeys = prefetchedKeys.filter { $0.layer != layer }
      stats.residentExperts = groups.reduce(0) { $0 + $1.slotOf.count }
      stats.protectedExperts = groups.reduce(0) { $0 + $1.protectedCount }
      if hasPins { stats.pinnedExperts = groups.reduce(0) { $0 + $1.pinnedCount } }
      if let table = slotTablePointer {
        for (expert, slot) in zip(experts, slots) { table[layer * tableExperts + Int(expert)] = UInt32(slot) }
      }
      return (slots, group)
    }
  }

  /// Whether a slot holds read-ahead for another layer whose call has not run yet.
  private func isPending(_ key: Key?, except layer: Int) -> Bool {
    guard let key, key.layer != layer else { return false }
    return prefetchedKeys.contains(key)
  }

  /// The first failure of one batch of parallel reads.
  private final class ParallelFailures: @unchecked Sendable {
    private let lock = NSLock()
    private var firstFailure: (any Error)?
    func fail(_ error: any Error) { lock.withLock { if firstFailure == nil { firstFailure = error } } }
    var failure: (any Error)? { lock.withLock { firstFailure } }
  }

  static func read(_ descriptor: Int32, offset: Int64, into destination: UnsafeMutableRawPointer, count: Int) throws {
    var done = 0
    while done < count {
      let result = pread(descriptor, destination + done, count - done, off_t(offset + Int64(done)))
      if result < 0, errno == EINTR { continue }
      guard result > 0 else {
        throw CoreFailure(
          code: "model_changed",
          message: "A model file ended early while streaming experts. Reload the model.")
      }
      done += result
    }
  }

  private static func read(_ descriptor: Int32, offset: Int64, count: Int) throws -> [UInt8] {
    var bytes = [UInt8](repeating: 0, count: count)
    try bytes.withUnsafeMutableBytes { try read(descriptor, offset: offset, into: $0.baseAddress!, count: count) }
    return bytes
  }

  /// A private, unlinked APFS clone of one shard (the same snapshot rule as mapped loading), read
  /// without the page cache. Without a clone the store refuses: reads from the shard itself would
  /// see a file replaced or truncated after the load, and a routed call cannot fail gracefully.
  static func openClone(
    directory: URL, file: String
  ) throws -> (descriptor: Int32, dataStart: Int64, headers: [String: [String: Any]]) {
    let source = open(directory.appendingPathComponent(file).path, O_RDONLY | O_CLOEXEC)
    guard source >= 0 else { throw invalid("Cannot open \(file) to stream experts.") }
    defer { close(source) }
    var descriptor: Int32 = -1
    let folder = open(directory.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
    if folder >= 0 {
      defer { close(folder) }
      var nonce = [UInt8](repeating: 0, count: 16)
      arc4random_buf(&nonce, nonce.count)
      let name = ".orvlet-mlx-weight-map-" + nonce.map { String(format: "%02x", $0) }.joined()
      if fclonefileat(source, folder, name, UInt32(CLONE_NOOWNERCOPY)) == 0 {
        descriptor = openat(folder, name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
        unlinkat(folder, name, 0)
      }
    }
    guard descriptor >= 0 else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "Streaming experts needs a private copy-on-write clone of \(file), which this volume cannot make. Move the model to an APFS volume or raise the memory budget.")
    }
    _ = fcntl(descriptor, F_NOCACHE, 1)
    do {
      let prefix = try read(descriptor, offset: 0, count: 8)
      let length = prefix.withUnsafeBytes { $0.load(as: UInt64.self).littleEndian }
      guard length >= 2, length <= 100_000_000 else { throw invalid("Invalid safetensors header in \(file).") }
      let header = try read(descriptor, offset: 8, count: Int(length))
      guard let headers = try JSONSerialization.jsonObject(with: Data(header)) as? [String: Any] else {
        throw invalid("Invalid safetensors header in \(file).")
      }
      return (descriptor, 8 + Int64(length), headers.compactMapValues { $0 as? [String: Any] })
    } catch {
      close(descriptor)
      throw error
    }
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }

  /// Whether a checkpoint tensor is a routed bank this store serves (any layer's `switch_mlp`
  /// gate, up or down codes or scales).
  static func isStreamedBank(_ name: String) -> Bool {
    name.hasPrefix("model.layers.") && name.contains(".mlp.switch_mlp.")
      && projectionNames.contains { name.contains(".switch_mlp.\($0).") }
      && (name.hasSuffix(NativeJANGHFormatContract.packedSuffix) || name.hasSuffix(NativeJANGHFormatContract.scalesSuffix))
  }

  /// Asks the patched loader (`OrvletSkippedWeights`, row 1547) to drop `directory`'s routed banks
  /// as each file opens, leaving copy-free placeholders of the same shape, so a streaming load
  /// never holds every mapped bank at once. The caller unregisters after the load.
  static func registerSkippedBanks(directory: URL) {
    _ = orvletSkippedWeightsRevision
    OrvletSkippedWeights.register(directory: directory) { isStreamedBank($0) }
  }

  /// Switches every `NativeJANGHExperts` layer of a loaded model to a new store and drops the
  /// mapped banks. The store must cover every routed-expert byte the admission counted.
  static func install(on model: Any, directory: URL, streamableBytes: UInt64) throws -> NativeJANGHExpertStore {
    let experts = (model as? Module)?.namedModules().compactMap { $0.1 as? NativeJANGHExperts } ?? []
    guard !experts.isEmpty else {
      throw CoreFailure(code: "unavailable_capability", message: "This model's experts cannot stream from SSD.")
    }
    let store = try NativeJANGHExpertStore(
      directory: directory, layers: experts.map(\.layer).sorted(), streamableBytes: streamableBytes)
    guard store.totalBytes == streamableBytes else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "Only part of this model's routed experts can stream from SSD (\(store.totalBytes) of \(streamableBytes) bytes).")
    }
    for module in experts { try module.streamExperts(from: store) }
    // Routers for read-ahead: each streamed layer's MoE gate, and the next streamed layer.
    let routers = (model as? Module)?.namedModules().compactMap { item -> (Int, NativeNaiveN05Router)? in
      guard let moe = item.1 as? NativeNaiveN05MoE, let routed = moe.experts as? NativeJANGHExperts else { return nil }
      return (routed.layer, moe.gate)
    } ?? []
    store.attach(routers: Dictionary(routers, uniquingKeysWith: { first, _ in first }))
    return store
  }
}
