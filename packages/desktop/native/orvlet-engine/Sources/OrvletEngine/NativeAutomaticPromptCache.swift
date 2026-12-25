// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLMCommon

/// The model-specific inputs required to persist one ordinary-precision prompt cache. The caller
/// constructs this only after global and per-request persistence consent has both been checked.
struct NativeAutomaticPromptCache {
  struct PersistenceHooks: Sendable {
    let afterWrite: (@Sendable (AutomaticPromptCacheIdentity.Role) -> Void)?
    let beforeRename: (@Sendable (AutomaticPromptCacheIdentity.Role) -> Void)?
    let afterMainRename: (@Sendable () -> Void)?

    init(afterWrite: (@Sendable (AutomaticPromptCacheIdentity.Role) -> Void)? = nil,
      beforeRename: (@Sendable (AutomaticPromptCacheIdentity.Role) -> Void)? = nil,
      afterMainRename: (@Sendable () -> Void)? = nil) {
      self.afterWrite = afterWrite
      self.beforeRename = beforeRename
      self.afterMainRename = afterMainRename
    }
  }

  struct Context: Sendable {
    let store: AutomaticPromptCacheStore
    let core: EngineGovernor
    let cacheKey: String
    let modelIdentity: String
    let cacheMode: String
    let cost: KVCacheCost
    let contextTokens: Int
    let vocabularySize: Int
    /// The key snapshots are sealed with (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold
    /// snapshots"); nil writes and reads plaintext snapshots.
    let sealing: PromptCacheSealingKey?
    /// `owner` for the owner's own requests, else the gateway caller scope; bound into sealed snapshots.
    let owner: String
    /// Cold-tier compression of model-owned and KV tensors (specs/orvlet-engine-cache-and-reasoning.md,
    /// "Model-owned caches in cold snapshots"). A snapshot restores only under the same setting.
    let coldCompression: NativeCachePersistenceCodec.Compression
    /// The model's per-layer cache identity tags, when known; a snapshot with other tags is refused.
    let cacheLayout: [String]?
    /// The loaded model pages its full-precision cache: snapshots are written in the portable
    /// KVCacheSimple layout and restored into pages (specs/orvlet-engine-paged-kv-row-1121.md).
    let pagesKVCache: Bool
    /// The runtime and build that write and may read this cache (NativePromptCacheRuntime); a
    /// snapshot written under another one is a miss and is removed.
    let runtime: String

    init(store: AutomaticPromptCacheStore, core: EngineGovernor, cacheKey: String, modelIdentity: String,
      cacheMode: String, cost: KVCacheCost, contextTokens: Int, vocabularySize: Int,
      sealing: PromptCacheSealingKey? = nil, owner: String = "owner",
      coldCompression: NativeCachePersistenceCodec.Compression = .none, cacheLayout: [String]? = nil,
      pagesKVCache: Bool = false, runtime: String = NativePromptCacheRuntime.identity) {
      self.pagesKVCache = pagesKVCache
      self.runtime = runtime
      self.coldCompression = coldCompression
      self.cacheLayout = cacheLayout
      self.store = store
      self.core = core
      self.cacheKey = cacheKey
      self.modelIdentity = modelIdentity
      self.cacheMode = cacheMode
      self.cost = cost
      self.contextTokens = contextTokens
      self.vocabularySize = vocabularySize
      self.sealing = sealing
      self.owner = owner
    }

    func identity(partition: PromptCachePartition, role: AutomaticPromptCacheIdentity.Role) -> AutomaticPromptCacheIdentity {
      AutomaticPromptCacheIdentity(partition: partition, cacheKey: cacheKey, role: role, sealed: sealing != nil)
    }

    /// Content-key namespace for shared cold KV blocks (row 2237): a block never crosses a model,
    /// cache mode, runtime or cache layout.
    var blockIdentity: String {
      [modelIdentity, cacheMode, runtime, cacheLayout?.joined(separator: ",") ?? "unknown"]
        .joined(separator: "|")
    }

    /// What a sealed snapshot of this request is bound to; never taken from the file.
    func binding(partition: PromptCachePartition, role: AutomaticPromptCacheIdentity.Role) -> PromptCacheSnapshotBinding {
      PromptCacheSnapshotBinding(role: role.rawValue, cacheIdentityDigest: identity(partition: partition, role: role).cacheKeyDigest,
        modelIdentity: modelIdentity, cacheMode: cacheMode, partition: partition.id, owner: owner)
    }
  }

  /// Row 2143: a DFlash 2 entry's retained target-feature rows (the drafter's ring source) and the
  /// position of the first one. They travel only in the shared-block tier's state (with the prompt
  /// boundary); sealed, compressed and paged whole-file snapshots keep the boundary state alone.
  static let dflashFeaturesKey = LMOutput.Key<MLXArray>("orvlet.dflash2.features.v1")
  static let dflashFeatureStartKey = "orvlet.dflash2.featureStart"

