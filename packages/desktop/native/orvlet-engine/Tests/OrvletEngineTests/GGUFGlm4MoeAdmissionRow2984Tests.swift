// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

/// Row 2984: Upstage Solar Open (GGUF architecture `glm4moe`, grouped-query full attention) is admitted as chat with the
/// standard full-attention F16 cache estimate (specs/model-family-upstage-solar-row2984.md).
@Suite struct GGUFGlm4MoeAdmissionRow2984Tests {
  @Test func glm4moeIsAChatArchitectureAndNotAnEncoder() {
    #expect(GGUFModelMetadata.chatArchitectures.contains("glm4moe"))
    #expect(!GGUFModelMetadata.encoderArchitectures.contains("glm4moe"))
    #expect(!GGUFModelMetadata.hybridArchitectures.contains("glm4moe"))
  }
}
