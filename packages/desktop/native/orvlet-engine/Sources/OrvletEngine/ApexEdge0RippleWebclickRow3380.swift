// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of rows 3380/3386 (Apex-35B-V1.0 & Edge0-145B
// 1M-context MoE residency, Ricursive/Ripple-65B, macaq_mxfp4,
// Groot/KQuant/Ling-RCO admission, and Holo4 [0, 1000] WebClick
// grounding) in
// `packages/shared/src/wave-a4/apex-edge0-ripple-and-webclick-grounding.ts`.
// No networking or I/O. Inputs are JSON values, mirroring the TS
// `unknown`-typed contract surface.

import Foundation

enum ApexJSONValue3380: Equatable, Sendable {
  case null
  case bool(Bool)
  case number(Double)
  case string(String)
  case array([ApexJSONValue3380])
  case object([String: ApexJSONValue3380])
}

struct ApexContractFailure3380: Error, Equatable, Sendable {
  let code: String
  let message: String
}

enum ApexContractResult3380<Success: Equatable & Sendable>: Equatable, Sendable {
  case ok(Success)
  case failure(ApexContractFailure3380)
}

private func apexFail3380(_ code: String, _ message: String) -> ApexContractFailure3380 {
  ApexContractFailure3380(code: code, message: message)
}

private func apexAsRecord3380(_ value: ApexJSONValue3380?) -> [String: ApexJSONValue3380]? {
  guard case .object(let record)? = value else { return nil }
  return record
}

private func apexIsSafeInt3380(_ value: ApexJSONValue3380?, _ minimum: Int = 0) -> Bool {
  guard case .number(let number)? = value, number.isFinite, number == number.rounded(),
        number >= Double(minimum), number <= 9_007_199_254_740_991 else { return false }
  return true
}

private func apexIsFiniteNum3380(_ value: ApexJSONValue3380?) -> Bool {
  guard case .number(let number)? = value else { return false }
  return number.isFinite
}

private func apexNumber3380(_ value: ApexJSONValue3380?) -> Double? {
  guard case .number(let number)? = value else { return nil }
  return number
}

private func apexString3380(_ value: ApexJSONValue3380?) -> String? {
  guard case .string(let string)? = value else { return nil }
  return string
}

private func apexBool3380(_ value: ApexJSONValue3380?) -> Bool? {
  guard case .bool(let flag)? = value else { return nil }
  return flag
}

private func apexArray3380(_ value: ApexJSONValue3380?) -> [ApexJSONValue3380]? {
  guard case .array(let items)? = value else { return nil }
  return items
}

private func apexJSONFromSerialization3380(_ value: Any) -> ApexJSONValue3380 {
  if value is NSNull { return .null }
  if let string = value as? String { return .string(string) }
  if let array = value as? [Any] { return .array(array.map(apexJSONFromSerialization3380)) }
  if let object = value as? [String: Any] {
    return .object(object.mapValues(apexJSONFromSerialization3380))
  }
  if let number = value as? NSNumber {
    if String(cString: number.objCType) == "c" { return .bool(number.boolValue) }
    return .number(number.doubleValue)
  }
  return .null
}

private func apexParseJSON3380(_ text: String) -> ApexJSONValue3380? {
  guard let data = text.data(using: .utf8),
        let parsed = try? JSONSerialization.jsonObject(with: data) else { return nil }
  return apexJSONFromSerialization3380(parsed)
}

private let apexCommercialSpdx3380: Set<String> = ["Apache-2.0", "MIT", "BSD-3-Clause", "BSD-2-Clause"]

private func apexIsNoncommercial3380(_ text: String) -> Bool {
  guard let regex = try? NSRegularExpression(
    pattern: "gigachat|non[-_\\s]?commercial|cc-by-nc|research[-_\\s]?only",
    options: [.caseInsensitive]) else { return false }
  return regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
}

struct OneMillionMoESpec3380: Equatable, Sendable {
  let modelId: String
  let numLayers: Int
  let totalParamsB: Double
  let activeParamsB: Double?
  let maxPositionEmbeddings: Int
  let requiresVit: Bool
  let requiresPle: Bool
}

let oneMillionMoESpecs3380: [String: OneMillionMoESpec3380] = [
  "apex_35b_v1": .init(modelId: "Apex-35B-V1.0", numLayers: 40, totalParamsB: 35.95,
                       activeParamsB: 3.0, maxPositionEmbeddings: 1_048_576,
                       requiresVit: true, requiresPle: false),
  "edge0_145b": .init(modelId: "Edge0-145B", numLayers: 48, totalParamsB: 145,
                      activeParamsB: nil, maxPositionEmbeddings: 1_048_576,
                      requiresVit: false, requiresPle: true),
]

struct OneMillionMoEResidencyPlan3380: Equatable, Sendable {
  let modelKey: String
  let modelId: String
  let spdxLicense: String
  let numLayers: Int
  let requestedContextTokens: Int
  let maxContextAtCurrentUma: Int
  let residentWeightBytes: Int
  let vitWeightBytes: Int
  let pleBytes: Int
  let kvBytes: Int
  let scratchpadBytes: Int
  let totalResidentBytes: Int
  let availableUmaBytes: Int
  let headroomBytes: Int
  let pleShareRatio: Double
  let kvShareRatio: Double
}

