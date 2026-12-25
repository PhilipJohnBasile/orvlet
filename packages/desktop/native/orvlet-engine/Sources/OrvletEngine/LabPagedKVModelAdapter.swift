// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// Stores ordinary attention keys and values in fixed 16-token pages inside per-layer page pools
/// (specs/orvlet-engine-paged-kv-row-1121.md). A pool is a list of chunk arrays
/// `[pages, kvHeads, 16, headDim]`; chunks are allocated as the history grows and never reallocated
/// or moved. A page table maps each logical page to a pool page; freed pages go back to the pool and
/// are reused lowest-first, and trailing chunks with no live page are released. Decode attention
/// reads the pages in place through `LabPagedAttentionKernel`; longer query blocks gather the pool
/// once in its own chunk layout and use MLX's fused attention with a positional mask.
final class LabPagedKVCache: KVCacheAttentionProtocol {
  static let pageSize = 16
  /// Chunk sizes in pages: 16, 16 and 32 pages, then 64 (1,024 positions), so a short chat holds
  /// little unfilled capacity, unfilled capacity stays under one chunk, and one decode dispatch
  /// binds the whole history up to 10,240 positions.
  static func chunkPages(at index: Int) -> Int {
    index < 2 ? 16 : index == 2 ? 32 : 64
  }

  private static let liveCounter = NativeLockedCount()
  /// Pages held by every paged cache in this process: live requests, kept prompt caches and copies.
  static var livePages: Int { liveCounter.withLock { $0 } }

  /// Pages held by the paged layers of one cache, or nil when no layer is paged.
  static func pageCount(_ cache: [KVCache]) -> Int? {
    let paged = cache.compactMap { $0 as? LabPagedKVCache }
    return paged.isEmpty ? nil : paged.reduce(0) { $0 + $1.pageCount }
  }

  /// The pool: key and value chunk arrays, the first pool page of each chunk, and free pool pages.
  private var keyChunks: [MLXArray] = []
  private var valueChunks: [MLXArray] = []
  private var chunkStarts: [Int] = []
  private var poolPages = 0
  private var freePages: [Int] = []
  /// Pool page of each logical page.
  private var table: [Int] = []
  /// Decode dispatch plan for the current table (rebuilt when the table changes).
  private var plan: [(firstPage: Int, pages: Int, table: MLXArray, chunks: [Int])]?
  private var scaleArray: (Float, MLXArray)?

  // MARK: Hot tier (row 2532)
  //
  // With `kvHotCacheMB` set, a cache keeps at most its share of that budget resident and writes
  // whole pool chunks to an append-only spill file. The page table stays the sparse index in RAM;
  // `residentChunks` and `spilledSegments` say where a chunk's bytes are. A chunk slot is never
  // freed while one of its pages is in the page table, so a table entry is stable either way.
  private var spillStore: LabPagedKVSpillStore?
  private var hotBytes = 0
  private var residentChunks: [Bool] = []
  private var spilledSegments: [Int: LabPagedKVSpillSegment] = [:]
  private var coldCapacityPages = 0
  private var spilledPagesHeld = 0
  private var headGeometry: LabPagedKVSpillStore.Geometry?
  private var reportedResidentBytes = 0
  private var reportedSpilledBytes = 0
  private(set) var spillReadbackFailed = false

  private static let residentByteCounter = NativeLockedCount()
  private static let spilledByteCounter = NativeLockedCount()

  /// Key/value bytes resident across every paged cache in this process (the hot tier).
  static var liveResidentBytes: Int { residentByteCounter.withLock { $0 } }
  /// Key/value bytes in spill files across every paged cache in this process.
  static var liveSpilledBytes: Int { spilledByteCounter.withLock { $0 } }

  private static var emptyChunk: MLXArray { MLXArray.zeros([0]) }

  var offset = 0
  var maxSize: Int? { nil }
  var ropeOffset: RoPEOffset { .scalar(offset) }
  var pageCount: Int { table.count }
  /// Pages holding exactly `pageSize` positions; these are reused in place after a trim.
  var fullPageCount: Int { offset / Self.pageSize }
  /// Pool page of each logical page, so tests can prove reuse without copying.
  var pageIdentities: [Int] { table }
  /// Pool chunks currently allocated (pages of capacity).
  var poolCapacityPages: Int { poolPages }
  var chunkCount: Int { keyChunks.count }

  // MARK: Reserved context, committed blocks (row 2401)

  /// The serving context this cache reserved index address space for when it was created
  /// (specs/orvlet-engine-paged-kv-row-1121.md, "Reserved context"). The page table holds one
  /// slot per 16-token page of the whole context; no key/value block exists for a slot until a
  /// token is written to it. Zero when the cache was restored without a reservation (a kept
  /// prompt cache, a saved slot), where only the live pages matter.
  private(set) var reservedPositions = 0

  /// Logical pages the reservation spans.
  var reservedPages: Int { (reservedPositions + Self.pageSize - 1) / Self.pageSize }

  /// Pool pages whose key/value blocks are resident, including the unfilled tail of the last
  /// allocated block. This is what the cache actually committed to physical memory.
  var committedPages: Int { poolPages - coldCapacityPages }

  /// Bytes one pool page costs in this cache's head geometry, once a block exists.
  private var bytesPerPoolPage: Int? {
    if let geometry = headGeometry { return geometry.bytes(pages: 1) }
    guard let k = keyChunks.first, k.ndim == 4, let v = valueChunks.first, v.ndim == 4 else { return nil }
    return (k.dim(1) * Self.pageSize * k.dim(3) * k.dtype.size)
      + (v.dim(1) * Self.pageSize * v.dim(3) * v.dtype.size)
  }

