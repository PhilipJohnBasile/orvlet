// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing

@testable import OrvletEngine

/// Qualified prefix-aware speculative paged decoding (specs/orvlet-engine-paged-speculative-decoding-v153-row-1272.md).
@Suite(.serialized) struct NativePagedSpeculationV153Row1272Tests {
  init() { MetalLibraryAnchor.register }

  private let key = "target/lab-paged-16-v1/fixed-boundary-v4/draft:draft/paged:abc"

  private func pagedCache(_ tokens: Int) -> LabPagedKVCache {
    let cache = LabPagedKVCache()
    let keys = MLXArray((0..<(tokens * 2)).map { Float($0) }).reshaped([1, 1, tokens, 2])
    _ = cache.update(keys: keys, values: keys + 1)
    return cache
  }

  private func boundary(_ chunks: [Int]) throws -> NativePromptBoundaryRow {
    try #require(NativePromptBoundaryRow(MLXArray.zeros([1, 1, 16]), schedule: NativePromptSchedule(chunks)))
  }

  private func governor(availableBytes: UInt64) -> EngineGovernor {
    EngineGovernor(budget: NativeMemoryBudget(physical: 64 << 30, recommended: availableBytes),
      observeSystem: false, systemAvailable: { nil })
  }

  private func reserve(_ governor: EngineGovernor) -> (Int, UInt64) throws -> NativeMemoryLease {
    { tokens, row in
      try governor.reserveModelMemory(NativeMemoryEstimate(cacheBytes: UInt64(tokens) * 1024, overheadBytes: row),
        job: UUID().uuidString)
    }
  }

