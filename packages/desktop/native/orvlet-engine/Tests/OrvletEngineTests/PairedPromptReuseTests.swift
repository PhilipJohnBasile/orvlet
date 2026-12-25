// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

@Suite(.serialized) struct PairedPromptReuseTests {
  @Test func coldMissCommitsAndMismatchesAreMissesWithoutClearingEpochs() {
    MetalLibraryAnchor.register
    let main = NativePromptReuse(), draft = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let prompt = Array(1...10), key = "paired", partition = PromptCachePartition.default
    func take() -> NativePromptReuse.PairedPrefix? {
      NativePromptReuse.takePaired(main: main, draft: draft, key: key, partition: partition, prompt: prompt)
    }
    func commit(_ store: NativePromptReuse, count: Int = 10) {
      let admission = store.begin(partition: partition)
      _ = store.stage(admission: admission, key: key, partition: partition,
        prompt: Array(1...count), cache: CacheAndReasoningTests.cache(count), boundary: CacheAndReasoningTests.boundary())
      store.commit(reserve: CacheAndReasoningTests.reserve(governor))
    }
    #expect(take() == nil)
    commit(main); commit(draft)
    #expect(take()?.tokens == 10)
    commit(main); commit(draft, count: 5)
    #expect(take() == nil)
    for store in [main, draft] {
      #expect(store.lastReusedTokens == 0)
      let stats = store.stats(enabled: true) { UInt64($0) }
      #expect(stats.requests == 3 && stats.hits == 1 && stats.misses == 2 && stats.reusedTokens == 10)
    }
    commit(main); commit(draft)
    #expect(take()?.tokens == 10)
    // A clear that lands while both admissions run fences their commits (a later admission is new).
    let running = [(main, main.begin(partition: partition)), (draft, draft.begin(partition: partition))]
    main.clear(partition); draft.clear()
    for (store, admission) in running {
      _ = store.stage(admission: admission, key: key, partition: partition,
        prompt: prompt, cache: CacheAndReasoningTests.cache(10), boundary: CacheAndReasoningTests.boundary())
      store.commit(reserve: CacheAndReasoningTests.reserve(governor))
    }
    #expect(main.retainedTokens == 0 && draft.retainedTokens == 0)
    #expect(governor.reservedBytes == 0)
    #expect(take() == nil)
    commit(main); commit(draft)
    #expect(take()?.tokens == 10, "A later admission after a real clear can commit normally")
  }

  @Test func coldSnapshotsInstallOrDiscardAsOneSpeculativePair() throws {
    MetalLibraryAnchor.register
    let main = NativePromptReuse(), draft = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let partition = PromptCachePartition(key: "pair-cold", salt: nil)
    let key = "model/upstream/policy-v3/draft", tokens = Array(1...4)
    let mainBoundary = CacheAndReasoningTests.boundary(tokens: tokens.count)
    let draftBoundary = CacheAndReasoningTests.boundary(tokens: tokens.count)
    let admission = NativePromptReuse.beginPaired(main: main, draft: draft, partition: partition)
    _ = draft.clear(partition)
    // The leases are handed over without the test keeping a reference, so a rollback must free them.
    let reserve = CacheAndReasoningTests.reserve(governor)
    #expect(!NativePromptReuse.installPairedAdmitted(main: main, draft: draft, key: key, partition: partition,
      tokens: tokens, mainCache: CacheAndReasoningTests.cache(tokens.count),
      draftCache: CacheAndReasoningTests.cache(tokens.count), mainBoundary: mainBoundary,
      draftBoundary: draftBoundary, mainLease: try reserve(tokens.count, mainBoundary.bytes),
      draftLease: try reserve(tokens.count, draftBoundary.bytes), admission: admission))
    #expect(main.retainedTokens == 0 && draft.retainedTokens == 0,
      "a draft rejection rolls back the otherwise valid main snapshot")
    #expect(governor.reservedBytes == 0)
  }
}
