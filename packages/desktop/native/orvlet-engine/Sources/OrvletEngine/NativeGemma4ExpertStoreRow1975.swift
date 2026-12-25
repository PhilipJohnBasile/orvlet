// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// What the engine's expert-cache sizing needs from a streamed-expert store, so the JANGH store
/// (row 1269) and the Gemma 4 store (row 1975) are sized by the same load code.
protocol NativeRoutedExpertStoring: AnyObject, Sendable {
  var capacityBytes: UInt64 { get }
  var minimumCapacityBytes: UInt64 { get }
  var totalBytes: UInt64 { get }
  var expertBytes: Int { get }
  var slotCount: Int { get }
  var learnedGroups: [NativeLearnedResidency.Group] { get }
  func expand(by bytes: UInt64, lease: NativeMemoryLease)
  func attach(learned: NativeLearnedResidency.Session?)
  func allocatePool()
  func statistics() -> NativeJANGHExpertStore.Statistics
}

extension NativeJANGHExpertStore: NativeRoutedExpertStoring {}

/// Streams the 4-bit routed experts of an MLX-quantized Gemma 4 26B-A4B pack from SSD (row 1975,
/// specs/gemma4-expert-streaming-row-1975.md).
///
/// The pack stores each layer's experts as three `QuantizedSwitchLinear` banks
/// (`language_model.model.layers.<i>.experts.switch_glu.{gate,up,down}_proj.{weight,scales,biases}`),
/// every bank `[128 experts, ...]`. A streaming load drops those banks as the files open
/// (`OrvletSkippedWeights`), keeps the shared core resident, and replaces each bank module with a
/// `NativeGemma4StreamedSwitchLinear` that reads only the experts a call routes to, with `pread`
/// from private APFS clones opened with `F_NOCACHE`, into one slot pool per projection shared by
/// all layers. Slots are least-recently-used; a call never evicts an expert it still needs.
///
/// A routed call that names more experts than the pool has slots (a prefill chunk can route to
/// all 128) runs in chunks: each chunk's experts are read into the pool, the projection runs on
/// the whole call with indices outside the chunk mapped to a neighbouring slot, and only the rows
/// whose expert is in the chunk are kept. Every output row therefore comes from the same
/// quantized kernel on the same bytes as a fully resident bank would give it.
///
/// Slot writes happen only while no GPU command can read the slot: a call's expert ids are read
/// on the host before the fetch, and a later layer's ids depend on this layer's output, so every
/// earlier read of the pool has finished; between chunks the partial result is evaluated.
final class NativeGemma4ExpertStore: @unchecked Sendable, NativeRoutedExpertStoring {
  static let projectionNames = ["gate_proj", "up_proj", "down_proj"]
  static let suffixes = ["weight", "scales", "biases"]
  /// The fewest slots per projection a load accepts: one decode token routes to eight experts.
  static let minimumSlots = 16
  /// Turn headroom kept free beyond KV reserve and phase working memory when sizing extra expert slots
  /// for a streamed Gemma 4 pack (row 1975). Smaller than JANGH's 2 GiB default because Gemma 4
  /// streaming runs with explicit phase pricing and fits inside an 8 GB Mac's 4 GiB usable budget.
  static let streamingTurnMarginBytes: UInt64 = 256 << 20

  private struct Row {
    let descriptor: Int32
    let offset: Int64
    let experts: Int
    let expertShape: [Int]
    let dtype: DType
    var expertBytes: Int { expertShape.reduce(1, *) * dtype.size }
  }

  private struct Key: Hashable {
    let layer: Int
    let expert: UInt32
  }

  /// One projection's slot pool: an MLX array per row (`[slots] + row shape`), slots in
  /// scan-resistant least-recently-used order with optional Row 2767 pinned and decode-hot tiers.
  private final class Pool {
    let rowShapes: [[Int]]
    let rowTypes: [DType]
    let rowBytes: [Int]
    var arrays: [MLXArray] = []
    var pointers: [UnsafeMutableRawPointer] = []
    var keys: [Key?] = []
    var use: [UInt64] = []
    var pinned: [Bool] = []
    var tier: [UInt8] = []
    var prefetched: Set<Key> = []
    var slotOf: [Key: Int] = [:]
    init(rowShapes: [[Int]], rowTypes: [DType], rowBytes: [Int]) {
      self.rowShapes = rowShapes; self.rowTypes = rowTypes; self.rowBytes = rowBytes
    }
    var expertBytes: Int { rowBytes.reduce(0, +) }
    var slots: Int { keys.count }

    func allocate(slots: Int) {
      arrays = (0..<rowShapes.count).map { MLXArray.zeros([slots] + rowShapes[$0], dtype: rowTypes[$0]) }
      eval(arrays)
      pointers = arrays.map { array in
        UnsafeMutableRawPointer(mutating: array.asData(access: .noCopy).data.withUnsafeBytes { $0.baseAddress! })
      }
      keys = Array(repeating: nil, count: slots)
      use = Array(repeating: 0, count: slots)
      pinned = Array(repeating: false, count: slots)
      tier = Array(repeating: 0, count: slots)
      prefetched = []
      slotOf = [:]
    }
  }

  let layers: Int
  let experts: Int
  let groupSize: Int
  let bits: Int
  /// Every routed-expert byte the store can read.
  let totalBytes: UInt64
  /// Bytes of one expert across all three projections: the unit one slot of every pool costs.
  let expertBytes: Int
  private(set) var capacityBytes: UInt64
  let minimumCapacityBytes: UInt64
  private let rows: [[[Row]]]
  private let descriptors: [Int32]
  private let pools: [Pool]
  private let lock = NSLock()
  private var allocated = false
  private var extraLease: NativeMemoryLease?
  private var clock: UInt64 = 0
  private var stats: NativeJANGHExpertStore.Statistics
  private var learned: NativeLearnedResidency.Session?
  private var pinKeys: Set<Key> = []
  private var hotKeys: Set<Key> = []
  private var prewarmOrder: [Key] = []
  private var layerHotOrder: [Int: [UInt32]] = [:]
  private var prefetchDepthInForce = 1

  /// Bytes of one expert across the three projections, from the first layer's headers (every layer is
  /// checked equal when the store opens). Zero when the pack is not readable.
  static func expertBytes(directory: URL) -> UInt64 {
    guard let layout = try? layout(directory: directory),
      let headers = try? NativeJANGHSafetensorsHeaders(directory: directory).headers else { return 0 }
    var total: UInt64 = 0
    for projection in projectionNames {
      for suffix in suffixes {
        guard let header = headers[tensorName(layer: 0, projection: projection, suffix: suffix)],
          header.end > header.start else { return 0 }
        total += UInt64(header.end - header.start) / UInt64(layout.experts)
      }
    }
    return total
  }