  /// Key/value bytes resident for written blocks; zero before the first write.
  var committedBytes: Int { (bytesPerPoolPage ?? 0) * committedPages }

  /// Key/value bytes the whole reserved context would cost once written, or nil before the
  /// head geometry is known. Never allocated by the reservation itself.
  var reservedBytes: Int? { bytesPerPoolPage.map { $0 * reservedPages } }

  /// Index address space the reservation holds: one table slot per page. Written before any
  /// block is committed, so a load can declare the full context without paying for it.
  var reservedPageTableBytes: Int { table.capacity * MemoryLayout<Int>.size }

  /// Reserves the page table for `positions` tokens. This allocates index slots only; no key or
  /// value block is created until a token is written to it.
  func reserve(positions: Int) {
    guard positions > 0 else { return }
    reservedPositions = max(reservedPositions, positions)
    table.reserveCapacity(reservedPages)
    plan = nil
  }

  /// Process-wide high-water mark of committed key/value blocks across every paged cache, so a
  /// receipt can show what a request really committed after its cache is released (row 2401).
  private static let commitPeak = NativeLockedCommitPeak()
  static var peakCommittedPages: Int { commitPeak.snapshot.pages }
  static var peakCommittedBytes: Int { commitPeak.snapshot.bytes }
  static func resetCommitPeak() { commitPeak.reset() }

  private func recordCommitPeak() {
    Self.commitPeak.record(pages: committedPages, bytes: committedBytes)
  }

  // MARK: Hot tier API (row 2532)

  /// Key/value bytes one logical page pair costs in this cache's head geometry.
  private var bytesPerPagePair: Int {
    if let geometry = headGeometry { return geometry.bytes(pages: 1) }
    return bytesPerPoolPage ?? 0
  }

  /// Logical pages with a key/value block in RAM.
  var residentPages: Int { max(0, table.count - spilledPagesHeld) }
  /// Key/value bytes the hot tier holds now.
  var residentBytes: Int { committedBytes }
  /// Logical pages whose blocks live in the spill file.
  var spilledPages: Int { spilledPagesHeld }
  /// Key/value bytes the spill file holds now.
  var spilledBytes: Int { spilledPagesHeld * bytesPerPagePair }
  /// Index bytes the sparse page table occupies in RAM, independent of the history's size.
  var spillPageTableBytes: Int { table.count * MemoryLayout<Int>.size }
  /// Whether this cache has a hot tier configured (a budget or a spill file).
  var hotTierEnabled: Bool { hotBytes > 0 || spillStore != nil }
  /// Chunks whose blocks are in RAM.
  var residentChunkCount: Int { residentChunks.filter { $0 }.count }

  /// Configures the hot tier: a byte budget for this cache and the append-only file its cold
  /// chunks go to. The file geometry is taken from the first write's head shape.
  func configureHotTier(directory: URL, name: String, hotBytes: Int) {
    guard hotBytes > 0 else { return }
    self.hotBytes = hotBytes
    if spillStore == nil {
      self.spillDirectory = directory
      self.spillName = name
    }
  }

  private var spillDirectory: URL?
  private var spillName: String?

  private func ensureSpillStore(geometry: LabPagedKVSpillStore.Geometry) -> LabPagedKVSpillStore? {
    if let spillStore { return spillStore }
    guard let directory = spillDirectory, let name = spillName else { return nil }
    spillStore = try? LabPagedKVSpillStore(directory: directory, name: name, geometry: geometry)
    return spillStore
  }

  /// One chunk's capacity in pages (its slot stays allocated while a page names it).
  private func chunkCapacity(_ chunk: Int) -> Int {
    (chunk + 1 < chunkStarts.count ? chunkStarts[chunk + 1] : poolPages) - chunkStarts[chunk]
  }

  /// Keeps the load's byte counters exact as blocks move between RAM and the spill file.
  private func syncByteCounters() {
    let resident = residentBytes, spilled = spilledBytes
    let totalResident = Self.residentByteCounter.withLock { value -> Int in
      value += resident - reportedResidentBytes
      return value
    }
    Self.spilledByteCounter.withLock { $0 += spilled - reportedSpilledBytes }
    reportedResidentBytes = resident
    reportedSpilledBytes = spilled
    LabPagedKVSpillCounters.shared.recordResident(bytes: max(0, totalResident))
  }

  /// Moves the oldest fully written, non-tail chunk to the spill file until the cache is inside
  /// its budget. Called after an append writes blocks; no synchronous I/O.
  private func enforceHotBudget(reserving bytes: Int = 0) {
    guard hotBytes > 0, let spill = spillStore else { return }
    while residentBytes > hotBytes - bytes {
      guard let victim = oldestEvictableChunk(includeTail: bytes > 0) else { return }
      let keys = keyChunks[victim], values = valueChunks[victim]
      guard keys.dim(0) > 0, values.dim(0) > 0 else { return }
      keyChunks[victim] = Self.emptyChunk
      valueChunks[victim] = Self.emptyChunk
      residentChunks[victim] = false
      let segment = spill.write(keys: keys, values: values)
      spilledSegments[victim] = segment
      spilledPagesHeld += segment.pages
      coldCapacityPages += segment.pages
      plan = nil
      syncByteCounters()
    }
  }

