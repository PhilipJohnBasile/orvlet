// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon

/// The partition a request's kept prompt cache belongs to: OpenAI `prompt_cache_key` and vMLX
/// `cache_salt` (specs/orvlet-engine-cache-and-reasoning.md, "Prompt cache partitions"). Requests of
/// different partitions never share a cached prefix. Only the id leaves this type; the key and salt
/// themselves are never stored, logged or returned.
public struct PromptCachePartition: Sendable, Hashable, CustomStringConvertible {
  public let id: String
  public static let `default` = PromptCachePartition(fixed: "default")

  private init(fixed: String) { id = fixed }

  public init(key: String?, salt: String?) {
    guard key != nil || salt != nil else { self = .default; return }
    var material = Data("key".utf8); material.append(0)
    material.append(Data((key ?? "").utf8)); material.append(0)
    material.append(Data("salt".utf8)); material.append(0)
    material.append(Data((salt ?? "").utf8))
    let digest = SHA256.hash(data: material).map { String(format: "%02x", $0) }.joined()
    id = "pc-" + digest.prefix(16)
  }

  /// The partition of a request by the task's caller (specs/orvlet-engine-serving.md, "Prefix
  /// sharing"): the owner's are as before; a gateway caller's are its own, never the default one.
  public static func forCaller(key: String?, salt: String?) -> PromptCachePartition {
    guard let caller = EngineCallerScope.current else { return PromptCachePartition(key: key, salt: salt) }
    return PromptCachePartition(caller: caller, key: key, salt: salt)
  }

  private init(caller: String, key: String?, salt: String?) {
    var material = Data("caller".utf8); material.append(0)
    material.append(Data(caller.utf8)); material.append(0)
    material.append(Data("key".utf8)); material.append(0)
    material.append(Data((key ?? "").utf8)); material.append(0)
    material.append(Data("salt".utf8)); material.append(0)
    material.append(Data((salt ?? "").utf8))
    let digest = SHA256.hash(data: material).map { String(format: "%02x", $0) }.joined()
    id = "pc-" + digest.prefix(16)
  }

  /// A partition named by its id (the clear route); nil for anything that is not an id.
  public init?(id candidate: String) {
    guard Self.validID(candidate) else { return nil }
    id = candidate
  }

  static func validID(_ value: String) -> Bool {
    value == "default" || (value.utf8.count == 19 && value.hasPrefix("pc-")
      && value.utf8.dropFirst(3).allSatisfy { (48...57).contains($0) || (97...102).contains($0) })
  }

  /// A key or salt as the request sent it: 1–256 bytes without control characters.
  static func validValue(_ value: String) -> Bool {
    (1...256).contains(value.utf8.count) && !value.unicodeScalars.contains { $0.value < 32 || $0.value == 127 }
  }

  public var description: String { id }
}

/// Statistics of the kept prompt caches (`GET /v1/cache/stats`, the control channel's `monitor`).
/// What a session wipe observed (specs/orvlet-engine-cache-and-reasoning.md, "Session wipe").
struct NativeCacheWipeResult: Sendable, Equatable {
  var cleared = 0
  var tokens = 0
  var retainedBytesBefore: UInt64 = 0
  var retainedBytesAfter: UInt64 = 0
  /// In-memory overwrite of the dropped key/value buffers (NativeKVZeroizer).
  var removedArrays = 0
  var zeroedArrays = 0
  var zeroedBytes: UInt64 = 0
  var verifiedZeroArrays = 0
  var skippedShared = 0
  var skippedNonContiguous = 0
  /// Arrays of a partition with a running request: released, never written.
  var skippedInUse = 0
  /// GGUF kept contexts cleared with llama_memory_clear(…, true) (no cell left afterwards).
  var ggufZeroed = 0
  /// GGUF kept contexts whose clear could not be confirmed.
  var ggufNotZeroed = 0
  var disk = AutomaticPromptCacheStore.WipeReceipt()

  /// True only when something was dropped and every array of it was zeroed and verified.
  var memoryOverwritten: Bool {
    cleared > 0 && ggufNotZeroed == 0 && skippedInUse == 0
      && (removedArrays > 0 || ggufZeroed > 0)
      && zeroedArrays == removedArrays && verifiedZeroArrays == zeroedArrays
  }

  mutating func add(_ zeroed: NativeKVZeroizer.Result) {
    removedArrays += zeroed.removedArrays
    zeroedArrays += zeroed.arrays
    zeroedBytes += zeroed.bytes
    verifiedZeroArrays += zeroed.verifiedArrays
    skippedShared += zeroed.skippedShared
    skippedNonContiguous += zeroed.skippedNonContiguous
  }

  mutating func add(_ other: NativeCacheWipeResult) {
    cleared += other.cleared
    tokens += other.tokens
    retainedBytesBefore += other.retainedBytesBefore
    retainedBytesAfter += other.retainedBytesAfter
    removedArrays += other.removedArrays
    zeroedArrays += other.zeroedArrays
    zeroedBytes += other.zeroedBytes
    verifiedZeroArrays += other.verifiedZeroArrays
    skippedShared += other.skippedShared
    skippedNonContiguous += other.skippedNonContiguous
    skippedInUse += other.skippedInUse
    ggufZeroed += other.ggufZeroed
    ggufNotZeroed += other.ggufNotZeroed
    disk.add(other.disk)
  }
}

struct PromptCacheStats: Codable, Sendable, Equatable {
  struct Partition: Codable, Sendable, Equatable {
    let id: String
    let retained: Bool
    let tokens: Int
    let bytes: UInt64
    let lastUsedAt: Double?
    let requests: Int
    let hits: Int
    let misses: Int
    let reusedTokens: Int
    let promptTokens: Int
    /// Pages the partition's kept cache holds when the model pages its cache.
    var pages: Int? = nil
  }
  struct Slots: Codable, Sendable, Equatable {
    let count: Int
    let bytes: UInt64
    let maximumCount: Int
    let maximumBytes: UInt64
  }
  var enabled: Bool
  var model: String?
  var format: String?
  var cacheMode: String?
  let maximumEntries: Int
  let entries: Int
  let tokens: Int
  let bytes: UInt64
  let requests: Int
  let hits: Int
  let misses: Int
  /// hits ÷ (hits + misses); nil before the first lookup.
  let hitRate: Double?
  let reusedTokens: Int
  let promptTokens: Int
  let partitions: [Partition]
  var slots: Slots?
}

/// The key/value caches of previous API requests, one per partition, kept so that the next request
/// of the same partition that repeats its prompt prefix is not prefilled again (specs/orvlet-engine.md,
/// "Prompt reuse"; specs/orvlet-engine-cache-and-reasoning.md, "Prompt cache partitions").
///
/// An agent sends the whole conversation with every request, and each request's prompt starts
/// with the previous one. Without reuse, every tool step re-reads the system prompt, the tool
/// definitions and the history. The store holds at most `maximumEntries` partitions of one model:
///
/// - `take` hands a request its own partition's cache when the model is the same and the prompts
///   share a prefix, rewound to that prefix; the request then prefills only the rest. The entry
///   leaves the store either way; other partitions are never read or changed by it.
/// - `stage` records the cache after a successful request, rewound to that request's prompt
///   (the generated tail is re-rendered by the chat template and rarely matches token for token).
/// - `commit` gives the staged cache a reservation with the engine governor, evicting the least
///   recently used other partitions when the governor refuses; if it still does not fit, the cache
///   is dropped instead of holding memory nobody admitted. A clear that happened after `take`
///   (of everything or of that partition) drops it too.
///
/// Serial turns transfer one private cache. Qualified batch turns clone completed immutable
/// snapshots through the weak radix index, each with an independent admission and live cache.
final class NativePromptReuse: @unchecked Sendable {
  static let maximumEntries = 8
  static let maximumTrackedPartitions = 64

  /// What a kept DFlash 2 entry carries besides the target cache (row 2978): the captured
  /// feature rows covering `[featureStart, tokens.count)`, from which the draft's window tail
  /// at any kept checkpoint is sliced when a later turn resumes there.
  struct DFlashKept {
    let features: MLXArray
    let featureStart: Int
    var bytes: UInt64 { UInt64(features.nbytes) }
    var carriers: [[KVCache]] {
      let carrier = ArraysCache(size: 1)
      carrier.state = [features]
      return [[carrier]]
    }
  }