  /// The text model's resident bytes and its largest single tensor, from the headers. Other
  /// modalities' towers (vision, audio) are memory-mapped and untouched by a text turn, so they are
  /// not part of the resident reservation: their pages only come in, clean and evictable, when an
  /// image or audio input runs.
  static func residentCore(directory: URL) -> (bytes: UInt64, largestTensor: UInt64) {
    guard let headers = try? NativeJANGHSafetensorsHeaders(directory: directory).headers else { return (0, 0) }
    var total: UInt64 = 0, largest: UInt64 = 0
    for (name, header) in headers where name.hasPrefix("language_model.") && !isStreamedBank(name) && header.end > header.start {
      let size = UInt64(header.end - header.start)
      total += size
      largest = max(largest, size)
    }
    return (total, largest)
  }

  /// Whether a model folder is an MLX-quantized Gemma 4 mixture-of-experts pack this store serves.
  static func supports(directory: URL) -> Bool {
    (try? layout(directory: directory)) != nil
  }

  /// Whether a load may stream this folder's experts: the layout is supported, every expert tensor
  /// sits where the memory-mapped reader maps it in place (see `NativeGemma4ExpertPack`), and any
  /// pack verification marker (`orvlet-gemma4-pack.json`) confirms `verified == true`.
  static func streams(directory: URL) -> Bool {
    guard supports(directory: directory),
      NativeGemma4ExpertPack.isAligned(directory: directory, matching: isStreamedBank)
    else { return false }
    let markerURL = directory.appendingPathComponent(NativeGemma4ExpertPack.marker)
    if FileManager.default.fileExists(atPath: markerURL.path) {
      guard let data = try? Data(contentsOf: markerURL),
        let report = try? JSONDecoder().decode(NativeGemma4ExpertPack.Report.self, from: data),
        report.verified else { return false }
    }
    return true
  }

  /// Pure CPU admission plan for loading a streamed Gemma 4 MoE pack under `budgetBytes` (row 1975).
  /// Mirrors `MLXEngine`'s resident core + minimum slot pool + phase-priced context autofit +
  /// spare expert-cache sizing math without mapping weights or running GPU inference.
  struct AdmissionPlan: Sendable, Equatable {
    let residentCoreBytes: UInt64
    let poolFloorBytes: UInt64
    let residentOverheadBytes: UInt64
    let residentTotalBytes: UInt64
    let loadPeakBytes: UInt64
    let fit: NativeContextFit
    let kvReserveBytes: UInt64
    let workingBytes: UInt64
    let spareExpertBytes: UInt64
    let totalSlots: Int
  }

  static func admissionPlan(
    directory: URL, contextTokens: NativeContextChoice, budgetBytes: UInt64,
    preferredChunk: Int? = nil
  ) throws -> AdmissionPlan {
    guard streams(directory: directory) else {
      throw CoreFailure(code: "invalid_model", message: packAdvice)
    }
    let configData = try Data(contentsOf: directory.appendingPathComponent("config.json"))
    guard let configuration = try JSONSerialization.jsonObject(with: configData) as? [String: Any] else {
      throw CoreFailure(code: "invalid_model", message: "config.json is not an object.")
    }
    let geometry = try KVCacheGeometry(config: configuration)
    let text = (configuration["text_config"] as? [String: Any]) ?? configuration
    guard let vocabulary = (text["vocab_size"] as? Int) ?? (configuration["vocab_size"] as? Int),
      let pricing = NativeMLXPhasePricing.gemma4StreamedPricing(
        configuration: configuration, geometry: geometry, vocabulary: vocabulary) else {
      throw CoreFailure(code: "invalid_model", message: "Cannot derive Gemma 4 phase pricing from config.json.")
    }
    let layout = try Self.layout(directory: directory)
    let core = residentCore(directory: directory)
    let perExpert = expertBytes(directory: directory)
    guard core.bytes > 0, perExpert > 0 else {
      throw CoreFailure(code: "invalid_model", message: "Cannot inspect Gemma 4 resident core or expert bank sizes.")
    }
    let poolFloor = try LocalMLXModel.checkedProduct([UInt64(minimumSlots), perExpert])
    let residentOverhead: UInt64 = 512 << 20
    let residentWeights = core.bytes.addingReportingOverflow(poolFloor)
    let residentTotal = residentWeights.partialValue.addingReportingOverflow(residentOverhead)
    let loadPeak = residentTotal.partialValue.addingReportingOverflow(max(core.largestTensor, 1))
    guard !residentWeights.overflow, !residentTotal.overflow, !loadPeak.overflow else {
      throw CoreFailure(code: "invalid_input", message: "Gemma 4 streaming memory estimate overflows.")
    }
    guard residentTotal.partialValue < budgetBytes else {
      throw CoreFailure(
        code: "resource_pressure",
        message: NativeMemoryShortfall.message(
          requestedBytes: residentTotal.partialValue, availableBytes: budgetBytes, budgetBytes: budgetBytes))
    }
    guard loadPeak.partialValue <= budgetBytes else {
      throw CoreFailure(
        code: "resource_pressure",
        message: NativeMemoryShortfall.message(
          requestedBytes: loadPeak.partialValue, availableBytes: budgetBytes, budgetBytes: budgetBytes))
    }
    let availableAfterResident = budgetBytes - residentTotal.partialValue
    let cost = geometry.cost(.float16)
    let chunks = NativeMLXPhasePricing.loadChunkCandidates(preferredChunk: preferredChunk)
    let fit = try NativeContextFit.chooseFitting(
      requested: contextTokens, trainedTokens: geometry.trainedContextTokens, cache: cost,
      chunks: chunks,
      workingBytes: { chunk in try pricing.workingBytes(chunk: chunk) },
      availableBytes: availableAfterResident)
    let kvReserve = try NativeExpertStoreSizing.kvReserveBytes(cache: cost, tokens: fit.contextTokens)
    let working = try pricing.workingBytes(chunk: fit.prefillStepTokens ?? PrefillParameters.defaultStepSize)
    let totalExpertBytes = try LocalMLXModel.checkedProduct([perExpert, UInt64(layout.experts), UInt64(layout.layers)])
    let ceiling = totalExpertBytes > poolFloor ? totalExpertBytes - poolFloor : 0
    let spare = NativeExpertStoreSizing.spareBytes(
      available: availableAfterResident, kvReserve: kvReserve, working: working,
      margin: streamingTurnMarginBytes, expertBytes: perExpert, ceiling: ceiling)
    let extraSlots = perExpert > 0 ? Int(spare / perExpert) : 0
    return AdmissionPlan(
      residentCoreBytes: core.bytes, poolFloorBytes: poolFloor, residentOverheadBytes: residentOverhead,
      residentTotalBytes: residentTotal.partialValue, loadPeakBytes: loadPeak.partialValue,
      fit: fit, kvReserveBytes: kvReserve, workingBytes: working,
      spareExpertBytes: spare, totalSlots: minimumSlots + extraSlots)
  }