  /// The lowest-numbered chunk that holds only written pages and is not the append tail.
  private func oldestEvictableChunk(includeTail: Bool) -> Int? {
    let end = includeTail ? chunkStarts.count : max(0, chunkStarts.count - 1)
    for chunk in 0..<end where residentChunks[chunk] && spilledSegments[chunk] == nil {
      let capacity = chunkCapacity(chunk)
      guard capacity > 0 else { continue }
      let first = chunkStarts[chunk]
      // Every slot holds a written page: the last page of the chunk is below the append tail.
      guard first + capacity <= table.count else { continue }
      return chunk
    }
    return nil
  }

  /// Loads a spilled chunk back into its pool slot. A chunk that was dropped after a trim is
  /// recreated as zeros, because every page still naming it is about to be appended over.
  @discardableResult
  private func loadChunk(_ chunk: Int) -> Bool {
    guard chunk < chunkStarts.count else { return false }
    if chunk < residentChunks.count, residentChunks[chunk], keyChunks[chunk].dim(0) > 0 { return true }
    guard let geometry = headGeometry else { return false }
    if let segment = spilledSegments.removeValue(forKey: chunk) {
      coldCapacityPages -= segment.pages
      let heldPages = min(segment.pages, table.count - chunkStarts[chunk])
      guard let loaded = spillStore?.read(segment) else {
        spillReadbackFailed = true
        NativeForwardFailureLatch.recordCurrent(
          code: "provider_failure",
          message: "Paged KV spill chunk \(chunk) could not be read back from the spill store.")
        let shape = [chunkCapacity(chunk)] + geometry.arrayShape
        keyChunks[chunk] = MLXArray.zeros(shape, dtype: geometry.dtype)
        valueChunks[chunk] = MLXArray.zeros(shape, dtype: geometry.dtype)
        spilledPagesHeld = max(0, spilledPagesHeld - heldPages)
        residentChunks[chunk] = true
        plan = nil
        syncByteCounters()
        return false
      }
      keyChunks[chunk] = loaded.keys
      valueChunks[chunk] = loaded.values
      spilledPagesHeld = max(0, spilledPagesHeld - heldPages)
      LabPagedKVSpillCounters.shared.recordReload()
    } else {
      let shape = [chunkCapacity(chunk)] + geometry.arrayShape
      keyChunks[chunk] = MLXArray.zeros(shape, dtype: geometry.dtype)
      valueChunks[chunk] = MLXArray.zeros(shape, dtype: geometry.dtype)
    }
    residentChunks[chunk] = true
    plan = nil
    syncByteCounters()
    return true
  }

  /// A chunk's key/value arrays in RAM, loading or reallocating them when the chunk is cold.
  private func residentChunk(_ chunk: Int) -> (keys: MLXArray, values: MLXArray) {
    if !residentChunks[chunk] || keyChunks[chunk].dim(0) == 0 { loadChunk(chunk) }
    return (keyChunks[chunk], valueChunks[chunk])
  }

  /// Reloads every spilled chunk (trim, portable snapshot, copies).
  private func reloadAllSpilled() {
    for chunk in Array(spilledSegments.keys) { loadChunk(chunk) }
  }

  /// Recomputes the spill index after a trim: segments with no surviving page are discarded.
  private func rebuildSpillIndex() {
    guard !spilledSegments.isEmpty else { coldCapacityPages = 0; spilledPagesHeld = 0; syncByteCounters(); return }
    var live = [Int](repeating: 0, count: max(chunkStarts.count, (spilledSegments.keys.max() ?? 0) + 1))
    for page in table { live[location(page).chunk] += 1 }
    var held = 0
    for (chunk, segment) in spilledSegments {
      if chunk >= chunkStarts.count || live[chunk] == 0 {
        spilledSegments.removeValue(forKey: chunk)
      } else {
        held += min(live[chunk], segment.pages)
      }
    }
    if residentChunks.count > chunkStarts.count {
      residentChunks.removeLast(residentChunks.count - chunkStarts.count)
    }
    coldCapacityPages = spilledSegments.values.reduce(0) { $0 + $1.pages }
    spilledPagesHeld = held
    syncByteCounters()
  }

  var metaState: [String] {
    get { [""] }
    set {
      guard newValue.count == 1 && newValue[0].isEmpty else { return }
    }
  }

  var isTrimmable: Bool { true }

  init() {}

  deinit {
    let held = table.count
    if held > 0 { Self.liveCounter.withLock { $0 -= held } }
    Self.residentByteCounter.withLock { $0 -= reportedResidentBytes }
    Self.spilledByteCounter.withLock { $0 -= reportedSpilledBytes }
  }

  func innerState() -> [MLXArray] { keyChunks + valueChunks }

  func isTrimmable(after positions: Int) -> Bool { isTrimmable }

  func prepare(lengths: [Int]?) {}

  func prepare(lengths: MLXArray?) {}

  func finalize() {}

  private var lastWindowSize: Int?

  func makeMask(
    n: Int, windowSize: Int?, returnArray: Bool
  ) -> MLXFast.ScaledDotProductAttentionMaskMode {
    lastWindowSize = windowSize
    if n == 1 { return .none }
    if returnArray || (windowSize != nil && n > windowSize!) {
      return .array(createCausalMask(n: n, offset: offset, windowSize: windowSize))
    }
    return .causal
  }

  /// The pool's own arrays (key chunks, then value chunks): what the generation loop evaluates
  /// after every token, so reading it never copies the history. Setting it takes either the same
  /// pool arrays (for example materialized copies of them; table and offset are kept) or the
  /// portable dense pair `[keys, values]` of shape `[1, heads, tokens, dim]`, which is split into
  /// pages. Saving and the portable layout use `denseState`.
  var state: [MLXArray] {
    get { keyChunks + valueChunks }
    set {
      let pool = keyChunks + valueChunks
      if !newValue.isEmpty, newValue.count == pool.count,
        zip(newValue, pool).allSatisfy({ $0.shape == $1.shape && $0.dtype == $1.dtype })
      {
        keyChunks = Array(newValue[0..<keyChunks.count])
        valueChunks = Array(newValue[keyChunks.count...])
        return
      }
      denseState = newValue
    }
  }