  private struct Entry {
    let key: String
    let tokens: [Int]
    let cache: [KVCache]
    let boundary: NativePromptBoundaryRow?
    let lease: NativeMemoryLease?
    var lastUsed: Date
    /// Monotonic insertion/access counter for deterministic MRU/LRU ordering within one clock tick.
    var accessOrder: UInt64 = 0
    /// Token position just after the last image the kept prompt encoded, and the digests of those
    /// images in prompt order (row 2437). Empty/zero for a text-only entry; a request may extend
    /// the list, never replace it.
    var mediaEnd: Int = 0
    var media: [String] = []
    /// A qualified hybrid cache's recurrent checkpoints (specs/native-sampling-cache-qualification.md,
    /// "Qualified hybrid prompt reuse"); nil for an ordinary trimmable cache.
    var recurrent: NativeRecurrentCheckpoints? = nil
    /// Universal leaf-checkpoint bundle for any model with bounded/recurrent `.snapshot` leaves
    /// (Inkling-2, Gemma 3/4, gpt-oss, Flint, GLM-5-Next, Naive N0.5, DeepSeek V4, etc.).
    var universal: NativeUniversalPromptCheckpoints? = nil
    /// Atomic Inkling-2 DSpark draft continuation paired with `universal`; nil on every other route.
    var inklingDSpark: NativeInkling2DSparkKept? = nil
    /// A kept DFlash 2 entry's retained feature rows; nil on every other route.
    var dflash: DFlashKept? = nil
    /// A kept entry's target hidden rows for an MTP turn's prime (row 2978), `[1, tokens, hidden]`
    /// covering the whole kept prompt; nil unless the staging turn captured them.
    var mtpHidden: MLXArray? = nil
  }
  private struct Counters {
    var requests = 0, hits = 0, misses = 0, reusedTokens = 0, promptTokens = 0
    var lastUsed = Date()
  }
  private struct Pending {
    let partition: PromptCachePartition
    let startedAt: UInt64
  }

  private let lock = NSLock()
  private var entries: [PromptCachePartition: Entry] = [:]
  private let sharedTree = SharedPromptPrefixTree()
  private var sharedCandidates: [PromptCachePartition: SharedPromptCacheCandidate] = [:]
  private struct BatchPending {
    let admission: BatchAdmission
    var lookedUp = false
  }
  private var batchAdmissions: [UUID: BatchPending] = [:]
  private var counters: [PromptCachePartition: Counters] = [:]
  private var staged: (key: String, partition: PromptCachePartition, tokens: [Int], cache: [KVCache], boundary: NativePromptBoundaryRow?,
    recurrent: NativeRecurrentCheckpoints?, universal: NativeUniversalPromptCheckpoints?,
    inklingDSpark: NativeInkling2DSparkKept?, dflash: DFlashKept?, mtpHidden: MLXArray?, media: [String], mediaEnd: Int)?
  private var pending: Pending?
  private var reusedTokens = 0
  /// Clears are ordered against running requests by this counter.
  private var generation: UInt64 = 0
  private var accessClock: UInt64 = 0
  private var clearedAllAt: UInt64 = 0
  /// The one model-turn admission still allowed to finish a cold-tier commit. A clear of another
  /// partition does not invalidate it; a new request or matching clear does.
  private var currentAdmission: Admission?
  private var clearedAt: [PromptCachePartition: UInt64] = [:]

  private func nextAccessOrderLocked() -> UInt64 {
    accessClock &+= 1
    return accessClock
  }

  /// Prompt tokens the last request reused.
  var lastReusedTokens: Int { lock.withLock { reusedTokens } }
  func retainedMemoryBytes(bytes: (Int) -> UInt64) -> [PromptCachePartition: UInt64] {
    lock.withLock { entries.mapValues { $0.lease?.bytes ?? (bytes($0.tokens.count) + ($0.boundary?.bytes ?? 0)) } }
  }
  /// Tokens the kept caches cover, all partitions together.
  var retainedTokens: Int { lock.withLock { entries.values.reduce(0) { $0 + $1.tokens.count } } }

  struct Prefix {
    let cache: [KVCache]
    let tokens: Int
    let boundary: NativePromptBoundaryRow?
    /// A hybrid prefix's recurrent checkpoints at or before `tokens`, which the request keeps with
    /// its own prompt (empty for an ordinary cache).
    var recurrent: [NativeRecurrentCheckpoints.Checkpoint] = []
    /// A universal checkpointed prefix's checkpoints at or before `tokens`, inherited by the next turn.
    var universal: [NativeUniversalPromptCheckpoints.Checkpoint] = []
    /// Atomic Inkling-2 DSpark continuation restored at `tokens`; nil on every other route.
    var inklingDSpark: NativeInkling2DSparkKept? = nil
    /// Inherited DSpark draft checkpoints at or before `tokens`.
    var inklingDSparkDraftChunks: [NativeInkling2DSparkKept.DraftCheckpoint] = []
    /// A DFlash 2 prefix's retained feature rows (row 2978); nil on every other route.
    var dflash: DFlashKept? = nil
    /// The kept entry's target hidden rows for an MTP prime (row 2978); nil when none were kept.
    var mtpHidden: MLXArray? = nil
    /// The schedule the kept cache was built on, when the reuse point is its prompt end rather than a
    /// chunk edge of the new schedule (a restored hybrid snapshot, row 2143). The request appends its
    /// own tail chunks to it.
    var resumedSchedule: NativePromptSchedule? = nil
    /// Token position just after the last image the kept prefix covers, and its images' digests
    /// in prompt order (row 2437).
    var mediaEnd: Int = 0
    var media: [String] = []
  }

  /// Admission started before a cold-tier read. A clear of this partition invalidates installation.
  struct Admission: Sendable {
    fileprivate let partition: PromptCachePartition
    fileprivate let startedAt: UInt64
  }

  /// A row-specific admission. A sibling never replaces this row's lookup or publication fence.
  struct BatchAdmission: Sendable {
    fileprivate let id: UUID
    fileprivate let partition: PromptCachePartition
    fileprivate let tree: SharedPromptPrefixTree.Admission
  }

  func beginBatch(partition: PromptCachePartition, ownerLocal: Bool) -> BatchAdmission? {
    lock.withLock {
      guard ownerLocal, partition != .default, batchAdmissions.count < Self.maximumEntries else { return nil }
      let admission = BatchAdmission(id: UUID(), partition: partition,
        tree: sharedTree.begin(partition: partition, ownerLocal: true))
      batchAdmissions[admission.id] = BatchPending(admission: admission)
      return admission
    }
  }

  func takeBatch(admission: BatchAdmission, key: String, prompt: [Int],
    schedule: NativePromptSchedule?) -> Prefix? {
    lock.withLock {
      guard var pending = batchAdmissions[admission.id],
        pending.admission.partition == admission.partition, !pending.lookedUp else { return nil }
      let reused = sharedTree.take(admission.tree, identity: key, partition: admission.partition,
        prompt: prompt, schedule: schedule)
      pending.lookedUp = true
      batchAdmissions[admission.id] = pending
      var counter = counters[admission.partition] ?? Counters()
      counter.requests += 1; counter.promptTokens += prompt.count; counter.lastUsed = Date()
      reusedTokens = reused?.tokens ?? 0
      if let reused {
        counter.hits += 1; counter.reusedTokens += reused.tokens
        entries[admission.partition]?.lastUsed = counter.lastUsed
        entries[admission.partition]?.accessOrder = nextAccessOrderLocked()
      } else { counter.misses += 1 }
      counters[admission.partition] = counter
      trimCounters()
      return reused
    }
  }