  /// Said when a Gemma 4 pack has the supported layout but is not aligned for streaming.
  static let packAdvice =
    "This Gemma 4 mixture-of-experts checkpoint can stream its experts from SSD once it is rewritten as an expert pack: run orvlet-engine gemma4-pack --model <this folder> --out <new folder>, then load the pack. Otherwise raise the memory budget, unload another model or choose a smaller model."

  /// The checkpoint's tensor names and quantization, read from `config.json` and the index only.
  struct Layout {
    let layers: Int
    let experts: Int
    let groupSize: Int
    let bits: Int
    let weightMap: [String: String]
  }

  static func tensorName(layer: Int, projection: String, suffix: String) -> String {
    "language_model.model.layers.\(layer).experts.switch_glu.\(projection).\(suffix)"
  }

  static func layout(directory: URL) throws -> Layout {
    guard let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let text = root["text_config"] as? [String: Any],
      (root["model_type"] as? String) == "gemma4",
      (text["model_type"] as? String) == "gemma4_text",
      let experts = text["num_experts"] as? Int, experts > 1,
      let layers = text["num_hidden_layers"] as? Int, layers > 0,
      let quantization = root["quantization"] as? [String: Any],
      let groupSize = quantization["group_size"] as? Int, let bits = quantization["bits"] as? Int,
      (quantization["mode"] as? String ?? "affine") == "affine"
    else { throw invalid("This folder is not an MLX-quantized Gemma 4 mixture-of-experts pack.") }
    guard let indexData = try? Data(contentsOf: directory.appendingPathComponent("model.safetensors.index.json")),
      let index = try? JSONSerialization.jsonObject(with: indexData) as? [String: Any],
      let weightMap = index["weight_map"] as? [String: String]
    else { throw invalid("Expert streaming needs model.safetensors.index.json.") }
    for layer in 0..<layers {
      for projection in projectionNames {
        for suffix in suffixes where weightMap[tensorName(layer: layer, projection: projection, suffix: suffix)] == nil {
          throw invalid("The index does not name \(tensorName(layer: layer, projection: projection, suffix: suffix)).")
        }
      }
    }
    return Layout(layers: layers, experts: experts, groupSize: groupSize, bits: bits, weightMap: weightMap)
  }

  /// Whether a checkpoint tensor is one this store serves.
  static func isStreamedBank(_ name: String) -> Bool {
    name.contains(".experts.switch_glu.") && name.contains("language_model.")
      && projectionNames.contains { name.contains(".switch_glu.\($0).") }
      && suffixes.contains { name.hasSuffix(".\($0)") }
  }

  /// Opens private clones of the shards that hold the experts. Nothing beyond the safetensors
  /// headers is read.
  init(directory: URL, initialSlots: Int = NativeGemma4ExpertStore.minimumSlots) throws {
    let layout = try Self.layout(directory: directory)
    layers = layout.layers; experts = layout.experts; groupSize = layout.groupSize; bits = layout.bits
    var opened: [String: (descriptor: Int32, dataStart: Int64, headers: [String: [String: Any]])] = [:]
    var descriptors: [Int32] = []
    var rows: [[[Row]]] = []
    do {
      for layer in 0..<layout.layers {
        var perProjection: [[Row]] = []
        for projection in Self.projectionNames {
          var perRow: [Row] = []
          for suffix in Self.suffixes {
            let name = Self.tensorName(layer: layer, projection: projection, suffix: suffix)
            guard let file = layout.weightMap[name], !file.contains("/"), file.hasSuffix(".safetensors") else {
              throw Self.invalid("The index does not name a shard for \(name).")
            }
            if opened[file] == nil {
              let shard = try NativeJANGHExpertStore.openClone(directory: directory, file: file)
              descriptors.append(shard.descriptor)
              opened[file] = shard
            }
            let shard = opened[file]!
            guard let entry = shard.headers[name], let dtypeName = entry["dtype"] as? String,
              let shape = entry["shape"] as? [Int], let offsets = entry["data_offsets"] as? [Int],
              offsets.count == 2, offsets[0] >= 0, offsets[1] > offsets[0], shape.count >= 2,
              shape.allSatisfy({ $0 > 0 }), shape[0] == layout.experts
            else { throw Self.invalid("Invalid safetensors entry for \(name).") }
            let dtype: DType
            switch dtypeName {
            case "U32": dtype = .uint32
            case "F16": dtype = .float16
            case "BF16": dtype = .bfloat16
            case "F32": dtype = .float32
            default: throw Self.invalid("Unexpected \(dtypeName) bank \(name).")
            }
            let row = Row(
              descriptor: shard.descriptor, offset: shard.dataStart + Int64(offsets[0]),
              experts: shape[0], expertShape: Array(shape.dropFirst()), dtype: dtype)
            guard row.expertBytes * row.experts == offsets[1] - offsets[0] else {
              throw Self.invalid("Bank \(name) bytes do not match its shape.")
            }
            perRow.append(row)
          }
          perProjection.append(perRow)
        }
        rows.append(perProjection)
      }
    } catch {
      for descriptor in descriptors { close(descriptor) }
      throw error
    }
    // Every layer has the same bank shapes (one pool per projection serves all layers).
    var pools: [Pool] = []
    for projection in 0..<Self.projectionNames.count {
      let first = rows[0][projection]
      for layer in rows where layer[projection].map(\.expertShape) != first.map(\.expertShape)
        || layer[projection].map(\.dtype) != first.map(\.dtype) {
        for descriptor in descriptors { close(descriptor) }
        throw Self.invalid("Layers disagree on the \(Self.projectionNames[projection]) bank shapes.")
      }
      pools.append(Pool(rowShapes: first.map(\.expertShape), rowTypes: first.map(\.dtype), rowBytes: first.map(\.expertBytes)))
    }
    self.pools = pools
    self.rows = rows
    self.descriptors = descriptors
    expertBytes = pools.reduce(0) { $0 + $1.expertBytes }
    totalBytes = UInt64(expertBytes) * UInt64(layout.experts) * UInt64(layout.layers)
    minimumCapacityBytes = UInt64(Self.minimumSlots * expertBytes)
    capacityBytes = UInt64(max(initialSlots, Self.minimumSlots) * expertBytes)
    stats = NativeJANGHExpertStore.Statistics(
      capacityBytes: capacityBytes, residentBytes: 0, residentExperts: 0, hits: 0, misses: 0,
      readBytes: 0, evictions: 0)
  }