  /// Keys and values as one dense pair `[1, heads, tokens, dim]` (the `KVCacheSimple` layout), or
  /// empty. Reading it gathers the history once.
  var denseState: [MLXArray] {
    get {
      guard offset > 0 else { return [] }
      let (keys, values) = gathered()
      return [keys, values]
    }
    set {
      release(keepingPages: 0)
      offset = 0
      guard newValue.count == 2, let keys = newValue.first, let values = newValue.last else { return }
      guard keys.ndim == 4, values.ndim == 4,
        keys.dim(0) == values.dim(0), keys.dim(1) == values.dim(1), keys.dim(2) == values.dim(2)
      else { return }
      append(keys: keys, values: values)
    }
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    guard append(keys: keys, values: values), offset > 0 else { return (keys, values) }
    return gathered()
  }

  /// 1..16 query positions read the pages in place (`LabPagedAttentionKernel.attendMultiQuery`).
  /// Longer blocks gather the pool into one transient pair sized by pool capacity, not by token count,
  /// and run MLX's fused attention with the causal or given mask at absolute positions.
  func updateAndAttend(
    queries: MLXArray,
    keys: MLXArray,
    values: MLXArray,
    scale: Float,
    mask: MLXFast.ScaledDotProductAttentionMaskMode
  ) -> MLXArray {
    guard append(keys: keys, values: values), offset > 0 else {
      return MLXArray.zeros([queries.dim(0), queries.dim(1), queries.dim(2), values.dim(-1)], dtype: queries.dtype)
    }
    let queryLength = queries.dim(2)
    let queryHeads = queries.dim(1), kvHeads = keys.dim(1), headDim = queries.dim(3)
    // Hot tier (row 2532): a spilled chunk cannot be read in place by the decode kernel or the
    // one-shot gather, so the history is folded batch by batch into one online-softmax pass.
    if spilledPagesHeld > 0 {
      return spilledAttention(queries: queries, scale: scale, mask: mask)
    }
    let windowSize = lastWindowSize
    lastWindowSize = nil
    let supportsDirectMask: Bool = {
      if queryLength == 1 {
        return (mask.mode.isEmpty || mask.mode == "causal") && mask.mask == nil
      }
      return mask.mode == "causal" && mask.mask == nil
    }()
    if (1...LabPagedAttentionKernel.maxMultiQueryRows).contains(queryLength),
      queries.dim(0) == 1, supportsDirectMask,
      keys.dim(3) == headDim, values.dim(3) == headDim,
      LabPagedAttentionKernel.supports(queryHeads: queryHeads, kvHeads: kvHeads, headDim: headDim)
    {
      let geometry = LabPagedAttentionKernel.Geometry(
        queryHeads: queryHeads, kvHeads: kvHeads, headDim: headDim, pageSize: Self.pageSize)
      let dispatches = dispatchPlan().map { item in
        LabPagedAttentionKernel.Dispatch(
          startToken: item.firstPage * Self.pageSize,
          endToken: min(offset, (item.firstPage + item.pages) * Self.pageSize),
          table: item.table, chunks: item.chunks)
      }
      return LabPagedAttentionKernel.attendMultiQuery(
        queries: queries, scale: scaleValue(scale), geometry: geometry, dispatches: dispatches,
        keyChunks: keyChunks, valueChunks: valueChunks, windowSize: windowSize)
    }

    // Longer query blocks (prefill, custom mask arrays) read one gathered copy of the
    // history, in the same layout and with the same mask as the contiguous cache.
    let (allKeys, allValues) = gathered()
    return MLXFast.scaledDotProductAttention(
      queries: queries, keys: allKeys, values: allValues, scale: scale, mask: mask)
  }

  @discardableResult
  func trim(_ n: Int) -> Int {
    let trimmed = min(offset, max(0, n))
    guard trimmed > 0 else { return 0 }
    offset -= trimmed
    release(keepingPages: (offset + Self.pageSize - 1) / Self.pageSize)
    if let tail = table.last, spilledSegments[location(tail).chunk] != nil {
      loadChunk(location(tail).chunk)
    }
    return trimmed
  }

  /// The copy shares this cache's chunk arrays until either side writes a chunk (MLX arrays are
  /// values: a write to a shared chunk produces a new array), and owns its own page table.
  func copy() -> any KVCache {
    let result = LabPagedKVCache()
    result.keyChunks = keyChunks.map { $0[.ellipsis] }
    result.valueChunks = valueChunks.map { $0[.ellipsis] }
    result.chunkStarts = chunkStarts
    result.poolPages = poolPages
    result.freePages = freePages
    result.table = table
    result.offset = offset
    result.reservedPositions = reservedPositions
    result.spillStore = spillStore
    result.hotBytes = hotBytes
    result.residentChunks = residentChunks
    result.spilledSegments = spilledSegments
    result.coldCapacityPages = coldCapacityPages
    result.spillDirectory = spillDirectory
    result.spillName = spillName.map { $0 + "-" + UUID().uuidString }
    result.spilledPagesHeld = spilledPagesHeld
    result.headGeometry = headGeometry
    result.syncByteCounters()
    if !table.isEmpty { Self.liveCounter.withLock { $0 += table.count } }
    return result
  }

  // MARK: Pool

