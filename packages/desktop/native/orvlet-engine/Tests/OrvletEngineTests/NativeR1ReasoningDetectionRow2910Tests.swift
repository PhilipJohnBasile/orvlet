// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2910: a DeepSeek-R1 distill has no generation_config.json, yet its template always opens the reasoning
/// span, so the load probe and default requests must run with thinking on (specs/orvlet-engine.md, DeepSeek family).
@Suite struct NativeR1ReasoningDetectionRow2910Tests {
  @Test func r1DistillRequiresReasoningAndAnOrdinaryQwenDoesNot() {
    let directory = FileManager.default.temporaryDirectory
    #expect(NativeModelLoadConfiguration.requiresReasoning(
      label: "mlx-community/DeepSeek-R1-Distill-Qwen-1.5B-4bit", family: "qwen2", directory: directory))
    #expect(!NativeModelLoadConfiguration.requiresReasoning(
      label: "mlx-community/Qwen2.5-0.5B-Instruct-4bit", family: "qwen2", directory: directory))
  }
}
