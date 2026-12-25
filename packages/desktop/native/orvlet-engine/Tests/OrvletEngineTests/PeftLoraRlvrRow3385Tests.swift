// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for the live LoRA
// overlay, harness registry, RLVR trajectory/manifest validation, RLVR
// ledger and safetensors shape reader, mirroring
// `packages/shared/test/council-r3-seat2-wave-a3b.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct PeftLoraRlvrRow3385Tests {
  private func hash(_ n: Int) -> String { String(format: "%064x", n) }

  private func num(_ value: Double) -> PeftJSONValue3385 { .number(value) }
  private func str(_ value: String) -> PeftJSONValue3385 { .string(value) }
  private func bool(_ value: Bool) -> PeftJSONValue3385 { .bool(value) }
  private func arr(_ values: [PeftJSONValue3385]) -> PeftJSONValue3385 { .array(values) }
  private func obj(_ pairs: [(String, PeftJSONValue3385)]) -> PeftJSONValue3385 {
    .object(Dictionary(uniqueKeysWithValues: pairs))
  }

  private func expectThrow(_ body: () throws -> Void) {
    do {
      try body()
      Issue.record("expected failure")
    } catch {
      // Expected.
    }
  }

  private func base() -> FrozenBase3385 {
    FrozenBase3385(hash: hash(1), quantization: "oQh",
                   modules: ["0.q_proj": ModuleShape3385(output: 8, input: 4)])
  }

  private func adapter() -> PeftAdapter3385 {
    PeftAdapter3385(hash: hash(2), baseHash: hash(1), peftType: "LORA", r: 2,
                    loraAlpha: 8, targetModules: ["q_proj"], merge: false, requantize: false,
                    tensors: ["0.q_proj": LoraTensor3385(a: [2, 4], b: [8, 2])])
  }

  @Test func liveProfilePinsDigestsModulesAndDimensions() throws {
    #expect(try admitOverlay3385(base(), adapter()).scale == 4)
    var badRank = adapter(); badRank = PeftAdapter3385(
      hash: badRank.hash, baseHash: badRank.baseHash, peftType: badRank.peftType, r: 3,
      loraAlpha: badRank.loraAlpha, targetModules: badRank.targetModules, merge: badRank.merge,
      requantize: badRank.requantize, tensors: badRank.tensors)
    expectThrow { _ = try admitOverlay3385(base(), badRank) }
    var badLineage = adapter(); badLineage = PeftAdapter3385(
      hash: badLineage.hash, baseHash: hash(5), peftType: badLineage.peftType, r: badLineage.r,
      loraAlpha: badLineage.loraAlpha, targetModules: badLineage.targetModules, merge: badLineage.merge,
      requantize: badLineage.requantize, tensors: badLineage.tensors)
    expectThrow { _ = try admitOverlay3385(base(), badLineage) }
    var merged = adapter(); merged = PeftAdapter3385(
      hash: merged.hash, baseHash: merged.baseHash, peftType: merged.peftType, r: merged.r,
      loraAlpha: merged.loraAlpha, targetModules: merged.targetModules, merge: true,
      requantize: merged.requantize, tensors: merged.tensors)
    expectThrow { _ = try admitOverlay3385(base(), merged) }
    var requantized = adapter(); requantized = PeftAdapter3385(
      hash: requantized.hash, baseHash: requantized.baseHash, peftType: requantized.peftType,
      r: requantized.r, loraAlpha: requantized.loraAlpha, targetModules: requantized.targetModules,
      merge: requantized.merge, requantize: true, tensors: requantized.tensors)
    expectThrow { _ = try admitOverlay3385(base(), requantized) }
    var nanAlpha = adapter(); nanAlpha = PeftAdapter3385(
      hash: nanAlpha.hash, baseHash: nanAlpha.baseHash, peftType: nanAlpha.peftType, r: nanAlpha.r,
      loraAlpha: .nan, targetModules: nanAlpha.targetModules, merge: nanAlpha.merge,
      requantize: nanAlpha.requantize, tensors: nanAlpha.tensors)
    expectThrow { _ = try admitOverlay3385(base(), nanAlpha) }
    var otherTarget = adapter(); otherTarget = PeftAdapter3385(
      hash: otherTarget.hash, baseHash: otherTarget.baseHash, peftType: otherTarget.peftType,
      r: otherTarget.r, loraAlpha: otherTarget.loraAlpha, targetModules: ["other"],
      merge: otherTarget.merge, requantize: otherTarget.requantize, tensors: otherTarget.tensors)
    expectThrow { _ = try admitOverlay3385(base(), otherTarget) }
    var noTensors = adapter(); noTensors = PeftAdapter3385(
      hash: noTensors.hash, baseHash: noTensors.baseHash, peftType: noTensors.peftType, r: noTensors.r,
      loraAlpha: noTensors.loraAlpha, targetModules: noTensors.targetModules, merge: noTensors.merge,
      requantize: noTensors.requantize, tensors: [:])
    expectThrow { _ = try admitOverlay3385(base(), noTensors) }
  }

  @Test func harnessRegistryScalesDeterministically() throws {
    let profile = HarnessProfile3385(harness: .codex, base: base(), adapter: adapter(), multiplier: 0.5)
    let resolve = try harnessRegistry3385([
      profile,
      HarnessProfile3385(harness: .openCode, base: base(), adapter: adapter(), multiplier: 1),
    ])
    #expect(try resolve(.codex) == HarnessRoute3385(modelId: hash(1) + "/" + hash(2), scale: 2))
    expectThrow { _ = try resolve(.claudeCode) }
    expectThrow { _ = try harnessRegistry3385([profile, profile]) }
  }

  @Test func rlvrLedgerRejectsLeakageDriftAndEarlyPromotion() throws {
    let ledger = try RlvrLedger3385(baseHash: hash(1), maxKl: 0.05, minHoldout: 0.8)
    let training = RlvrTrajectory3385(trajectory: hash(3), repository: hash(4), checkpoint: hash(1),
                                      split: .train, sanitized: true, license: "Apache-2.0")
    expectThrow { _ = try ledger.promote() }
    expectThrow {
      try ledger.admit(RlvrTrajectory3385(trajectory: hash(3), repository: hash(4), checkpoint: hash(1),
                                           split: .train, sanitized: false, license: "Apache-2.0"))
    }
    try ledger.admit(training)
    let reward = RewardEvidence3385(trajectory: hash(3), checkpoint: hash(1), verifierReceipt: hash(5),
                                    method: "executed", kind: "binary", score: 1)
    expectThrow { try ledger.reward(hash(5), resolve: { _ in nil }) }
    expectThrow { try ledger.reward(hash(5), resolve: { _ in RewardEvidence3385(
      trajectory: hash(3), checkpoint: hash(1), verifierReceipt: hash(5),
      method: "executed", kind: "binary", score: 0.5) }) }
    try ledger.reward(hash(5), resolve: { _ in reward })
    expectThrow { try ledger.reward(hash(5), resolve: { _ in reward }) }
    try ledger.freeze(base(), adapter(), license: "Apache-2.0")
    let holdout = RlvrTrajectory3385(trajectory: hash(6), repository: hash(4), checkpoint: hash(2),
                                     split: .holdout, sanitized: true, license: "Apache-2.0")
    expectThrow { try ledger.admit(holdout) }
    try ledger.admit(RlvrTrajectory3385(trajectory: hash(6), repository: hash(7), checkpoint: hash(2),
                                        split: .holdout, sanitized: true, license: "Apache-2.0"))
    let evidence = QualifyEvidence3385(adapterHash: hash(2), baseHash: hash(1), kl: 0.05, claimCapsule: hash(8))
    expectThrow { try ledger.qualify(evidence) }
    try ledger.reward(hash(9), resolve: { _ in RewardEvidence3385(
      trajectory: hash(6), checkpoint: hash(2), verifierReceipt: hash(9),
      method: "executed", kind: "graded", score: 0.8) })
    expectThrow { try ledger.qualify(QualifyEvidence3385(
      adapterHash: hash(2), baseHash: hash(1), kl: 0.051, claimCapsule: hash(8))) }
    expectThrow { try ledger.qualify(QualifyEvidence3385(
      adapterHash: hash(10), baseHash: hash(1), kl: 0.05, claimCapsule: hash(8))) }
    try ledger.qualify(evidence)
    #expect(try ledger.promote().claimCapsule == hash(8))
    expectThrow { _ = try ledger.promote() }
  }

  @Test func safetensorsExtentsAreDisjointAndForwardMatchesFolded() throws {
    let header = obj([
      ("base_model.model.0.q_proj.lora_A.weight", obj([
        ("dtype", str("F16")), ("shape", arr([num(2), num(4)])), ("data_offsets", arr([num(0), num(16)])),
      ])),
      ("base_model.model.0.q_proj.lora_B.weight", obj([
        ("dtype", str("BF16")), ("shape", arr([num(8), num(2)])), ("data_offsets", arr([num(16), num(48)])),
      ])),
    ])
    let shapes = try readLoraTensorShapes3385(header, 48)
    #expect(try admitOverlay3385(base(), PeftAdapter3385(
      hash: hash(2), baseHash: hash(1), peftType: "LORA", r: 2, loraAlpha: 8,
      targetModules: ["q_proj"], merge: false, requantize: false, tensors: shapes)).scale == 4)
    let overlapping = obj([
      ("base_model.model.0.q_proj.lora_A.weight", obj([
        ("dtype", str("F16")), ("shape", arr([num(2), num(4)])), ("data_offsets", arr([num(0), num(16)])),
      ])),
      ("base_model.model.0.q_proj.lora_B.weight", obj([
        ("dtype", str("F16")), ("shape", arr([num(8), num(2)])), ("data_offsets", arr([num(0), num(32)])),
      ])),
    ])
    expectThrow { _ = try readLoraTensorShapes3385(overlapping, 48) }
    let x: [Double] = [2, 3]
    let quantized: [Double] = [3, 5]
    let w = quantized.map { ($0 - 1) * 0.5 }
    let dot: ([Double]) -> Double = { $0[0] * x[0] + $0[1] * x[1] }
    let result = try applyLoraOverlay3385([dot(w)], x, [[1, -1]], [[2]], 0.25)
    #expect(result == [dot([w[0] + 0.5, w[1] - 0.5])])
  }

  @Test func parseRlvrTrajectoryAdmitsOnlyExactSanitizedApache() throws {
    let good = obj([
      ("trajectory", str(hash(3))), ("repository", str(hash(4))), ("checkpoint", str(hash(1))),
      ("split", str("train")), ("sanitized", bool(true)), ("license", str("Apache-2.0")),
    ])
    let parsed = try parseRlvrTrajectory3385(good)
    #expect(parsed == RlvrTrajectory3385(trajectory: hash(3), repository: hash(4), checkpoint: hash(1),
                                         split: .train, sanitized: true, license: "Apache-2.0"))
    let ledger = try RlvrLedger3385(baseHash: hash(1), maxKl: 0.05, minHoldout: 0.8)
    try ledger.admit(parsed)
    for patch in [
      ("split", str("test")), ("sanitized", bool(false)), ("license", str("MIT")),
      ("trajectory", str("not-a-digest")), ("extra", bool(true)),
    ] {
      var record = Dictionary(uniqueKeysWithValues: [
        ("trajectory", str(hash(3))), ("repository", str(hash(4))), ("checkpoint", str(hash(1))),
        ("split", str("train")), ("sanitized", bool(true)), ("license", str("Apache-2.0")),
      ])
      record[patch.0] = patch.1
      expectThrow { _ = try parseRlvrTrajectory3385(.object(record)) }
    }
    let drifted = obj([
      ("trajectory", str(hash(3))), ("repository", str(hash(4))), ("checkpoint", str(hash(2))),
      ("split", str("train")), ("sanitized", bool(true)), ("license", str("Apache-2.0")),
    ])
    expectThrow { try ledger.admit(try parseRlvrTrajectory3385(drifted)) }
    for bad in [PeftJSONValue3385.null, .array([]), .string("x"), .number(42)] {
      expectThrow { _ = try parseRlvrTrajectory3385(bad) }
    }
    expectThrow { _ = try parseRlvrTrajectory3385(obj([("trajectory", str(hash(3)))])) }
  }

  @Test func verifyAdapterManifestBindsDigestsToAdmittedPair() throws {
    let manifest = obj([
      ("baseHash", str(hash(1))), ("adapterHash", str(hash(2))), ("license", str("Apache-2.0")),
      ("peft_type", str("LORA")), ("merge", bool(false)), ("requantize", bool(false)),
    ])
    #expect(try verifyAdapterManifest3385(manifest, base(), adapter()) == VerifiedAdapterManifest3385(
      modelId: hash(1) + "/" + hash(2), baseHash: hash(1), adapterHash: hash(2), scale: 4))
    for patch in [
      ("baseHash", str(hash(9))), ("adapterHash", str(hash(9))), ("license", str("MIT")),
      ("peft_type", str("LoRA")), ("merge", bool(true)), ("requantize", bool(true)),
      ("extra", bool(true)),
    ] {
      var record = Dictionary(uniqueKeysWithValues: [
        ("baseHash", str(hash(1))), ("adapterHash", str(hash(2))), ("license", str("Apache-2.0")),
        ("peft_type", str("LORA")), ("merge", bool(false)), ("requantize", bool(false)),
      ])
      record[patch.0] = patch.1
      expectThrow { _ = try verifyAdapterManifest3385(.object(record), base(), adapter()) }
    }
    var merged = adapter(); merged = PeftAdapter3385(
      hash: merged.hash, baseHash: merged.baseHash, peftType: merged.peftType, r: merged.r,
      loraAlpha: merged.loraAlpha, targetModules: merged.targetModules, merge: true,
      requantize: merged.requantize, tensors: merged.tensors)
    expectThrow { _ = try verifyAdapterManifest3385(manifest, base(), merged) }
    expectThrow { _ = try verifyAdapterManifest3385(.null, base(), adapter()) }
  }
}