  private func location(_ page: Int) -> (chunk: Int, slot: Int) {
    var low = 0, high = chunkStarts.count - 1
    while low < high {
      let middle = (low + high + 1) / 2
      if chunkStarts[middle] <= page { low = middle } else { high = middle - 1 }
    }
    return (low, page - chunkStarts[low])
  }

  private func allocatePage(like keys: MLXArray, _ values: MLXArray) -> Int {
    if !freePages.isEmpty {
      let index = freePages.indices.min { freePages[$0] < freePages[$1] }!
      return freePages.remove(at: index)
    }
    var pages = Self.chunkPages(at: keyChunks.count)
    if hotBytes > 0, let geometry = headGeometry {
      let bytes = geometry.bytes(pages: 1)
      pages = min(pages, max(1, hotBytes / bytes))
      if !keyChunks.isEmpty { enforceHotBudget(reserving: pages * bytes) }
    }
    keyChunks.append(MLXArray.zeros([pages, keys.dim(1), Self.pageSize, keys.dim(3)], dtype: keys.dtype))
    valueChunks.append(MLXArray.zeros([pages, values.dim(1), Self.pageSize, values.dim(3)], dtype: values.dtype))
    chunkStarts.append(poolPages)
    residentChunks.append(true)
    let page = poolPages
    freePages.append(contentsOf: (poolPages + 1)..<(poolPages + pages))
    poolPages += pages
    return page
  }

  /// Keeps the first `keepingPages` logical pages, returns the rest to the pool, and releases
  /// trailing chunks that hold no live page.
  private func release(keepingPages: Int) {
    guard keepingPages < table.count else { return }
    let dropped = table.count - keepingPages
    freePages.append(contentsOf: table[keepingPages...])
    table.removeLast(dropped)
    Self.liveCounter.withLock { $0 -= dropped }
    plan = nil
    let live = Set(table)
    while let start = chunkStarts.last, !(start..<poolPages).contains(where: live.contains) {
      freePages.removeAll { $0 >= start }
      keyChunks.removeLast(); valueChunks.removeLast(); chunkStarts.removeLast()
      if !residentChunks.isEmpty { residentChunks.removeLast() }
      poolPages = start
    }
    rebuildSpillIndex()
  }

  @discardableResult
  private func append(keys: MLXArray, values: MLXArray) -> Bool {
    precondition(
      keys.ndim == 4 && values.ndim == 4
        && keys.dim(0) == values.dim(0) && keys.dim(1) == values.dim(1)
        && keys.dim(2) == values.dim(2),
      "A K/V update must have matching batch, head, and token dimensions.")
    precondition(keys.dim(0) == 1, "The paged K/V cache holds one sequence (batch 1).")
    if let geometry = headGeometry {
      precondition(
        keys.dim(1) == geometry.kvHeads && keys.dim(3) == geometry.headDim && values.dim(3) == geometry.headDim,
        "A K/V update must match the cache's head geometry.")
    }
    let tokenCount = keys.dim(2)
    guard tokenCount > 0 else { return true }
    if headGeometry == nil {
      headGeometry = LabPagedKVSpillStore.Geometry(
        pageSize: Self.pageSize, kvHeads: keys.dim(1), headDim: keys.dim(3), dtype: keys.dtype)
    }
    if hotBytes > 0, let headGeometry, ensureSpillStore(geometry: headGeometry) == nil {
      LabPagedKVSpillCounters.shared.recordWriteFailure()
      NativeForwardFailureLatch.recordCurrent(code: "provider_failure", message: "The paged KV spill file could not be opened.")
      return false
    }
    let (end, overflow) = offset.addingReportingOverflow(tokenCount)
    precondition(!overflow, "Paged KV token offset overflowed.")
    let neededPages = (end + Self.pageSize - 1) / Self.pageSize
    // Finish writing each chunk before reserving the next, even for a multi-chunk prefill.
    var token = offset
    while token < end {
      let logical = token / Self.pageSize
      if logical == table.count {
        table.append(allocatePage(like: keys, values))
        let extra = min(neededPages - table.count, freePages.count)
        for _ in 0..<extra { table.append(allocatePage(like: keys, values)) }
        Self.liveCounter.withLock { $0 += 1 + extra }
        plan = nil
        syncByteCounters()
      }
      let (chunk, slot) = location(table[logical])
      var pages = 1
      let chunkEnd = chunkCapacity(chunk)
      while logical + pages < table.count, (logical + pages) * Self.pageSize < end,
        slot + pages < chunkEnd, table[logical + pages] == table[logical] + pages
      { pages += 1 }
      let within = token % Self.pageSize
      let runEnd = min(end, (logical + pages) * Self.pageSize)
      let source = token - offset
      let count = runEnd - token
      // A trimmed cache can hand a free page back inside an older chunk; that chunk's arrays are
      // reallocated as zeros on first use so the write never touches an evicted slot.
      let (residentKeys, residentValues) = residentChunk(chunk)
      var chunkKeys = residentKeys, chunkValues = residentValues
      if within == 0 && count % Self.pageSize == 0 {
        let full = count / Self.pageSize
        chunkKeys[slot..<(slot + full)] = Self.pageMajor(keys[0, 0..., source..<(source + count), 0...], pages: full)
        chunkValues[slot..<(slot + full)] = Self.pageMajor(values[0, 0..., source..<(source + count), 0...], pages: full)
        token = runEnd
      } else {
        // A partial first or last page of the run.
        let pageCount = min(Self.pageSize - within, count)
        chunkKeys[slot, 0..., within..<(within + pageCount), 0...] = keys[0, 0..., source..<(source + pageCount), 0...]
        chunkValues[slot, 0..., within..<(within + pageCount), 0...] = values[0, 0..., source..<(source + pageCount), 0...]
        token += pageCount
      }
      keyChunks[chunk] = chunkKeys
      valueChunks[chunk] = chunkValues
    }
    offset = end
    recordCommitPeak()
    enforceHotBudget()
    syncByteCounters()
    return true
  }

