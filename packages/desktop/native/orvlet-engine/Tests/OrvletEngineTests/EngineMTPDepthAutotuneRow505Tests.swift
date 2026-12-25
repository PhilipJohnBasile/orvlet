// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Correctness-gated winner selection and the device/model binding of a tuned MTP depth (ledger row 505,
/// specs/orvlet-engine-mtp-depth-autotuning-v153-row-1115.md). Fixture measurements; no model.
struct EngineMTPDepthAutotuneRow505Tests {
  private let machine = EngineMTPDepthAutotuner.Receipt.Machine(chip: "fixture", memoryBytes: 1, osVersion: "fixture")

  private static func sample(_ rate: Double, digest: String?) -> EngineMTPDepthAutotuner.Sample {
    var value = EngineMTPDepthAutotuner.Sample(outputTokens: 64, generationTokensPerSecond: rate, durationMs: 100)
    value.outputDigest = digest
    return value
  }

  @Test func aFasterDepthWhoseOutputDifferedIsReportedButNeverRecommended() async throws {
    let receipt = try await EngineMTPDepthAutotuner.run(model: "local-target", supportedDepths: [1, 2, 3],
      machine: machine, version: "test") { depth, trial, _ in
        switch depth {
        case nil: return Self.sample(10, digest: "answer-\(trial)")
        case 1?: return Self.sample(14, digest: "answer-\(trial)")
        case 2?: return Self.sample(30, digest: trial == 1 ? "different" : "answer-\(trial)")
        default: return Self.sample(12, digest: "answer-\(trial)")
        }
      }
    #expect(receipt.candidates.map(\.outputMatchesBaseline) == [true, true, false, true])
    #expect(receipt.candidates[2].samples.map(\.matchesBaseline) == [true, false, true])
    #expect(receipt.bestDepth == 1, "depth 2 was fastest but differed once, so the fastest correct depth wins")
    let json = String(decoding: try JSONEncoder().encode(receipt), as: UTF8.self)
    #expect(!json.contains("outputDigest") && !json.contains("answer-"), "digests and text never enter the receipt")
    #expect(json.contains("\"matchesBaseline\":false"))
  }

  @Test func plainDecodingWinsWhenNoDepthIsCorrect() async throws {
    let receipt = try await EngineMTPDepthAutotuner.run(model: "local-target", supportedDepths: [1],
      machine: machine, version: "test") { depth, trial, _ in
        depth == nil ? Self.sample(10, digest: "a\(trial)") : Self.sample(20, digest: "b\(trial)")
      }
    #expect(receipt.bestDepth == nil)
    #expect(receipt.candidates.map(\.outputMatchesBaseline) == [true, false])
  }

  @Test func measurementsWithoutDigestsKeepTheEarlierSpeedOnlyChoice() async throws {
    let receipt = try await EngineMTPDepthAutotuner.run(model: "local-target", supportedDepths: [1],
      machine: machine, version: "test") { depth, _, _ in Self.sample(depth == nil ? 10 : 11, digest: nil) }
    #expect(receipt.bestDepth == 1)
    #expect(receipt.candidates.allSatisfy { $0.outputMatchesBaseline == nil })
    let json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(receipt)) as? [String: Any])
    let candidates = try #require(json["candidates"] as? [[String: Any]])
    #expect(candidates.allSatisfy { $0["outputMatchesBaseline"] == nil })
  }

  @Test func receiptsCarryTheBindingFieldsWhenSet() async throws {
    var receipt = try await EngineMTPDepthAutotuner.run(model: "local-target", supportedDepths: [1],
      machine: machine, version: "test") { _, trial, _ in Self.sample(10, digest: "x\(trial)") }
    receipt.device = NativeMTPTuningBinding.currentDevice
    receipt.modelIdentity = String(repeating: "0", count: 64)
    receipt.format = "gguf"
    let json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(receipt)) as? [String: Any])
    #expect(json["device"] as? String == NativeMTPTuningBinding.currentDevice)
    #expect(json["modelIdentity"] as? String == String(repeating: "0", count: 64))
    #expect(json["format"] as? String == "gguf")
  }
}
