import Testing
@testable import OrvletEngine
import CLabGGUF
import Foundation

struct GGUFParityUpgradesTests {
  private static func waitSemaphore(_ semaphore: DispatchSemaphore, timeoutSeconds: Int) -> DispatchTimeoutResult {
    semaphore.wait(timeout: .now() + .seconds(timeoutSeconds))
  }

  @Test
  func kvCacheOptionsMapQuantizationBitsCleanly() {
    let defaultOptions = NativeGGUFPerformance().nativeOptions
    #expect(defaultOptions.kv_type_k == 0)
    #expect(defaultOptions.kv_type_v == 0)

    let q8Options = NativeGGUFPerformance(kvBits: 8).nativeOptions
    #expect(q8Options.kv_type_k == 8)
    #expect(q8Options.kv_type_v == 8)

    let q4Options = NativeGGUFPerformance(kvBits: 4).nativeOptions
    #expect(q4Options.kv_type_k == 4)
    #expect(q4Options.kv_type_v == 4)

    let fallbackOptions = NativeGGUFPerformance(kvBits: 16).nativeOptions
    #expect(fallbackOptions.kv_type_k == 0)
    #expect(fallbackOptions.kv_type_v == 0)
  }

  @Test
  func loadProfilePropagatesKVBitsToGGUFPerformance() {
    var profile = NativeLoadProfile()
    #expect(profile.ggufPerformance.kvBits == nil)
    profile.kvPrecision = .int8
    #expect(profile.ggufPerformance.kvBits == 8)
    #expect(profile.ggufPerformance.nativeOptions.kv_type_k == 8)
    #expect(profile.ggufPerformance.nativeOptions.kv_type_v == 8)
    profile.kvPrecision = .int4
    #expect(profile.ggufPerformance.kvBits == 4)
    #expect(profile.ggufPerformance.nativeOptions.kv_type_k == 4)
    #expect(profile.ggufPerformance.nativeOptions.kv_type_v == 4)
  }

  @Test
  func ggufThreadsRunsConcurrentlyAndReusesWorkers() async throws {
    let entered = DispatchSemaphore(value: 0)
    let release = DispatchSemaphore(value: 0)
    async let first: Int = GGUFThreads.run {
      entered.signal()
      _ = release.wait(timeout: .now() + .seconds(5))
      return 1
    }
    async let second: Int = GGUFThreads.run {
      entered.signal()
      _ = release.wait(timeout: .now() + .seconds(5))
      return 2
    }
    let bothEntered = await Task.detached {
      let a = Self.waitSemaphore(entered, timeoutSeconds: 5)
      let b = Self.waitSemaphore(entered, timeoutSeconds: 5)
      let activeNow = GGUFThreads.active
      release.signal()
      release.signal()
      return (a == .success && b == .success, activeNow)
    }.value
    #expect(bothEntered.0)
    #expect(bothEntered.1 >= 2)
    let (a, b) = try await (first, second)
    #expect(a == 1)
    #expect(b == 2)
    let reused: Int = try await GGUFThreads.run { 42 }
    #expect(reused == 42)
  }
}