func planOneMillionContextMoEResidency3380(_ manifestInput: ApexJSONValue3380,
                                           _ hardwareInput: ApexJSONValue3380)
  -> ApexContractResult3380<OneMillionMoEResidencyPlan3380> {
  guard let m = apexAsRecord3380(manifestInput), let h = apexAsRecord3380(hardwareInput) else {
    return .failure(apexFail3380("invalid_1m_moe_input", "Manifest and hardware descriptors must be objects"))
  }
  let rawName = (apexString3380(m["modelId"]) ?? "").trimmingCharacters(in: .whitespaces)
  let license = (apexString3380(m["spdxLicense"]) ?? "").trimmingCharacters(in: .whitespaces)
  if apexIsNoncommercial3380(rawName) || apexIsNoncommercial3380(license)
      || !apexCommercialSpdx3380.contains(license) {
    return .failure(apexFail3380("noncommercial_model_skipped", "Model rejected by commercial SPDX license gate"))
  }
  guard let key = apexString3380(m["modelKey"]), let spec = oneMillionMoESpecs3380[key] else {
    return .failure(apexFail3380("unsupported_1m_moe_model", "Expected apex_35b_v1 or edge0_145b"))
  }
  guard apexNumber3380(m["numHiddenLayers"]) == Double(spec.numLayers),
        apexNumber3380(m["maxPositionEmbeddings"]) == Double(spec.maxPositionEmbeddings) else {
    return .failure(apexFail3380("invalid_1m_moe_geometry",
                                 "Expected \(spec.numLayers)L and 1M context for \(spec.modelId)"))
  }
  guard let totalParams = apexNumber3380(m["totalParamsB"]), totalParams.isFinite,
        abs(totalParams - spec.totalParamsB) <= 0.05,
        let activeParams = apexNumber3380(m["activeParamsB"]), activeParams.isFinite,
        activeParams > 0, activeParams < totalParams,
        spec.activeParamsB == nil || abs(activeParams - spec.activeParamsB!) <= 0.05 else {
    return .failure(apexFail3380("invalid_1m_moe_params", "Invalid total/active parameter counts for \(spec.modelId)"))
  }
  let weightBytes = m["residentWeightBytes"]
  let vitBytes = m["vitWeightBytes"] ?? .number(0)
  let pleBytes = m["pleBytes"] ?? .number(0)
  let kvPerTok = m["kvBytesPerToken"]
  let scratchBytes = m["scratchpadBytes"] ?? .number(512 * 1024 * 1024)
  guard apexIsSafeInt3380(weightBytes, 1), apexIsSafeInt3380(vitBytes, 0),
        apexIsSafeInt3380(pleBytes, 0), apexIsSafeInt3380(kvPerTok, 1),
        apexIsSafeInt3380(scratchBytes, 0) else {
    return .failure(apexFail3380("invalid_1m_moe_bytes", "Invalid byte counts"))
  }
  let weight = Int(apexNumber3380(weightBytes)!)
  let vit = Int(apexNumber3380(vitBytes)!)
  let ple = Int(apexNumber3380(pleBytes)!)
  let kvTok = Int(apexNumber3380(kvPerTok)!)
  let scratch = Int(apexNumber3380(scratchBytes)!)
  if spec.requiresVit && vit <= 0 {
    return .failure(apexFail3380("missing_vit_residency", "Apex-35B-V1.0 requires positive vitWeightBytes"))
  }
  if spec.requiresPle && ple <= 0 {
    return .failure(apexFail3380("missing_ple_residency", "Edge0-145B requires positive pleBytes"))
  }
  let umaBytes = h["unifiedMemoryBytes"]
  let osReserve = h["osReserveBytes"]
  let minOsFloor = h["minOsReserveBytes"] ?? .number(8 * 1024 * 1024 * 1024)
  let reqCtx = h["requestedContextTokens"]
  guard apexIsSafeInt3380(umaBytes, 1), apexIsSafeInt3380(osReserve, 0),
        apexIsSafeInt3380(minOsFloor, 1), apexIsSafeInt3380(reqCtx, 1),
        Int(apexNumber3380(reqCtx)!) <= spec.maxPositionEmbeddings else {
    return .failure(apexFail3380("invalid_1m_hardware_or_context", "Invalid UMA/context"))
  }
  let uma = Int(apexNumber3380(umaBytes)!)
  let reserve = Int(apexNumber3380(osReserve)!)
  let floor = Int(apexNumber3380(minOsFloor)!)
  let requested = Int(apexNumber3380(reqCtx)!)
  if reserve < floor || reserve >= uma {
    return .failure(apexFail3380("os_reserve_floor_violated", "OS reserve below minimum floor"))
  }
  let availableUmaBytes = uma - reserve
  let fixedBytes = weight + vit + ple + scratch
  let kvBytes = requested * kvTok
  let totalResidentBytes = fixedBytes + kvBytes
  if totalResidentBytes > availableUmaBytes {
    return .failure(apexFail3380("insufficient_uma_for_1m_moe", "\(spec.modelId) exceeds available UMA"))
  }
  return .ok(.init(
    modelKey: key, modelId: rawName.isEmpty ? spec.modelId : rawName, spdxLicense: license,
    numLayers: spec.numLayers, requestedContextTokens: requested,
    maxContextAtCurrentUma: min(spec.maxPositionEmbeddings, (availableUmaBytes - fixedBytes) / kvTok),
    residentWeightBytes: weight, vitWeightBytes: vit, pleBytes: ple, kvBytes: kvBytes,
    scratchpadBytes: scratch, totalResidentBytes: totalResidentBytes,
    availableUmaBytes: availableUmaBytes, headroomBytes: availableUmaBytes - totalResidentBytes,
    pleShareRatio: Double(ple) / Double(totalResidentBytes),
    kvShareRatio: Double(kvBytes) / Double(totalResidentBytes)))
}

