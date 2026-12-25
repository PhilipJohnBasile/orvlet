// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation

/// One temporary partition through the existing cache owner; never global cache clearing.
enum EngineBenchmarkCacheScope {
  static func run<T>(clear: (PromptCachePartition) async throws -> Void,
    work: (String) async throws -> T) async throws -> T {
    let key = "orvlet-benchmark-" + UUID().uuidString
    let partition = PromptCachePartition.forCaller(key: key, salt: nil)
    let value: T
    do { value = try await work(key) }
    catch {
      try? await clear(partition)
      throw error
    }
    try await clear(partition)
    return value
  }
}