  /// `[heads, pages * pageSize, dim]` → `[pages, heads, pageSize, dim]`.
  private static func pageMajor(_ tokens: MLXArray, pages: Int) -> MLXArray {
    tokens.reshaped([tokens.dim(0), pages, pageSize, tokens.dim(2)]).transposed(1, 0, 2, 3)
  }

  /// Keys and values `[1, heads, offset, dim]` in logical order: one copy, made from runs of
  /// consecutive pool slots.
  private func gathered() -> (MLXArray, MLXArray) {
    precondition(!table.isEmpty, "Attention needs a non-empty KV cache.")
    let (keys, values) = gatheredPages(0..<table.count)
    return (keys[.ellipsis, 0..<offset, 0...], values[.ellipsis, 0..<offset, 0...])
  }

  /// Keys and values `[1, heads, pages * pageSize, dim]` for logical pages `range`, in order. A
  /// spilled chunk is read into a transient batch array; the pool slot is left empty, so reading a
  /// batch never grows the hot tier. This batch is the only copy of the cold pages.
  private func gatheredPages(_ range: Range<Int>) -> (MLXArray, MLXArray) {
    precondition(!range.isEmpty, "Attention needs a non-empty KV cache.")
    var keyParts: [MLXArray] = [], valueParts: [MLXArray] = []
    var logical = range.lowerBound
    while logical < range.upperBound {
      let (chunk, slot) = location(table[logical])
      let chunkPages = chunkCapacity(chunk)
      var pages = 1
      while logical + pages < range.upperBound, slot + pages < chunkPages,
        table[logical + pages] == table[logical] + pages
      { pages += 1 }
      let (keys, values) = chunkForRead(chunk)
      keyParts.append(keys[slot..<(slot + pages)].transposed(1, 0, 2, 3))
      valueParts.append(values[slot..<(slot + pages)].transposed(1, 0, 2, 3))
      logical += pages
    }
    func join(_ parts: [MLXArray]) -> MLXArray {
      let pages = parts.count == 1 ? parts[0] : concatenated(parts, axis: 1)
      return pages.reshaped([1, pages.dim(0), pages.dim(1) * Self.pageSize, pages.dim(3)])
    }
    return (join(keyParts), join(valueParts))
  }

  /// A chunk's arrays for reading: the pool slot when resident, otherwise a transient read of its
  /// spilled segment. A cold chunk is never installed by a read, so attention cannot undo eviction.
  private func chunkForRead(_ chunk: Int) -> (keys: MLXArray, values: MLXArray) {
    if chunk < residentChunks.count, residentChunks[chunk], keyChunks[chunk].dim(0) > 0 {
      return (keyChunks[chunk], valueChunks[chunk])
    }
    if let segment = spilledSegments[chunk], let loaded = spillStore?.read(segment) {
      LabPagedKVSpillCounters.shared.recordReload()
      return (loaded.keys, loaded.values)
    }
    spillReadbackFailed = true
    NativeForwardFailureLatch.recordCurrent(
      code: "provider_failure",
      message: "Paged KV chunk \(chunk) is neither resident nor spilled.")
    if let geometry = headGeometry {
      let shape = [chunkCapacity(chunk)] + geometry.arrayShape
      let zeros = MLXArray.zeros(shape, dtype: geometry.dtype)
      return (zeros, zeros)
    }
    return (Self.emptyChunk, Self.emptyChunk)
  }

  /// Starts read-ahead for every spilled chunk the next page batch needs.
  private func prefetchPages(_ range: Range<Int>) {
    guard let spillStore, !spilledSegments.isEmpty else { return }
    var seen = Set<Int>()
    for page in range {
      let chunk = location(table[page]).chunk
      guard seen.insert(chunk).inserted, let segment = spilledSegments[chunk] else { continue }
      spillStore.prefetchIfNeeded(segment)
    }
  }