struct ValidatedRicursiveManifest3380: Equatable, Sendable {
  let modelType: String
  let architecture: String
  let spdxLicense: String
  let effectiveLayers: Int
  let hiddenSize: Int
  let maxPositionEmbeddings: Int
  let physicalBlocks: Int
  let loopCount: Int
  let kvBytesPerToken: Int
  let kvBytesAt2M: Int
}

func validateRicursiveManifest3380(_ configInput: ApexJSONValue3380)
  -> ApexContractResult3380<ValidatedRicursiveManifest3380> {
  guard let c = apexAsRecord3380(configInput) else {
    return .failure(apexFail3380("invalid_ricursive_manifest", "Ricursive manifest must be an object"))
  }
  guard apexString3380(c["model_type"]) == "ricursive" else {
    return .failure(apexFail3380("invalid_model_type", "Expected model_type 'ricursive'"))
  }
  guard let architectures = apexArray3380(c["architectures"]),
        architectures.contains(.string("RicursiveForCausalLM")) else {
    return .failure(apexFail3380("invalid_ricursive_architecture", "Requires 'RicursiveForCausalLM'"))
  }
  guard apexString3380(c["spdx_license"]) == "Apache-2.0" else {
    return .failure(apexFail3380("license_gate_rejected", "Ripple-65B requires Apache-2.0"))
  }
  guard apexNumber3380(c["num_hidden_layers"]) == 80, apexNumber3380(c["hidden_size"]) == 5120,
        apexNumber3380(c["max_position_embeddings"]) == 2_097_152 else {
    return .failure(apexFail3380("invalid_ricursive_geometry", "Requires 80L, hidden 5120, 2M ctx"))
  }
  guard let sched = apexAsRecord3380(c["recursive_schedule"]) else {
    return .failure(apexFail3380("missing_recursive_schedule", "recursive_schedule is required"))
  }
  let pre = sched["prelude_layers"]
  let body = sched["loop_body_layers"]
  let loops = sched["loop_count"]
  let epi = sched["epilogue_layers"]
  guard apexIsSafeInt3380(pre, 0), apexIsSafeInt3380(body, 1), apexIsSafeInt3380(loops, 1),
        apexIsSafeInt3380(epi, 0),
        Int(apexNumber3380(pre)!) + Int(apexNumber3380(body)!) * Int(apexNumber3380(loops)!)
          + Int(apexNumber3380(epi)!) == 80 else {
    return .failure(apexFail3380("invalid_recursive_schedule", "Recursive depth must equal 80"))
  }
  let preI = Int(apexNumber3380(pre)!), bodyI = Int(apexNumber3380(body)!), loopsI = Int(apexNumber3380(loops)!)
  if loopsI > 1 {
    guard let bindings = apexArray3380(sched["shared_block_bindings"]), bindings.count == bodyI else {
      return .failure(apexFail3380("invalid_shared_block_bindings", "Missing loop bindings"))
    }
    var seen = Set<Int>()
    for rawBind in bindings {
      guard let b = apexAsRecord3380(rawBind),
            apexIsSafeInt3380(b["physicalBlockId"], preI),
            Int(apexNumber3380(b["physicalBlockId"])!) < preI + bodyI,
            !seen.contains(Int(apexNumber3380(b["physicalBlockId"])!)),
            apexNumber3380(b["sharedAcrossIterations"]) == Double(loopsI),
            apexNumber3380(b["hiddenSize"]) == 5120 else {
        return .failure(apexFail3380("invalid_shared_block_bindings", "Shared block mismatch"))
      }
      seen.insert(Int(apexNumber3380(b["physicalBlockId"])!))
    }
  }
  let kvHeads = c["num_key_value_heads"]
  let headDim = c["head_dim"]
  let kvDtype = c["kv_dtype_bytes"] ?? .number(2)
  guard apexIsSafeInt3380(kvHeads, 1), apexIsSafeInt3380(headDim, 32),
        apexIsSafeInt3380(kvDtype, 1), Int(apexNumber3380(kvDtype)!) <= 4 else {
    return .failure(apexFail3380("invalid_ricursive_kv_geometry", "Invalid KV geometry"))
  }
  let kvBytesPerToken = 80 * 2 * Int(apexNumber3380(kvHeads)!) * Int(apexNumber3380(headDim)!)
    * Int(apexNumber3380(kvDtype)!)
  return .ok(.init(modelType: "ricursive", architecture: "RicursiveForCausalLM",
                   spdxLicense: "Apache-2.0", effectiveLayers: 80, hiddenSize: 5120,
                   maxPositionEmbeddings: 2_097_152, physicalBlocks: preI + bodyI + Int(apexNumber3380(epi)!),
                   loopCount: loopsI, kvBytesPerToken: kvBytesPerToken,
                   kvBytesAt2M: kvBytesPerToken * 2_097_152))
}