  deinit {
    for descriptor in descriptors { close(descriptor) }
  }

  func statistics() -> NativeJANGHExpertStore.Statistics { lock.withLock { stats } }

  /// Slots each projection pool holds; before allocation, what it would hold.
  var slotCount: Int {
    lock.withLock { allocated ? pools[0].slots : plannedSlots() }
  }

  /// Unpinned slots at the bottom of the pool (`0..<unpinnedSlotCount`) available for sorted prefill staging.
  var unpinnedSlotCount: Int {
    lock.withLock {
      ensurePool()
      let pinnedCount = pools[0].pinned.reduce(0) { $0 + ($1 ? 1 : 0) }
      return max(1, pools[0].slots - pinnedCount)
    }
  }

  var learnedGroups: [NativeLearnedResidency.Group] {
    lock.withLock {
      let slots = allocated ? pools[0].slots : plannedSlots()
      return [NativeLearnedResidency.Group(layers: Array(0..<layers), slots: slots, layerExperts: experts)]
    }
  }

  func attach(learned session: NativeLearnedResidency.Session?) {
    lock.withLock {
      precondition(!allocated, "The expert pools are already allocated.")
      learned = session
    }
  }

  private func plannedSlots() -> Int {
    min(max(Int(capacityBytes / UInt64(expertBytes)), Self.minimumSlots), experts * layers)
  }

  func expand(by bytes: UInt64, lease: NativeMemoryLease) {
    lock.withLock {
      precondition(!allocated, "The expert pools are already allocated.")
      capacityBytes += bytes
      stats.capacityBytes = capacityBytes
      extraLease = lease
    }
  }

  func allocatePool() {
    lock.withLock {
      ensurePool()
      prewarmLearnedPinsLocked()
    }
  }

  private func ensurePool() {
    guard !allocated else { return }
    let slots = plannedSlots()
    for pool in pools { pool.allocate(slots: slots) }
    applyLearnedPlanLocked(slots: slots)
    allocated = true
    stats.capacityBytes = UInt64(slots * expertBytes)
  }

  private func applyLearnedPlanLocked(slots: Int) {
    guard let learned else { return }
    let groups = [NativeLearnedResidency.Group(layers: Array(0..<layers), slots: slots, layerExperts: experts)]
    guard let plan = learned.plan(groups: groups) else { return }
    var ranked: [(uses: Int, key: Key)] = []
    for (layer, list) in plan.pins where layer >= 0 && layer < layers {
      for expert in list where expert >= 0 && expert < experts {
        let key = Key(layer: layer, expert: UInt32(expert))
        pinKeys.insert(key)
        ranked.append((learned.profile?.uses[layer]?[expert] ?? 0, key))
      }
    }
    for (layer, list) in plan.hot where layer >= 0 && layer < layers {
      var hotList: [(uses: Int, expert: UInt32)] = []
      for expert in list where expert >= 0 && expert < experts {
        let key = Key(layer: layer, expert: UInt32(expert))
        hotKeys.insert(key)
        hotList.append((learned.profile?.uses[layer]?[expert] ?? 0, UInt32(expert)))
      }
      hotList.sort { ($1.uses, $0.expert) < ($0.uses, $1.expert) }
      layerHotOrder[layer] = hotList.map(\.expert)
    }
    ranked.sort { ($1.uses, $0.key.layer, $0.key.expert) < ($0.uses, $1.key.layer, $1.key.expert) }
    prewarmOrder = ranked.map(\.key)
    prefetchDepthInForce = min(max(plan.prefetchDepth, 1), 4)
    stats.learnedPlan = plan.id
  }

  /// Pre-warms pinned experts into high slots `(slots - n)..<slots` across all three projections up to
  /// `ORVLET_ENGINE_LEARNED_PREWARM_GB` (default quarter of cache, max 8 GiB), keeping `0..<experts`
  /// unpinned so sorted prefill staging never evicts pinned decode experts.
  private func prewarmLearnedPinsLocked() {
    guard !prewarmOrder.isEmpty, let firstPool = pools.first, firstPool.slots > experts else {
      prewarmOrder = []
      return
    }
    let limit = NativeJANGHExpertStore.prewarmLimitBytes ?? min(capacityBytes / 4, UInt64(8) << 30)
    var used: UInt64 = 0
    var work: [(slot: Int, key: Key)] = []
    var nextHighSlot = firstPool.slots - 1
    for key in prewarmOrder {
      guard nextHighSlot >= experts else { break }
      guard used + UInt64(expertBytes) <= limit else { break }
      guard firstPool.slotOf[key] == nil else { continue }
      let slot = nextHighSlot
      nextHighSlot -= 1
      for pool in pools {
        pool.keys[slot] = key
        pool.slotOf[key] = slot
        pool.use[slot] = 0
        pool.pinned[slot] = true
        pool.tier[slot] = 1
      }
      used += UInt64(expertBytes)
      work.append((slot, key))
    }
    prewarmOrder = []
    guard !work.isEmpty else { return }
    let failures = ParallelFailures()
    let projectionCount = pools.count
    DispatchQueue.concurrentPerform(iterations: work.count * projectionCount) { item in
      let entry = work[item / projectionCount]
      let projection = item % projectionCount
      let pool = self.pools[projection]
      let locations = self.rows[entry.key.layer][projection]
      for (row, location) in locations.enumerated() {
        let destination = pool.pointers[row] + entry.slot * pool.rowBytes[row]
        do {
          try NativeJANGHExpertStore.read(
            location.descriptor,
            offset: location.offset + Int64(entry.key.expert) * Int64(location.expertBytes),
            into: destination,
            count: location.expertBytes)
        } catch {
          failures.fail(error)
        }
      }
    }
    if failures.failure != nil {
      for entry in work {
        for pool in pools {
          pool.slotOf[entry.key] = nil
          pool.keys[entry.slot] = nil
          pool.pinned[entry.slot] = false
          pool.tier[entry.slot] = 0
        }
      }
      return
    }
    let loadedBytes = UInt64(work.count * expertBytes)
    stats.residentBytes &+= loadedBytes
    stats.readBytes &+= loadedBytes
    stats.prewarmedExperts = (stats.prewarmedExperts ?? 0) &+ UInt64(work.count)
    stats.residentExperts = firstPool.slotOf.count
    stats.pinnedExperts = firstPool.pinned.reduce(0) { $0 + ($1 ? 1 : 0) }
  }

