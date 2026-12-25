// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct EngineMLXMemoryPoolTests {
  @Test func modalityLeasesKeepOneSharedCacheUntilTheFinalRelease() {
    let clears = ClearCounter()
    let pool = EngineMLXMemoryPool(synchronizeAndClearCache: { clears.increment() })
    let text = pool.acquire()
    let vision = pool.acquire()
    let embedding = pool.acquire()

    #expect(pool.residentCount == 3)
    text.release()
    #expect(pool.residentCount == 2)
    #expect(clears.value == 0)

    pool.clearIfUnused()
    vision.release()
    #expect(pool.residentCount == 1)
    #expect(clears.value == 0)

    embedding.release()
    #expect(pool.residentCount == 0)
    #expect(clears.value == 1)
  }

  @Test func releasingTheSameLeaseTwiceDoesNotUnderflowOrClearEarly() {
    let clears = ClearCounter()
    let pool = EngineMLXMemoryPool(synchronizeAndClearCache: { clears.increment() })
    let chat = pool.acquire()
    let embeddings = pool.acquire()

    chat.release()
    chat.release()
    #expect(pool.residentCount == 1)
    #expect(clears.value == 0)

    embeddings.release()
    embeddings.release()
    #expect(pool.residentCount == 0)
    #expect(clears.value == 1)
  }

  @Test func concurrentLeaseReleaseClearsOnceAfterTheLastModel() {
    let clears = ClearCounter()
    let pool = EngineMLXMemoryPool(synchronizeAndClearCache: { clears.increment() })
    let leases = (0..<32).map { _ in pool.acquire() }

    DispatchQueue.concurrentPerform(iterations: leases.count) { index in
      leases[index].release()
    }

    #expect(pool.residentCount == 0)
    #expect(clears.value == 1)
  }

  @Test func clearIfUnusedDefersWhileAnyModelIsResident() {
    let clears = ClearCounter()
    let pool = EngineMLXMemoryPool(synchronizeAndClearCache: { clears.increment() })
    let resident = pool.acquire()

    #expect(pool.clearIfUnused() == false)
    #expect(clears.value == 0)

    resident.release()
    #expect(clears.value == 1)
    #expect(pool.clearIfUnused() == true)
    #expect(clears.value == 2)
  }

  @Test func productionImageOwnerRetainsPoolUntilFinalBorrowEnds() throws {
    let clears = ClearCounter()
    let pool = EngineMLXMemoryPool(synchronizeAndClearCache: { clears.increment() })
    let governor = EngineGovernor(observeSystem: false)
    var owner: LoadedImagePipeline? = LoadedImagePipeline(id: "owned-image", pipeline: FakePipeline(guidance: false),
      lease: try governor.reserveModelMemory(.init(weightsBytes: 1), job: "owned-image-test"),
      identity: [], files: [], loadSeconds: 0, mlxPoolLease: pool.acquire())
    var inFlight: LoadedImagePipeline? = owner
    #expect(pool.residentCount == 1)
    owner = nil
    #expect(pool.clearIfUnused() == false, "Host drop cannot retire a pipeline retained by generation")
    #expect(clears.value == 0)
    withExtendedLifetime(inFlight) {}
    inFlight = nil
    #expect(pool.residentCount == 0)
    #expect(clears.value == 1, "Actual LoadedImagePipeline deinit ends its lease")
  }

  @Test func failedLoadLeaseCannotClearAnotherResident() throws {
    let clears = ClearCounter()
    let pool = EngineMLXMemoryPool(synchronizeAndClearCache: { clears.increment() })
    let sibling = pool.acquire()
    enum LoadFailure: Error { case owned }
    func fail() throws {
      let loading = pool.acquire()
      defer { withExtendedLifetime(loading) {} }
      #expect(pool.residentCount == 2)
      throw LoadFailure.owned
    }
    do { try fail(); Issue.record("Expected owned load failure") } catch LoadFailure.owned {}
    #expect(pool.residentCount == 1)
    #expect(clears.value == 0)
    #expect(pool.clearIfUnused() == false)
    sibling.release()
    #expect(clears.value == 1)
  }

  @Test func cacheLimitUsesOneValidatedGlobalSettingPath() throws {
    let limits = CacheLimitRecorder()
    let pool = EngineMLXMemoryPool(setGlobalCacheLimit: { limits.store($0) }, synchronizeAndClearCache: {})

    try pool.configureCacheLimit(bytes: 96 << 20)
    #expect(limits.value == 96 << 20)

    do {
      try pool.configureCacheLimit(bytes: -1)
      Issue.record("A negative global cache limit was accepted.")
    } catch let failure as CoreFailure {
      #expect(failure.code == "invalid_input")
    } catch {
      Issue.record("Unexpected global cache-limit error: \(error)")
    }
    #expect(limits.value == 96 << 20)
  }
}

private final class ClearCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0

  var value: Int {
    lock.lock()
    defer { lock.unlock() }
    return count
  }

  func increment() {
    lock.lock()
    count += 1
    lock.unlock()
  }
}

private final class CacheLimitRecorder: @unchecked Sendable {
  private let lock = NSLock()
  private var storedValue: Int?

  var value: Int? {
    lock.lock()
    defer { lock.unlock() }
    return storedValue
  }

  func store(_ value: Int) {
    lock.lock()
    storedValue = value
    lock.unlock()
  }
}
