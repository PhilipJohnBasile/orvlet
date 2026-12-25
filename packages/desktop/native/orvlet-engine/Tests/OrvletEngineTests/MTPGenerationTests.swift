// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct MTPGenerationTests {
  @Test func candidateDepthMapsToThePinnedVerificationBlockAndHonorsHeadLimit() throws {
    #expect(try NativeMTPModel.blockSize(depth: 1, maximumBlockSize: nil) == 2)
    #expect(try NativeMTPModel.blockSize(depth: 2, maximumBlockSize: nil) == 3)
    #expect(try NativeMTPModel.blockSize(depth: 3, maximumBlockSize: nil) == 4)
    #expect(try NativeMTPModel.blockSize(depth: 1, maximumBlockSize: 2) == 2)
    #expect(throws: CoreFailure.self) { try NativeMTPModel.blockSize(depth: 2, maximumBlockSize: 2) }
    #expect(throws: CoreFailure.self) { try NativeMTPModel.blockSize(depth: 3, maximumBlockSize: 2) }
    #expect(throws: CoreFailure.self) { try NativeMTPModel.blockSize(depth: 0, maximumBlockSize: nil) }
    #expect(throws: CoreFailure.self) { try NativeMTPModel.blockSize(depth: 4, maximumBlockSize: nil) }
    #expect(NativeMTPModel.supportedDepths(maximumBlockSize: 2) == [1])
    #expect(NativeMTPModel.supportedDepths(maximumBlockSize: 3) == [1, 2])
    #expect(NativeMTPModel.supportedDepths(maximumBlockSize: 4) == [1, 2, 3])
  }

  @Test func measurementReportsTheCompletedGenerationTokenCountAndRate() async throws {
    let measured = try await NativeMTPGeneration.measure { onSnapshot in
      await onSnapshot("a")
      try await Task.sleep(for: .milliseconds(5))
      await onSnapshot("ab")
      return LocalChatCompletion(text: "done", promptTokens: 4, outputTokens: 3)
    }

    #expect(measured.completion.text == "done")
    #expect(measured.measurement.outputTokens == 3)
    #expect(measured.measurement.durationMilliseconds > 0)
    #expect(measured.measurement.tokensPerSecond > 0)
  }

  @Test func MTPAcceptsGreedyToolTurnsAndPlainTextWithoutTheToolParser() throws {
    let tool = LocalToolDefinition(name: "probe", description: "Probe.", parameters: Data(#"{"type":"object"}"#.utf8))
    let toolTurn = LocalInferenceRequest(messages: [.init(role: .user, content: "Use the probe.")],
      tools: [tool], toolChoice: .required, parallelTools: false, temperature: 0)
    #expect(NativeMTPGeneration.accepts(toolTurn, requiresGreedySampling: true))

    var stochastic = toolTurn
    stochastic.temperature = 0.2
    #expect(!NativeMTPGeneration.accepts(stochastic, requiresGreedySampling: true))
    let plain = LocalInferenceRequest(messages: [.init(role: .user, content: "Answer normally.")],
      tools: [], toolChoice: .none, parallelTools: false, temperature: 0)
    #expect(NativeMTPGeneration.accepts(plain, requiresGreedySampling: true))
  }

  @Test func telemetryUsesOnlyValidAcceptedAndProposedCounts() {
    let telemetry = NativeMTPTelemetry()
    #expect(telemetry.acceptance == nil)
    telemetry.record(proposed: 5, accepted: 3, passthroughReason: nil)
    #expect(telemetry.acceptance == 0.6)
    telemetry.record(proposed: 2, accepted: 3, passthroughReason: "test passthrough")
    #expect(telemetry.acceptance == 0.6)
    #expect(telemetry.passthroughReason == "test passthrough")
  }
}