  /// The producer has unwound before this call. Admit independent retained storage before copying.
  /// A refused optional snapshot cannot change a valid answer or another row's live cache.
  @discardableResult
  func publishBatch(admission: BatchAdmission, key: String, prompt: [Int], cache: [KVCache],
    boundary: NativePromptBoundaryRow, reserve: (Int, UInt64) throws -> NativeMemoryLease) -> Bool {
    let prepared: (lease: NativeMemoryLease, copy: [KVCache])? = lock.withLock {
      guard batchAdmissions[admission.id]?.admission.partition == admission.partition,
        !prompt.isEmpty, boundary.schedule?.tokens == prompt.count, !cache.isEmpty,
        cache.allSatisfy({ type(of: $0) == KVCacheSimple.self }),
        let offset = cache.first?.offset, offset >= prompt.count,
        cache.allSatisfy({ $0.offset == offset }), canTrimPromptCache(cache) else { return nil }
      if entries[admission.partition] == nil {
        while entries.count >= Self.maximumEntries {
          guard let oldest = oldestEntry(excluding: admission.partition) else { return nil }
          removeEntryLocked(oldest)
        }
      }
      var actualBytes: UInt64 = 0
      for layer in cache {
        guard layer.state.count == 2 else { return nil }
        for array in layer.state {
          guard array.ndim == 4, array.dim(0) == 1, array.dim(2) == offset,
            offset > 0, array.nbytes % offset == 0,
            let bytes = try? LocalMLXModel.checkedProduct([UInt64(array.nbytes / offset), UInt64(prompt.count)])
          else { return nil }
          let sum = actualBytes.addingReportingOverflow(bytes)
          guard !sum.overflow else { return nil }
          actualBytes = sum.partialValue
        }
      }
      guard actualBytes <= UInt64(Int.max) else { return nil }
      var granted: NativeMemoryLease?
      while granted == nil {
        granted = try? reserve(Int(actualBytes), boundary.bytes)
        if granted == nil {
          guard let oldest = oldestEntry(excluding: admission.partition) else { return nil }
          removeEntryLocked(oldest)
        }
      }
      guard let lease = granted, !Task.isCancelled else { return nil }
      let copy = cache.map { $0.copy() }
      let trim = offset - prompt.count
      if trim > 0, trimPromptCache(copy, numTokens: trim) != trim { return nil }
      guard copy.allSatisfy({ $0.offset == prompt.count }) else { return nil }
      return (lease, copy)
    }
    guard let prepared else { return false }
    let lease = prepared.lease
    var copy = prepared.copy

    // KVCacheSimple.copy returns views in the pinned runtime. Clone every layer on-device into
    // independent contiguous Metal buffers in a single batched eval outside `lock` so concurrent
    // batch admissions and lookups never stall on per-layer host copies.
    var clonedArrays: [MLXArray] = []
    clonedArrays.reserveCapacity(copy.count * 2)
    for index in copy.indices {
      let clonedState = copy[index].state.map {
        ExactLeafSnapshot.independentContiguous($0)
      }
      copy[index].state = clonedState
      clonedArrays.append(contentsOf: clonedState)
    }
    if !clonedArrays.isEmpty {
      eval(clonedArrays)
    }
    guard !Task.isCancelled else {
      _ = lease
      return false
    }

    return lock.withLock {
      guard batchAdmissions[admission.id]?.admission.partition == admission.partition,
        !Task.isCancelled else { return false }
      if entries[admission.partition] == nil {
        while entries.count >= Self.maximumEntries {
          guard let oldest = oldestEntry(excluding: admission.partition) else { return false }
          removeEntryLocked(oldest)
        }
      }
      let candidate = SharedPromptCacheCandidate(identity: key, partition: admission.partition,
        tokens: prompt, cache: copy, boundary: boundary, lease: lease)
      guard sharedTree.publish(admission.tree, identity: key, partition: admission.partition,
        main: candidate) else { return false }
      entries[admission.partition] = Entry(key: key, tokens: prompt, cache: copy,
        boundary: boundary, lease: lease, lastUsed: Date(), accessOrder: nextAccessOrderLocked())
      sharedCandidates[admission.partition] = candidate
      return true
    }
  }

  func finishBatch(_ admission: BatchAdmission) {
    lock.withLock { _ = batchAdmissions.removeValue(forKey: admission.id) }
  }

  private func removeEntryLocked(_ partition: PromptCachePartition) {
    entries.removeValue(forKey: partition)
    sharedCandidates.removeValue(forKey: partition)
    sharedTree.detach(partition)
  }

  struct PairedAdmission: Sendable {
    let main: Admission
    let draft: Admission
  }

  struct PairedPrefix {
    let main: [KVCache]
    let draft: [KVCache]
    let mainBoundary: NativePromptBoundaryRow?
    let draftBoundary: NativePromptBoundaryRow?
    let tokens: Int
  }

  /// The caller holds the model's request gate. Both stores must start an admission even on a
  /// miss; an external clear remains ordered against those epochs throughout generation.
  static func takePaired(main: NativePromptReuse, draft: NativePromptReuse, key: String,
    partition: PromptCachePartition, prompt: [Int], mainSchedule: NativePromptSchedule? = nil,
    draftSchedule: NativePromptSchedule? = nil) -> PairedPrefix? {
    let admission = beginPaired(main: main, draft: draft, partition: partition)
    return takePaired(main: main, draft: draft, key: key, partition: partition, prompt: prompt,
      mainSchedule: mainSchedule, draftSchedule: draftSchedule, admission: admission)
  }

  static func beginPaired(main: NativePromptReuse, draft: NativePromptReuse,
    partition: PromptCachePartition) -> PairedAdmission {
    .init(main: main.begin(partition: partition), draft: draft.begin(partition: partition))
  }

  static func currentPairedAdmission(main: NativePromptReuse, draft: NativePromptReuse,
    partition: PromptCachePartition) -> PairedAdmission? {
    guard let mainAdmission = main.admission(for: partition), let draftAdmission = draft.admission(for: partition) else { return nil }
    return .init(main: mainAdmission, draft: draftAdmission)
  }

  static func takePaired(main: NativePromptReuse, draft: NativePromptReuse, key: String,
    partition: PromptCachePartition, prompt: [Int], mainSchedule: NativePromptSchedule? = nil,
    draftSchedule: NativePromptSchedule? = nil, admission: PairedAdmission) -> PairedPrefix? {
    let first = main.take(admission: admission.main, key: key, partition: partition, prompt: prompt, schedule: mainSchedule)
    let second = draft.take(admission: admission.draft, key: key, partition: partition, prompt: prompt, schedule: draftSchedule)
    if let first, let second, first.tokens == second.tokens,
      (first.boundary == nil) == (second.boundary == nil) {
      return .init(main: first.cache, draft: second.cache, mainBoundary: first.boundary,
        draftBoundary: second.boundary, tokens: first.tokens)
    }
    main.rejectExtractedPrefix(partition)
    draft.rejectExtractedPrefix(partition)
    return nil
  }

  /// Installs both speculative snapshots synchronously. A rejected half removes the other half too.
  static func installPairedAdmitted(main: NativePromptReuse, draft: NativePromptReuse,
    key: String, partition: PromptCachePartition, tokens: [Int], mainCache: [KVCache], draftCache: [KVCache],
    mainBoundary: NativePromptBoundaryRow, draftBoundary: NativePromptBoundaryRow,
    mainLease: NativeMemoryLease, draftLease: NativeMemoryLease, admission: PairedAdmission) -> Bool {
    guard admission.main.partition == partition, admission.draft.partition == partition,
      (mainBoundary.schedule?.tokens == nil || mainBoundary.schedule?.tokens == tokens.count),
      (draftBoundary.schedule?.tokens == nil || draftBoundary.schedule?.tokens == tokens.count) else { return false }
    guard main.installAdmitted(key: key, partition: partition, tokens: tokens, cache: mainCache,
      boundary: mainBoundary, lease: mainLease, admission: admission.main) else { return false }
    guard draft.installAdmitted(key: key, partition: partition, tokens: tokens, cache: draftCache,
      boundary: draftBoundary, lease: draftLease, admission: admission.draft) else {
      _ = main.clear(partition)
      return false
    }
    return true
  }

  /// Holds both cache owners' admission locks while a speculative pair reaches disk. A clear or
  /// newer request is ordered before or after both final renames, never between the two halves.
  static func commitPairedIfAdmitted(main: NativePromptReuse, draft: NativePromptReuse,
    admission: PairedAdmission, commit: () throws -> Void) rethrows -> Bool {
    main.lock.lock()
    draft.lock.lock()
    defer { draft.lock.unlock(); main.lock.unlock() }
    guard main.isAdmittedLocked(admission.main), draft.isAdmittedLocked(admission.draft) else { return false }
    try commit()
    return true
  }

  /// A candidate that cannot join its partner was not actually reused. Keep its pending epoch
  /// and request count, but correct the hit statistics before discarding the extracted arrays.
  private func rejectExtractedPrefix(_ partition: PromptCachePartition) {
    lock.withLock {
      guard pending?.partition == partition, reusedTokens > 0, var counter = counters[partition] else { return }
      counter.hits -= 1; counter.misses += 1; counter.reusedTokens -= reusedTokens
      counters[partition] = counter
      reusedTokens = 0
    }
  }

  /// This partition's kept cache, rewound to the prefix `prompt` shares with it, and the number of
  /// tokens it covers. Nil when nothing can be reused. The entry leaves the store either way.
  func take(key: String, partition: PromptCachePartition = .default, prompt: [Int], schedule: NativePromptSchedule? = nil,
    media: [String] = []) -> Prefix? {
    take(admission: begin(partition: partition), key: key, partition: partition, prompt: prompt, schedule: schedule, media: media)
  }

  /// Starts the cache lookup epoch before any asynchronous disk access.
  func begin(partition: PromptCachePartition) -> Admission {
    lock.withLock {
      generation += 1
      pending = Pending(partition: partition, startedAt: generation)
      let admission = Admission(partition: partition, startedAt: generation)
      currentAdmission = admission
      staged = nil
      reusedTokens = 0
      return admission
    }
  }

  func admission(for partition: PromptCachePartition) -> Admission? {
    lock.withLock {
      guard currentAdmission?.partition == partition else { return nil }
      return currentAdmission
    }
  }