  fileprivate func recordRoutedCall(layer: Int, tokens: Int, experts: [UInt32], misses: Int) {
    let session = lock.withLock { learned }
    session?.record(layer: layer, tokens: tokens, experts: experts, misses: misses)
  }

  /// Selects an unpinned victim slot for `key`, preferring high free slots first, then probation (`tier == 0`),
  /// then oldest protected (`tier == 1`). When `wantsPin` is true and the pool has spare slots above `experts`,
  /// chooses from `experts..<pool.slots` so prefill staging never touches it.
  private func chooseVictim(in pool: Pool, now: UInt64, wantsPin: Bool) -> Int {
    if wantsPin, pool.slots > experts {
      for slot in stride(from: pool.slots - 1, through: experts, by: -1) where !pool.pinned[slot] && pool.keys[slot] == nil {
        return slot
      }
      var pinVictim = -1
      var pinOldestTier: UInt8 = .max
      var pinOldestUse = UInt64.max
      for slot in experts..<pool.slots where !pool.pinned[slot] && pool.use[slot] != now {
        let tier = pool.tier[slot], use = pool.use[slot]
        if (tier, use) < (pinOldestTier, pinOldestUse) {
          pinOldestTier = tier; pinOldestUse = use; pinVictim = slot
        }
      }
      if pinVictim >= 0 { return pinVictim }
    }
    let hasLearnedPlan = !pinKeys.isEmpty || !hotKeys.isEmpty
    if hasLearnedPlan {
      for slot in stride(from: pool.slots - 1, through: 0, by: -1) where !pool.pinned[slot] && pool.keys[slot] == nil {
        return slot
      }
    } else {
      for slot in 0..<pool.slots where !pool.pinned[slot] && pool.keys[slot] == nil {
        return slot
      }
    }
    var victim = -1
    var oldestTier: UInt8 = .max
    var oldestUse = UInt64.max
    for slot in 0..<pool.slots where !pool.pinned[slot] && pool.use[slot] != now {
      let tier = hasLearnedPlan ? pool.tier[slot] : 0
      let use = pool.use[slot]
      if (tier, use) < (oldestTier, oldestUse) {
        oldestTier = tier; oldestUse = use; victim = slot
      }
    }
    return victim
  }

  /// One routed call's result for the projection `projection` of `layer`: runs `body` with the pool
  /// arrays holding the chunk's experts, `slots` mapping the chunk's expert ids to pool slots.
  /// `staging` writes the chunk to slots `0..<n` in ascending id order (the sorted prefill path
  /// needs slot order to follow expert order) and keeps none of it cached.
  fileprivate func fetch(projection: Int, layer: Int, chunk: [UInt32], staging: Bool) throws -> (
    slots: [UInt32: UInt32], arrays: [MLXArray], demandMisses: Int
  ) {
    try lock.withLock {
      ensurePool()
      let pool = pools[projection]
      guard chunk.count <= pool.slots else { throw Self.invalid("An expert chunk exceeds the pool.") }
      clock &+= 1
      let now = clock
      var slots: [UInt32: UInt32] = [:]
      var work: [(slot: Int, targetLayer: Int, expert: UInt32, demand: Bool)] = []
      var demandMisses = 0
      var evictedExistingSlot = false
      if staging {
        for (position, expert) in chunk.enumerated() {
          guard !pool.pinned[position] else {
            throw Self.invalid("Staged prefill chunk overlapped a pinned expert slot.")
          }
          if let old = pool.keys[position] {
            evictedExistingSlot = true
            pool.slotOf[old] = nil
            pool.keys[position] = nil
            pool.tier[position] = 0
            pool.prefetched.remove(old)
            stats.evictions &+= 1
            stats.residentBytes -= UInt64(pool.expertBytes)
          }
          work.append((position, layer, expert, true))
          demandMisses += 1
          slots[expert] = UInt32(position)
        }
        // Cached entries that sit in slots 0..<n were just dropped; none of the chunk stays cached.
      } else {
        var needed: [UInt32] = []
        for expert in chunk {
          let key = Key(layer: layer, expert: expert)
          if let slot = pool.slotOf[key] {
            pool.use[slot] = now
            if !pool.pinned[slot] { pool.tier[slot] = 1 }
            if pool.prefetched.remove(key) != nil, projection == 0 {
              stats.prefetchHits = (stats.prefetchHits ?? 0) &+ 1
            }
            slots[expert] = UInt32(slot)
            stats.hits &+= 1
          } else {
            needed.append(expert)
          }
        }
        for expert in needed {
          let key = Key(layer: layer, expert: expert)
          let wantsPin = pinKeys.contains(key)
          let wantsHot = hotKeys.contains(key)
          let victim = chooseVictim(in: pool, now: now, wantsPin: wantsPin)
          guard victim >= 0 else { throw Self.invalid("The expert cache has no slot to evict.") }
          if let old = pool.keys[victim] {
            evictedExistingSlot = true
            pool.slotOf[old] = nil
            pool.prefetched.remove(old)
            stats.evictions &+= 1
            stats.residentBytes -= UInt64(pool.expertBytes)
          }
          pool.keys[victim] = key
          pool.slotOf[key] = victim
          pool.use[victim] = now
          pool.pinned[victim] = wantsPin && victim >= experts
          pool.tier[victim] = (wantsPin || wantsHot) ? 1 : 0
          slots[expert] = UInt32(victim)
          work.append((victim, layer, expert, true))
          demandMisses += 1
        }
        // Row 2767: read-ahead of the next layers' learned decode-hot experts into free or cold probation slots.
        if chunk.count <= 16, !layerHotOrder.isEmpty {
          for step in 1...prefetchDepthInForce {
            let nextLayer = layer + step
            guard nextLayer < layers, let candidates = layerHotOrder[nextLayer] else { continue }
            var scheduledForLayer = 0
            for candidate in candidates where scheduledForLayer < 2 {
              let nextKey = Key(layer: nextLayer, expert: candidate)
              guard pool.slotOf[nextKey] == nil else { continue }
              var freeOrProbation = -1
              for slot in stride(from: pool.slots - 1, through: 0, by: -1) where !pool.pinned[slot] && pool.keys[slot] == nil {
                freeOrProbation = slot; break
              }
              if freeOrProbation < 0 {
                var oldest = UInt64.max
                for slot in 0..<pool.slots where !pool.pinned[slot] && pool.tier[slot] == 0 && pool.use[slot] != now {
                  if pool.use[slot] < oldest { oldest = pool.use[slot]; freeOrProbation = slot }
                }
              }
              guard freeOrProbation >= 0 else { break }
              if let old = pool.keys[freeOrProbation] {
                evictedExistingSlot = true
                pool.slotOf[old] = nil
                pool.prefetched.remove(old)
                stats.evictions &+= 1
                stats.residentBytes -= UInt64(pool.expertBytes)
              }
              pool.keys[freeOrProbation] = nextKey
              pool.slotOf[nextKey] = freeOrProbation
              pool.use[freeOrProbation] = now
              pool.tier[freeOrProbation] = 1
              pool.prefetched.insert(nextKey)
              work.append((freeOrProbation, nextLayer, candidate, false))
              scheduledForLayer += 1
            }
          }
        }
      }
      if !work.isEmpty {
        if staging || evictedExistingSlot { Stream.gpu.synchronize() }
        let failures = ParallelFailures()
        let rowCount = rows[0][projection].count, pointers = pool.pointers, rowBytes = pool.rowBytes
        let allRows = rows
        DispatchQueue.concurrentPerform(iterations: work.count * rowCount) { item in
          let row = item % rowCount, entry = work[item / rowCount]
          let location = allRows[entry.targetLayer][projection][row]
          let destination = pointers[row] + entry.slot * rowBytes[row]
          do {
            try NativeJANGHExpertStore.read(
              location.descriptor, offset: location.offset + Int64(entry.expert) * Int64(location.expertBytes),
              into: destination, count: location.expertBytes)
          } catch { failures.fail(error) }
        }
        if let failure = failures.failure {
          for entry in work {
            if let key = pool.keys[entry.slot], key.layer == entry.targetLayer, key.expert == entry.expert {
              pool.slotOf[key] = nil
              pool.keys[entry.slot] = nil
              pool.pinned[entry.slot] = false
              pool.tier[entry.slot] = 0
              pool.prefetched.remove(key)
            }
          }
          throw failure
        }
        let prefetches = work.count - demandMisses
        stats.misses &+= UInt64(demandMisses)
        if prefetches > 0, projection == 0 {
          stats.prefetchedExperts = (stats.prefetchedExperts ?? 0) &+ UInt64(prefetches)
        }
        stats.readBytes &+= UInt64(work.count * pool.expertBytes)
        if !staging {
          stats.residentBytes &+= UInt64(work.count * pool.expertBytes)
        }
      }
      let primary = pools[0]
      stats.residentExperts = primary.slotOf.count
      if !pinKeys.isEmpty || !hotKeys.isEmpty {
        stats.pinnedExperts = primary.pinned.reduce(0) { $0 + ($1 ? 1 : 0) }
        stats.protectedExperts = (0..<primary.slots).reduce(0) { count, slot in
          count + (!primary.pinned[slot] && primary.tier[slot] == 1 && primary.keys[slot] != nil ? 1 : 0)
        }
      }
      return (slots, pool.arrays, demandMisses)
    }
  }

