// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for rows
// 3380/3386, mirroring the shared TypeScript reference in
// `packages/shared/test/council-r4-seat3-wave-a4c.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct ApexEdge0RippleWebclickRow3380Tests {
  private let gib = 1024 * 1024 * 1024

  private func num(_ value: Double) -> ApexJSONValue3380 { .number(value) }
  private func str(_ value: String) -> ApexJSONValue3380 { .string(value) }
  private func obj(_ pairs: [(String, ApexJSONValue3380)]) -> ApexJSONValue3380 {
    .object(Dictionary(uniqueKeysWithValues: pairs))
  }

  private func expectOk<T: Equatable>(_ result: ApexContractResult3380<T>) -> T {
    switch result {
    case .ok(let value): return value
    case .failure(let failure):
      Issue.record("Expected ok, got \(failure.code): \(failure.message)")
      preconditionFailure("unreachable in passing tests")
    }
  }

  private func expectErr<T: Equatable>(_ result: ApexContractResult3380<T>, _ code: String) {
    guard case .failure(let failure) = result, failure.code == code else {
      Issue.record("Expected failure \(code), got \(result)")
      return
    }
  }

  private func withField(_ value: ApexJSONValue3380, _ key: String, _ replacement: ApexJSONValue3380) -> ApexJSONValue3380 {
    guard case .object(var record) = value else { return value }
    record[key] = replacement
    return .object(record)
  }

  @Test func admitsApexAndEdge0Residency() {
    let apex = expectOk(planOneMillionContextMoEResidency3380(
      obj([
        ("modelKey", str("apex_35b_v1")), ("modelId", str("Apex-35B-V1.0")),
        ("spdxLicense", str("Apache-2.0")), ("numHiddenLayers", num(40)),
        ("totalParamsB", num(35.95)), ("activeParamsB", num(3.0)),
        ("maxPositionEmbeddings", num(1_048_576)), ("residentWeightBytes", num(Double(21 * gib))),
        ("vitWeightBytes", num(Double(1 * gib))), ("kvBytesPerToken", num(16_384)),
      ]),
      obj([
        ("unifiedMemoryBytes", num(Double(128 * gib))), ("osReserveBytes", num(Double(16 * gib))),
        ("requestedContextTokens", num(1_048_576)),
      ])))
    #expect(apex.numLayers == 40)
    #expect(apex.maxContextAtCurrentUma == 1_048_576)

    let edge0 = obj([
      ("modelKey", str("edge0_145b")), ("modelId", str("Edge0-145B")),
      ("spdxLicense", str("Apache-2.0")), ("numHiddenLayers", num(48)),
      ("totalParamsB", num(145)), ("activeParamsB", num(14.5)),
      ("maxPositionEmbeddings", num(1_048_576)), ("residentWeightBytes", num(Double(75 * gib))),
      ("pleBytes", num(Double(8 * gib))), ("kvBytesPerToken", num(16_384)),
    ])
    let edge128 = expectOk(planOneMillionContextMoEResidency3380(edge0, obj([
      ("unifiedMemoryBytes", num(Double(128 * gib))), ("osReserveBytes", num(Double(16 * gib))),
      ("requestedContextTokens", num(1_048_576)),
    ])))
    #expect(edge128.pleShareRatio > 0)
    #expect(edge128.headroomBytes > 0)
    expectErr(planOneMillionContextMoEResidency3380(edge0, obj([
      ("unifiedMemoryBytes", num(Double(64 * gib))), ("osReserveBytes", num(Double(12 * gib))),
      ("requestedContextTokens", num(131_072)),
    ])), "insufficient_uma_for_1m_moe")
    expectErr(planOneMillionContextMoEResidency3380(withField(edge0, "pleBytes", num(0)), obj([
      ("unifiedMemoryBytes", num(Double(128 * gib))), ("osReserveBytes", num(Double(16 * gib))),
      ("requestedContextTokens", num(65_536)),
    ])), "missing_ple_residency")
    expectErr(planOneMillionContextMoEResidency3380(
      withField(withField(edge0, "modelId", str("GigaChat-4-37B-A4B")), "spdxLicense", str("NonCommercial")),
      obj([
        ("unifiedMemoryBytes", num(Double(128 * gib))), ("osReserveBytes", num(Double(16 * gib))),
        ("requestedContextTokens", num(65_536)),
      ])), "noncommercial_model_skipped")
  }

  @Test func validatesRicursiveAndMacaq() {
    var bindings: [ApexJSONValue3380] = []
    for i in 0..<18 {
      bindings.append(obj([
        ("physicalBlockId", num(Double(4 + i))), ("sharedAcrossIterations", num(4)),
        ("hiddenSize", num(5120)),
      ]))
    }
    let ok = expectOk(validateRicursiveManifest3380(obj([
      ("model_type", str("ricursive")), ("architectures", .array([str("RicursiveForCausalLM")])),
      ("spdx_license", str("Apache-2.0")), ("num_hidden_layers", num(80)),
      ("hidden_size", num(5120)), ("max_position_embeddings", num(2_097_152)),
      ("num_key_value_heads", num(8)), ("head_dim", num(128)),
      ("recursive_schedule", obj([
        ("prelude_layers", num(4)), ("loop_body_layers", num(18)), ("loop_count", num(4)),
        ("epilogue_layers", num(4)), ("shared_block_bindings", .array(bindings)),
      ])),
    ])))
    #expect(ok.effectiveLayers == 80)
    #expect(ok.physicalBlocks == 26)
    #expect(ok.maxPositionEmbeddings == 2_097_152)
    expectErr(validateRicursiveManifest3380(obj([
      ("model_type", str("ricursive")), ("architectures", .array([str("RicursiveForCausalLM")])),
      ("spdx_license", str("Apache-2.0")), ("num_hidden_layers", num(80)),
      ("hidden_size", num(5120)), ("max_position_embeddings", num(2_097_152)),
      ("num_key_value_heads", num(8)), ("head_dim", num(128)),
      ("recursive_schedule", obj([
        ("prelude_layers", num(4)), ("loop_body_layers", num(18)), ("loop_count", num(3)),
        ("epilogue_layers", num(4)),
      ])),
    ])), "invalid_recursive_schedule")

    let valid = expectOk(validateMacaqMxfp4Manifest3380(obj([
      ("quant_method", str("macaq_mxfp4")), ("bits", num(4)), ("activationBits", num(16)),
      ("group_size", num(32)), ("trust_remote_code", .bool(false)), ("scaleFormat", str("e8m0")),
      ("calibrated", .bool(true)),
      ("tensors", .array([obj([
        ("name", str("layers.0.self_attn.q_proj")), ("weightShape", .array([num(5120), num(5120)])),
        ("scaleShape", .array([num(5120), num(160)])), ("packedBytes", num(5120 * 2560)),
        ("scaleBytes", num(5120 * 160)),
      ])])),
    ])))
    #expect(valid.effectiveBitsPerWeight == 4.25)
    expectErr(validateMacaqMxfp4Manifest3380(obj([
      ("quant_method", str("macaq_mxfp4")), ("bits", num(4)), ("activationBits", num(16)),
      ("group_size", num(32)), ("trust_remote_code", .bool(true)), ("scaleFormat", str("e8m0")),
      ("calibrated", .bool(true)),
      ("tensors", .array([obj([
        ("name", str("w")), ("weightShape", .array([num(32), num(64)])),
        ("scaleShape", .array([num(32), num(2)])), ("packedBytes", num(1024)), ("scaleBytes", num(64)),
      ])])),
    ])), "trust_remote_code_forbidden")
    expectErr(validateMacaqMxfp4Manifest3380(obj([
      ("quant_method", str("macaq_mxfp4")), ("bits", num(4)), ("activationBits", num(16)),
      ("group_size", num(32)), ("trust_remote_code", .bool(false)), ("scaleFormat", str("e8m0")),
      ("calibrated", .bool(true)),
      ("tensors", .array([obj([
        ("name", str("w")), ("weightShape", .array([num(32), num(64)])),
        ("scaleShape", .array([num(32), num(2)])), ("packedBytes", num(1023)), ("scaleBytes", num(64)),
      ])])),
    ])), "macaq_tensor_byte_mismatch")
  }

  @Test func evaluatesMixedPackAdmission() {
    let groot = expectOk(evaluateMixedPackAndRcoAdmission3380(obj([
      ("profile", str("groot_19b_a3b")), ("modelType", str("qwen3_5_moe")),
      ("mtpHeads", num(1)), ("effectiveBpw", num(6.0)),
    ])))
    #expect(groot.fidelityTier == "high_fidelity")
    #expect(groot.autonomousShellAllowed)
    let kquant = expectOk(evaluateMixedPackAndRcoAdmission3380(obj([
      ("profile", str("kquant_optiq")), ("quantFamily", str("kquant")), ("effectiveBpw", num(4.5)),
    ])))
    #expect(kquant.fidelityTier == "high_fidelity")
    let ling = obj([
      ("profile", str("ling_3_2_air_rco")), ("modelType", str("bailing_hybrid")),
      ("architecture", str("BailingMoeV3ForCausalLM")), ("routedBits", num(2)),
      ("trunkBits", num(8)), ("effectiveBpw", num(2.75)), ("numHiddenLayers", num(4)),
      ("expert_swiglu_limit_list", .array([num(7.0), num(7.0), num(6.5), num(6.5)])),
    ])
    let lingChat = expectOk(evaluateMixedPackAndRcoAdmission3380(ling))
    #expect(lingChat.fidelityTier == "sub_3bit_lossy")
    #expect(lingChat.requiresFidelityDisclosure)
    #expect(!lingChat.autonomousShellAllowed)
    expectErr(evaluateMixedPackAndRcoAdmission3380(withField(ling, "requestedAutonomousShell", .bool(true))),
              "sub3bit_autonomous_shell_blocked")
    expectErr(evaluateMixedPackAndRcoAdmission3380(withField(ling, "expert_swiglu_limit_list",
                                                             .array([num(7.0), num(-1), num(6.5), num(6.5)]))),
              "invalid_swiglu_limit_list")
  }

  @Test func parsesProjectsAndRoundTripsWebClick() {
    let vp = obj([
      ("logicalWidth", num(1512)), ("logicalHeight", num(982)), ("devicePixelRatio", num(2)),
      ("insetLeft", num(24)), ("insetTop", num(52)), ("scrollX", num(120)), ("scrollY", num(640)),
    ])
    let parsedTag = expectOk(parseHolo4WebClickPoint3380(str("<point>500, 250</point>")))
    #expect(parsedTag == .init(x: 500, y: 250))
    let proj = expectOk(projectHolo4PointToScreen3380(.array([num(500), num(250)]), vp))
    #expect(proj.contentX == 756)
    #expect(proj.contentY == 245.5)
    #expect(proj.logicalX == 780)
    #expect(proj.logicalY == 297.5)
    #expect(proj.documentX == 876)
    #expect(proj.documentY == 885.5)
    #expect(proj.physicalX == 1560)
    #expect(proj.physicalY == 595)
    #expect(proj.clickPixelX == 1560)
    #expect(proj.clickPixelY == 595)
    let box = expectOk(projectHolo4BoxToScreen3380(str("[100, 200, 600, 800]"), vp))
    #expect(abs(box.logicalWidthPx - 756) < 1e-9)
    #expect(abs(box.physicalWidthPx - 1512) < 1e-9)
    #expect(abs(box.center.contentX - 0.35 * 1512) < 1e-9)
    for pt in [(0.0, 0.0), (1000.0, 1000.0), (333.3, 666.7), (12.5, 987.25)] {
      for dpr in [1.0, 2.0, 2.5, 3.0] {
        let rt = expectOk(verifyHolo4WebClickRoundTrip3380(
          .array([num(pt.0), num(pt.1)]),
          withField(vp, "devicePixelRatio", num(dpr)), maxPhysicalSubPixelError: 0.5))
        #expect(rt.exactLogicalErrorPx <= 1e-9)
        #expect(rt.quantizedPhysicalErrorPx <= 0.5 + 1e-9)
      }
    }
    let docInv = expectOk(unprojectScreenPointToHolo4_3380(
      .init(space: .document, x: proj.documentX, y: proj.documentY), vp))
    #expect(abs(docInv.x - 500) < 1e-9)
    #expect(abs(docInv.y - 250) < 1e-9)
    expectErr(parseHolo4WebClickPoint3380(.array([num(.nan), num(500)])), "invalid_webclick_point")
    expectErr(parseHolo4WebClickPoint3380(.array([num(.infinity), num(500)])), "invalid_webclick_point")
    expectErr(parseHolo4WebClickPoint3380(.array([num(-0.01), num(500)])), "invalid_webclick_point")
    expectErr(parseHolo4WebClickPoint3380(.array([num(1000.01), num(500)])), "invalid_webclick_point")
    expectErr(parseHolo4WebClickPoint3380(str("not-a-coord")), "invalid_webclick_point")
    expectErr(parseHolo4WebClickBox3380(.array([num(600), num(100), num(400), num(200)])),
              "inverted_webclick_box")
    expectErr(parseHolo4WebClickBox3380(.array([num(100), num(100), num(100), num(200)]),
                                        requireNonEmptyArea: true), "degenerate_webclick_box")
    expectErr(unprojectScreenPointToHolo4_3380(.init(space: .logical, x: 10, y: 100), vp),
              "screen_point_outside_viewport")
  }
}
