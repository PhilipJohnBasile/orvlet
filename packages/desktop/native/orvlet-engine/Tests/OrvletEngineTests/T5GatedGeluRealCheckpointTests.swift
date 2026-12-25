// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 1212: the hand-tuned gated-GELU MSL kernel on a real gated-GELU T5 checkpoint, through the
/// production native T5 task path. Requires `ORVLET_ENGINE_TEST_FLAN_T5` (a complete local
/// google/flan-t5-small folder); skipped otherwise.
@Suite(.serialized) struct T5GatedGeluRealCheckpointTests {
  init() { MetalLibraryAnchor.register }

  private static var folder: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLAN_T5"] }
  private static let prompts = [
    "Translate English to German: The house is wonderful.",
    "Answer the question: What is the capital of France?",
    "Is this review positive or negative? The food was cold and the staff ignored us for an hour.",
  ]

  private func run(_ text: String, upstreamOnly: Bool) async throws -> (NativeT5TaskResult, Int) {
    let request = NativeT5TaskRequest(model: NativeT5Tasks.prefix + Self.folder!, text: text)
    let probe = T5GatedGeluMetalKernel.Probe()
    let result = try await T5GatedGeluMetalKernel.$probe.withValue(probe) {
      try await T5GatedGeluMetalKernel.$upstreamOnly.withValue(upstreamOnly) {
        try await NativeT5Tasks.execute(request, governor: EngineGovernor(observeSystem: false))
      }
    }
    return (result, probe.dispatches)
  }

  @Test func productionTaskPathDispatchesTheKernelAndKeepsUpstreamTokens() async throws {
    guard Self.folder != nil else {
      print("[T5 Metal kernel real checkpoint] skipped: ORVLET_ENGINE_TEST_FLAN_T5 is not set")
      return
    }
    #expect(Device.defaultDevice().deviceType == .gpu)
    for prompt in Self.prompts {
      let (fused, fusedDispatches) = try await run(prompt, upstreamOnly: false)
      let (upstream, upstreamDispatches) = try await run(prompt, upstreamOnly: true)
      print("[T5 Metal kernel real checkpoint] \(prompt.debugDescription) -> \(fused.text.debugDescription) "
        + "ids=\(fused.tokenIDs) inputTokens=\(fused.inputTokens) fusedDispatches=\(fusedDispatches) "
        + "upstreamIds=\(upstream.tokenIDs) upstreamDispatches=\(upstreamDispatches)")
      #expect(fusedDispatches > 0)
      #expect(upstreamDispatches == 0)
      #expect(fused.tokenIDs == upstream.tokenIDs)
      #expect(fused.text == upstream.text)
    }
  }

  @Test func realEncoderHiddenStatesMatchTheUpstreamExpression() throws {
    guard let folder = Self.folder else { return }
    let checkpoint = try NativeT5Checkpoint.inspect(directory: URL(fileURLWithPath: folder, isDirectory: true),
      checkCancellation: {})
    try Device.withDefaultDevice(.gpu) {
      let model = try NativeT5Model(admitted: checkpoint, checkCancellation: {})
      for prompt in Self.prompts {
        let input = try model.tokenizer.encode(prompt)
        let probe = T5GatedGeluMetalKernel.Probe()
        let fused = try T5GatedGeluMetalKernel.$probe.withValue(probe) {
          try model.core.encoderHidden(input, checkCancellation: {})
        }
        eval(fused)
        let dispatches = probe.dispatches
        let upstream = try T5GatedGeluMetalKernel.$upstreamOnly.withValue(true) {
          try model.core.encoderHidden(input, checkCancellation: {})
        }
        eval(upstream)
        let maximum = abs(fused - upstream).max().item(Float.self)
        let scale = abs(upstream).max().item(Float.self)
        print("[T5 Metal kernel real checkpoint] encoder tokens=\(input.count) shape=\(fused.shape) "
          + "dispatches=\(dispatches) maxAbsDiff=\(maximum) maxAbs=\(scale)")
        #expect(dispatches == checkpoint.geometry.encoderLayers)
        #expect(fused.shape == upstream.shape)
        // Measured at max |h| 0.40-0.53: 2.3e-7 to 4.0e-7 with MLX_ENABLE_TF32=0, and 1.0e-4 to 2.0e-4 with
        // MLX's default TF32 matmuls, which amplify the kernel's float32 rounding differences.
        #expect(fused.allClose(upstream, rtol: 0.001, atol: 0.0005).item(Bool.self))
      }
    }
  }
}
