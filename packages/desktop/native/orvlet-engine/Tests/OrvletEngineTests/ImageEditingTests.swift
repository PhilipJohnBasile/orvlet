// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Pixel-space guarantees for masked edits. Model-backed pipeline acceptance remains a separate gate.
@Suite struct ImageEditingTests {
  @Test func compositorPreservesBlackPixelsAndEditsWhitePixels() throws {
    let source: [UInt8] = [12, 34, 56, 78, 90, 123]
    let generated: [UInt8] = [200, 201, 202, 210, 211, 212]
    let result = try ImageMaskCompositor.composite(generated: generated, source: source, mask: [0, 1])
    #expect(result == [12, 34, 56, 210, 211, 212])
  }

  @Test func compositorBlendsGrayPixelsAndClampsMaskValues() throws {
    let source: [UInt8] = [0, 100, 200, 0, 100, 200]
    let generated: [UInt8] = [100, 200, 0, 100, 200, 0]
    let result = try ImageMaskCompositor.composite(generated: generated, source: source, mask: [0.5, 2])
    #expect(result == [50, 150, 100, 100, 200, 0])
  }

  @Test func compositorRejectsMismatchedBuffers() {
    #expect(throws: (any Error).self) {
      try ImageMaskCompositor.composite(generated: [1, 2, 3], source: [4, 5, 6], mask: [])
    }
  }

  /// Row 2691: several reference images are a request the engine encodes and blends; a family whose VAE
  /// cannot encode refuses them as `unavailable_capability`.
  @Test func referenceImagesParseAndNeedAnEncodingFamily() throws {
    let first = try ImageMaskInpaintingRow1283ReviewerTests.png(base: [200, 100, 50])
    let second = try ImageMaskInpaintingRow1283ReviewerTests.png(base: [10, 20, 30])
    let request = try ImageGenerationRequest(body: JSONSerialization.data(withJSONObject: [
      "prompt": "a fox",
      "references": [["image": first.base64EncodedString(), "weight": 0.5], ["image": second.base64EncodedString()]],
    ]))
    #expect(request.referenceImages.count == 2 && request.referenceImages[0].weight == 0.5 && request.referenceImages[1].weight == 1)
    let flux = FakePipeline(guidance: false)
    do {
      _ = try request.job(for: flux, seed: 1)
      Issue.record("a text-only family must refuse reference images")
    } catch {
      let failure = try #require(error as? CoreFailure)
      #expect(failure.code == "unavailable_capability" && failure.message.contains("does not accept reference images"))
    }
    let sd = FakePipeline(guidance: true, editing: true)
    let job = try request.job(for: sd, seed: 2)
    #expect(job.references.count == 2 && job.strength == 0.75 && job.sourceImage == nil)

    // Malformed shapes are invalid_input, never dropped.
    let encoded = first.base64EncodedString()
    let badShapes: [[[String: Any]]] = [
      [["image": encoded], ["image": encoded]],
      [["image": encoded, "extra": 1]],
      [["weight": 1]],
      [["image": encoded, "weight": 3]],
    ]
    for bad in badShapes {
      #expect(throws: LocalAPIInputError.self) {
        _ = try ImageGenerationRequest(body: JSONSerialization.data(withJSONObject: ["prompt": "x", "references": bad]))
      }
    }
    // References cannot be combined with a source image.
    #expect(throws: LocalAPIInputError.self) {
      _ = try ImageGenerationRequest(body: JSONSerialization.data(withJSONObject: [
        "prompt": "x", "image": first.base64EncodedString(),
        "references": [["image": second.base64EncodedString()]],
      ]))
    }
  }
}