  /// Consumes the hot entry under a previously started epoch. A superseded request cannot take it.
  func take(admission: Admission, key: String, partition: PromptCachePartition = .default,
    prompt: [Int], schedule: NativePromptSchedule? = nil, media: [String] = []) -> Prefix? {
    lock.withLock {
      guard admission.partition == partition, pending?.partition == partition,
        pending?.startedAt == admission.startedAt else { return nil }
      let entry = entries[partition]
      removeEntryLocked(partition)
      let reused = Self.rewind(entry, key: key, prompt: prompt, schedule: schedule, media: media)
      var counter = counters[partition] ?? Counters()
      counter.requests += 1
      counter.promptTokens += prompt.count
      counter.lastUsed = Date()
      if let reused {
        counter.hits += 1
        counter.reusedTokens += reused.tokens
        reusedTokens = reused.tokens
      } else {
        counter.misses += 1
      }
      counters[partition] = counter
      trimCounters()
      return reused
    }
  }

  private static func allLeavesAtOffset(_ cache: [KVCache], expected: Int, hasUniversal: Bool) -> Bool {
    if hasUniversal {
      let leaves = CachePath.leaves(in: cache)
      return !leaves.isEmpty && leaves.allSatisfy { $0.cache.offset == expected }
    }
    return !cache.isEmpty && cache.allSatisfy { $0.offset == expected }
  }

  private static func rewind(_ entry: Entry?, key: String, prompt: [Int], schedule: NativePromptSchedule?,
    media: [String]) -> Prefix? {
    guard let entry, entry.key == key, !entry.cache.isEmpty, !entry.tokens.isEmpty, !prompt.isEmpty,
      allLeavesAtOffset(entry.cache, expected: entry.tokens.count, hasUniversal: entry.universal != nil) else { return nil }
    // Row 2437: a media entry is reused only when the request repeats the images it covers in the
    // same order and its prompt shares enough tokens through the last one. A replaced or reordered
    // image changes a digest and is never served from the cache.
    if !entry.media.isEmpty {
      let sameMedia = Array(media.prefix(entry.media.count)) == entry.media
      guard media.count >= entry.media.count, sameMedia else { return nil }
    }
    if entry.tokens == prompt, let boundary = entry.boundary {
      if let dspark = entry.inklingDSpark {
        guard !dspark.draftCaches.isEmpty,
          dspark.draftEnd.position == prompt.count,
          dspark.draftCaches.allSatisfy({ $0.offset == prompt.count }),
          all(isFinite(dspark.fRnn)).item(Bool.self) else { return nil }
      }
      return .init(cache: entry.cache, tokens: prompt.count, boundary: boundary,
        recurrent: entry.recurrent?.chunks ?? [],
        universal: entry.universal?.chunks ?? [],
        inklingDSpark: entry.inklingDSpark,
        inklingDSparkDraftChunks: entry.inklingDSpark?.draftChunks ?? [],
        dflash: entry.dflash, mtpHidden: entry.mtpHidden,
        mediaEnd: entry.mediaEnd, media: entry.media)
    }
    var common = 0
    let limit = min(entry.tokens.count, prompt.count - 1)
    while common < limit, entry.tokens[common] == prompt[common] { common += 1 }
    // Row 2437: a media prefix resumes at the exact kept prompt end. Its suffix is forwarded by the
    // model's own unchunked media prepare, so the text chunk-edge reduction below does not apply.
    if !entry.media.isEmpty {
      guard entry.mediaEnd > 0, common >= entry.mediaEnd else { return nil }
      let drop = entry.tokens.count - entry.mediaEnd
      if drop > 0 {
        guard canTrimPromptCache(entry.cache),
          trimPromptCache(entry.cache, numTokens: drop) == drop else { return nil }
        guard entry.cache.allSatisfy({ $0.offset == entry.mediaEnd }) else { return nil }
      }
      return .init(cache: entry.cache, tokens: entry.mediaEnd, boundary: nil,
        mediaEnd: entry.mediaEnd, media: entry.media)
    }
    guard let previous = entry.boundary?.schedule, let schedule, schedule.tokens == prompt.count,
      previous.tokens == entry.tokens.count else { return nil }
    // The whole kept prompt is a token prefix of this one (before the chunk-edge reduction below).
    let tokenPrefix = common
    // A media prefix must cover every image the entry encoded; a shorter rewind cannot name the
    // images the suffix still needs and is refused rather than feeding the model wrong pixels.
    if !entry.media.isEmpty, tokenPrefix != entry.tokens.count { return nil }
    common = previous.sharedPrefix(with: schedule, maximum: common)
    let offset = entry.universal != nil ? entry.tokens.count : (entry.cache.first?.offset ?? -1)
    guard offset >= 0 else { return nil }
    if !entry.media.isEmpty, common != tokenPrefix { return nil }
    let isPaged = entry.cache.contains { $0 is LabPagedKVCache }
    // The opt-in serial chat path can rebuild the recurrent slots at an unaligned
    // token prefix. Speculative entries carry additional hidden state and stay on anchors.
    if tokenPrefix > 0, let recurrent = entry.recurrent,
      entry.dflash == nil, entry.mtpHidden == nil, recurrent.end.position != tokenPrefix,
      !recurrent.chunks.contains(where: { $0.position == tokenPrefix }),
      let experiment = NativeHybridReuseExperiment.current {
      var left = tokenPrefix
      var prefixChunks: [Int] = []
      for chunk in previous.chunks where left > 0 {
        let used = min(left, chunk)
        prefixChunks.append(used)
        left -= used
      }
      if let resumed = NativePromptSchedule(prefixChunks),
        experiment.replay(entry.cache, layers: recurrent.layers, tokens: prompt, position: tokenPrefix) {
        return .init(cache: entry.cache, tokens: tokenPrefix, boundary: nil,
          recurrent: recurrent.chunks.filter { $0.position < tokenPrefix }, resumedSchedule: resumed)
      }
    }
    let restoredHybridEnd = entry.recurrent?.chunks.isEmpty == true && tokenPrefix == entry.tokens.count
    guard common > 0 || (entry.recurrent == nil && entry.universal == nil && !isPaged && tokenPrefix > 0) || restoredHybridEnd else { return nil }
    // A hybrid cache resumes only at a recorded checkpoint: every one is a complete chunk end of the
    // previous schedule, so one at or before the shared prefix is also a chunk end of this schedule.
    if let recurrent = entry.recurrent {
      // A restored snapshot (row 2143) holds only the prompt end, so it can only resume there. The
      // whole kept prompt must be shared: its state already *is* the resume point, nothing is trimmed,
      // and no chunk edge is needed. The request's schedule then extends this one, which the boundary
      // builds from `resumedSchedule`. An ordinary hybrid entry keeps its chunk checkpoints below.
      // Row 2978 measured resuming a hot entry at its end instead: the suffix then forwards in
      // shapes the cold schedule never produces, and a 512-token greedy reply diverged at token
      // ~45 (receipt muse-2978), so hot entries resume at chunk checkpoints only.
      if recurrent.chunks.isEmpty, tokenPrefix == entry.tokens.count,
        entry.cache.allSatisfy({ $0.offset == tokenPrefix }) {
        return .init(cache: entry.cache, tokens: tokenPrefix, boundary: nil, recurrent: [recurrent.end],
          dflash: entry.dflash, mtpHidden: entry.mtpHidden, resumedSchedule: entry.boundary?.schedule,
          media: entry.media)
      }
      guard let rewound = recurrent.rewind(entry.cache, toAtMost: common) else { return nil }
      return .init(cache: entry.cache, tokens: rewound.position, boundary: nil, recurrent: rewound.inherited,
        dflash: entry.dflash, mtpHidden: entry.mtpHidden, media: entry.media)
    }
    if let universal = entry.universal {
      if let dspark = entry.inklingDSpark {
        // Two-phase atomic paired rewind: prepare and validate BOTH target and draft before
        // mutating either cache tree so a draft validation failure never leaves target mutated.
        guard let targetPrep = universal.prepareRewind(entry.cache, toAtMost: common),
          let draftPrep = dspark.prepareRewind(to: targetPrep.position) else { return nil }
        guard NativeUniversalPromptCheckpoints.commitPreparedRestore(
            targetPrep.prepared, cache: entry.cache, plan: universal.plan, targetPosition: targetPrep.position),
          NativeInkling2DSparkKept.commitPreparedDraftRestore(
            draftPrep.prepared, draftCaches: dspark.draftCaches, targetPosition: targetPrep.position)
        else { return nil }
        return .init(cache: entry.cache, tokens: targetPrep.position, boundary: nil,
          universal: targetPrep.inherited, inklingDSpark: dspark,
          inklingDSparkDraftChunks: draftPrep.inherited, mtpHidden: entry.mtpHidden, media: entry.media)
      }
      guard let rewound = universal.rewind(entry.cache, toAtMost: common) else { return nil }
      return .init(cache: entry.cache, tokens: rewound.position, boundary: nil,
        universal: rewound.inherited, mtpHidden: entry.mtpHidden, media: entry.media)
    }
    // Row 2141: an ordinary cache resumes at the end of the token prefix it shares with this prompt even
    // when that is not a chunk edge of this prompt's schedule (a prompt under one chunk, or a follow-up
    // that diverges inside the generation prompt), as a restored hybrid snapshot does (row 2143). The
    // kept cache is trimmed to the prefix and the resumed schedule is the shared chunks plus one tail chunk.
    // Paged KV caches (row 1272) keep full-page chunk-edge alignment and never reuse partial pages past divergence.
    if entry.recurrent == nil, !isPaged, common < tokenPrefix, tokenPrefix > 0, canTrimPromptCache(entry.cache) {
      let tail = tokenPrefix - common
      let shared = Array(previous.chunks.prefix(previous.ends.firstIndex(of: common).map { $0 + 1 } ?? 0))
      if common == 0 || !shared.isEmpty, let resumed = NativePromptSchedule(shared + [tail]),
        resumed.tokens == tokenPrefix {
        let drop = offset - tokenPrefix
        if drop > 0, trimPromptCache(entry.cache, numTokens: drop) != drop { return nil }
        guard entry.cache.allSatisfy({ $0.offset == tokenPrefix }) else { return nil }
        return .init(cache: entry.cache, tokens: tokenPrefix, boundary: nil, resumedSchedule: resumed,
          media: entry.media)
      }
    }
    let trim = offset - common
    if trim > 0 {
      guard canTrimPromptCache(entry.cache), trimPromptCache(entry.cache, numTokens: trim) == trim else { return nil }
    }
    guard entry.cache.allSatisfy({ $0.offset == common }) else { return nil }
    return .init(cache: entry.cache, tokens: common, boundary: nil, media: entry.media)
  }