  private final class ParallelFailures: @unchecked Sendable {
    private let lock = NSLock()
    private var firstFailure: (any Error)?
    func fail(_ error: any Error) { lock.withLock { if firstFailure == nil { firstFailure = error } } }
    var failure: (any Error)? { lock.withLock { firstFailure } }
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }

  /// Asks the patched loader to drop this pack's expert banks as each file opens, leaving
  /// copy-free placeholders, so a streaming load never maps the 13 GB of experts.
  static func registerSkippedBanks(directory: URL) {
    _ = orvletSkippedWeightsRevision
    OrvletSkippedWeights.register(directory: directory) { isStreamedBank($0) }
  }

  /// Replaces every layer's three quantized expert banks with streamed ones. The pack must cover
  /// every routed-expert byte the admission counted.
  static func install(on model: Any, directory: URL, streamableBytes: UInt64? = nil, initialSlots: Int = minimumSlots) throws
    -> NativeGemma4ExpertStore
  {
    guard let root = model as? Module else {
      throw CoreFailure(code: "unavailable_capability", message: "This model's experts cannot stream from SSD.")
    }
    let store = try NativeGemma4ExpertStore(directory: directory, initialSlots: initialSlots)
    if let streamableBytes, store.totalBytes != streamableBytes {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "Only part of this model's routed experts can stream from SSD (\(store.totalBytes) of \(streamableBytes) bytes).")
    }
    let named = root.namedModules()
    let byPath = Dictionary(named.map { ($0.0, $0.1) }, uniquingKeysWith: { first, _ in first })
    var replaced = 0
    for (path, module) in named {
      guard module is QuantizedSwitchLinear,
        let projection = projectionNames.firstIndex(where: { path.hasSuffix(".experts.switch_glu.\($0)") }),
        let layer = layerIndex(path)
      else { continue }
      let parentPath = String(path.dropLast(projectionNames[projection].count + 1))
      guard let parent = byPath[parentPath], layer < store.layers else {
        throw CoreFailure(code: "unavailable_capability", message: "Cannot place the streamed experts of \(path).")
      }
      let streamed = NativeGemma4StreamedSwitchLinear(
        store: store, layer: layer, projection: projection, groupSize: store.groupSize, bits: store.bits)
      parent.update(modules: ModuleChildren(values: [projectionNames[projection]: .value(streamed)]))
      replaced += 1
    }
    guard replaced == store.layers * projectionNames.count else {
      throw CoreFailure(
        code: "unavailable_capability",
        message: "Streamed \(replaced) of \(store.layers * projectionNames.count) expert banks; this model cannot stream from SSD.")
    }
    return store
  }

  private static func layerIndex(_ path: String) -> Int? {
    guard let range = path.range(of: "layers.") else { return nil }
    let digits = path[range.upperBound...].prefix { $0.isNumber }
    return Int(digits)
  }

  /// Row 2289: executes `SwitchGLU` (`up_proj`, `gate_proj`, activation, `down_proj`, unsort and
  /// weighted reduction) for `inputs.count` plain prefill chunks at `layer`, staging each ascending
  /// expert window from SSD once across all chunks of the group while preserving every chunk's own
  /// sort, indices and `gatherQuantizedMM` tensor shapes bit for bit.
  func forwardSwitchGLUGroup(
    layer: Int,
    inputs: [MLXArray],
    topKIndices: [MLXArray],
    topKWeights: [MLXArray],
    activation: (MLXArray, MLXArray) -> MLXArray
  ) throws -> [MLXArray] {
    precondition(inputs.count == topKIndices.count && inputs.count == topKWeights.count)
    guard !inputs.isEmpty else { return [] }
    struct PreparedChunk {
      var x: MLXArray
      var idx: MLXArray
      var invOrder: MLXArray?
      var doSort: Bool
    }
    let prepared: [PreparedChunk] = (0..<inputs.count).map { g in
      var x = MLX.expandedDimensions(inputs[g], axes: [-2, -3])
      let indices = topKIndices[g]
      let doSort = indices.size >= 64
      if doSort {
        let (sortedX, sortedIdx, invOrder) = gatherSort(x: x, indices: indices)
        return PreparedChunk(x: sortedX, idx: sortedIdx, invOrder: invOrder, doSort: true)
      }
      return PreparedChunk(x: x, idx: indices, invOrder: nil, doSort: false)
    }
    eval(prepared.map(\.idx))
    let hostIndices = prepared.map { $0.idx.asArray(UInt32.self) }
    let chunkUniques = hostIndices.map { Array(Set($0)).sorted() }
    var unionSet = Set<UInt32>()
    for unique in chunkUniques { unionSet.formUnion(unique) }
    let uniqueUnion = unionSet.sorted()
    guard let last = uniqueUnion.last else {
      return inputs.map { MLXArray.zeros($0.shape, dtype: $0.dtype) }
    }
    guard last < UInt32(experts) else {
      throw Self.invalid("Routed expert id \(last) is out of range.")
    }
    let capacity = unpinnedSlotCount
    let totalTokens = inputs.reduce(0) { $0 + $1.dim(0) }

    func runGroupedProjection(
      projection: Int,
      xs: [MLXArray],
      recordTelemetry: Bool
    ) throws -> [MLXArray] {
      var outputs = [MLXArray?](repeating: nil, count: xs.count)
      var totalDemandMisses = 0
      var start = 0
      while start < uniqueUnion.count {
        let window = Array(uniqueUnion[start ..< min(start + capacity, uniqueUnion.count)])
        let (slots, arrays, demandMisses) = try fetch(
          projection: projection, layer: layer, chunk: window, staging: true)
        totalDemandMisses += demandMisses
        let bankArrays = arrays.map { $0[0..<window.count] }
        let low = window[0], high = window[window.count - 1]
        let lowSlot = slots[low]!, highSlot = slots[high]!
        let multiWindow = uniqueUnion.count > window.count
        var toEval: [MLXArray] = []
        for g in 0..<xs.count {
          let chunkUnique = chunkUniques[g]
          guard let chunkFirst = chunkUnique.first, let chunkLast = chunkUnique.last else { continue }
          let intersects: Bool = {
            if chunkLast < low || chunkFirst > high { return false }
            return chunkUnique.contains { $0 >= low && $0 <= high }
          }()
          guard intersects else { continue }
          let host = hostIndices[g]
          let idxShape = prepared[g].idx.shape
          let doSort = prepared[g].doSort
          if chunkFirst >= low && chunkLast <= high {
            let remapped = host.map { slots[$0]! }
            let product = MLX.gatherQuantizedMM(
              xs[g], bankArrays[0], scales: bankArrays[1], biases: bankArrays[2],
              rhsIndices: MLXArray(remapped, idxShape), transpose: true, groupSize: groupSize, bits: bits,
              mode: .affine, sortedIndices: doSort)
            outputs[g] = product
            if multiWindow { toEval.append(product) }
          } else {
            var remapped = [UInt32](repeating: 0, count: host.count)
            var member = [Bool](repeating: false, count: host.count)
            for (position, id) in host.enumerated() {
              if let slot = slots[id] {
                remapped[position] = slot
                member[position] = true
              } else {
                remapped[position] = id < low ? lowSlot : highSlot
              }
            }
            let product = MLX.gatherQuantizedMM(
              xs[g], bankArrays[0], scales: bankArrays[1], biases: bankArrays[2],
              rhsIndices: MLXArray(remapped, idxShape), transpose: true, groupSize: groupSize, bits: bits,
              mode: .affine, sortedIndices: doSort)
            let mask = MLXArray(member, idxShape).reshaped(
              idxShape + Array(repeating: 1, count: product.ndim - idxShape.count))
            let next = outputs[g].map { MLX.where(mask, product, $0) }
              ?? MLX.where(mask, product, MLXArray.zeros(like: product))
            outputs[g] = next
            toEval.append(next)
          }
        }
        if !toEval.isEmpty { eval(toEval) }
        start += window.count
      }
      if recordTelemetry {
        recordRoutedCall(
          layer: layer, tokens: max(2, totalTokens), experts: uniqueUnion, misses: totalDemandMisses)
      }
      return (0..<xs.count).map { g in
        outputs[g] ?? MLXArray.zeros(xs[g].shape, dtype: xs[g].dtype)
      }
    }

    let xUps = try runGroupedProjection(projection: 1, xs: prepared.map(\.x), recordTelemetry: false)
    let xGates = try runGroupedProjection(projection: 0, xs: prepared.map(\.x), recordTelemetry: true)
    let activated = (0..<inputs.count).map { g in activation(xGates[g], xUps[g]) }
    let downs = try runGroupedProjection(projection: 2, xs: activated, recordTelemetry: false)
    return (0..<inputs.count).map { g in
      var out = downs[g]
      if let invOrder = prepared[g].invOrder {
        out = scatterUnsort(x: out, invOrder: invOrder, shape: topKIndices[g].shape)
      }
      let squeezed = MLX.squeezed(out, axis: -2)
      let weights = topKWeights[g].asType(squeezed.dtype)
      return weightedExpertSum(squeezed, weights)
    }
  }

  func outputDimension(projection: Int) -> Int {
    guard projection >= 0, projection < pools.count, let first = pools[projection].rowShapes.first, let dim = first.first else {
      return 1
    }
    return dim
  }
}

