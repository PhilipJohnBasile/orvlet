// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct CLIPClassificationTests {
  private func body(_ updates: [String: Any] = [:]) throws -> Data {
    var value: [String: Any] = ["model": "local/clip", "image": ["id": "image", "type": "image",
      "content": visionDataURL(visionTestImage(width: 32, height: 32, text: nil))], "labels": [" A cat ", "A cat"]]
    value.merge(updates) { _, new in new }
    return try JSONSerialization.data(withJSONObject: value)
  }

  @Test func classificationRouteIsInferenceScopedAndCorrelated() {
    #expect(EngineUtilityAPI.route(for: "/v1/multimodal/classify/") == "/v1/multimodal/classify")
    #expect(EngineUtilityAPI.cancellableTextTaskRoutes.contains("/v1/multimodal/classify"))
    #expect(EngineKeyTable.routes.first { $0.path == "/v1/multimodal/classify" }?.scope == .inference)
  }

  @Test func completePromptsArePreservedAndDuplicateCandidatesAreAllowed() throws {
    let parsed = try LocalCLIPClassificationRequest(body: body())
    #expect(parsed.labels == [" A cat ", "A cat"])
    #expect(parsed.image.mediaType == "image/png")
    #expect(try LocalCLIPClassificationRequest(body: body(["labels": ["same", "same"]])).labels == ["same", "same"])
  }

  @Test func refusesWrongMediaRemoteInputsUnknownFieldsAndCandidateBounds() throws {
    let invalidRequests: [[String: Any]] = [["labels": ["a"]], ["labels": Array(repeating: "a", count: 65)],
      ["labels": ["a", " "]], ["labels": ["a", String(repeating: "é", count: 2049)]],
      ["model": " "], ["ignored": true], ["image": ["id": "image", "type": "text", "content": "a"]],
      ["image": ["id": "image", "type": "image", "content": "file:///tmp/a.png"]]]
    for change in invalidRequests {
      #expect(throws: (any Error).self) { try LocalCLIPClassificationRequest(body: body(change)) }
    }
  }

  @Test func validatesCompleteCandidateSoftmaxAndFirstMaximum() throws {
    let request = try LocalCLIPClassificationRequest(body: body())
    let descriptor = LocalMultimodalEmbeddingDescriptor(id: request.model, dimensions: 512, identity: "sha256:" + String(repeating: "a", count: 64))
    let ids = [[49406, 320, 49407], [49406, 320, 49407]]
    let result = NativeCLIPClassification(logits: [2, 2], probabilities: [0.5, 0.5], labelInputIDs: ids, logitScale: 4)
    try LocalCLIPClassificationAPI.validate(result, descriptor: descriptor, request: request)
    #expect(LocalCLIPClassificationAPI.bestIndex(result) == 0)
    for invalid in [
      NativeCLIPClassification(logits: [2, 2], probabilities: [0.6, 0.6], labelInputIDs: ids, logitScale: 4),
      NativeCLIPClassification(logits: [2, 4], probabilities: [0.5, 0.5], labelInputIDs: ids, logitScale: 4),
      NativeCLIPClassification(logits: [.nan, 2], probabilities: [0.5, 0.5], labelInputIDs: ids, logitScale: 4),
      NativeCLIPClassification(logits: [2, 2], probabilities: [0.5, 0.5], labelInputIDs: [[0], [0]], logitScale: 4),
      NativeCLIPClassification(logits: [2, 2], probabilities: [0.5, 0.5], labelInputIDs: ids, logitScale: .infinity),
    ] {
      #expect(throws: (any Error).self) { try LocalCLIPClassificationAPI.validate(invalid, descriptor: descriptor, request: request) }
    }
  }
}
