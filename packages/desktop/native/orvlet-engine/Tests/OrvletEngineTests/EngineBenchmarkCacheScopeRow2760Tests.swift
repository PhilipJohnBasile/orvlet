import Foundation
import Testing
@testable import OrvletEngine

@Suite struct EngineBenchmarkCacheScopeRow2760Tests {
  enum Fault: Error, Equatable { case work, cleanup }
  @Test func freshPartitionsPreserveForeignCacheAndAwaitTheirOwnCleanup() async throws {
    let foreign = PromptCachePartition(key: "owner-conversation", salt: nil)
    var cache: [PromptCachePartition: Int] = [.default: 100, foreign: 200]
    var used = Set<PromptCachePartition>()
    for _ in 0..<2 {
      var admitted: PromptCachePartition?
      var cleaned = false
      let result = try await EngineBenchmarkCacheScope.run(clear: { partition in
        #expect(partition == admitted && partition != .default && partition != foreign)
        await Task.yield()
        cache.removeValue(forKey: partition); cleaned = true
      }, work: { key in
        #expect(PromptCachePartition.validValue(key))
        let partition = PromptCachePartition.forCaller(key: key, salt: nil)
        #expect(cache[partition] == nil && !used.contains(partition))
        used.insert(partition); admitted = partition; cache[partition] = 64
        #expect(cache[partition] == 64)
        return 42
      })
      #expect(result == 42 && cleaned)
      #expect(cache == [.default: 100, foreign: 200])
    }
    #expect(used.count == 2)
  }
  @Test func workFailureCleansOnlyItsPartitionAndPreservesTheOriginalError() async {
    var cleared = false
    do {
      let _: Int = try await EngineBenchmarkCacheScope.run(clear: { partition in
        #expect(partition != .default); await Task.yield(); cleared = true; throw Fault.cleanup
      }, work: { _ in throw Fault.work })
      Issue.record("The original failure was lost")
    } catch { #expect((error as? Fault) == .work && cleared) }
  }
  @Test func cleanupFailureCannotBeReportedAsSuccessfulMeasurement() async {
    do {
      let _: Int = try await EngineBenchmarkCacheScope.run(clear: { _ in throw Fault.cleanup }, work: { _ in 42 })
      Issue.record("Cleanup failure was silently accepted")
    } catch { #expect((error as? Fault) == .cleanup) }
  }
}