  /// Online-softmax attention over page batches (row 2532). Query blocks and KV batches are sized
  /// so the float32 score tensor of a pass stays inside the declared budget; every pass folds its
  /// max, denominator and value accumulator into the running result. No tensor of the whole
  /// history is materialized.
  private func spilledAttention(
    queries: MLXArray, scale: Float, mask: MLXFast.ScaledDotProductAttentionMaskMode
  ) -> MLXArray {
    guard let geometry = headGeometry, geometry.headDim == queries.dim(3),
      queries.dim(1) % geometry.kvHeads == 0 else {
      let (keys, values) = gathered()
      return MLXFast.scaledDotProductAttention(
        queries: queries, keys: keys, values: values, scale: scale, mask: mask)
    }
    // An explicit windowed array mask cannot be folded into a running max and denominator; one
    // gathered copy is served instead and the fallback is counted, never left implicit.
    if mask.mask != nil {
      LabPagedKVSpillCounters.shared.recordMaskedFallback()
      let (keys, values) = gathered()
      return MLXFast.scaledDotProductAttention(
        queries: queries, keys: keys, values: values, scale: scale, mask: mask)
    }
    let queryHeads = queries.dim(1), headDim = queries.dim(3)
    let kvHeads = geometry.kvHeads
    let groups = queryHeads / kvHeads
    let queryLength = queries.dim(2)
    let queryStart = offset - queryLength
    let causal = mask.mode == "causal"
    let scoreBudget = 8 << 20
    let queryBlock = min(queryLength, 1_024)
    let batchTokens = max(Self.pageSize,
      min(32_768, (scoreBudget / max(1, queryHeads * queryBlock)) / Self.pageSize * Self.pageSize))

    var outputs: [MLXArray] = []
    var queryBase = 0
    while queryBase < queryLength {
      let queryCount = min(queryBlock, queryLength - queryBase)
      let queriesFloat = queries[0..., 0..., queryBase..<(queryBase + queryCount), 0...].asType(.float32)
      let queryGrouped = queriesFloat.reshaped([1, kvHeads, groups, queryCount, headDim])
      var runningMax: MLXArray?
      var runningSum: MLXArray?
      var accumulator: MLXArray?
      var firstPage = 0
      while firstPage < table.count {
        let pageStop = min(table.count, firstPage + max(1, batchTokens / Self.pageSize))
        let nextPage = min(table.count, pageStop + max(1, batchTokens / Self.pageSize))
        if nextPage > pageStop { prefetchPages(pageStop..<nextPage) }
        let (keys, values) = gatheredPages(firstPage..<pageStop)
        let firstToken = firstPage * Self.pageSize
        let tokenStop = min(offset, pageStop * Self.pageSize)
        let tokens = tokenStop - firstToken
        var scores = matmul(
          queryGrouped,
          keys[0..., 0..., 0..<tokens, 0...].asType(.float32).reshaped([1, kvHeads, 1, tokens, headDim])
            .transposed(0, 1, 2, 4, 3)
        ) * scale
        if causal && queryCount > 1 && tokenStop > queryStart + queryBase {
          let keyPositions = MLXArray(Int32(firstToken)..<Int32(tokenStop))
            .reshaped([1, 1, 1, 1, tokens])
          let queryPositions = MLXArray(Int32(queryStart + queryBase)..<Int32(queryStart + queryBase + queryCount))
            .reshaped([1, 1, 1, queryCount, 1])
          scores = MLX.where(keyPositions .<= queryPositions, scores, MLXArray(-Float.infinity))
        }
        let batchMax = scores.max(axis: -1, keepDims: true)
        let valuesBatch = values[0..., 0..., 0..<tokens, 0...].asType(.float32)
          .reshaped([1, kvHeads, 1, tokens, headDim])
        if let previousMax = runningMax, let previousSum = runningSum, let previousAccumulator = accumulator {
          let newMax = maximum(previousMax, batchMax)
          let correction = exp(previousMax - newMax)
          let probabilities = exp(scores - newMax)
          accumulator = previousAccumulator * correction + matmul(probabilities, valuesBatch)
          runningSum = previousSum * correction + probabilities.sum(axis: -1, keepDims: true)
          runningMax = newMax
        } else {
          let probabilities = exp(scores - batchMax)
          accumulator = matmul(probabilities, valuesBatch)
          runningSum = probabilities.sum(axis: -1, keepDims: true)
          runningMax = batchMax
        }
        firstPage = pageStop
      }
      guard let accumulator, let runningSum else {
        outputs.append(MLXArray.zeros([1, queryHeads, queryCount, headDim], dtype: queries.dtype))
        queryBase += queryCount
        continue
      }
      outputs.append(
        (accumulator / runningSum).reshaped([1, queryHeads, queryCount, headDim]).asType(queries.dtype))
      queryBase += queryCount
    }
    let result = outputs.count == 1 ? outputs[0] : concatenated(outputs, axis: 2)
    return result
  }


  private func scaleValue(_ scale: Float) -> MLXArray {
    if let (value, array) = scaleArray, value == scale { return array }
    let array = MLXArray([scale])
    scaleArray = (scale, array)
    return array
  }

  /// Logical page ranges that each name at most `maximumChunksPerDispatch` chunks, with their
  /// encoded page tables.
  private func dispatchPlan() -> [(firstPage: Int, pages: Int, table: MLXArray, chunks: [Int])] {
    if let plan { return plan }
    var result: [(firstPage: Int, pages: Int, table: MLXArray, chunks: [Int])] = []
    var first = 0
    while first < table.count {
      var chunks: [Int] = [], local: [Int: Int] = [:], entries: [UInt32] = []
      var page = first
      while page < table.count {
        let (chunk, slot) = location(table[page])
        if local[chunk] == nil {
          guard chunks.count < LabPagedAttentionKernel.maximumChunksPerDispatch else { break }
          local[chunk] = chunks.count
          chunks.append(chunk)
        }
        entries.append(UInt32(local[chunk]!) << 16 | UInt32(slot))
        page += 1
      }
      result.append((first, page - first, MLXArray(entries), chunks))
      first = page
    }
    plan = result
    return result
  }
}

/// Keeps the paged cache behind the same public MLX `LanguageModel` surface the engine already
/// uses. Quantized and model-specific cache instances pass through unchanged.
final class LabPagedKVModelAdapter: Module, LanguageModel {
  let base: any LanguageModel
  /// The context every fresh request cache reserves index space for (row 2401). Zero keeps the
  /// upstream behavior: pages appear as history grows and nothing is reserved up front. The engine
  /// sets it to the serving context once the context settles, before any request can create a cache.
  var reservedPositions: Int
  var toolCallFormat: ToolCallFormat? { base.toolCallFormat }
  var reasoningConfig: ReasoningConfig? { base.reasoningConfig }