struct ValidatedMacaqMxfp4Manifest3380: Equatable, Sendable {
  let quantMethod: String
  let bits: Int
  let activationBits: Int
  let groupSize: Int
  let scaleFormat: String
  let trustRemoteCode: Bool
  let tensorCount: Int
  let totalElements: Int
  let totalPackedBytes: Int
  let totalScaleBytes: Int
  let effectiveBitsPerWeight: Double
}

func validateMacaqMxfp4Manifest3380(_ input: ApexJSONValue3380)
  -> ApexContractResult3380<ValidatedMacaqMxfp4Manifest3380> {
  guard let m = apexAsRecord3380(input) else {
    return .failure(apexFail3380("invalid_macaq_manifest", "macaq_mxfp4 manifest must be an object"))
  }
  guard apexString3380(m["quant_method"]) == "macaq_mxfp4" else {
    return .failure(apexFail3380("invalid_quant_method", "Expected quant_method 'macaq_mxfp4'"))
  }
  guard apexNumber3380(m["bits"]) == 4, apexNumber3380(m["activationBits"]) == 16,
        apexNumber3380(m["group_size"]) == 32 else {
    return .failure(apexFail3380("invalid_macaq_mxfp4_params",
                                 "macaq_mxfp4 requires W4A16 (bits=4, activationBits=16, group_size=32)"))
  }
  guard apexBool3380(m["trust_remote_code"]) == false else {
    return .failure(apexFail3380("trust_remote_code_forbidden", "Must load with trust_remote_code=false"))
  }
  guard let scaleFormat = apexString3380(m["scaleFormat"]), scaleFormat == "e8m0" || scaleFormat == "ue8m0" else {
    return .failure(apexFail3380("invalid_mxfp4_scale_format", "Requires e8m0/ue8m0 scales"))
  }
  guard apexBool3380(m["calibrated"]) == true else {
    return .failure(apexFail3380("uncalibrated_macaq_checkpoint", "macaq_mxfp4 checkpoint must be calibrated"))
  }
  guard let tensors = apexArray3380(m["tensors"]), !tensors.isEmpty else {
    return .failure(apexFail3380("empty_macaq_tensors", "Requires >= 1 tensor descriptor"))
  }
  var seen = Set<String>()
  var totalElements = 0, totalPackedBytes = 0, totalScaleBytes = 0
  for raw in tensors {
    guard let t = apexAsRecord3380(raw), let rawName = apexString3380(t["name"]) else {
      return .failure(apexFail3380("invalid_macaq_tensor_name", "Tensor names must be unique non-empty strings"))
    }
    let name = rawName.trimmingCharacters(in: .whitespaces)
    guard !name.isEmpty, !seen.contains(name) else {
      return .failure(apexFail3380("invalid_macaq_tensor_name", "Tensor names must be unique non-empty strings"))
    }
    seen.insert(name)
    guard let ws = apexArray3380(t["weightShape"]), ws.count == 2,
          apexIsSafeInt3380(ws[0], 1), apexIsSafeInt3380(ws[1], 32),
          Int(apexNumber3380(ws[1])!) % 32 == 0 else {
      return .failure(apexFail3380("invalid_macaq_weight_shape",
                                   "Weight shape for '\(name)' must have cols divisible by 32"))
    }
    let rows = Int(apexNumber3380(ws[0])!), cols = Int(apexNumber3380(ws[1])!)
    let groups = cols / 32
    let expectedPacked = rows * (cols / 2)
    let expectedScale = rows * groups
    guard let ss = apexArray3380(t["scaleShape"]), ss.count == 2,
          apexNumber3380(ss[0]) == Double(rows), apexNumber3380(ss[1]) == Double(groups),
          apexNumber3380(t["packedBytes"]) == Double(expectedPacked),
          apexNumber3380(t["scaleBytes"]) == Double(expectedScale) else {
      return .failure(apexFail3380("macaq_tensor_byte_mismatch",
                                   "Packed/scale metadata mismatch on tensor '\(name)'"))
    }
    totalElements += rows * cols
    totalPackedBytes += expectedPacked
    totalScaleBytes += expectedScale
  }
  return .ok(.init(quantMethod: "macaq_mxfp4", bits: 4, activationBits: 16, groupSize: 32,
                   scaleFormat: scaleFormat, trustRemoteCode: false, tensorCount: tensors.count,
                   totalElements: totalElements, totalPackedBytes: totalPackedBytes,
                   totalScaleBytes: totalScaleBytes,
                   effectiveBitsPerWeight: Double(8 * (totalPackedBytes + totalScaleBytes)) / Double(totalElements)))
}