  /// Seeds one partition's retained entry: prompt 1...40 under schedule [16, 16, 7, 1].
  private func seed(_ store: NativePromptReuse, _ partition: PromptCachePartition, governor: EngineGovernor) throws -> LabPagedKVCache {
    let admission = store.begin(partition: partition)
    #expect(store.take(admission: admission, key: key, partition: partition, prompt: Array(1...40),
      schedule: NativePromptSchedule([16, 16, 7, 1])) == nil)
    let cache = pagedCache(45)
    #expect(store.stage(admission: admission, key: key, partition: partition, prompt: Array(1...40),
      cache: [cache], boundary: try boundary([16, 16, 7, 1])))
    #expect(store.commit(reserve: reserve(governor)))
    return cache
  }

  @Test func loadProfileRefusesEveryUnqualifiedCombination() throws {
    func parse(_ params: String) throws -> NativeLoadProfile {
      try EngineControl.loadProfile(try EngineControl.parseRequest(
        Data(#"{"type":"request","id":"1","method":"load","params":\#(params)}"#.utf8)).params)
    }
    let accepted = try parse(#"{"model":"t","draftModel":"d","pagedKVCache":true}"#)
    #expect(accepted.pagedKVCache == true)
    #expect(try parse(#"{"model":"t","draftModel":"d","pagedKVCache":false}"#).pagedKVCache == nil)
    // Without a draft model the loaded model alone is paged (row 1121).
    #expect(try parse(#"{"model":"t","pagedKVCache":true}"#).pagedKVCache == true)
    for params in [
      #"{"model":"t","kvBits":8,"pagedKVCache":true}"#,
      #"{"model":"t","parallel":2,"pagedKVCache":true}"#,
      #"{"model":"t","mtpDepth":2,"pagedKVCache":true}"#,
      #"{"model":"t","draftModel":"d","kvBits":8,"pagedKVCache":true}"#,
      #"{"model":"t","draftModel":"d","parallel":2,"pagedKVCache":true}"#,
      #"{"model":"t","draftModel":"d","adapter":"a","pagedKVCache":true}"#,
    ] {
      #expect(throws: CoreFailure.self, "\(params) must be refused") { try parse(params) }
    }
    // Saved profiles keep the field; older saved profiles decode without it.
    let round = try JSONDecoder().decode(NativeLoadProfile.self, from: JSONEncoder().encode(accepted))
    #expect(round.pagedKVCache == true && round == accepted)
    #expect(try JSONDecoder().decode(NativeLoadProfile.self, from: Data("{}".utf8)).pagedKVCache == nil)
  }

  @Test func onlyExactFullAttentionCachesQualify() throws {
    #expect(try NativePagedSpeculationQualification.qualifiedLayerCount([KVCacheSimple(), KVCacheSimple()], role: "target") == 2)
    for caches: [KVCache] in [[], [KVCacheSimple(), RotatingKVCache(maxSize: 128)], [MambaCache()],
      [QuantizedKVCache()], [ChunkedKVCache(chunkSize: 64)]] {
      #expect(throws: CoreFailure.self) {
        try NativePagedSpeculationQualification.qualifiedLayerCount(caches, role: "draft")
      }
    }
  }

  @Test func fingerprintBindsModelsTopologyAndPageSize() {
    func side(_ id: String, layers: Int = 28, heads: Int = 8) -> NativePagedSpeculationQualification.Side {
      .init(identity: id, layers: layers, kvHeads: heads, headDim: 128, bytesPerToken: UInt64(layers * heads * 128 * 4))
    }
    let base = NativePagedSpeculationQualification(target: side("t"), draft: side("d"), vocabularySize: 1000)
    #expect(base.fingerprint.count == 64 && base.reuseKeySuffix == "/paged:" + base.fingerprint)
    #expect(base == NativePagedSpeculationQualification(target: side("t"), draft: side("d"), vocabularySize: 1000))
    for other in [
      NativePagedSpeculationQualification(target: side("t2"), draft: side("d"), vocabularySize: 1000),
      NativePagedSpeculationQualification(target: side("t"), draft: side("d2"), vocabularySize: 1000),
      NativePagedSpeculationQualification(target: side("t", layers: 24), draft: side("d"), vocabularySize: 1000),
      NativePagedSpeculationQualification(target: side("t"), draft: side("d", heads: 4), vocabularySize: 1000),
      NativePagedSpeculationQualification(target: side("t"), draft: side("d"), vocabularySize: 1000, pageSize: 32),
    ] {
      #expect(other.fingerprint != base.fingerprint)
    }
    // Verifier logits for the deepest round plus two transient pages of target and draft K/V.
    let depth = UInt64(NativeDraftModel.tokenRange.upperBound)
    #expect(base.requestReservationBytes
      == (depth + 1) * 1000 * 4 + depth * 1000 * 4 + 2 * 16 * (side("t").bytesPerToken + side("d").bytesPerToken))
  }

  @Test func sharedPrefixReusesTheRetainedPageObjectsAndNothingPastTheDivergence() throws {
    let governor = governor(availableBytes: 8 << 30)
    let store = NativePromptReuse()
    let partition = PromptCachePartition(key: "a", salt: nil)
    let retained = try seed(store, partition, governor: governor)
    #expect(retained.offset == 40 && retained.pageCount == 3 && retained.fullPageCount == 2)
    let before = retained.pageIdentities

    // Shares 36 tokens; the fixed schedule proves 32 of them, exactly two full pages.
    let next = Array(1...36) + Array(900..<914)
    let admission = store.begin(partition: partition)
    let prefix = try #require(store.take(admission: admission, key: key, partition: partition, prompt: next,
      schedule: NativePromptSchedule([16, 16, 17, 1])))
    #expect(prefix.tokens == 32)
    let reused = try #require(prefix.cache.first as? LabPagedKVCache)
    #expect(reused === retained, "The taken prefix is the retained cache itself, not a copy.")
    #expect(reused.pageIdentities == Array(before.prefix(2)), "Full prefix pages are reused in place.")
    #expect(NativePagedSpeculation.fullPages(prefix.cache) == 2 && NativePagedSpeculation.pages(prefix.cache) == 2)
  }

  @Test func divergentForeignAndRekeyedPromptsCannotReusePages() throws {
    let governor = governor(availableBytes: 8 << 30)
    let store = NativePromptReuse()
    let partition = PromptCachePartition(key: "a", salt: nil)
    _ = try seed(store, partition, governor: governor)

    // Another partition never sees partition a's pages, and its lookup leaves them retained.
    let foreign = PromptCachePartition(key: "b", salt: nil)
    let foreignAdmission = store.begin(partition: foreign)
    #expect(store.take(admission: foreignAdmission, key: key, partition: foreign, prompt: Array(1...40),
      schedule: NativePromptSchedule([16, 16, 7, 1])) == nil)
    #expect(store.retained(partition)?.tokens.count == 40)

    // Divergence inside the first page: no proved chunk is shared, so no page is reused.
    let divergent = [1, 2, 3, 77] + Array(5...40)
    var admission = store.begin(partition: partition)
    #expect(store.take(admission: admission, key: key, partition: partition, prompt: divergent,
      schedule: NativePromptSchedule([16, 16, 7, 1])) == nil)

    // A model, precision or topology change changes the qualification key; the old pages never serve it.
    _ = try seed(store, partition, governor: governor)
    admission = store.begin(partition: partition)
    #expect(store.take(admission: admission, key: key + "-other-fingerprint", partition: partition,
      prompt: Array(1...40), schedule: NativePromptSchedule([16, 16, 7, 1])) == nil)
  }

  @Test func pressureRefusalTouchesOnlyTheRequestsOwnReservation() throws {
    let qualification = NativePagedSpeculationQualification(
      target: .init(identity: "t", layers: 4, kvHeads: 2, headDim: 64, bytesPerToken: 2048),
      draft: .init(identity: "d", layers: 2, kvHeads: 2, headDim: 64, bytesPerToken: 1024), vocabularySize: 4096)
    let bytes = qualification.requestReservationBytes
    let governor = governor(availableBytes: 64 << 20)
    let store = NativePromptReuse()
    let partition = PromptCachePartition(key: "a", salt: nil)
    _ = try seed(store, partition, governor: governor)
    let retainedLease = try #require(store.retained(partition)?.lease)
    // Fill the budget so only `bytes - 1` remain for the request.
    let budget = try #require(governor.memoryStatus())
    let filler = try governor.reserveModelMemory(
      NativeMemoryEstimate(scratchBytes: budget.availableBytes - (bytes - 1)), job: "filler")
    let reservedBefore = governor.reservedBytes

    do {
      _ = try NativePagedSpeculationReservation.reserve(qualification, governor: governor)
      Issue.record("The reservation must be refused.")
    } catch let failure as CoreFailure {
      #expect(failure.code == "resource_pressure")
      #expect(failure.message.contains("before any kept prompt cache was touched"))
    }
    #expect(governor.reservedBytes == reservedBefore)
    #expect(store.retained(partition)?.lease === retainedLease, "The retained entry and its lease survive.")
    withExtendedLifetime(filler) {}
  }

  @Test func reservationReleaseReturnsOnlyItsOwnBytes() throws {
    let qualification = NativePagedSpeculationQualification(
      target: .init(identity: "t", layers: 4, kvHeads: 2, headDim: 64, bytesPerToken: 2048),
      draft: .init(identity: "d", layers: 2, kvHeads: 2, headDim: 64, bytesPerToken: 1024), vocabularySize: 4096)
    let governor = governor(availableBytes: 1 << 30)
    let store = NativePromptReuse()
    let partition = PromptCachePartition(key: "a", salt: nil)
    _ = try seed(store, partition, governor: governor)
    let baseline = governor.reservedBytes
    let reservation = try NativePagedSpeculationReservation.reserve(qualification, governor: governor)
    #expect(governor.reservedBytes == baseline + qualification.requestReservationBytes)
    #expect(!reservation.released)
    reservation.release()
    reservation.release()
    #expect(reservation.released && governor.reservedBytes == baseline)
    #expect(store.retained(partition) != nil)

    let ledger = NativePagedRequestLedger(reservation: try NativePagedSpeculationReservation.reserve(qualification, governor: governor))
    let target: [KVCache] = [pagedCache(32), pagedCache(32)]
    let draft: [KVCache] = [pagedCache(32)]
    ledger.recordReuse(tokens: 32, target: target, draft: draft)
    _ = (target[0] as! LabPagedKVCache).update(keys: MLXArray.zeros([1, 1, 20, 2]), values: MLXArray.zeros([1, 1, 20, 2]))
    ledger.recordVerification(accepted: 5, rejected: 2)
    ledger.recordFinal(target: target, draft: draft)
    ledger.recordFinal(target: [], draft: [])
    let receipt = ledger.receipt(outcome: .cancelled)
    #expect(receipt.reusedPromptTokens == 32 && receipt.reusedTargetPages == 4 && receipt.reusedDraftPages == 2)
    #expect(receipt.ownedPages == 2, "Only the pages appended by the request are its own.")
    #expect(receipt.acceptedDraftTokens == 5 && receipt.rejectedDraftTokens == 2 && !receipt.reservationReleased)
  }

  @Test func refusedRetentionDropsOnlyTheNewEntryWhenEvictionIsOff() throws {
    let governor = governor(availableBytes: 64 << 20)
    let store = NativePromptReuse()
    let first = PromptCachePartition(key: "a", salt: nil)
    _ = try seed(store, first, governor: governor)
    let budget = try #require(governor.memoryStatus())
    let filler = try governor.reserveModelMemory(NativeMemoryEstimate(scratchBytes: budget.availableBytes - 1024),
      job: "filler")
    let second = PromptCachePartition(key: "b", salt: nil)
    let admission = store.begin(partition: second)
    _ = store.take(admission: admission, key: key, partition: second, prompt: Array(1...40),
      schedule: NativePromptSchedule([16, 16, 7, 1]))
    #expect(store.stage(admission: admission, key: key, partition: second, prompt: Array(1...40),
      cache: [pagedCache(40)], boundary: try boundary([16, 16, 7, 1])))
    #expect(!store.commit(evictsOthers: false, reserve: reserve(governor)))
    #expect(store.retained(first) != nil && store.retained(second) == nil)
    withExtendedLifetime(filler) {}
  }
}