  init(base: any LanguageModel, reservedPositions: Int = 0, hotCache: NativeKVHotCache? = nil) {
    self.base = base
    self.reservedPositions = max(0, reservedPositions)
    self.hotCache = hotCache?.isActive == true ? hotCache : nil
    super.init()
  }

  /// The load's hot tier (row 2532), nil when the setting is off.
  var hotCache: NativeKVHotCache?
  /// Where this load's request caches put their spill files; created on first use and removed with
  /// the last store that refers to it.
  private lazy var spillDirectory = FileManager.default.temporaryDirectory
    .appendingPathComponent("orvlet-kv-spill-\(UUID().uuidString)", isDirectory: true)

  /// Restored caches (prompt reuse, saved slots) are paged by a static call site that has no load
  /// handle; the engine serves one model at a time, so the active load publishes its plan here.
  nonisolated(unsafe) static var restoredHotTier: (directory: URL, bytes: Int)?

  /// Divides a load's hot budget across the layers that can actually be paged.
  static func hotBudgets(total: Int, caches: [KVCache]) -> [Int] {
    var result = [Int](repeating: 0, count: caches.count)
    let pageable = caches.indices.filter { type(of: caches[$0]) == KVCacheSimple.self }
    guard total > 0, !pageable.isEmpty else { return result }
    let share = total / pageable.count
    let remainder = total % pageable.count
    for (offset, index) in pageable.enumerated() {
      result[index] = share + (offset < remainder ? 1 : 0)
    }
    return result
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    base.sanitize(weights: weights)
  }

  func sanitize(weights: [String: MLXArray], metadata: [String: String]) -> [String: MLXArray] {
    base.sanitize(weights: weights, metadata: metadata)
  }

  func prepare() throws { try base.prepare() }

  func prepare(
    _ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters
  ) throws -> PrepareResult {
    try base.prepare(input, cache: cache, state: state, prefill: prefill)
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput
  {
    base(input, cache: cache, state: state)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    base(inputs, cache: cache)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    let caches = try base.newCache(parameters: parameters)
    let budgets = Self.hotBudgets(total: hotCache?.bytes ?? 0, caches: caches)
    if hotCache != nil {
      Self.restoredHotTier = (spillDirectory, hotCache?.bytes ?? 0)
    }
    return caches.enumerated().map { index, cache in
      Self.page(cache, reserve: reservedPositions,
        hot: budgets[index] > 0 ? (spillDirectory, "layer-\(index)", budgets[index]) : nil)
    }
  }

  static func page(_ cache: KVCache) -> KVCache { page(cache, reserve: 0) }

  /// Wraps an ordinary full-attention cache in pages, reserving `reserve` positions of index
  /// space when asked (row 2401). A restored cache arrives with its history already written, so
  /// its page table is sized by that history; the reservation only states the ceiling.
  static func page(
    _ cache: KVCache, reserve: Int,
    hot: (directory: URL, name: String, bytes: Int)? = nil
  ) -> KVCache {
    guard type(of: cache) == KVCacheSimple.self else { return cache }
    let result = LabPagedKVCache()
    if reserve > 0 { result.reserve(positions: reserve) }
    if let hot { result.configureHotTier(directory: hot.directory, name: hot.name, hotBytes: hot.bytes) }
    result.state = cache.state
    return result
  }

  /// The pinned safetensors loader knows KVCacheSimple, not Orvlet's in-memory page class.
  static func portable(_ cache: [KVCache]) -> [KVCache] { cache.map { portable($0) } }

  /// Restored or retained caches return to pages when the loaded model pages its cache. A restored
  /// cache adopts the active load's hot tier, so a reused history is bounded like a fresh one.
  static func paged(_ cache: [KVCache]) -> [KVCache] {
    let budgets = hotBudgets(total: restoredHotTier?.bytes ?? 0, caches: cache)
    return cache.enumerated().map { index, layer in
      guard let plan = restoredHotTier, budgets[index] > 0 else { return page(layer) }
      return LabPagedKVModelAdapter.page(layer, reserve: 0,
        hot: (plan.directory, "restored-\(index)-\(UUID().uuidString.prefix(8))", budgets[index]))
    }
  }

  static func portable(_ cache: KVCache) -> KVCache {
    guard let paged = cache as? LabPagedKVCache else { return cache }
    let result = KVCacheSimple()
    result.state = paged.denseState
    return result
  }
}

final class NativeLockedCommitPeak: @unchecked Sendable {
  private let lock = NSLock()
  private var pages = 0
  private var bytes = 0

  var snapshot: (pages: Int, bytes: Int) { lock.withLock { (pages, bytes) } }

  func reset() { lock.withLock { pages = 0; bytes = 0 } }

  func record(pages committed: Int, bytes committedBytes: Int) {
    lock.withLock {
      pages = max(pages, committed)
      bytes = max(bytes, committedBytes)
    }
  }
}

final class NativeLockedCount: @unchecked Sendable {
  private let lock = NSLock()
  private var value = 0

  func withLock<T>(_ body: (inout Int) -> T) -> T { lock.withLock { body(&value) } }
}

/// Install the page-aware cache factory without replacing the loader or the model's weight set.
/// `reservedPositions` is the serving context that every fresh request cache reserves index
/// space for; it costs page-table slots, never key/value blocks (row 2401). `hotCache` bounds the
/// resident key/value bytes and spills the rest to a local file (row 2532).
func configurePagedKVModel(
  container: ModelContainer, reservedPositions: Int = 0, hotCache: NativeKVHotCache? = nil
) async {
  await container.update { context in
    context.model = LabPagedKVModelAdapter(
      base: context.model, reservedPositions: reservedPositions, hotCache: hotCache)
  }
}
