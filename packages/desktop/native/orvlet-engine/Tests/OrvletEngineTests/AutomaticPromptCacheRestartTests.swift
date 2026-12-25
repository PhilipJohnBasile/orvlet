// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct AutomaticPromptCacheRestartTests {
  @Test func aNewStoreInstanceRestoresOnlyTheSameOpaqueSessionModelAndRole() throws {
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-prompt-cache-restart-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: state) }
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)

    let partition = PromptCachePartition(key: "orvlet-session-5b9b9", salt: nil)
    let main = AutomaticPromptCacheIdentity(partition: partition, cacheKey: "model-sha256/cache-v3/boundary-v3")
    let draft = AutomaticPromptCacheIdentity(partition: partition, cacheKey: "model-sha256/cache-v3/boundary-v3", role: .draft)
    let otherSession = AutomaticPromptCacheIdentity(
      partition: PromptCachePartition(key: "orvlet-session-6c0c0", salt: nil),
      cacheKey: "model-sha256/cache-v3/boundary-v3")
    let otherModel = AutomaticPromptCacheIdentity(partition: partition, cacheKey: "another-model/cache-v3/boundary-v3")

    let firstProcess = AutomaticPromptCacheStore(stateDirectory: state)
    let expected = Data("engine-owned cache snapshot".utf8)
    try firstProcess.save(main, estimatedBytes: UInt64(expected.count)) { url in
      try expected.write(to: url)
    }

    let afterRestart = AutomaticPromptCacheStore(stateDirectory: state)
    let restoredURL = try #require(try afterRestart.existing(main))
    #expect(try Data(contentsOf: restoredURL) == expected)
    #expect(try afterRestart.existing(draft) == nil)
    #expect(try afterRestart.existing(otherSession) == nil)
    #expect(try afterRestart.existing(otherModel) == nil)
    #expect(!restoredURL.lastPathComponent.contains("orvlet-session"))

    try afterRestart.remove(partition: partition)
    let nextRestart = AutomaticPromptCacheStore(stateDirectory: state)
    #expect(try nextRestart.existing(main) == nil)
  }
}