  /// Records a request's cache, rewound to its prompt. Not kept until `commit`. A hybrid cache comes
  /// already rewound to its prompt's end, with its recurrent checkpoints.
  @discardableResult
  func stage(admission: Admission, key: String, partition: PromptCachePartition = .default,
    prompt: [Int], cache: [KVCache], boundary: NativePromptBoundaryRow? = nil,
    recurrent: NativeRecurrentCheckpoints? = nil,
    universal: NativeUniversalPromptCheckpoints? = nil,
    inklingDSpark: NativeInkling2DSparkKept? = nil,
    dflash: DFlashKept? = nil,
    mtpHidden: MLXArray? = nil, media: [String] = [], mediaEnd: Int = 0) -> Bool {
    lock.withLock {
      guard isAdmittedLocked(admission), admission.partition == partition,
        pending?.partition == partition, pending?.startedAt == admission.startedAt else { return false }
      return stageLocked(key: key, partition: partition, prompt: prompt, cache: cache, boundary: boundary,
        recurrent: recurrent, universal: universal, inklingDSpark: inklingDSpark,
        dflash: dflash, mtpHidden: mtpHidden, media: media, mediaEnd: mediaEnd)
    }
  }

  /// Stages a speculative pair under both admission locks so it cannot be half-cleared or
  /// half-committed by a concurrent cache clear.
  static func stagePaired(main: NativePromptReuse, draft: NativePromptReuse, key: String,
    partition: PromptCachePartition, prompt: [Int], mainCache: [KVCache], draftCache: [KVCache],
    mainBoundary: NativePromptBoundaryRow, draftBoundary: NativePromptBoundaryRow,
    admission: PairedAdmission) -> Bool {
    main.lock.lock()
    draft.lock.lock()
    defer { draft.lock.unlock(); main.lock.unlock() }
    guard main.isAdmittedLocked(admission.main), draft.isAdmittedLocked(admission.draft),
      admission.main.partition == partition, admission.draft.partition == partition,
      main.pending?.startedAt == admission.main.startedAt, draft.pending?.startedAt == admission.draft.startedAt else { return false }
    guard main.stageLocked(key: key, partition: partition, prompt: prompt, cache: mainCache, boundary: mainBoundary),
      draft.stageLocked(key: key, partition: partition, prompt: prompt, cache: draftCache, boundary: draftBoundary) else {
      if main.staged?.partition == partition { main.staged = nil }
      if draft.staged?.partition == partition { draft.staged = nil }
      return false
    }
    return true
  }

  private func stageLocked(key: String, partition: PromptCachePartition, prompt: [Int], cache: [KVCache],
    boundary: NativePromptBoundaryRow?, recurrent: NativeRecurrentCheckpoints? = nil,
    universal: NativeUniversalPromptCheckpoints? = nil,
    inklingDSpark: NativeInkling2DSparkKept? = nil,
    dflash: DFlashKept? = nil, mtpHidden: MLXArray? = nil, media: [String] = [], mediaEnd: Int = 0) -> Bool {
    guard !prompt.isEmpty, !cache.isEmpty,
      recurrent == nil || universal == nil,
      recurrent.map({ $0.end.position == prompt.count && boundary != nil }) ?? true,
      universal.map({ $0.end.position == prompt.count && boundary != nil }) ?? true,
      inklingDSpark.map({ universal != nil && !$0.draftCaches.isEmpty && $0.draftEnd.position == prompt.count
        && $0.draftCaches.allSatisfy({ $0.offset == prompt.count })
        && all(isFinite($0.fRnn)).item(Bool.self) }) ?? true,
      // A DFlash entry's feature rows end exactly at the prompt's end and ride a hybrid cache.
      dflash.map({ recurrent != nil && $0.featureStart >= 0 && $0.features.ndim == 2
        && $0.featureStart + $0.features.dim(0) == prompt.count }) ?? true,
      // Retained MTP hidden rows cover the whole kept prompt, one row per token (supported on both
      // legacy recurrent entries and universal checkpointed entries such as Glm5Next).
      mtpHidden.map({ (recurrent != nil || universal != nil) && $0.ndim == 3 && $0.dim(0) == 1 && $0.dim(1) == prompt.count }) ?? true else {
      if staged?.partition == partition { staged = nil }
      return false
    }
    if universal == nil {
      guard let offset = cache.first?.offset, offset >= prompt.count else {
        if staged?.partition == partition { staged = nil }
        return false
      }
      let trim = offset - prompt.count
      if trim > 0 {
        guard canTrimPromptCache(cache), trimPromptCache(cache, numTokens: trim) == trim,
          cache.allSatisfy({ $0.offset == prompt.count }) else {
          if staged?.partition == partition { staged = nil }
          return false
        }
      }
    }
    guard Self.allLeavesAtOffset(cache, expected: prompt.count, hasUniversal: universal != nil),
      boundary?.schedule == nil || boundary?.schedule?.tokens == prompt.count else {
      if staged?.partition == partition { staged = nil }
      return false
    }
    let checkpoints: NativeRecurrentCheckpoints?
    if let recurrent, let selections = NativeHybridReuseExperiment.current?.compression, !selections.isEmpty {
      checkpoints = NativeRecurrentCheckpoints(layers: recurrent.layers, chunks: recurrent.chunks.map {
        NativeRecurrentCheckpoints.compress($0, layers: recurrent.layers, selections: selections)
      }, end: recurrent.end, structuralPin: recurrent.structuralPin)
    } else {
      checkpoints = recurrent
    }
    staged = (key, partition, prompt, cache, boundary, checkpoints, universal, inklingDSpark, dflash, mtpHidden, media, mediaEnd)
    return true
  }

  /// Keeps the staged cache under a reservation `reserve` returns for its token count.
  @discardableResult
  /// `evictsOthers` false (paged speculation, row 1272) drops this request's own staged cache when its
  /// reservation is refused instead of releasing other partitions' retained entries.
  func commit(evictsOthers: Bool = true, reserve: (Int, UInt64) throws -> NativeMemoryLease) -> Bool {
    lock.withLock {
      defer { staged = nil; pending = nil }
      guard let staged else { return false }
      if let pending, pending.partition == staged.partition,
        clearedAllAt > pending.startedAt || (clearedAt[staged.partition] ?? 0) > pending.startedAt { return false }
      return insert(Entry(key: staged.key, tokens: staged.tokens, cache: staged.cache, boundary: staged.boundary, lease: nil, lastUsed: Date(),
        mediaEnd: staged.mediaEnd, media: staged.media, recurrent: staged.recurrent,
        universal: staged.universal, inklingDSpark: staged.inklingDSpark,
        dflash: staged.dflash, mtpHidden: staged.mtpHidden),
        partition: staged.partition, evictsOthers: evictsOthers, reserve: reserve)
    }
  }

  /// Restore already admitted its complete allocation before reading tensors. Transfer that
  /// same lease only after validation, preserving the previous entry on every failed attempt.
  func installAdmitted(key: String, partition: PromptCachePartition, tokens: [Int], cache: [KVCache],
    boundary: NativePromptBoundaryRow, lease: NativeMemoryLease) -> Bool {
    lock.withLock {
      installAdmittedLocked(key: key, partition: partition, tokens: tokens, cache: cache,
        boundary: boundary, lease: lease)
    }
  }

