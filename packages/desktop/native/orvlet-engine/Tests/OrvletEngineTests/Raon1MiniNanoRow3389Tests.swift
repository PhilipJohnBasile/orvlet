// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for row 3389,
// mirroring the shared TypeScript reference in
// `packages/shared/test/council-r4-seat3-wave-a4c.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct Raon1MiniNanoRow3389Tests {
  private func num(_ value: Double) -> RaonJSONValue3389 { .number(value) }
  private func str(_ value: String) -> RaonJSONValue3389 { .string(value) }
  private func obj(_ pairs: [(String, RaonJSONValue3389)]) -> RaonJSONValue3389 {
    .object(Dictionary(uniqueKeysWithValues: pairs))
  }

  private func validTarget() -> RaonJSONValue3389 {
    var layerTypes: [RaonJSONValue3389] = []
    var nopeIds: [RaonJSONValue3389] = []
    for i in 0..<32 {
      if i % 4 == 3 { layerTypes.append(.string("mla")); nopeIds.append(.number(Double(i))) }
      else { layerTypes.append(.string("rda")) }
    }
    return obj([
      ("model_type", str("raon1_mini")), ("spdx_license", str("Apache-2.0")),
      ("num_hidden_layers", num(32)), ("hidden_size", num(2560)),
      ("max_position_embeddings", num(262_144)), ("kv_lora_rank", num(512)),
      ("q_lora_rank", num(576)), ("mla_use_nope", .bool(true)),
      ("mla_use_output_gate", .bool(true)), ("rda_separate_erase_write_gates", .bool(true)),
      ("hidden_act", str("situ")), ("activation_situ_beta", num(4.0)),
      ("activation_situ_linear_beta", num(25.0)), ("n_routed_experts", num(128)),
      ("num_experts_per_tok", num(6)), ("n_shared_experts", num(1)),
      ("scoring_func", str("sigmoid")), ("layer_types", .array(layerTypes)),
      ("nope_layer_ids", .array(nopeIds)),
      ("reasoning_effort_steering", obj(raonReasoningEffortAlphas3389.map { ($0.key, num($0.value)) })),
    ])
  }

  private func validDflash() -> RaonJSONValue3389 {
    obj([
      ("spdx_license", str("Apache-2.0")),
      ("target_layer_ids", .array([3, 11, 19, 23, 31].map { num(Double($0)) })),
      ("target_streams_per_layer", num(4)), ("hidden_size", num(2560)),
      ("target_feature_size", num(51_200)), ("sliding_window", num(2048)),
      ("dflash_config", obj([("swa_window_size", num(2048))])),
      ("rope_theta", num(10_000_000)),
    ])
  }

  private func expectOk<T: Equatable>(_ result: RaonContractResult3389<T>) -> T {
    switch result {
    case .ok(let value): return value
    case .failure(let failure):
      Issue.record("Expected ok, got \(failure.code): \(failure.message)")
      preconditionFailure("unreachable in passing tests")
    }
  }

  private func expectErr<T: Equatable>(_ result: RaonContractResult3389<T>, _ code: String) {
    guard case .failure(let failure) = result, failure.code == code else {
      Issue.record("Expected failure \(code), got \(result)")
      return
    }
  }

  private func withField(_ value: RaonJSONValue3389, _ key: String, _ replacement: RaonJSONValue3389) -> RaonJSONValue3389 {
    guard case .object(var record) = value else { return value }
    record[key] = replacement
    return .object(record)
  }

  @Test func admitsValidTargetAndDflash() {
    let res = expectOk(validateRaon1MiniManifest3389(validTarget(), dflashConfig: validDflash()))
    #expect(res.modelType == "raon1_mini")
    #expect(res.mlaLayerCount == 8)
    #expect(res.rdaLayerCount == 24)
    #expect(res.dflash?.targetFeatureSize == 51_200)
    #expect(res.dflash?.targetStreamsPerLayer == 4)
    #expect(res.dflash?.ropeTheta == 10_000_000)
    #expect(res.dflash?.swaWindowSize == 2048)
  }

  @Test func rejectsBadDflashAndTarget() {
    let target = validTarget()
    let dflash = validDflash()
    expectErr(validateRaon1MiniManifest3389(target, dflashConfig: withField(
      withField(dflash, "target_streams_per_layer", num(1)), "target_feature_size", num(12_800))),
      "invalid_dflash_streams")
    expectErr(validateRaon1MiniManifest3389(target, dflashConfig: withField(dflash, "target_feature_size", num(12_800))),
              "invalid_dflash_tap_width")
    expectErr(validateRaon1MiniManifest3389(target, dflashConfig: withField(dflash, "rope_theta", .null)),
              "invalid_dflash_rope_theta")
    expectErr(validateRaon1MiniManifest3389(target, dflashConfig: withField(
      dflash, "dflash_config", obj([("swa_window_size", num(1024))]))), "invalid_dflash_swa_window")
    guard case .object(var badTarget) = target, case .array(let nope)? = badTarget["nope_layer_ids"] else {
      Issue.record("fixture shape"); return
    }
    badTarget["nope_layer_ids"] = .array(Array(nope.dropFirst()))
    expectErr(validateRaon1MiniManifest3389(.object(badTarget), dflashConfig: dflash),
              "invalid_nope_layer_schedule")
    expectErr(validateRaon1MiniManifest3389(withField(target, "spdx_license", str("CC-BY-NC-4.0")),
                                            dflashConfig: dflash), "license_gate_rejected")
    expectErr(validateRaon1MiniManifest3389(withField(target, "reasoning_effort_steering",
                                                      obj([("none", num(0.1))])),
                                            dflashConfig: dflash), "none_steering_nonzero_alpha")
  }

  @Test func steeringAlphasAndGoldenLogits() {
    let base: [Double] = [-0.0, 0, 1.25, -3.5, 1e-12, 42.125]
    let steer: [Double] = [10, -20, 4, -8, 100, -5]
    let none = expectOk(applyRaonActivationSteering3389(base, steer, "none"))
    #expect(none.alpha == 0 && !none.vectorInjected && none.maxAbsDelta == 0)
    #expect(none.logits[0].bitPattern == (-0.0).bitPattern)
    #expect(expectOk(verifyNoneSteeringGoldenLogits3389(base, none.logits)) == base.count)
    expectErr(verifyNoneSteeringGoldenLogits3389([-0.0, 1], [0, 1]), "golden_logit_perturbation")
    expectErr(verifyNoneSteeringGoldenLogits3389([1.0], [1.0 + Double.ulpOfOne]), "golden_logit_perturbation")
    let low = expectOk(applyRaonActivationSteering3389(base, steer, "low"))
    #expect(low.alpha == 0.3 && low.vectorInjected)
    #expect(abs(low.logits[2] - (1.25 + 0.3 * 4)) < 1e-12)
    #expect(expectOk(resolveRaonSteeringAlpha3389("medium")).alpha == 0.1)
    #expect(expectOk(resolveRaonSteeringAlpha3389("high")).alpha == 0.05)
    #expect(expectOk(resolveRaonSteeringAlpha3389("xhigh")).alpha == 0.02)
    #expect(expectOk(resolveRaonSteeringAlpha3389("max")).alpha == 0)
    expectErr(resolveRaonSteeringAlpha3389("none", overrides: ["none": 0.1]), "none_steering_nonzero_alpha")
    expectErr(resolveRaonSteeringAlpha3389("low", overrides: ["low": 1.5]), "invalid_steering_alpha")
    expectErr(resolveRaonSteeringAlpha3389("low", overrides: ["low": -0.01]), "invalid_steering_alpha")
    expectErr(applyRaonActivationSteering3389([1, 2], [1], "low"), "steering_dimension_mismatch")
  }

  @Test func simultaneousToolEnvelopes() {
    let tools: [DeclaredToolSpec3389] = [
      .init(name: "read_file", parameters: ["path": .string, "startLine": .number],
            required: ["path"], additionalProperties: false),
      .init(name: "grep", parameters: ["pattern": .string, "paths": .array], required: ["pattern"],
            additionalProperties: nil),
    ]
    let openai = expectOk(parseSimultaneousToolCallEnvelope3389(obj([
      ("format", str("openai")),
      ("calls", .array([
        obj([("id", str("call_1")), ("function", obj([
          ("name", str("read_file")), ("arguments", str("{\"startLine\":10,\"path\":\"src/app.ts\"}")),
        ]))]),
        obj([("id", str("call_2")), ("function", obj([
          ("name", str("grep")), ("arguments", str("{\"paths\":[\"src\"],\"pattern\":\"raon\"}")),
        ]))]),
      ])),
    ]), declaredTools: tools))
    #expect(openai.calls.count == 2)
    #expect(openai.calls[0].executionOrder == 0)
    #expect(openai.calls[0].canonicalArgumentsJson == "{\"path\":\"src/app.ts\",\"startLine\":10}")
    #expect(openai.calls[1].callId == "call_2")

    let anthropic = expectOk(parseSimultaneousToolCallEnvelope3389(obj([
      ("format", str("anthropic")),
      ("calls", .array([obj([
        ("id", str("toolu_01")), ("name", str("read_file")),
        ("input", obj([("path", str("README.md"))])),
      ])])),
    ]), declaredTools: tools))
    #expect(anthropic.calls[0].canonicalArgumentsJson == "{\"path\":\"README.md\"}")

    expectErr(parseSimultaneousToolCallEnvelope3389(obj([
      ("format", str("openai")),
      ("calls", .array([
        obj([("id", str("dup")), ("function", obj([("name", str("read_file")), ("arguments", str("{\"path\":\"a.ts\"}"))]))]),
        obj([("id", str("dup")), ("function", obj([("name", str("read_file")), ("arguments", str("{\"path\":\"b.ts\"}"))]))]),
      ])),
    ]), declaredTools: tools), "duplicate_or_empty_call_id")
    expectErr(parseSimultaneousToolCallEnvelope3389(obj([
      ("format", str("openai")),
      ("calls", .array([obj([("id", str("c1")), ("function", obj([
        ("name", str("grep")), ("arguments", str("{\"pattern\":\"x\",\"__proto__\":{\"p\":1}}")),
      ]))])])),
    ]), declaredTools: tools), "unsafe_tool_arguments")
    expectErr(parseSimultaneousToolCallEnvelope3389(obj([
      ("format", str("openai")),
      ("calls", .array([obj([("id", str("c1")), ("function", obj([
        ("name", str("read_file")), ("arguments", str("{\"path\":\"a.ts\",\"evil\":1}")),
      ]))])])),
    ]), declaredTools: tools), "unexpected_tool_param")
    expectErr(parseSimultaneousToolCallEnvelope3389(obj([
      ("format", str("openai")),
      ("calls", .array([obj([("id", str("c1")), ("function", obj([
        ("name", str("read_file")), ("arguments", str("{\"path\":\"a.ts")),
      ]))])])),
    ]), declaredTools: tools), "malformed_tool_arguments_json")
    expectErr(parseSimultaneousToolCallEnvelope3389(obj([
      ("format", str("anthropic")),
      ("calls", .array([obj([
        ("id", str("c1")), ("name", str("grep")),
        ("input", obj([("pattern", str("x")), ("nested", obj([
          ("a", obj([("b", obj([("c", num(1))]))])),
        ]))])),
      ])])),
    ]), declaredTools: tools, options: .init(maxParallelCalls: 16, maxArgumentBytes: 32_768, maxArgumentDepth: 2)),
      "unsafe_tool_arguments")
    expectErr(parseSimultaneousToolCallEnvelope3389(obj([
      ("format", str("openai")),
      ("calls", .array([obj([("id", str("c1")), ("function", obj([
        ("name", str("read_file")), ("arguments", str("{\"path\":\"\(String(repeating: "a", count: 200))\"}")),
      ]))])])),
    ]), declaredTools: tools, options: .init(maxParallelCalls: 16, maxArgumentBytes: 64, maxArgumentDepth: 8)),
      "invalid_tool_arguments")
  }

  @Test func nanoAdmissionAcrossTiers() {
    let mac8 = expectOk(planRaon1NanoMacAdmission3389(.init(unifiedMemoryGiB: 8, desiredContextTokens: 65_536)))
    #expect(mac8.recommendedQuant == "4bit")
    #expect(mac8.projectedSwapBytes == 0)
    #expect(mac8.recommendedMaxContextTokens % 1024 == 0)
    #expect(mac8.recommendedMaxContextTokens >= 65_536)
    let mac16 = expectOk(planRaon1NanoMacAdmission3389(.init(
      unifiedMemoryGiB: 16, desiredContextTokens: 65_536,
      quantWeightGiB: ["4bit": 5.5, "6bit": 8.5, "8bit": 11.4])))
    #expect(mac16.recommendedQuant == "6bit")
    let mac24 = expectOk(planRaon1NanoMacAdmission3389(.init(
      unifiedMemoryGiB: 24, desiredContextTokens: 131_072,
      quantWeightGiB: ["4bit": 5.5, "6bit": 8.5, "8bit": 11.4])))
    #expect(mac24.recommendedQuant == "8bit")
    #expect(mac24.recommendedMaxContextTokens == 131_072)
    let mac36 = expectOk(planRaon1NanoMacAdmission3389(.init(unifiedMemoryGiB: 36, desiredContextTokens: 131_072)))
    #expect(mac36.recommendedQuant == "8bit")
    #expect(mac36.osHeadroomFloorGiB == 6.0)
    #expect(mac36.supportsToolCalling && mac36.supportsReasoningEffortSteering)
  }

  @Test func nanoAdmissionFailsClosed() {
    expectErr(planRaon1NanoMacAdmission3389(.init(unifiedMemoryGiB: 8, osReserveGiB: 1.5)),
              "os_headroom_floor_violated")
    expectErr(planRaon1NanoMacAdmission3389(.init(
      unifiedMemoryGiB: 8, quantWeightGiB: ["4bit": 5.5, "6bit": 7.0, "8bit": 9.0])),
      "insufficient_uma_for_raon1_nano")
    expectErr(planRaon1NanoMacAdmission3389(.init(spdxLicense: "Proprietary", unifiedMemoryGiB: 16)),
              "license_gate_rejected")
  }
}