struct MixedPackAdmission3380: Equatable, Sendable {
  let profile: String
  let effectiveBpw: Double
  let fidelityTier: String
  let requiresFidelityDisclosure: Bool
  let autonomousShellAllowed: Bool
  let disclosures: [String]
}

func evaluateMixedPackAndRcoAdmission3380(_ input: ApexJSONValue3380)
  -> ApexContractResult3380<MixedPackAdmission3380> {
  guard let p = apexAsRecord3380(input) else {
    return .failure(apexFail3380("invalid_pack_input", "Pack descriptor must be an object"))
  }
  guard let profile = apexString3380(p["profile"]),
        profile == "groot_19b_a3b" || profile == "kquant_optiq" || profile == "ling_3_2_air_rco" else {
    return .failure(apexFail3380("unsupported_pack_profile",
                                 "Expected groot_19b_a3b, kquant_optiq, or ling_3_2_air_rco"))
  }
  guard let bpw = apexNumber3380(p["effectiveBpw"]), bpw.isFinite, bpw > 0, bpw <= 16 else {
    return .failure(apexFail3380("invalid_effective_bpw", "effectiveBpw must be in (0, 16]"))
  }
  var disclosures: [String] = []
  if profile == "groot_19b_a3b" {
    guard apexString3380(p["modelType"]) == "qwen3_5_moe", apexIsSafeInt3380(p["mtpHeads"], 1) else {
      return .failure(apexFail3380("invalid_groot_profile", "Groot requires qwen3_5_moe + MTP"))
    }
  } else if profile == "kquant_optiq" {
    guard let family = apexString3380(p["quantFamily"]), family == "kquant" || family == "optiq" else {
      return .failure(apexFail3380("invalid_kquant_optiq_family", "Expected kquant or optiq"))
    }
  } else {
    guard apexString3380(p["modelType"]) == "bailing_hybrid",
          apexString3380(p["architecture"]) == "BailingMoeV3ForCausalLM",
          apexNumber3380(p["routedBits"]) == 2, apexNumber3380(p["trunkBits"]) == 8,
          bpw >= 2.5, bpw < 3.0 else {
      return .failure(apexFail3380("invalid_ling_rco_profile",
                                   "Ling-3.2-air RCO requires bailing_hybrid 2-bit routed + 8-bit trunk (~2.75 bpw)"))
    }
    guard apexIsSafeInt3380(p["numHiddenLayers"], 1),
          let limits = apexArray3380(p["expert_swiglu_limit_list"]),
          limits.count == Int(apexNumber3380(p["numHiddenLayers"])!),
          limits.allSatisfy({ apexIsFiniteNum3380($0) && apexNumber3380($0)! > 0 }) else {
      return .failure(apexFail3380("invalid_swiglu_limit_list",
                                   "Requires positive finite expert_swiglu_limit_list per layer"))
    }
    disclosures.append("Ling-3.2-air RCO 2.75bpw sub-3-bit compression exhibits long-context and terminal fidelity degradation.")
  }
  var fidelityTier = "high_fidelity"
  var requiresFidelityDisclosure = false
  var autonomousShellAllowed = true
  if bpw < 3.0 {
    fidelityTier = "sub_3bit_lossy"
    requiresFidelityDisclosure = true
    autonomousShellAllowed = apexBool3380(p["verifiedTerminalBakeOffPassed"]) == true
    disclosures.append("Sub-3-bit checkpoint blocked from autonomous shell editing without verified terminal bake-off evidence.")
    if apexBool3380(p["requestedAutonomousShell"]) == true && !autonomousShellAllowed {
      return .failure(apexFail3380("sub3bit_autonomous_shell_blocked",
                                   "Autonomous shell denied for unverified sub-3-bit checkpoint"))
    }
  } else if bpw < 4.0 {
    fidelityTier = "moderate_caution"
    requiresFidelityDisclosure = true
    disclosures.append("3.0-4.0 bpw pack requires fidelity disclosure prior to high-risk shell execution.")
  }
  return .ok(.init(profile: profile, effectiveBpw: bpw, fidelityTier: fidelityTier,
                   requiresFidelityDisclosure: requiresFidelityDisclosure,
                   autonomousShellAllowed: autonomousShellAllowed, disclosures: disclosures))
}

struct Holo4Point3380: Equatable, Sendable {
  let x: Double
  let y: Double
}

struct Holo4Box3380: Equatable, Sendable {
  let x1: Double
  let y1: Double
  let x2: Double
  let y2: Double
  let center: Holo4Point3380
}

struct Holo4Viewport3380: Equatable, Sendable {
  let logicalWidth: Double
  let logicalHeight: Double
  let devicePixelRatio: Double
  let insetLeft: Double
  let insetTop: Double
  let scrollX: Double
  let scrollY: Double
}

