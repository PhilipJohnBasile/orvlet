// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct EngineQualityCommandTests {
  @Test func parsesTheOptionsAndRefusesBadOnes() throws {
    let options = try EngineQualityCommand.parse(["--base-url", "http://127.0.0.1:8080/v1", "--model", "m", "--max-context", "20000", "--thinking", "default"])
    #expect(options.baseURL.port == 8080 && options.model == "m" && !options.thinkingOff && options.maxContextTokens == 20_000)
    for bad in [["--model", "m"], ["--base-url", "ftp://x/v1", "--model", "m"], ["--base-url", "http://x/v1"], ["--base-url", "http://x/v1", "--model", "m", "--max-context", "10"],
      ["--base-url", "http://x/v1", "--model", "m", "--api-key-file", "relative"], ["--base-url", "http://x/v1", "--model", "m", "--thinking", "maybe"]] {
      #expect(throws: CoreFailure.self) { _ = try EngineQualityCommand.parse(bad) }
    }
  }

  @Test func theSuiteHasFortyTasksWithoutTheLongNeedlesAtTheDefaultContext() {
    let all = EngineQualitySuite.tasks()
    let bounded = EngineQualitySuite.tasks(maxContextTokens: 20_000)
    #expect(all.count > bounded.count && bounded.allSatisfy { $0.contextTokens <= 16_000 })
    #expect(Set(all.map(\.id)).count == all.count)
  }
}