  /// Cold-tier installation is fenced by the request's original admission and its clear epoch.
  func installAdmitted(key: String, partition: PromptCachePartition, tokens: [Int], cache: [KVCache],
    boundary: NativePromptBoundaryRow, lease: NativeMemoryLease, admission: Admission) -> Bool {
    installAdmitted(key: key, partition: partition, tokens: tokens, cache: cache, boundary: boundary,
      lease: lease, admission: admission, media: [], mediaEnd: 0)
  }

  /// Row 2530: the same admission fence, keeping the image digests and the position of the last
  /// image the snapshot covers, so a resumed image turn only forwards what it did not cover.
  func installAdmitted(key: String, partition: PromptCachePartition, tokens: [Int], cache: [KVCache],
    boundary: NativePromptBoundaryRow, lease: NativeMemoryLease, admission: Admission,
    media: [String], mediaEnd: Int) -> Bool {
    lock.withLock {
      guard admission.partition == partition, pending?.partition == partition,
        pending?.startedAt == admission.startedAt,
        clearedAllAt <= admission.startedAt, (clearedAt[partition] ?? 0) <= admission.startedAt else { return false }
      return installAdmittedLocked(key: key, partition: partition, tokens: tokens, cache: cache,
        boundary: boundary, lease: lease, media: media, mediaEnd: mediaEnd)
    }
  }

  /// Installs a hybrid cache restored from the cold tier: attention layers at the prompt's end and each
  /// recurrent layer's state at that same position, plus any restored chunk checkpoint carriers
  /// (so Turn 2 `gen_prompt` appends hit immediately after process restart or eviction).
  func installRestoredHybrid(key: String, partition: PromptCachePartition, tokens: [Int], cache: [KVCache],
    boundary: NativePromptBoundaryRow, lease: NativeMemoryLease, admission: Admission,
    restoredChunks: [(position: Int, caches: [KVCache])] = [], dflash: DFlashKept? = nil) -> Bool {
    lock.withLock {
      guard admission.partition == partition, pending?.partition == partition,
        pending?.startedAt == admission.startedAt,
        clearedAllAt <= admission.startedAt, (clearedAt[partition] ?? 0) <= admission.startedAt,
        !tokens.isEmpty, !cache.isEmpty,
        let layers = NativeRecurrentCheckpoints.recurrentLayers(cache),
        let offset = NativeRecurrentCheckpoints.attentionPosition(cache, layers: layers),
        offset == tokens.count,
        let end = NativeRecurrentCheckpoints.capture(cache, layers: layers, position: tokens.count),
        boundary.schedule?.tokens == nil || boundary.schedule?.tokens == tokens.count,
        entries[partition] != nil || entries.count < Self.maximumEntries else { return false }
      for index in layers { (cache[index] as? MambaCache)?.offset = tokens.count }
      var chunks: [NativeRecurrentCheckpoints.Checkpoint] = []
      for item in restoredChunks where item.position > 0 && item.position < tokens.count && item.caches.count == layers.count {
        let states = item.caches.map(\.state)
        guard states.allSatisfy({ (1...4).contains($0.count) }) else { continue }
        let cp = NativeRecurrentCheckpoints.Checkpoint(position: item.position, states: states)
        chunks.append(NativeRecurrentCheckpoints.compacted(cp))
      }
      chunks.sort { $0.position < $1.position }
      let checkpoints = NativeRecurrentCheckpoints(layers: layers, chunks: chunks,
        end: NativeRecurrentCheckpoints.compacted(end))
      sharedCandidates.removeValue(forKey: partition); sharedTree.detach(partition)
      // Row 2143: a restored DFlash 2 entry keeps its persisted feature tail only when the rows end
      // exactly at the restored prompt's end; anything else restores the target state alone.
      let keptDFlash = dflash.flatMap { kept -> DFlashKept? in
        kept.featureStart >= 0 && kept.features.ndim >= 1 && kept.features.dim(0) > 0
          && kept.featureStart + kept.features.dim(0) == tokens.count ? kept : nil
      }
      entries[partition] = Entry(key: key, tokens: tokens, cache: cache, boundary: boundary, lease: lease,
        lastUsed: Date(), accessOrder: nextAccessOrderLocked(), recurrent: checkpoints, dflash: keptDFlash)
      return true
    }
  }

  /// Holds the hot-cache epoch lock through the cold-tier's final atomic rename. Clear or a newer
  /// request therefore orders wholly before or after the disk commit.
  func commitIfAdmitted(_ admission: Admission, rename: () throws -> Void) rethrows -> Bool {
    try lock.withLock {
      guard isAdmittedLocked(admission) else { return false }
      try rename()
      return true
    }
  }

  /// Rolls back one just-restored half without advancing its admission epoch. Used when its paired
  /// snapshot is absent or incompatible, so the same request can cold-prefill and stage a new pair.
  func removeAdmittedEntry(_ partition: PromptCachePartition, admission: Admission) -> Bool {
    lock.withLock {
      guard isAdmittedLocked(admission) else { return false }
      let present = entries[partition] != nil
      removeEntryLocked(partition)
      return present
    }
  }

  /// Cancels an in-flight cold lookup or staged cache while retaining already kept hot entries.
  /// Configuration transitions use this before yielding to disk I/O.
  func invalidateAdmissions() {
    lock.withLock {
      generation += 1
      staged = nil
      pending = nil
      currentAdmission = nil
      batchAdmissions.removeAll()
    }
  }

  private func isAdmittedLocked(_ admission: Admission) -> Bool {
    currentAdmission?.partition == admission.partition
      && currentAdmission?.startedAt == admission.startedAt
      && clearedAllAt <= admission.startedAt
      && (clearedAt[admission.partition] ?? 0) <= admission.startedAt
  }

  private func installAdmittedLocked(key: String, partition: PromptCachePartition, tokens: [Int], cache: [KVCache],
    boundary: NativePromptBoundaryRow, lease: NativeMemoryLease, media: [String] = [], mediaEnd: Int = 0) -> Bool {
    guard !tokens.isEmpty, !cache.isEmpty, cache.allSatisfy({ $0.offset == tokens.count }),
      canTrimPromptCache(cache) else { return false }
    // Row 2530: a snapshot that names images must name the token position they end at, or a resumed
    // turn could forward no image's pixels while the prompt claims them.
    guard media.isEmpty || (mediaEnd > 0 && mediaEnd <= tokens.count) else { return false }
    if entries[partition] == nil {
      while entries.count >= Self.maximumEntries, let oldest = oldestEntry(excluding: partition) {
        removeEntryLocked(oldest)
      }
    }
    guard entries[partition] != nil || entries.count < Self.maximumEntries else { return false }
    sharedCandidates.removeValue(forKey: partition); sharedTree.detach(partition)
    entries[partition] = Entry(key: key, tokens: tokens, cache: cache, boundary: boundary,
      lease: lease, lastUsed: Date(), accessOrder: nextAccessOrderLocked(), mediaEnd: mediaEnd, media: media)
    return true
  }

  /// Called with the lock held. On governor refusal, first sheds lowest-utility unprotected interior
  /// checkpoints (MARCONI marginal utility `gapTokens / bytes`), then evicts least-recently-used
  /// other partitions while the governor refuses or the store is full.
  @discardableResult
  private func insert(_ initialCandidate: Entry, partition: PromptCachePartition, evictsOthers: Bool = true,
    reserve: (Int, UInt64) throws -> NativeMemoryLease) -> Bool {
    var candidate = initialCandidate
    while entries.count >= Self.maximumEntries, let oldest = oldestEntry(excluding: partition) {
      removeEntryLocked(oldest)
    }
    guard entries[partition] != nil || entries.count < Self.maximumEntries else { return false }
    while true {
      // Interior checkpoints (recurrent, universal, DSpark draft) and DFlash/MTP state are charged with the raw row.
      let extraBytes = (candidate.boundary?.bytes ?? 0)
        + (candidate.recurrent?.retainedBytes ?? 0)
        + (candidate.universal?.retainedBytes ?? 0)
        + (candidate.inklingDSpark?.retainedBytes ?? 0)
        + (candidate.dflash?.bytes ?? 0)
        + UInt64(candidate.mtpHidden?.nbytes ?? 0)
      if let granted = try? reserve(candidate.tokens.count, extraBytes) {
        sharedCandidates.removeValue(forKey: partition); sharedTree.detach(partition)
        entries[partition] = Entry(key: candidate.key, tokens: candidate.tokens, cache: candidate.cache,
          boundary: candidate.boundary, lease: granted, lastUsed: candidate.lastUsed,
          accessOrder: nextAccessOrderLocked(),
          mediaEnd: candidate.mediaEnd, media: candidate.media, recurrent: candidate.recurrent,
          universal: candidate.universal, inklingDSpark: candidate.inklingDSpark,
          dflash: candidate.dflash, mtpHidden: candidate.mtpHidden)
        return true
      }
      if candidate.universal != nil {
        let draftBytesByPosition: [Int: UInt64] = candidate.inklingDSpark.map { dspark in
          Dictionary(dspark.draftChunks.map { ($0.position, $0.bytes) }, uniquingKeysWith: +)
        } ?? [:]
        if candidate.universal?.evictLowestUtilityCheckpoint(additionalBytesByPosition: draftBytesByPosition) != nil {
          if candidate.inklingDSpark != nil {
            let kept = Set(candidate.universal?.chunks.map(\.position) ?? [])
            candidate.inklingDSpark?.syncPositions(with: kept)
          }
          continue
        }
      }
      if candidate.recurrent?.evictLowestUtilityCheckpoint() != nil {
        continue
      }
      guard evictsOthers, let oldest = oldestEntry(excluding: partition) else { return false }
      removeEntryLocked(oldest)
    }
  }