struct ProjectedScreenPoint3380: Equatable, Sendable {
  let contentX: Double
  let contentY: Double
  let logicalX: Double
  let logicalY: Double
  let documentX: Double
  let documentY: Double
  let physicalX: Double
  let physicalY: Double
  let clickPixelX: Int
  let clickPixelY: Int
}

private func apexInWebClickRange3380(_ value: ApexJSONValue3380?) -> Bool {
  guard let number = apexNumber3380(value) else { return false }
  return number.isFinite && number >= 0 && number <= 1000
}

private func apexNormZero3380(_ number: Double) -> Double { number == 0 ? 0 : number }

private func apexSnapEndpoint3380(_ number: Double) -> Double {
  if abs(number) <= 1e-9 { return 0 }
  if abs(number - 1000) <= 1e-9 { return 1000 }
  return number
}

private func apexExtractCoordArray3380(_ raw: ApexJSONValue3380, _ expectedLen: Int) -> [Double]? {
  if case .array(let items) = raw {
    guard items.count == expectedLen, items.allSatisfy({ apexInWebClickRange3380($0) }) else { return nil }
    return items.map { apexNormZero3380(apexNumber3380($0)!) }
  }
  if case .string(let text) = raw {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= 128 else { return nil }
    var inner = trimmed
    if let range = inner.range(of: "^<(?:point|box)>\\s*", options: [.regularExpression], locale: nil) {
      inner.removeSubrange(range)
    }
    if let range = inner.range(of: "\\s*</(?:point|box)>$", options: [.regularExpression], locale: nil) {
      inner.removeSubrange(range)
    }
    inner = inner.trimmingCharacters(in: .whitespacesAndNewlines)
    if inner.hasPrefix("[") && inner.hasSuffix("]") {
      guard let parsed = apexParseJSON3380(inner), case .array(let items) = parsed,
            items.count == expectedLen, items.allSatisfy({ apexInWebClickRange3380($0) }) else { return nil }
      return items.map { apexNormZero3380(apexNumber3380($0)!) }
    }
    var stripped = inner
    if stripped.hasPrefix("(") && stripped.hasSuffix(")") {
      stripped = String(stripped.dropFirst().dropLast())
    }
    let parts = stripped.split(separator: ",", omittingEmptySubsequences: false)
      .map { $0.trimmingCharacters(in: .whitespaces) }
    guard parts.count == expectedLen,
          parts.allSatisfy({ $0.range(of: "^[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)$", options: [.regularExpression]) != nil }) else {
      return nil
    }
    let nums = parts.compactMap(Double.init)
    guard nums.count == expectedLen, nums.allSatisfy({ $0.isFinite && $0 >= 0 && $0 <= 1000 }) else { return nil }
    return nums.map(apexNormZero3380)
  }
  guard let record = apexAsRecord3380(raw) else { return nil }
  let vals: [ApexJSONValue3380?]
  if expectedLen == 2 {
    vals = [record["x"], record["y"]]
  } else {
    vals = [record["x1"], record["y1"], record["x2"], record["y2"]]
  }
  guard vals.allSatisfy({ apexInWebClickRange3380($0) }) else { return nil }
  return vals.map { apexNormZero3380(apexNumber3380($0)!) }
}

func parseHolo4WebClickPoint3380(_ raw: ApexJSONValue3380)
  -> ApexContractResult3380<Holo4Point3380> {
  guard let nums = apexExtractCoordArray3380(raw, 2) else {
    return .failure(apexFail3380("invalid_webclick_point", "Invalid [0, 1000] point"))
  }
  return .ok(.init(x: nums[0], y: nums[1]))
}

func parseHolo4WebClickBox3380(_ raw: ApexJSONValue3380, requireNonEmptyArea: Bool = false)
  -> ApexContractResult3380<Holo4Box3380> {
  guard let nums = apexExtractCoordArray3380(raw, 4) else {
    return .failure(apexFail3380("invalid_webclick_box", "Invalid [0, 1000] bounding box"))
  }
  let x1 = nums[0], y1 = nums[1], x2 = nums[2], y2 = nums[3]
  if x1 > x2 || y1 > y2 {
    return .failure(apexFail3380("inverted_webclick_box", "WebClick box requires x1 <= x2 and y1 <= y2"))
  }
  if requireNonEmptyArea && (x1 == x2 || y1 == y2) {
    return .failure(apexFail3380("degenerate_webclick_box", "Box area must be > 0"))
  }
  return .ok(.init(x1: x1, y1: y1, x2: x2, y2: y2, center: .init(x: (x1 + x2) / 2, y: (y1 + y2) / 2)))
}