  struct Snapshot {
    let key: String
    let tokens: [Int]
    let cache: [KVCache]
    let boundary: NativePromptBoundaryRow
    let lease: NativeMemoryLease
    /// Row 2143: the kept DFlash 2 feature tail, when the entry came from a DFlash 2 turn.
    var dflash: NativePromptReuse.DFlashKept? = nil
    /// Row 2530: the images (per-image digests, in prompt order) the kept prompt covers, and the
    /// token position just after the last one. Empty/zero for a text-only snapshot.
    var media: [String] = []
    var mediaEnd: Int = 0
    /// Optional interior chunk carriers restored from `NativeColdKVBlocks` (trailing chunk + `sys+tools` pin).
    var checkpointCarriers: [(position: Int, caches: [KVCache])] = []
  }

  /// Linearizes request cancellation against each atomic rename. The detached serializer may
  /// finish its temporary file, but it cannot publish once the originating request is cancelled.
  private final class CancellationFence: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false

    func cancel() {
      lock.lock(); defer { lock.unlock() }
      cancelled = true
    }

    func withCommitPermit<T>(_ operation: () throws -> T) rethrows -> T? {
      lock.lock(); defer { lock.unlock() }
      guard !cancelled else { return nil }
      return try operation()
    }
  }

  /// Reads only this request's own snapshot. Any invalid, incompatible or unaffordable entry is a
  /// cache miss; it never changes the inference result.
  @discardableResult
  static func restore(context: Context, role: AutomaticPromptCacheIdentity.Role,
    partition: PromptCachePartition, admission: NativePromptReuse.Admission,
    prompt: [Int], schedule: NativePromptSchedule?, reuse: NativePromptReuse,
    media: [String] = []) async -> Bool {
    let identity = context.identity(partition: partition, role: role)
    let currentScheduleEncoded = schedule?.encoded
    let currentScheduleTokens = schedule?.tokens
    do {
      guard let url = try await context.store.existingOffActor(identity) else { return false }
      let snapshotBox = try await Task.detached(priority: .utility) { () throws -> NativeUncheckedBox<Snapshot>? in
        try loadSnapshot(context: context, identity: identity, role: role, partition: partition, url: url,
          prompt: prompt, currentScheduleEncoded: currentScheduleEncoded, currentScheduleTokens: currentScheduleTokens)
      }.value
      guard let snapshotBox else { return false }
      let snapshot = snapshotBox.value
      // Row 2530: an image turn only resumes from a snapshot that names the same images in the same
      // order, and a text turn never resumes from an image snapshot.
      if media.isEmpty {
        guard snapshot.media.isEmpty else { return false }
      } else {
        guard !snapshot.media.isEmpty, media.count >= snapshot.media.count,
          Array(media.prefix(snapshot.media.count)) == snapshot.media else { return false }
      }
      // Row 2767: a restored cold snapshot counts toward the model's learned prefix pre-warm.
      let installed = reuse.installAdmitted(key: snapshot.key, partition: partition, tokens: snapshot.tokens,
        cache: snapshot.cache, boundary: snapshot.boundary, lease: snapshot.lease, admission: admission,
        media: snapshot.media, mediaEnd: snapshot.mediaEnd)
        // Row 2143 + Phase 1: a hybrid snapshot installs its prompt-end state plus any persisted
        // trailing-chunk / structural-pin carriers so Turn-2 `gen_prompt` appends hit after restart.
        || reuse.installRestoredHybrid(key: snapshot.key, partition: partition, tokens: snapshot.tokens,
          cache: snapshot.cache, boundary: snapshot.boundary, lease: snapshot.lease, admission: admission,
          restoredChunks: snapshot.checkpointCarriers, dflash: snapshot.dflash)
      if installed {
        NativeLearnedResidency.Registry.shared.notePrefix(identity: context.modelIdentity, file: url.lastPathComponent,
          tokens: snapshot.tokens.count)
      }
      return installed
    } catch let failure as CoreFailure where failure.code == "resource_pressure" {
      return false
    } catch {
      // Corrupt and mismatched files are not retried on every turn. Unlinking is best-effort and
      // never follows a symbolic link or changes the user-named slot folder.
      try? await context.store.removeOffActor(identity)
      return false
    }
  }

  /// Row 2019 (imprint): what this identity's own cold snapshot would give back to `prompt`, read
  /// from its metadata alone — no tensor is decoded. A missing file is `.absent`; an invalid or
  /// incompatible one is unlinked (a resume never retries it) and answers `.absent` too; one whose
  /// tokens share no reusable chunk edge with this chat answers `.mismatch`.
  static func diskState(context: Context, partition: PromptCachePartition, prompt: [Int],
    current: NativePromptSchedule?) async -> EngineImprint.DiskState {
    let identity = context.identity(partition: partition, role: .main)
    let url: URL?
    do { url = try await context.store.existingOffActor(identity) } catch { return .absent }
    guard let url else { return .absent }
    do {
      let saved = try await Task.detached(priority: .utility) { () throws -> (tokens: [Int], schedule: NativePromptSchedule?)? in
        try snapshotTokens(context: context, identity: identity, partition: partition, url: url)
      }.value
      guard let saved else { return .absent }
      let resume = EngineImprint.resumeTokens(of: saved.tokens, schedule: saved.schedule, prompt: prompt, current: current)
      return resume > 0 ? .resume(resume) : .mismatch
    } catch {
      try? await context.store.removeOffActor(identity)
      return .absent
    }
  }

  /// One snapshot's token sequence and the schedule its boundary recorded, validated exactly as a
  /// resume validates them (metadata, compatibility, canonical token text) — but nothing else: the
  /// payload is never read, and a sealed snapshot is opened only in memory for this metadata.
  private static func snapshotTokens(context: Context, identity: AutomaticPromptCacheIdentity,
    partition: PromptCachePartition, url: URL) throws -> (tokens: [Int], schedule: NativePromptSchedule?)? {
    var plaintext: Data?
    var plaintextLease: NativeMemoryLease?
    if let key = context.sealing {
      let length = try PromptCacheSnapshotSeal.plaintextLength(of: url, key: key,
        maximumPlaintext: AutomaticPromptCacheStore.maximumFileBytes)
      plaintextLease = try context.core.reserveModelMemory(NativeMemoryEstimate(scratchBytes: length),
        job: UUID().uuidString)
      plaintext = try PromptCacheSnapshotSeal.open(url, key: key,
        binding: context.binding(partition: partition, role: .main),
        maximumPlaintext: AutomaticPromptCacheStore.maximumFileBytes)
    }
    defer {
      if plaintext != nil { PromptCacheSnapshotSeal.zero(&plaintext!) }
      withExtendedLifetime(plaintextLease) {}
    }
    let metadata = plaintext.map { PromptCacheSlots.readMetadata(data: $0) } ?? PromptCacheSlots.readMetadata(url)
    guard metadata["orvlet.format"] == PromptCacheSlots.formatVersion,
      metadata["orvlet.automaticRole"] == AutomaticPromptCacheIdentity.Role.main.rawValue,
      metadata["orvlet.automaticIdentity"] == identity.cacheKeyDigest,
      metadata["orvlet.model"] == context.modelIdentity,
      metadata[NativePromptCacheRuntime.metadataKey] == context.runtime,
      metadata["orvlet.cacheMode"] == context.cacheMode,
      metadata["orvlet.partition"] == partition.id,
      metadata["orvlet.boundaryPolicy"] == NativePromptBoundary.policy,
      metadata["orvlet.vocabularySize"] == String(context.vocabularySize),
      let rawTokens = metadata["orvlet.tokens"],
      let tokenCount = Int(metadata["orvlet.tokenCount"] ?? ""), tokenCount > 0,
      tokenCount < context.contextTokens else {
      throw EngineAPIFailure.invalid("The automatic prompt cache metadata is incompatible.")
    }
    let tokenParts = rawTokens.split(separator: ",", omittingEmptySubsequences: false)
    let tokens = tokenParts.compactMap { Int($0) }
    guard tokens.count == tokenParts.count, tokens.count == tokenCount,
      tokens.map(String.init).joined(separator: ",") == rawTokens else {
      throw EngineAPIFailure.invalid("The automatic prompt cache tokens are invalid.")
    }
    let encoded = metadata["orvlet.prefillSchedule"] ?? "none"
    if encoded == "none" { return (tokens, nil) }
    guard let schedule = NativePromptSchedule(encoded: encoded, tokens: tokenCount) else {
      throw EngineAPIFailure.invalid("The automatic prompt cache prefill schedule is invalid.")
    }
    return (tokens, schedule)
  }
  /// Reads, authenticates, validates and decodes one snapshot file, admitting its memory with the
  /// governor. Nil when its tokens share no usable prefix with `prompt`; throws when it is invalid.
  static func loadSnapshot(context: Context, identity: AutomaticPromptCacheIdentity,
    role: AutomaticPromptCacheIdentity.Role, partition: PromptCachePartition, url: URL, prompt: [Int],
    currentScheduleEncoded: String?, currentScheduleTokens: Int?) throws -> NativeUncheckedBox<Snapshot>? {
    // A sealed snapshot is authenticated and decrypted in memory before any of it is parsed.
    var plaintext: Data?
    var plaintextLease: NativeMemoryLease?
    if let key = context.sealing {
      let length = try PromptCacheSnapshotSeal.plaintextLength(of: url, key: key,
        maximumPlaintext: AutomaticPromptCacheStore.maximumFileBytes)
      plaintextLease = try context.core.reserveModelMemory(NativeMemoryEstimate(scratchBytes: length),
        job: UUID().uuidString)
      plaintext = try PromptCacheSnapshotSeal.open(url, key: key,
        binding: context.binding(partition: partition, role: role),
        maximumPlaintext: AutomaticPromptCacheStore.maximumFileBytes)
    }
    defer {
      // In place: the buffer is this closure's own once MLX has released its reader.
      if plaintext != nil { PromptCacheSnapshotSeal.zero(&plaintext!) }
      withExtendedLifetime(plaintextLease) {}
    }
    let metadata = plaintext.map { PromptCacheSlots.readMetadata(data: $0) } ?? PromptCacheSlots.readMetadata(url)
    guard metadata["orvlet.format"] == PromptCacheSlots.formatVersion,
      metadata["orvlet.automaticRole"] == role.rawValue,
      metadata["orvlet.automaticIdentity"] == identity.cacheKeyDigest,
      metadata["orvlet.model"] == context.modelIdentity,
      metadata[NativePromptCacheRuntime.metadataKey] == context.runtime,
      metadata["orvlet.cacheMode"] == context.cacheMode,
      metadata["orvlet.partition"] == partition.id,
      metadata["orvlet.boundaryPolicy"] == NativePromptBoundary.policy,
      metadata["orvlet.vocabularySize"] == String(context.vocabularySize),
      let rawTokens = metadata["orvlet.tokens"],
      let tokenCount = Int(metadata["orvlet.tokenCount"] ?? ""), tokenCount > 0,
      tokenCount < context.contextTokens else { throw EngineAPIFailure.invalid("The automatic prompt cache metadata is incompatible.") }
    let tokenParts = rawTokens.split(separator: ",", omittingEmptySubsequences: false)
    let tokens = tokenParts.compactMap { Int($0) }
    guard tokens.count == tokenParts.count, tokens.count == tokenCount,
      tokens.map(String.init).joined(separator: ",") == rawTokens,
      let encodedSchedule = metadata["orvlet.prefillSchedule"] else {
      throw EngineAPIFailure.invalid("The automatic prompt cache token schedule is invalid.")
    }
    let savedSchedule: NativePromptSchedule?
    if encodedSchedule == "none" { savedSchedule = nil }
    else if let parsed = NativePromptSchedule(encoded: encodedSchedule, tokens: tokenCount) { savedSchedule = parsed }
    else { throw EngineAPIFailure.invalid("The automatic prompt cache prefill schedule is invalid.") }
    // Row 2530: image digests and the position of the last image the prompt covered.
    let rawMedia = metadata["orvlet.mediaDigests"].flatMap { $0.isEmpty ? nil : $0.split(separator: ",").map(String.init) } ?? []
    let mediaEnd = Int(metadata["orvlet.mediaEnd"] ?? "") ?? 0
    guard rawMedia.allSatisfy({ $0.count == 64 && $0.allSatisfy(\.isHexDigit) }),
      rawMedia.isEmpty || (mediaEnd > 0 && mediaEnd <= tokenCount) else {
      throw EngineAPIFailure.invalid("The automatic prompt cache media metadata is invalid.")
    }
    let media = rawMedia
    // Row 2530: an image entry resumes at its media end or its prompt end, not at a chunk edge, so
    // a differing follow-up prompt does not need a shared prefill schedule (the media rewind checks
    // the shared token prefix itself). Text entries keep the schedule gate.
    if tokens != prompt, media.isEmpty {
      let maximum = min(tokens.count, prompt.count - 1)
      guard maximum > 0, let currentScheduleEncoded, let currentScheduleTokens,
        currentScheduleTokens == prompt.count, let savedSchedule,
        let currentSchedule = NativePromptSchedule(encoded: currentScheduleEncoded, tokens: currentScheduleTokens),
        savedSchedule.sharedPrefix(with: currentSchedule, maximum: maximum) > 0 || prompt.starts(with: tokens) else { return nil }
    }

    // Row 2237: a shared-block manifest rebuilds the plain key/value caches from content-keyed
    // blocks; the standard layout/compression plan does not apply to a manifest with no tensors.
    if metadata[NativeColdKVBlocks.manifestKey] != nil {
      guard let restored = try NativeColdKVBlocks.restore(url: url, metadata: metadata),
        let row = restored.state?[NativePromptBoundaryRow.stateKey],
        let boundary = NativePromptBoundaryRow(
          row, vocabularySize: context.vocabularySize, schedule: savedSchedule)
      else { throw EngineAPIFailure.invalid("The automatic prompt cache has an invalid prompt boundary.") }
      if let expected = context.cacheLayout, try NativeCachePersistenceCodec.layout(restored.cache) != expected {
        throw EngineAPIFailure.invalid("The automatic prompt cache layout is incompatible.")
      }
      // Key/value layers carry the token count; a recurrent carrier layer has no token axis.
      guard restored.cache.allSatisfy({ layer in
        NativeColdKVBlocks.isCarrierLayer(layer) || layer.offset == tokenCount
      }) else {
        throw EngineAPIFailure.invalid("The automatic prompt cache does not match its token sequence.")
      }
      let dflash = try restoredDFlash(state: restored.state, metadata: metadata, tokenCount: tokenCount)
      let retainedLease = try context.core.reserveModelMemory(NativeMemoryEstimate(
        cacheBytes: max(try context.cost.bytes(tokens: tokenCount), 0), overheadBytes: dflash?.bytes ?? 0),
        job: UUID().uuidString)
      eval(restored.cache.flatMap { $0.innerState() } + restored.checkpointCarriers.flatMap { $0.caches.flatMap { $0.innerState() } }
        + [row] + (dflash.map { [$0.features] } ?? []))
      return NativeUncheckedBox(value: Snapshot(key: context.cacheKey, tokens: tokens,
        cache: restored.cache, boundary: boundary, lease: retainedLease, dflash: dflash, media: media, mediaEnd: mediaEnd,
        checkpointCarriers: restored.checkpointCarriers))
    }

    let plan = try plaintext.map {
      try PromptCacheSlotAdmission.inspect(data: $0, metadata: metadata, vocabularySize: context.vocabularySize)
    } ?? PromptCacheSlotAdmission.inspect(url, metadata: metadata, vocabularySize: context.vocabularySize)
    let retainedLease = try context.core.reserveModelMemory(NativeMemoryEstimate(
      cacheBytes: max(try context.cost.bytes(tokens: tokenCount), plan.cacheBytes), overheadBytes: plan.rowBytes),
      job: UUID().uuidString)
    let transientLease = try context.core.reserveModelMemory(NativeMemoryEstimate(
      scratchBytes: plan.payloadBytes, overheadBytes: plan.rowBytes), job: UUID().uuidString)
    let loaded = try plaintext.map { try loadPromptCacheSnapshot(data: $0) }
      ?? NativeColdKVStoragePolicy.loadPromptCacheSnapshotNoCache(url: url, scope: "cold-kv-snapshot-read")
    guard let row = loaded.state?[NativePromptBoundaryRow.stateKey],
      let boundary = NativePromptBoundaryRow(row, vocabularySize: context.vocabularySize, schedule: savedSchedule) else {
      throw EngineAPIFailure.invalid("The automatic prompt cache has an invalid prompt boundary.")
    }
    try plan.validateLoaded(loaded.cache, row: row, source: plaintext == nil ? url : nil)
    // The arrays read lazily from the decrypted buffer: materialize them before it is overwritten.
    if plaintext != nil { eval(loaded.cache.flatMap(\.state) + [row]) }
    let cache = try decodedCache(loaded.cache, metadata: metadata, context: context, tokenCount: tokenCount)
    withExtendedLifetime(transientLease) {}
    return NativeUncheckedBox(value: Snapshot(key: context.cacheKey, tokens: tokens,
      cache: cache, boundary: boundary, lease: retainedLease, media: media, mediaEnd: mediaEnd))
  }

  /// Persists a successfully committed standard cache. The retained tuple includes its governor
  /// lease, keeping the arrays admitted until background serialization has finished.
  @discardableResult
  static func persist(context: Context, role: AutomaticPromptCacheIdentity.Role = .main,
    partition: PromptCachePartition, admission: NativePromptReuse.Admission,
    entry: (key: String, tokens: [Int], cache: [KVCache], boundary: NativePromptBoundaryRow?, lease: NativeMemoryLease?, media: [String], mediaEnd: Int)?,
    reuse: NativePromptReuse, hooks: PersistenceHooks? = nil,
    onFailure: (@Sendable (String) -> Void)? = nil) async -> Bool {
    guard let entry, let boundary = entry.boundary, let lease = entry.lease,
      entry.key == context.cacheKey, !entry.tokens.isEmpty else { return false }
    let extraCarriers = reuse.retainedColdCarriers(partition)
    let snapshot = NativeUncheckedBox(value: Snapshot(key: entry.key, tokens: entry.tokens,
      cache: entry.cache, boundary: boundary, lease: lease, dflash: reuse.retainedDFlash(partition),
      media: entry.media, mediaEnd: entry.mediaEnd, checkpointCarriers: extraCarriers))
    let identity = context.identity(partition: partition, role: role)
    let fence = CancellationFence()
    return await withTaskCancellationHandler {
      do {
        return try await Task.detached(priority: .utility) {
          let bytes = try estimatedBytes(context: context, tokens: snapshot.value.tokens.count, boundary: snapshot.value.boundary)
          let metadata = metadata(context: context, identity: identity, role: role, partition: partition,
            tokens: snapshot.value.tokens, boundary: snapshot.value.boundary,
            media: snapshot.value.media, mediaEnd: snapshot.value.mediaEnd)
          // The store throws on any failed or superseded save, so reaching the next line means the
          // snapshot is on disk; a failed save is never reported as saved.
          _ = try context.store.save(identity, estimatedBytes: bytes, commitRename: { _, _, renameSnapshot in
            hooks?.beforeRename?(role)
            guard let accepted = try fence.withCommitPermit({
              try reuse.commitIfAdmitted(admission) { try renameSnapshot() }
            }) else { return false }
            return accepted
          }) { url in
            try writeSnapshot(context: context, partition: partition, role: role, to: url,
              cache: snapshot.value.cache, metadata: metadata, state: snapshot.value.boundary.snapshotState,
              estimatedBytes: bytes, extraCarriers: snapshot.value.checkpointCarriers, dflash: snapshot.value.dflash)
            hooks?.afterWrite?(role)
          }
          withExtendedLifetime(snapshot.value.lease) {}
          return true
        }.value
      } catch {
        if !Task.isCancelled { onFailure?(failureText(error)) }
        return false
      }
    } onCancel: {
      fence.cancel()
    }
  }

  /// Persists a speculative pair under both admissions. The locks span the two final replacements;
  /// if either half fails after the first rename, both new files are removed before a clear can pass.
  @discardableResult
  static func persistPair(mainContext: Context, draftContext: Context,
    partition: PromptCachePartition, admission: NativePromptReuse.PairedAdmission,
    mainEntry: (key: String, tokens: [Int], cache: [KVCache], boundary: NativePromptBoundaryRow?, lease: NativeMemoryLease?, media: [String], mediaEnd: Int)?,
    draftEntry: (key: String, tokens: [Int], cache: [KVCache], boundary: NativePromptBoundaryRow?, lease: NativeMemoryLease?, media: [String], mediaEnd: Int)?,
    mainReuse: NativePromptReuse, draftReuse: NativePromptReuse,
    hooks: PersistenceHooks? = nil, onFailure: (@Sendable (String) -> Void)? = nil) async -> Bool {
    guard let mainEntry, let draftEntry, let mainBoundary = mainEntry.boundary,
      let draftBoundary = draftEntry.boundary, let mainLease = mainEntry.lease, let draftLease = draftEntry.lease,
      !mainEntry.tokens.isEmpty, mainEntry.tokens == draftEntry.tokens,
      mainEntry.key == mainContext.cacheKey, draftEntry.key == draftContext.cacheKey,
      mainContext.store === draftContext.store else { return false }
    let mainSnapshot = NativeUncheckedBox(value: Snapshot(key: mainEntry.key, tokens: mainEntry.tokens,
      cache: mainEntry.cache, boundary: mainBoundary, lease: mainLease))
    let draftSnapshot = NativeUncheckedBox(value: Snapshot(key: draftEntry.key, tokens: draftEntry.tokens,
      cache: draftEntry.cache, boundary: draftBoundary, lease: draftLease))
    let mainIdentity = mainContext.identity(partition: partition, role: .main)
    let draftIdentity = draftContext.identity(partition: partition, role: .draft)
    let protectedFileNames = Set([mainIdentity.fileName, draftIdentity.fileName])
    let fence = CancellationFence()
    return await withTaskCancellationHandler {
      do {
        return try await Task.detached(priority: .utility) {
          let accepted = try NativePromptReuse.commitPairedIfAdmitted(main: mainReuse, draft: draftReuse,
            admission: admission) {
            try mainContext.store.withExclusiveTransaction {
              var mainCommitted = false
              do {
                try save(snapshot: mainSnapshot.value, context: mainContext, identity: mainIdentity,
                  role: .main, partition: partition, fence: fence, hooks: hooks,
                  protecting: protectedFileNames)
                mainCommitted = true
                hooks?.afterMainRename?()
                try save(snapshot: draftSnapshot.value, context: draftContext, identity: draftIdentity,
                  role: .draft, partition: partition, fence: fence, hooks: hooks,
                  protecting: protectedFileNames)
              } catch {
                if mainCommitted {
                  try? mainContext.store.remove(mainIdentity)
                  try? draftContext.store.remove(draftIdentity)
                }
                throw error
              }
            }
          }
          withExtendedLifetime(mainSnapshot.value.lease) {}
          withExtendedLifetime(draftSnapshot.value.lease) {}
          if !accepted { onFailure?("the prompt-cache slot was replaced before its snapshot was saved") }
          return accepted
        }.value
      } catch {
        if !Task.isCancelled { onFailure?(failureText(error)) }
        return false
      }
    } onCancel: {
      fence.cancel()
    }
  }

  /// A failure as one logged sentence: the store's own wording, never a path, key or prompt.
  private static func failureText(_ error: Error) -> String {
    if let failure = error as? EngineAPIFailure { return failure.message }
    if let failure = error as? CoreFailure { return failure.message }
    return "the snapshot could not be written (\((error as NSError).domain) \((error as NSError).code))"
  }

  private static func save(snapshot: Snapshot, context: Context, identity: AutomaticPromptCacheIdentity,
    role: AutomaticPromptCacheIdentity.Role, partition: PromptCachePartition,
    fence: CancellationFence, hooks: PersistenceHooks?, protecting protectedFileNames: Set<String>) throws {
    let bytes = try estimatedBytes(context: context, tokens: snapshot.tokens.count, boundary: snapshot.boundary)
    let metadata = metadata(context: context, identity: identity, role: role, partition: partition,
      tokens: snapshot.tokens, boundary: snapshot.boundary, media: snapshot.media, mediaEnd: snapshot.mediaEnd)
    _ = try context.store.save(identity, estimatedBytes: bytes, commitRename: { _, _, renameSnapshot in
      hooks?.beforeRename?(role)
      guard let committed = try fence.withCommitPermit({
        try renameSnapshot()
        return true
      }) else { return false }
      return committed
    }, protecting: protectedFileNames) { url in
      try writeSnapshot(context: context, partition: partition, role: role, to: url, cache: snapshot.cache,
        metadata: metadata, state: snapshot.boundary.snapshotState, estimatedBytes: bytes)
      hooks?.afterWrite?(role)
    }
  }

  /// Writes one snapshot to the store's temporary file: plaintext safetensors, or, with a sealing key,
  /// the same bytes serialized in memory and sealed, so no plaintext snapshot byte reaches the disk.
  static func writeSnapshot(context: Context, partition: PromptCachePartition,
    role: AutomaticPromptCacheIdentity.Role, to url: URL, cache: [KVCache], metadata: [String: String],
    state: LMOutput.State?, estimatedBytes: UInt64,
    extraCarriers: [(position: Int, caches: [KVCache])] = [],
    dflash: NativePromptReuse.DFlashKept? = nil) throws {
    // Row 2237: a plain key/value cache is written as content-keyed blocks, so the next turn of the
    // same conversation rewrites only the blocks it appended. Sealed snapshots keep the whole-file
    // path: the seal is over one file, and a sealed tier must not leave block plaintext behind.
    if context.sealing == nil, context.coldCompression == .none, !context.pagesKVCache,
      let tokens = tokens(from: metadata), NativeColdKVBlocks.isEligible(cache)
    {
      // Row 2143: the DFlash 2 feature tail joins the boundary state in the block tier. The carrier
      // file is content-keyed by tokens and recurrent state only, so a tail-bearing state gets its
      // own block identity and never reuses (or is reused as) a plain route's carrier.
      var state = state
      var metadata = metadata
      var blockIdentity = context.blockIdentity
      if let dflash, dflash.featureStart >= 0, dflash.featureStart + dflash.features.dim(0) == tokens.count {
        var withTail = state ?? LMOutput.State()
        withTail[dflashFeaturesKey] = dflash.features
        state = withTail
        metadata[dflashFeatureStartKey] = String(dflash.featureStart)
        blockIdentity += "|dflash2-tail"
      }
      _ = try NativeColdKVBlocks.write(
        cache: cache, tokens: tokens, identity: blockIdentity, metadata: metadata,
        state: state, extraCarriers: extraCarriers, to: url)
      return
    }
    // Compression (and carrier encoding of model-owned caches) happens before sealing.
    // Flattening pages is a second copy of the keys and values while the snapshot is written.
    let flattening = context.pagesKVCache && context.sealing == nil
      ? try context.core.reserveModelMemory(NativeMemoryEstimate(scratchBytes: estimatedBytes), job: UUID().uuidString) : nil
    defer { withExtendedLifetime(flattening) {} }
    let (cache, codecMetadata) = try NativeCachePersistenceCodec.encode(
      LabPagedKVModelAdapter.portable(cache), compression: context.coldCompression)
    let metadata = metadata.merging(codecMetadata) { current, _ in current }
    guard let key = context.sealing else {
      try NativeColdKVStoragePolicy.savePromptCacheNoCache(
        url: url, cache: cache, metadata: metadata, state: state, scope: "cold-kv-snapshot-write")
      return
    }
    // The serialized snapshot is a second copy in memory while it is sealed; reserve it first.
    let lease = try context.core.reserveModelMemory(NativeMemoryEstimate(scratchBytes: estimatedBytes),
      job: UUID().uuidString)
    defer { withExtendedLifetime(lease) {} }
    var plaintext = try savePromptCacheData(cache: cache, metadata: metadata, state: state)
    defer { PromptCacheSnapshotSeal.zero(&plaintext) }
    try PromptCacheSnapshotSeal.seal(plaintext, key: key, binding: context.binding(partition: partition, role: role),
      to: url, maximumPlaintext: AutomaticPromptCacheStore.maximumFileBytes)
  }

  /// A snapshot's token sequence from its metadata, when it is well formed. Used by the shared-block
  /// writer, which cuts the key/value arrays on this sequence.
  private static func tokens(from metadata: [String: String]) -> [Int]? {
    guard let raw = metadata["orvlet.tokens"],
      let count = Int(metadata["orvlet.tokenCount"] ?? ""), count > 0
    else { return nil }
    let parts = raw.split(separator: ",", omittingEmptySubsequences: false)
    let tokens = parts.compactMap { Int($0) }
    guard tokens.count == parts.count, tokens.count == count else { return nil }
    return tokens
  }

  /// Rebuilds the live caches from a validated snapshot: refuses another layout, compression or a
  /// token count the restored layers do not cover. Every restored array is materialized here.
  static func decodedCache(_ loaded: [KVCache], metadata: [String: String], context: Context,
    tokenCount: Int) throws -> [KVCache] {
    let cache: [KVCache]
    do {
      cache = try NativeCachePersistenceCodec.decode(loaded, metadata: metadata,
        compression: context.coldCompression, expectedLayout: context.cacheLayout)
    } catch {
      throw EngineAPIFailure.invalid("The automatic prompt cache layout is incompatible.")
    }
    guard !cache.isEmpty, cache.allSatisfy({ $0.offset == tokenCount }) else {
      throw EngineAPIFailure.invalid("The automatic prompt cache does not match its token sequence.")
    }
    eval(cache.flatMap { $0.innerState() })
    return context.pagesKVCache ? LabPagedKVModelAdapter.paged(cache) : cache
  }

  /// Row 2143: the persisted DFlash 2 feature tail of a block-tier snapshot, nil when it has none.
  /// A tail whose rows do not end exactly at the snapshot's last token is invalid.
  static func restoredDFlash(state: LMOutput.State?, metadata: [String: String],
    tokenCount: Int) throws -> NativePromptReuse.DFlashKept? {
    guard let raw = metadata[dflashFeatureStartKey] else { return nil }
    guard let start = Int(raw), start >= 0, let features = state?[dflashFeaturesKey],
      features.ndim >= 1, features.dim(0) > 0, start + features.dim(0) == tokenCount else {
      throw EngineAPIFailure.invalid("The automatic prompt cache DFlash 2 feature tail is invalid.")
    }
    return NativePromptReuse.DFlashKept(features: features, featureStart: start)
  }

  private static func estimatedBytes(context: Context, tokens: Int, boundary: NativePromptBoundaryRow) throws -> UInt64 {
    let cache = try context.cost.bytes(tokens: tokens)
    let (total, overflow) = cache.addingReportingOverflow(boundary.bytes)
    guard !overflow else { throw EngineAPIFailure.insufficientStorage("The automatic prompt cache size is too large.") }
    return total
  }

  private static func metadata(context: Context, identity: AutomaticPromptCacheIdentity,
    role: AutomaticPromptCacheIdentity.Role, partition: PromptCachePartition,
    tokens: [Int], boundary: NativePromptBoundaryRow, media: [String] = [], mediaEnd: Int = 0) -> [String: String] {
    var values = [
      "orvlet.format": PromptCacheSlots.formatVersion,
      "orvlet.automaticRole": role.rawValue,
      "orvlet.automaticIdentity": identity.cacheKeyDigest,
      "orvlet.model": context.modelIdentity,
      NativePromptCacheRuntime.metadataKey: context.runtime,
      "orvlet.cacheMode": context.cacheMode,
      "orvlet.partition": partition.id,
      "orvlet.tokenCount": String(tokens.count),
      "orvlet.boundaryPolicy": NativePromptBoundary.policy,
      "orvlet.vocabularySize": String(boundary.vocabularySize),
      "orvlet.prefillSchedule": boundary.schedule?.encoded ?? "none",
      "orvlet.tokens": tokens.map(String.init).joined(separator: ","),
    ]
    // Row 2530: the images a kept prompt covers. Digests only; the pixels are never written.
    if !media.isEmpty {
      values["orvlet.mediaDigests"] = media.joined(separator: ",")
      values["orvlet.mediaEnd"] = String(mediaEnd)
    }
    return values
  }
}