  private func oldestEntry(excluding partition: PromptCachePartition) -> PromptCachePartition? {
    let active = Set(batchAdmissions.values.map { $0.admission.partition })
    return entries.filter { $0.key != partition && !active.contains($0.key) }
      .min { $0.value.lastUsed < $1.value.lastUsed }?.key
  }

  private func trimCounters() {
    while counters.count > Self.maximumTrackedPartitions {
      guard let oldest = counters.filter({ entries[$0.key] == nil }).min(by: { $0.value.lastUsed < $1.value.lastUsed })?.key
        ?? counters.min(by: { $0.value.lastUsed < $1.value.lastUsed })?.key else { return }
      counters.removeValue(forKey: oldest)
    }
  }

  /// A partition's kept cache for saving; the caller holds the engine's busy gate.
  /// The prefill chunk of the partition's retained entry (its reuse identity's `/chunk:N`), if any.
  func retainedChunk(_ partition: PromptCachePartition) -> Int? {
    guard let key = lock.withLock({ entries[partition]?.key }), let range = key.range(of: "/chunk:") else { return nil }
    return Int(key[range.upperBound...].prefix(while: \.isNumber))
  }

  func retained(_ partition: PromptCachePartition) -> (key: String, tokens: [Int], cache: [KVCache], boundary: NativePromptBoundaryRow?, lease: NativeMemoryLease?, media: [String], mediaEnd: Int)? {
    lock.withLock { entries[partition].map { ($0.key, $0.tokens, $0.cache, $0.boundary, $0.lease, $0.media, $0.mediaEnd) } }
  }

  /// Whether the partition's kept cache carries recurrent or universal leaf checkpoints.
  func retainsRecurrentCheckpoints(_ partition: PromptCachePartition) -> Bool {
    lock.withLock { entries[partition]?.recurrent != nil || entries[partition]?.universal != nil }
  }

  /// Row 2143: the partition's kept DFlash 2 feature tail, persisted with its cold snapshot so the
  /// drafter's ring survives an engine restart. Nil on every other route.
  func retainedDFlash(_ partition: PromptCachePartition) -> DFlashKept? {
    lock.withLock { entries[partition]?.dflash }
  }

  /// Trailing-chunk and pinned structural recurrent carriers for SSD cold-tier persistence
  /// (`NativeColdKVBlocks`, fixing 0% Turn-2 `gen_prompt` reuse after restart/eviction).
  func retainedColdCarriers(_ partition: PromptCachePartition) -> [(position: Int, caches: [KVCache])] {
    lock.withLock { entries[partition]?.recurrent?.coldPersistenceCarriers() ?? [] }
  }

  /// A failed or cancelled request keeps nothing for its partition.
  func discardRunning() {
    lock.withLock { staged = nil; pending = nil; currentAdmission = nil }
  }

  /// Drops only eligible completed hot entries before a refused turn starts model work.
  /// Admission/clear epochs and disk state are unchanged; running/staged partitions remain owned.
  @discardableResult
  func reclaimIdle(excluding partition: PromptCachePartition) -> (cleared: Int, tokens: Int) {
    lock.withLock {
      let protected = Set([partition, pending?.partition, staged?.partition].compactMap { $0 })
        .union(batchAdmissions.values.map { $0.admission.partition })
      let idle = entries.keys.filter { !protected.contains($0) }
      var tokens = 0
      for id in idle { tokens += entries[id]?.tokens.count ?? 0; removeEntryLocked(id) }
      return (idle.count, tokens)
    }
  }

  /// Row 2539: gives the RAM tier back on a macOS memory-pressure warning or critical event. Idle
  /// completed entries go; a running, staged or batch-admitted partition stays owned. Returns the
  /// bytes their leases held.
  @discardableResult
  func releaseForMemoryPressure() -> (cleared: Int, bytes: UInt64) {
    lock.withLock {
      let protected = Set([pending?.partition, staged?.partition].compactMap { $0 })
        .union(batchAdmissions.values.map { $0.admission.partition })
      let idle = entries.keys.filter { !protected.contains($0) }
      var bytes: UInt64 = 0
      for id in idle { bytes += entries[id]?.lease?.bytes ?? 0; removeEntryLocked(id) }
      return (idle.count, bytes)
    }
  }

  /// Tiered memory-pressure eviction (specs/orvlet-engine-context-shift.md):
  /// - `.normal`: no-op.
  /// - `.warning`: trims older idle entries, keeping at most `keepIdleOnWarning` (default 1)
  ///   most-recently-used idle entry so an active conversation stays warm while secondary partitions
  ///   give memory back.
  /// - `.critical`: evicts all idle entries immediately.
  /// Running, staged, and batch-admitted partitions stay owned and are never disrupted.
  @discardableResult
  func releaseForMemoryPressure(level: EngineMemoryPressureLevel, keepIdleOnWarning: Int = 1) -> (cleared: Int, bytes: UInt64) {
    switch level {
    case .normal:
      return (0, 0)
    case .warning:
      return trimIdleForMemoryPressure(keepingMostRecent: max(0, keepIdleOnWarning))
    case .critical:
      return releaseForMemoryPressure()
    }
  }

  /// Drops older idle entries beyond the `keepCount` most-recently-used idle entries without
  /// touching running, staged, or batch-admitted partitions. Also applies MARCONI `.warning`
  /// checkpoint trimming to kept idle entries so active conversations stay warm at `sys+tools` +
  /// Tail-1 + `end` while freeing unprotected interior checkpoints.
  @discardableResult
  func trimIdleForMemoryPressure(keepingMostRecent keepCount: Int) -> (cleared: Int, bytes: UInt64) {
    lock.withLock {
      let protected = Set([pending?.partition, staged?.partition].compactMap { $0 })
        .union(batchAdmissions.values.map { $0.admission.partition })
      var bytes: UInt64 = 0
      // MARCONI pass: trim unprotected interior checkpoints on kept idle entries first.
      for id in entries.keys where !protected.contains(id) {
        if var entry = entries[id] {
          var freed: UInt64 = 0
          if entry.universal != nil {
            freed += entry.universal?.trimUnprotectedForMemoryPressure() ?? 0
            if entry.inklingDSpark != nil {
              let before = entry.inklingDSpark?.retainedBytes ?? 0
              let kept = Set(entry.universal?.chunks.map(\.position) ?? [])
              entry.inklingDSpark?.syncPositions(with: kept)
              let after = entry.inklingDSpark?.retainedBytes ?? 0
              if before > after { freed += (before - after) }
            }
          }
          if entry.recurrent != nil {
            freed += entry.recurrent?.trimUnprotectedForMemoryPressure() ?? 0
          }
          if freed > 0 {
            entries[id] = entry
            bytes += freed
          }
        }
      }
      let idle = entries
        .filter { !protected.contains($0.key) }
        .sorted { lhs, rhs in
          if lhs.value.accessOrder != rhs.value.accessOrder {
            return lhs.value.accessOrder > rhs.value.accessOrder
          }
          if lhs.value.lastUsed != rhs.value.lastUsed {
            return lhs.value.lastUsed > rhs.value.lastUsed
          }
          return lhs.key.id < rhs.key.id
        }
      guard idle.count > keepCount else { return (0, bytes) }
      let victims = idle.dropFirst(keepCount)
      for (id, entry) in victims {
        bytes += entry.lease?.bytes ?? 0
        removeEntryLocked(id)
      }
      return (victims.count, bytes)
    }
  }

  /// Drops every kept cache (unload, another model, prompt reuse turned off, Clear cache).
  @discardableResult
  func clear() -> (cleared: Int, tokens: Int) {
    lock.withLock {
      let result = (entries.count, entries.values.reduce(0) { $0 + $1.tokens.count })
      entries.removeAll(); sharedCandidates.removeAll(); sharedTree.clear(); batchAdmissions.removeAll()
      staged = nil; currentAdmission = nil
      generation += 1; clearedAllAt = generation
      return result
    }
  }