private func apexValidateViewport3380(_ raw: ApexJSONValue3380)
  -> ApexContractResult3380<Holo4Viewport3380> {
  guard let v = apexAsRecord3380(raw) else {
    return .failure(apexFail3380("invalid_viewport", "Viewport must be an object"))
  }
  let logicalWidth = apexNumber3380(v["logicalWidth"])
  let logicalHeight = apexNumber3380(v["logicalHeight"])
  let dpr = apexNumber3380(v["devicePixelRatio"])
  let insetLeft = apexNumber3380(v["insetLeft"]) ?? 0
  let insetTop = apexNumber3380(v["insetTop"]) ?? 0
  let scrollX = apexNumber3380(v["scrollX"]) ?? 0
  let scrollY = apexNumber3380(v["scrollY"]) ?? 0
  guard let logicalWidth, logicalWidth.isFinite, logicalWidth > 0,
        let logicalHeight, logicalHeight.isFinite, logicalHeight > 0,
        let dpr, dpr.isFinite, dpr > 0,
        insetLeft.isFinite, insetLeft >= 0, insetTop.isFinite, insetTop >= 0,
        scrollX.isFinite, scrollX >= 0, scrollY.isFinite, scrollY >= 0 else {
    return .failure(apexFail3380("invalid_viewport",
                                 "Viewport dimensions and DPR must be > 0; insets and scroll must be >= 0"))
  }
  return .ok(.init(logicalWidth: logicalWidth, logicalHeight: logicalHeight, devicePixelRatio: dpr,
                   insetLeft: insetLeft, insetTop: insetTop, scrollX: scrollX, scrollY: scrollY))
}

private func apexClampClickPixel3380(_ physical: Double, _ minPhys: Double, _ maxPhys: Double) -> Int {
  let lo = Int(ceil(minPhys - 1e-9))
  let hi = Int(floor(maxPhys + 1e-9))
  return hi >= lo ? min(hi, max(lo, Int(physical.rounded()))) : Int(physical.rounded())
}

func projectHolo4PointToScreen3380(_ pointInput: ApexJSONValue3380, _ viewportInput: ApexJSONValue3380)
  -> ApexContractResult3380<ProjectedScreenPoint3380> {
  let point: Holo4Point3380
  switch parseHolo4WebClickPoint3380(pointInput) {
  case .failure(let failure): return .failure(failure)
  case .ok(let value): point = value
  }
  let vp: Holo4Viewport3380
  switch apexValidateViewport3380(viewportInput) {
  case .failure(let failure): return .failure(failure)
  case .ok(let value): vp = value
  }
  let contentX = (point.x / 1000) * vp.logicalWidth
  let contentY = (point.y / 1000) * vp.logicalHeight
  let logicalX = vp.insetLeft + contentX
  let logicalY = vp.insetTop + contentY
  let physicalX = logicalX * vp.devicePixelRatio
  let physicalY = logicalY * vp.devicePixelRatio
  return .ok(.init(
    contentX: contentX, contentY: contentY, logicalX: logicalX, logicalY: logicalY,
    documentX: vp.scrollX + contentX, documentY: vp.scrollY + contentY,
    physicalX: physicalX, physicalY: physicalY,
    clickPixelX: apexClampClickPixel3380(physicalX, vp.insetLeft * vp.devicePixelRatio,
                                         (vp.insetLeft + vp.logicalWidth) * vp.devicePixelRatio),
    clickPixelY: apexClampClickPixel3380(physicalY, vp.insetTop * vp.devicePixelRatio,
                                         (vp.insetTop + vp.logicalHeight) * vp.devicePixelRatio)))
}

struct Holo4BoxProjection3380: Equatable, Sendable {
  let topLeft: ProjectedScreenPoint3380
  let bottomRight: ProjectedScreenPoint3380
  let center: ProjectedScreenPoint3380
  let logicalWidthPx: Double
  let logicalHeightPx: Double
  let physicalWidthPx: Double
  let physicalHeightPx: Double
}

func projectHolo4BoxToScreen3380(_ boxInput: ApexJSONValue3380, _ viewportInput: ApexJSONValue3380)
  -> ApexContractResult3380<Holo4BoxProjection3380> {
  let box: Holo4Box3380
  switch parseHolo4WebClickBox3380(boxInput) {
  case .failure(let failure): return .failure(failure)
  case .ok(let value): box = value
  }
  let tl: ProjectedScreenPoint3380
  switch projectHolo4PointToScreen3380(.array([.number(box.x1), .number(box.y1)]), viewportInput) {
  case .failure(let failure): return .failure(failure)
  case .ok(let value): tl = value
  }
  let br: ProjectedScreenPoint3380
  switch projectHolo4PointToScreen3380(.array([.number(box.x2), .number(box.y2)]), viewportInput) {
  case .failure(let failure): return .failure(failure)
  case .ok(let value): br = value
  }
  let ctr: ProjectedScreenPoint3380
  switch projectHolo4PointToScreen3380(.array([.number(box.center.x), .number(box.center.y)]), viewportInput) {
  case .failure(let failure): return .failure(failure)
  case .ok(let value): ctr = value
  }
  return .ok(.init(topLeft: tl, bottomRight: br, center: ctr,
                   logicalWidthPx: br.logicalX - tl.logicalX,
                   logicalHeightPx: br.logicalY - tl.logicalY,
                   physicalWidthPx: br.physicalX - tl.physicalX,
                   physicalHeightPx: br.physicalY - tl.physicalY))
}

