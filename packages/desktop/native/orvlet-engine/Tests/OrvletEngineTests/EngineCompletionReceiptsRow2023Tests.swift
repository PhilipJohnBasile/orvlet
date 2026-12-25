// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2023: bounded opt-in `prompt_logprobs` and `token_fingerprint` on `/v1/completions`, then on real weights.
@Suite(.serialized) struct EngineCompletionReceiptsRow2023Tests {
  init() { MetalLibraryAnchor.register }

  @Test func theFingerprintIsSHA256OfLittleEndianInt32Ids() {
    #expect(LocalReplyReceipt.fingerprint([]) == "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
    #expect(LocalReplyReceipt.fingerprint([7, 300]) == "ef4b8e45e0214558010de3d41b66453a8e686c1f3807c15fce0cc2f40f4099f3")
    #expect(LocalReplyReceipt.fingerprint([1, 2]) != LocalReplyReceipt.fingerprint([2, 1]))
    #expect(LocalReplyReceipt.fingerprint([5, 6, 7]) == LocalReplyReceipt.fingerprint([5, 6, 7]))
  }

  private func apply(_ object: [String: Any], stream: Bool = false) throws -> LocalInferenceRequest {
    var inference = LocalInferenceRequest(messages: [], tools: [], toolChoice: .none, parallelTools: true)
    try CompletionsAPI.applyReceiptOptions(object, stream: stream, to: &inference)
    return inference
  }

  @Test func receiptOptionsAreOptInBoundedAndNeverStreamed() throws {
    let none = try apply([:])
    #expect(none.promptLogprobs == nil && !none.replyFingerprintRequested && none.sampling.seed == nil)
    let both = try apply(["prompt_logprobs": 3, "token_fingerprint": true])
    #expect(both.promptLogprobs == 3 && both.replyFingerprintRequested && both.qualificationTokenIDsRequested)
    #expect(both.sampling.seed != nil)
    for bad in [["prompt_logprobs": 21], ["prompt_logprobs": -1], ["prompt_logprobs": 1.5], ["prompt_logprobs": true],
      ["token_fingerprint": 1], ["token_fingerprint": "yes"]] as [[String: Any]] {
      #expect(throws: (any Error).self) { _ = try apply(bad) }
    }
    #expect(throws: (any Error).self) { _ = try apply(["prompt_logprobs": 1], stream: true) }
    #expect(throws: (any Error).self) { _ = try apply(["token_fingerprint": true], stream: true) }
    #expect(CompletionsAPI.allowedFields.contains("prompt_logprobs") && CompletionsAPI.allowedFields.contains("token_fingerprint"))
  }

  @Test func promptLogprobsAndReplyFingerprintsReproduce() async throws {
    guard let rig = try await EngineAPIReceiptsRig.start() else { return }
    defer { Task { await rig.finish() } }
    let prompt = "The three primary colors are red, yellow and"
    func run(seed: Int?) async throws -> [String: Any] {
      var body: [String: Any] = ["model": rig.model, "prompt": prompt, "max_tokens": 12, "temperature": 0.9,
        "token_fingerprint": true, "prompt_logprobs": 2]
      if let seed { body["seed"] = seed }
      let answer = try await rig.json("POST", "/v1/completions", body)
      #expect(answer.status == 200, "\(answer.object)")
      return answer.object
    }
    let first = try await run(seed: nil)
    let receipt = try #require(first["orvlet_token_fingerprint"] as? [String: Any])
    let seed = try #require(receipt["seed"] as? Int)
    let second = try await run(seed: seed)
    let again = try #require(second["orvlet_token_fingerprint"] as? [String: Any])
    #expect(receipt["sha256"] as? String == again["sha256"] as? String, "same seed, same tokens")
    #expect(receipt["token_count"] as? Int == again["token_count"] as? Int)
    let text = { (object: [String: Any]) in ((object["choices"] as? [[String: Any]])?.first?["text"] as? String) ?? "" }
    #expect(text(first) == text(second))
    let other = try await run(seed: seed &+ 1)
    let differing = (other["orvlet_token_fingerprint"] as? [String: Any])?["sha256"] as? String
    let usage = try #require(first["usage"] as? [String: Any])
    let scored = try #require(first["prompt_logprobs"] as? [Any])
    #expect(scored.count == usage["prompt_tokens"] as? Int)
    #expect(scored.first is NSNull)
    for item in scored.dropFirst() {
      let entry = try #require(item as? [String: Any])
      #expect((entry["logprob"] as? Double ?? 1) <= 0)
      #expect((entry["top_logprobs"] as? [Any])?.count == 2)
    }
    print("[row 2023] seed=\(seed) sha256=\(receipt["sha256"] ?? "-") tokens=\(receipt["token_count"] ?? "-") repeat-equal=\(receipt["sha256"] as? String == again["sha256"] as? String) other-seed-sha256-differs=\(differing != receipt["sha256"] as? String) prompt_tokens=\(scored.count) text=\(text(first).debugDescription)")
    // Every control a plain request does not use is refused rather than ignored.
    let refused = try await rig.json("POST", "/v1/completions",
      ["model": rig.model, "prompt": prompt, "prompt_logprobs": 99])
    #expect(refused.status == 400)
  }
}