  /// Drops one partition's kept cache.
  @discardableResult
  func clear(_ partition: PromptCachePartition) -> (cleared: Int, tokens: Int) {
    lock.withLock {
      generation += 1; clearedAt[partition] = generation
      if currentAdmission?.partition == partition { currentAdmission = nil }
      if staged?.partition == partition { staged = nil }
      sharedTree.clear(partition)
      batchAdmissions = batchAdmissions.filter { $0.value.admission.partition != partition }
      let entry = entries[partition]
      entries.removeValue(forKey: partition); sharedCandidates.removeValue(forKey: partition)
      return entry.map { (1, $0.tokens.count) } ?? (0, 0)
    }
  }

  /// What a wipe took out of the store: the removed caches (kept entry, staged cache, shared-prefix
  /// candidate), every cache the store still retains (for the overlap check), and whether a request
  /// of the target is running. The store state changes exactly as `clear` would, in one critical
  /// section (specs/orvlet-engine-cache-and-reasoning.md, "Session wipe").
  /// A separate MLX buffer with the array's values. The contiguous host bytes it is built from are
  /// overwritten with zeros afterwards, so no unzeroed copy of the KV data stays in freed heap memory.
  static func materializedScrubbingHostCopy(_ array: MLXArray) -> (array: MLXArray, scrubbedBytes: Int, clean: Bool) {
    let source = array.asData(access: .copy)
    let shape = source.shape, dtype = source.dType
    var bytes = source.data
    _ = consume source
    let copy = MLXArray(bytes, shape, dtype: dtype)
    eval(copy)
    var clean = false
    let count = bytes.count
    bytes.withUnsafeMutableBytes { raw in
      guard let base = raw.baseAddress else { return }
      memset(base, 0, raw.count)
      var nonZero: UInt64 = 0
      let wordStride = MemoryLayout<UInt64>.size
      let wordCount = raw.count / wordStride
      var byteOffset = 0
      for _ in 0..<wordCount {
        nonZero |= raw.loadUnaligned(fromByteOffset: byteOffset, as: UInt64.self)
        byteOffset += wordStride
      }
      while byteOffset < raw.count {
        nonZero |= UInt64(raw[byteOffset])
        byteOffset += 1
      }
      clean = (nonZero == 0)
    }
    return (copy, count, clean)
  }

  struct TakenForWipe {
    var removed: [[KVCache]] = []
    var retained: [[KVCache]] = []
    var inUse = false
    var cleared = 0
    var tokens = 0
  }

  /// Wipe carriers for retained MTP hidden rows, so a session wipe overwrites them in place.
  static func hiddenCarriers(_ hidden: MLXArray?) -> [[KVCache]] {
    guard let hidden else { return [] }
    let carrier = ArraysCache(size: 1)
    carrier.state = [hidden]
    return [[carrier]]
  }

  /// Wipe carriers for retained raw boundary logits (`NativePromptBoundaryRow`), so a session wipe
  /// zeroes them in place alongside KV and checkpoint arrays.
  static func boundaryCarriers(_ boundary: NativePromptBoundaryRow?) -> [[KVCache]] {
    guard let boundary else { return [] }
    let carrier = ArraysCache(size: 1)
    carrier.state = [boundary.logits]
    return [[carrier]]
  }

  func takeForWipe(_ partition: PromptCachePartition?) -> TakenForWipe {
    lock.withLock {
      var taken = TakenForWipe()
      let targets: (PromptCachePartition) -> Bool = { partition == nil || $0 == partition }
      taken.inUse = (pending.map { targets($0.partition) } ?? false)
        || batchAdmissions.values.contains { targets($0.admission.partition) }
      for (id, entry) in entries where targets(id) {
        taken.removed.append(entry.cache)
        taken.removed += Self.boundaryCarriers(entry.boundary)
        taken.removed += entry.recurrent?.carriers ?? []
        taken.removed += entry.universal?.carriers ?? []
        taken.removed += entry.inklingDSpark?.carriers ?? []
        taken.removed += entry.dflash?.carriers ?? []
        taken.removed += Self.hiddenCarriers(entry.mtpHidden)
        taken.cleared += 1
        taken.tokens += entry.tokens.count
      }
      for (id, candidate) in sharedCandidates where targets(id) {
        taken.removed.append(candidate.cache)
        taken.removed += Self.boundaryCarriers(candidate.boundary)
      }
      if let staged, targets(staged.partition) {
        taken.removed.append(staged.cache)
        taken.removed += Self.boundaryCarriers(staged.boundary)
        taken.removed += staged.recurrent?.carriers ?? []
        taken.removed += staged.universal?.carriers ?? []
        taken.removed += staged.inklingDSpark?.carriers ?? []
        taken.removed += staged.dflash?.carriers ?? []
        taken.removed += Self.hiddenCarriers(staged.mtpHidden)
      }
      if let partition {
        generation += 1; clearedAt[partition] = generation
        if currentAdmission?.partition == partition { currentAdmission = nil }
        if staged?.partition == partition { staged = nil }
        sharedTree.clear(partition)
        batchAdmissions = batchAdmissions.filter { $0.value.admission.partition != partition }
        entries.removeValue(forKey: partition); sharedCandidates.removeValue(forKey: partition)
      } else {
        entries.removeAll(); sharedCandidates.removeAll(); sharedTree.clear(); batchAdmissions.removeAll()
        staged = nil; currentAdmission = nil
        generation += 1; clearedAllAt = generation
      }
      var retained: [[KVCache]] = entries.values.map(\.cache)
      for entry in entries.values {
        retained += Self.boundaryCarriers(entry.boundary)
        retained += entry.recurrent?.carriers ?? []
        retained += entry.universal?.carriers ?? []
        retained += entry.inklingDSpark?.carriers ?? []
        retained += entry.dflash?.carriers ?? []
        retained += Self.hiddenCarriers(entry.mtpHidden)
      }
      for candidate in sharedCandidates.values {
        retained.append(candidate.cache)
        retained += Self.boundaryCarriers(candidate.boundary)
      }
      if let staged {
        retained += [staged.cache]
          + Self.boundaryCarriers(staged.boundary)
          + (staged.recurrent?.carriers ?? [])
          + (staged.universal?.carriers ?? [])
          + (staged.inklingDSpark?.carriers ?? [])
          + (staged.dflash?.carriers ?? [])
          + Self.hiddenCarriers(staged.mtpHidden)
      }
      taken.retained = retained
      return taken
    }
  }

  /// The store's statistics; `bytes` converts a token count to the key/value bytes it holds.
  func stats(enabled: Bool, additionalBytes: [PromptCachePartition: UInt64] = [:], bytes: (Int) -> UInt64) -> PromptCacheStats {
    lock.withLock {
      let ids = Set(counters.keys).union(entries.keys).union(additionalBytes.keys)
      let partitions = ids.map { partition -> PromptCacheStats.Partition in
        let counter = counters[partition] ?? Counters()
        let entry = entries[partition]
        return .init(id: partition.id, retained: entry != nil, tokens: entry?.tokens.count ?? 0,
          bytes: (entry.map { $0.lease?.bytes ?? (bytes($0.tokens.count) + ($0.boundary?.bytes ?? 0)) } ?? 0) + (additionalBytes[partition] ?? 0),
          lastUsedAt: (entry?.lastUsed ?? (counters[partition] != nil ? counter.lastUsed : nil))?.timeIntervalSince1970,
          requests: counter.requests, hits: counter.hits, misses: counter.misses,
          reusedTokens: counter.reusedTokens, promptTokens: counter.promptTokens,
          pages: entry.flatMap { LabPagedKVCache.pageCount($0.cache) })
      }.sorted { ($0.lastUsedAt ?? 0, $0.id) > ($1.lastUsedAt ?? 0, $1.id) }
      let hits = counters.values.reduce(0) { $0 + $1.hits }, misses = counters.values.reduce(0) { $0 + $1.misses }
      return PromptCacheStats(
        enabled: enabled, model: nil, format: nil, cacheMode: nil, maximumEntries: Self.maximumEntries,
        entries: entries.count, tokens: entries.values.reduce(0) { $0 + $1.tokens.count },
        bytes: partitions.reduce(0) { $0 + $1.bytes },
        requests: counters.values.reduce(0) { $0 + $1.requests }, hits: hits, misses: misses,
        hitRate: hits + misses > 0 ? Double(hits) / Double(hits + misses) : nil,
        reusedTokens: counters.values.reduce(0) { $0 + $1.reusedTokens },
        promptTokens: counters.values.reduce(0) { $0 + $1.promptTokens },
        partitions: Array(partitions.prefix(Self.maximumTrackedPartitions)), slots: nil)
    }
  }
}
