// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing

@testable import OrvletEngine

@Suite struct CoreMLArtifactCheckTests {
  @Test func parsesAnArtifactFolderAndItsPlacementFloor() throws {
    let options = try EngineCoreMLArtifactCheckCommand.parse([
      "--model", "/tmp/artifact", "--parity", "/tmp/artifact/parity.json",
      "--min-neural-engine", "3",
    ])
    #expect(options.model.path == "/tmp/artifact")
    #expect(options.parity?.path == "/tmp/artifact/parity.json")
    #expect(options.minimumNeuralEngineOperations == 3)
    #expect(try EngineCoreMLArtifactCheckCommand.parse(["--model", "/tmp/a.mlmodelc"])
      .minimumNeuralEngineOperations == 1)
  }

  @Test func refusesRelativeAndUnknownOptions() {
    #expect(throws: CoreFailure.self) {
      try EngineCoreMLArtifactCheckCommand.parse(["--model", "relative.mlmodelc"])
    }
    #expect(throws: CoreFailure.self) {
      try EngineCoreMLArtifactCheckCommand.parse([
        "--model", "/tmp/a.mlmodelc", "--warmups", "2",
      ])
    }
    #expect(throws: CoreFailure.self) {
      try EngineCoreMLArtifactCheckCommand.parse([
        "--model", "/tmp/a.mlmodelc", "--min-neural-engine", "-1",
      ])
    }
  }

  @Test func reducesARankThreeOutputOverTheTokenAxis() throws {
    let values = (0..<24).map(Double.init)
    let reduced = try EngineCoreMLArtifactCheckCommand.reduced(
      shape: [2, 3, 4], values: values, reduce: "mean-axis-1")
    #expect(reduced.count == 8)
    #expect(reduced[0] == (0.0 + 4.0 + 8.0) / 3.0)
    #expect(reduced[7] == (15.0 + 19.0 + 23.0) / 3.0)
    #expect(try EngineCoreMLArtifactCheckCommand.reduced(
      shape: [2, 2], values: [1, 2, 3, 4], reduce: nil) == [1, 2, 3, 4])
  }

  @Test func cosineRejectsNonFiniteAndAcceptsMatchingVectors() throws {
    #expect(abs(try EngineCoreMLArtifactCheckCommand.cosineSimilarity([1, 2], [1, 2], name: "x") - 1) < 1e-12)
    #expect(abs(try EngineCoreMLArtifactCheckCommand.cosineSimilarity([1, 0], [-1, 0], name: "x") + 1) < 1e-12)
    #expect(throws: CoreFailure.self) {
      try EngineCoreMLArtifactCheckCommand.cosineSimilarity([1, .infinity], [1, 2], name: "x")
    }
  }
}