/// A quantized expert bank whose experts live on SSD (row 1975). Drop-in for the loaded
/// `QuantizedSwitchLinear`: `SwitchGLU` calls it with the routed ids and gets the same product.
final class NativeGemma4StreamedSwitchLinear: QuantizedSwitchLinear, @unchecked Sendable {
  let store: NativeGemma4ExpertStore
  let layer: Int
  let projection: Int

  init(store: NativeGemma4ExpertStore, layer: Int, projection: Int, groupSize: Int, bits: Int) {
    self.store = store; self.layer = layer; self.projection = projection
    // A one-expert placeholder keeps the module tree's own arrays tiny; the pool holds the experts.
    super.init(
      SwitchLinear(inputDims: groupSize, outputDims: 1, numExperts: 1, bias: false),
      groupSize: groupSize, bits: bits, mode: .affine)
  }

  override func callAsFunction(_ x: MLXArray, _ indices: MLXArray, sortedIndices: Bool = false) -> MLXArray {
    do { return try streamed(x, indices, sortedIndices: sortedIndices) } catch {
      // Module forwards are non-throwing; record on the request latch so the generation fails
      // closed with `provider_failure` instead of aborting an in-process embedding host.
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "Gemma 4 expert streaming failed: \(error)")
      let outDim = store.outputDimension(projection: projection)
      let xBatch = Array(x.shape.dropLast(min(2, x.ndim)))
      let iBatch = indices.shape
      let rank = max(xBatch.count, iBatch.count)
      let leading: [Int] = (0..<rank).map { idx in
        let xd = idx < rank - xBatch.count ? 1 : xBatch[idx - (rank - xBatch.count)]
        let id = idx < rank - iBatch.count ? 1 : iBatch[idx - (rank - iBatch.count)]
        return max(xd, id)
      }
      let rows = x.ndim >= 2 ? [x.dim(-2)] : []
      return MLXArray.zeros(leading + rows + [outDim], dtype: x.dtype)
    }
  }

  private func streamed(_ x: MLXArray, _ indices: MLXArray, sortedIndices: Bool) throws -> MLXArray {
    let host = indices.asArray(UInt32.self)
    let unique = Array(Set(host)).sorted()
    guard let first = unique.first, let last = unique.last else { return MLXArray.zeros(x.shape) }
    guard last < UInt32(store.experts) else {
      throw CoreFailure(code: "invalid_input", message: "Routed expert id \(last) is out of range.")
    }
    // The sorted path's rows are in ascending expert order, so staged slots keep that order in
    // unpinned slots `0..<unpinnedSlotCount`; the unsorted decode path reuses cached slots.
    let staging = sortedIndices
    let capacity = staging ? store.unpinnedSlotCount : store.slotCount
    let isSingleTokenDecode = !staging && indices.ndim >= 2 && indices.dim(0) == 1
    let tokenCount = isSingleTokenDecode
      ? 1
      : max(2, indices.size / max(1, indices.ndim >= 2 ? indices.dim(indices.ndim - 1) : 8))
    var totalDemandMisses = 0
    var accumulated: MLXArray?
    var start = 0
    while start < unique.count {
      let chunk = Array(unique[start ..< min(start + capacity, unique.count)])
      let single = chunk.count == unique.count
      let (slots, arrays, demandMisses) = try store.fetch(projection: projection, layer: layer, chunk: chunk, staging: staging)
      totalDemandMisses += demandMisses
      let low = chunk[0], high = chunk[chunk.count - 1]
      let lowSlot = slots[low]!, highSlot = slots[high]!
      var remapped = [UInt32](repeating: 0, count: host.count)
      var member = [Bool](repeating: false, count: host.count)
      for (position, id) in host.enumerated() {
        if let slot = slots[id] { remapped[position] = slot; member[position] = true } else {
          remapped[position] = id < low ? lowSlot : highSlot
        }
      }
      let bankArrays = staging ? arrays.map { $0[0..<chunk.count] } : arrays
      let product = MLX.gatherQuantizedMM(
        x, bankArrays[0], scales: bankArrays[1], biases: bankArrays[2],
        rhsIndices: MLXArray(remapped, indices.shape), transpose: true, groupSize: groupSize, bits: bits,
        mode: mode, sortedIndices: sortedIndices)
      if single {
        if projection == 0 {
          store.recordRoutedCall(layer: layer, tokens: tokenCount, experts: unique, misses: totalDemandMisses)
        }
        return product
      }
      let mask = MLXArray(member, indices.shape).reshaped(
        indices.shape + Array(repeating: 1, count: product.ndim - indices.ndim))
      accumulated = accumulated.map { MLX.where(mask, product, $0) } ?? MLX.where(mask, product, MLXArray.zeros(like: product))
      // The next chunk rewrites pool slots this product reads.
      eval(accumulated!)
      start += chunk.count
      _ = first
    }
    if projection == 0 {
      store.recordRoutedCall(layer: layer, tokens: tokenCount, experts: unique, misses: totalDemandMisses)
    }
    return accumulated!
  }
}