enum Holo4ScreenSpace3380: String, Equatable, Sendable {
  case logical, physical, document
}

struct Holo4ScreenInput3380: Equatable, Sendable {
  let space: Holo4ScreenSpace3380
  let x: Double
  let y: Double
}

func unprojectScreenPointToHolo4_3380(_ screenInput: Holo4ScreenInput3380,
                                      _ viewportInput: ApexJSONValue3380)
  -> ApexContractResult3380<Holo4Point3380> {
  let vp: Holo4Viewport3380
  switch apexValidateViewport3380(viewportInput) {
  case .failure(let failure): return .failure(failure)
  case .ok(let value): vp = value
  }
  guard screenInput.x.isFinite, screenInput.y.isFinite else {
    return .failure(apexFail3380("invalid_screen_coordinates", "Coordinates must be finite"))
  }
  let contentX: Double
  let contentY: Double
  switch screenInput.space {
  case .physical:
    contentX = screenInput.x / vp.devicePixelRatio - vp.insetLeft
    contentY = screenInput.y / vp.devicePixelRatio - vp.insetTop
  case .document:
    contentX = screenInput.x - vp.scrollX
    contentY = screenInput.y - vp.scrollY
  case .logical:
    contentX = screenInput.x - vp.insetLeft
    contentY = screenInput.y - vp.insetTop
  }
  let nx = apexSnapEndpoint3380((contentX / vp.logicalWidth) * 1000)
  let ny = apexSnapEndpoint3380((contentY / vp.logicalHeight) * 1000)
  guard nx >= 0, nx <= 1000, ny >= 0, ny <= 1000 else {
    return .failure(apexFail3380("screen_point_outside_viewport", "Outside [0, 1000] bounds"))
  }
  return .ok(.init(x: apexNormZero3380(nx), y: apexNormZero3380(ny)))
}

struct Holo4RoundTrip3380: Equatable, Sendable {
  let exactRoundTripPoint: Holo4Point3380
  let quantizedRoundTripPoint: Holo4Point3380
  let exactLogicalErrorPx: Double
  let quantizedPhysicalErrorPx: Double
}

func verifyHolo4WebClickRoundTrip3380(_ pointInput: ApexJSONValue3380,
                                      _ viewportInput: ApexJSONValue3380,
                                      maxPhysicalSubPixelError: Double = 0.5)
  -> ApexContractResult3380<Holo4RoundTrip3380> {
  guard maxPhysicalSubPixelError.isFinite, maxPhysicalSubPixelError >= 0 else {
    return .failure(apexFail3380("invalid_subpixel_bound", "Bound must be >= 0"))
  }
  let proj: ProjectedScreenPoint3380
  switch projectHolo4PointToScreen3380(pointInput, viewportInput) {
  case .failure(let failure): return .failure(failure)
  case .ok(let value): proj = value
  }
  let exactInv: Holo4Point3380
  switch unprojectScreenPointToHolo4_3380(
    .init(space: .physical, x: proj.physicalX, y: proj.physicalY), viewportInput) {
  case .failure(let failure): return .failure(failure)
  case .ok(let value): exactInv = value
  }
  let exactReproj: ProjectedScreenPoint3380
  switch projectHolo4PointToScreen3380(.array([.number(exactInv.x), .number(exactInv.y)]), viewportInput) {
  case .failure(let failure): return .failure(failure)
  case .ok(let value): exactReproj = value
  }
  let quantInv: Holo4Point3380
  switch unprojectScreenPointToHolo4_3380(
    .init(space: .physical, x: Double(proj.clickPixelX), y: Double(proj.clickPixelY)), viewportInput) {
  case .failure(let failure): return .failure(failure)
  case .ok(let value): quantInv = value
  }
  let quantReproj: ProjectedScreenPoint3380
  switch projectHolo4PointToScreen3380(.array([.number(quantInv.x), .number(quantInv.y)]), viewportInput) {
  case .failure(let failure): return .failure(failure)
  case .ok(let value): quantReproj = value
  }
  let exactLogicalErrorPx = hypot(exactReproj.logicalX - proj.logicalX, exactReproj.logicalY - proj.logicalY)
  let quantizedPhysicalErrorPx = max(abs(quantReproj.physicalX - proj.physicalX),
                                     abs(quantReproj.physicalY - proj.physicalY))
  if exactLogicalErrorPx > 1e-9 || quantizedPhysicalErrorPx > maxPhysicalSubPixelError + 1e-9 {
    return .failure(apexFail3380("round_trip_subpixel_bound_exceeded",
                                 "Round-trip error \(quantizedPhysicalErrorPx)px exceeds \(maxPhysicalSubPixelError)px"))
  }
  return .ok(.init(exactRoundTripPoint: exactInv, quantizedRoundTripPoint: quantInv,
                   exactLogicalErrorPx: exactLogicalErrorPx,
                   quantizedPhysicalErrorPx: quantizedPhysicalErrorPx))
}