extension NativeGemma4ExpertBudget {
  /// The budget of an MLX-quantized pack, priced from its real tensor sizes (row 1975): the
  /// resident core is every `language_model.` tensor outside the experts; towers for other
  /// modalities stay memory-mapped and untouched by a text turn, so they are listed apart.
  struct Measured: Sendable, Equatable {
    var coreBytes: Int
    var otherModalityBytes: Int
    var expertPackBytes: Int
    var bytesPerExpert: Int
    var perTokenExpertBytes: Int
    var keyValueBytes: Int
    var workspaceBytes: Int
    var poolSlots: Int
    var poolBytes: Int { poolSlots * bytesPerExpert }
    var residentBytes: Int { coreBytes + keyValueBytes + workspaceBytes + poolBytes }
  }

  static func measured(
    directory: URL, contextTokens: Int, poolSlots: Int = NativeGemma4ExpertStore.minimumSlots,
    workspaceBytes: Int = defaultWorkspaceBytes
  ) throws -> Measured {
    guard contextTokens > 0 else {
      throw CoreFailure(code: "invalid_input", message: "The context must be at least one token.")
    }
    guard poolSlots >= NativeGemma4ExpertStore.minimumSlots else {
      throw CoreFailure(
        code: "invalid_input",
        message: "The expert pool needs at least \(NativeGemma4ExpertStore.minimumSlots) slots.")
    }
    guard (try? NativeGemma4ExpertStore.layout(directory: directory)) != nil else {
      throw CoreFailure(code: "invalid_model", message: "This folder is not an MLX-quantized Gemma 4 mixture-of-experts pack.")
    }
    let data = try Data(contentsOf: directory.appendingPathComponent("config.json"))
    guard let configuration = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "invalid_model", message: "config.json is not an object.")
    }
    let geometry = try geometry(configuration)
    var core = 0, other = 0, experts = 0
    for (name, pair) in try NativeSafetensorsHeaders.index(in: directory) {
      if NativeGemma4ExpertStore.isStreamedBank(name) { experts += pair.1.byteCount }
      else if name.hasPrefix("language_model.") { core += pair.1.byteCount }
      else { other += pair.1.byteCount }
    }
    guard experts > 0 else { throw CoreFailure(code: "invalid_model", message: "The pack has no streamable experts.") }
    let perExpert = experts / (geometry.experts * geometry.layers)
    let element = 2
    let sliding = geometry.slidingLayers * geometry.keyValueHeads * geometry.headDimension * 2 * element
      * min(contextTokens, geometry.slidingWindow)
    let full = geometry.fullAttentionLayers * geometry.globalKeyValueHeads * geometry.globalHeadDimension * 2
      * element * contextTokens
    return Measured(
      coreBytes: core, otherModalityBytes: other, expertPackBytes: experts, bytesPerExpert: perExpert,
      perTokenExpertBytes: perExpert * geometry.expertsPerToken * geometry.layers,
      keyValueBytes: sliding + full, workspaceBytes: workspaceBytes, poolSlots: poolSlots)
  }
}
