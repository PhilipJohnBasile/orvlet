// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of row 3389 (Raon-1 Mini / Nano contracts) in
// `packages/shared/src/wave-a4/raon1-mini-and-nano-contracts.ts`.
// No networking or I/O. Inputs are JSON values, mirroring the TS
// `unknown`-typed contract surface.

import Foundation

enum RaonJSONValue3389: Equatable, Sendable {
  case null
  case bool(Bool)
  case number(Double)
  case string(String)
  case array([RaonJSONValue3389])
  case object([String: RaonJSONValue3389])
}

struct RaonContractFailure3389: Error, Equatable, Sendable {
  let code: String
  let message: String
}

enum RaonContractResult3389<Success: Equatable & Sendable>: Equatable, Sendable {
  case ok(Success)
  case failure(RaonContractFailure3389)
}

private func raonFail3389(_ code: String, _ message: String) -> RaonContractFailure3389 {
  RaonContractFailure3389(code: code, message: message)
}

private func raonAsRecord3389(_ value: RaonJSONValue3389?) -> [String: RaonJSONValue3389]? {
  guard case .object(let record)? = value else { return nil }
  return record
}

private func raonIsSafeInt3389(_ value: RaonJSONValue3389?, _ minimum: Int = 0) -> Bool {
  guard case .number(let number)? = value, number.isFinite, number == number.rounded(),
        number >= Double(minimum), number <= 9_007_199_254_740_991 else { return false }
  return true
}

private func raonIsFiniteNum3389(_ value: RaonJSONValue3389?) -> Bool {
  guard case .number(let number)? = value else { return false }
  return number.isFinite
}

private func raonNumber3389(_ value: RaonJSONValue3389?) -> Double? {
  guard case .number(let number)? = value else { return nil }
  return number
}

private func raonString3389(_ value: RaonJSONValue3389?) -> String? {
  guard case .string(let string)? = value else { return nil }
  return string
}

private func raonJSONEquals3389(_ lhs: RaonJSONValue3389?, _ rhs: RaonJSONValue3389) -> Bool {
  lhs == rhs
}

private func raonJSONFromSerialization3389(_ value: Any) -> RaonJSONValue3389 {
  if value is NSNull { return .null }
  if let string = value as? String { return .string(string) }
  if let array = value as? [Any] { return .array(array.map(raonJSONFromSerialization3389)) }
  if let object = value as? [String: Any] {
    return .object(object.mapValues(raonJSONFromSerialization3389))
  }
  if let number = value as? NSNumber {
    if String(cString: number.objCType) == "c" { return .bool(number.boolValue) }
    return .number(number.doubleValue)
  }
  return .null
}

private func raonParseJSON3389(_ text: String) -> RaonJSONValue3389? {
  guard let data = text.data(using: .utf8),
        let parsed = try? JSONSerialization.jsonObject(with: data) else { return nil }
  return raonJSONFromSerialization3389(parsed)
}

private func raonJSONNumberText3389(_ number: Double) -> String {
  if !number.isFinite { return "null" }
  if number == 0 { return "0" }
  if number == number.rounded(), abs(number) < 1e15 { return String(Int(number)) }
  return String(number)
}

private func raonCanonicalJSON3389(_ value: RaonJSONValue3389) -> String {
  switch value {
  case .null: return "null"
  case .bool(let flag): return flag ? "true" : "false"
  case .number(let number): return raonJSONNumberText3389(number)
  case .string(let string):
    return "\"" + string.replacingOccurrences(of: "\\", with: "\\\\")
      .replacingOccurrences(of: "\"", with: "\\\"")
      .replacingOccurrences(of: "\n", with: "\\n")
      .replacingOccurrences(of: "\r", with: "\\r")
      .replacingOccurrences(of: "\t", with: "\\t") + "\""
  case .array(let items): return "[" + items.map(raonCanonicalJSON3389).joined(separator: ",") + "]"
  case .object(let record):
    return "{" + record.keys.sorted().map { key in
      "\"\(key)\":\(raonCanonicalJSON3389(record[key]!))"
    }.joined(separator: ",") + "}"
  }
}

let raon1MiniSpec3389: [String: RaonJSONValue3389] = [
  "hiddenSize": .number(2560), "maxPositionEmbeddings": .number(262_144),
  "kvLoraRank": .number(512), "qLoraRank": .number(576),
  "situBeta": .number(4.0), "situLinearBeta": .number(25.0),
  "routedExperts": .number(128), "activeExpertsPerToken": .number(6),
  "sharedExperts": .number(1),
]

let raonReasoningEffortAlphas3389: [String: Double] = [
  "none": 0, "low": 0.3, "medium": 0.1, "high": 0.05, "xhigh": 0.02, "max": 0,
]

let raonNanoOsHeadroomFloorGiB3389: [Int: Double] = [8: 2.5, 16: 4.0, 24: 5.0, 36: 6.0]

struct ValidatedDflashDrafter3389: Equatable, Sendable {
  let targetLayerIds: [Int]
  let targetStreamsPerLayer: Int
  let targetFeatureSize: Int
  let swaWindowSize: Int
  let ropeTheta: Int
}

struct ValidatedRaon1MiniManifest3389: Equatable, Sendable {
  let modelType: String
  let spdxLicense: String
  let numHiddenLayers: Int
  let mlaLayerCount: Int
  let rdaLayerCount: Int
  let nopeLayerIds: [Int]
  let maxPositionEmbeddings: Int
  let dflash: ValidatedDflashDrafter3389?
}

private let raonTargetExactInvariants3389: [(String, RaonJSONValue3389)] = [
  ("hidden_size", .number(2560)), ("max_position_embeddings", .number(262_144)),
  ("kv_lora_rank", .number(512)), ("q_lora_rank", .number(576)),
  ("mla_use_nope", .bool(true)), ("mla_use_output_gate", .bool(true)),
  ("rda_separate_erase_write_gates", .bool(true)),
  ("hidden_act", .string("situ")), ("activation_situ_beta", .number(4.0)),
  ("activation_situ_linear_beta", .number(25.0)),
  ("n_routed_experts", .number(128)), ("num_experts_per_tok", .number(6)),
  ("n_shared_experts", .number(1)), ("scoring_func", .string("sigmoid")),
]

private func validateDflashDrafter3389(_ raw: RaonJSONValue3389,
                                       _ numTargetLayers: Int)
  -> RaonContractResult3389<ValidatedDflashDrafter3389> {
  guard let d = raonAsRecord3389(raw) else {
    return .failure(raonFail3389("invalid_dflash_manifest", "DFlash2 manifest must be an object"))
  }
  guard raonString3389(d["spdx_license"]) == "Apache-2.0" else {
    return .failure(raonFail3389("license_gate_rejected", "DFlash2 requires Apache-2.0"))
  }
  let nested = raonAsRecord3389(d["dflash_config"])
  guard raonNumber3389(d["target_streams_per_layer"]) == 4 else {
    return .failure(raonFail3389("invalid_dflash_streams", "Requires 4 streams/layer"))
  }
  guard raonNumber3389(d["hidden_size"]) == 2560 else {
    return .failure(raonFail3389("invalid_dflash_hidden_size", "DFlash2 hidden_size must equal 2560"))
  }
  guard case .array(let tapRaw)? = d["target_layer_ids"], tapRaw.count == 5 else {
    return .failure(raonFail3389("invalid_dflash_tap_layers", "DFlash2 requires 5 tapped target layers"))
  }
  var tapIds: [Int] = []
  var prev = -1
  for item in tapRaw {
    guard raonIsSafeInt3389(item, 0), let id = raonNumber3389(item), id < Double(numTargetLayers),
          id > Double(prev) else {
      return .failure(raonFail3389("invalid_dflash_tap_layers",
                                   "target_layer_ids must be strictly increasing valid indices"))
    }
    tapIds.append(Int(id))
    prev = Int(id)
  }
  let tapWidth = tapIds.count * 4 * 2560
  guard tapWidth == 51_200, raonNumber3389(d["target_feature_size"]) == Double(tapWidth) else {
    return .failure(raonFail3389("invalid_dflash_tap_width", "DFlash2 tap width must equal 51_200 (5 x 4 x 2560)"))
  }
  guard raonNumber3389(d["sliding_window"]) == 2048,
        nested != nil, raonNumber3389(nested?["swa_window_size"]) == 2048 else {
    return .failure(raonFail3389("invalid_dflash_swa_window",
                                 "DFlash2 sliding_window and swa_window_size must equal 2048"))
  }
  guard raonNumber3389(d["rope_theta"]) == 10_000_000 else {
    return .failure(raonFail3389("invalid_dflash_rope_theta",
                                 "Released Raon DFlash2 drafter requires RoPE theta === 10_000_000"))
  }
  return .ok(.init(targetLayerIds: tapIds, targetStreamsPerLayer: 4, targetFeatureSize: 51_200,
                   swaWindowSize: 2048, ropeTheta: 10_000_000))
}

func validateRaon1MiniManifest3389(_ targetConfig: RaonJSONValue3389,
                                   dflashConfig: RaonJSONValue3389? = nil)
  -> RaonContractResult3389<ValidatedRaon1MiniManifest3389> {
  guard let t = raonAsRecord3389(targetConfig) else {
    return .failure(raonFail3389("invalid_target_manifest", "Target manifest must be an object"))
  }
  guard raonString3389(t["model_type"]) == "raon1_mini" else {
    return .failure(raonFail3389("invalid_model_type", "Expected model_type 'raon1_mini'"))
  }
  guard raonString3389(t["spdx_license"]) == "Apache-2.0" else {
    return .failure(raonFail3389("license_gate_rejected", "Raon-1 Mini requires Apache-2.0"))
  }
  guard raonIsSafeInt3389(t["num_hidden_layers"], 5), let numLayers = raonNumber3389(t["num_hidden_layers"]) else {
    return .failure(raonFail3389("invalid_layer_count", "num_hidden_layers must be an integer >= 5"))
  }
  for (key, expected) in raonTargetExactInvariants3389 {
    guard raonJSONEquals3389(t[key], expected) else {
      return .failure(raonFail3389("invalid_raon1_mini_geometry", "Expected \(key) === \(expected)"))
    }
  }
  guard case .array(let layerTypes)? = t["layer_types"], layerTypes.count == Int(numLayers),
        case .array(let nopeRaw)? = t["nope_layer_ids"] else {
    return .failure(raonFail3389("invalid_nope_layer_schedule",
                                 "layer_types and nope_layer_ids must match num_hidden_layers"))
  }
  var mlaIds: [Int] = []
  var rdaLayerCount = 0
  for (i, kind) in layerTypes.enumerated() {
    if kind == .string("mla") { mlaIds.append(i) }
    else if kind == .string("rda") { rdaLayerCount += 1 }
    else {
      return .failure(raonFail3389("invalid_layer_type", "Unsupported Raon layer type at index \(i)"))
    }
  }
  var nopeIds: [Int] = []
  for item in nopeRaw {
    guard let id = raonNumber3389(item), id == id.rounded() else {
      return .failure(raonFail3389("invalid_nope_layer_schedule",
                                   "nope_layer_ids must exactly match every MLA layer index"))
    }
    nopeIds.append(Int(id))
  }
  guard !mlaIds.isEmpty, rdaLayerCount > 0, nopeIds == mlaIds else {
    return .failure(raonFail3389("invalid_nope_layer_schedule",
                                 "nope_layer_ids must exactly match every MLA layer index"))
  }
  if let steeringRaw = t["reasoning_effort_steering"] {
    guard let steering = raonAsRecord3389(steeringRaw), raonNumber3389(steering["none"]) == 0 else {
      return .failure(raonFail3389("none_steering_nonzero_alpha",
                                   "Config reasoning_effort_steering.none must be 0"))
    }
  }
  var dflash: ValidatedDflashDrafter3389? = nil
  if let dflashConfig {
    switch validateDflashDrafter3389(dflashConfig, Int(numLayers)) {
    case .failure(let failure): return .failure(failure)
    case .ok(let validated): dflash = validated
    }
  }
  return .ok(.init(modelType: "raon1_mini", spdxLicense: "Apache-2.0",
                   numHiddenLayers: Int(numLayers), mlaLayerCount: mlaIds.count,
                   rdaLayerCount: rdaLayerCount, nopeLayerIds: mlaIds,
                   maxPositionEmbeddings: 262_144, dflash: dflash))
}

struct SteeringResolution3389: Equatable, Sendable {
  let effort: String
  let alpha: Double
  let injectVector: Bool
  let goldenZeroPerturbationRequired: Bool
}

struct SteeringOutput3389: Equatable, Sendable {
  let effort: String
  let alpha: Double
  let vectorInjected: Bool
  let logits: [Double]
  let maxAbsDelta: Double
}

func resolveRaonSteeringAlpha3389(_ effort: String,
                                  overrides: [String: Double] = [:])
  -> RaonContractResult3389<SteeringResolution3389> {
  guard let defaultAlpha = raonReasoningEffortAlphas3389[effort] else {
    return .failure(raonFail3389("invalid_reasoning_effort", "Unknown Raon reasoning effort level"))
  }
  let raw = overrides[effort] ?? defaultAlpha
  guard raw.isFinite, raw >= 0, raw <= 1 else {
    return .failure(raonFail3389("invalid_steering_alpha", "Steering alpha must be in [0, 1]"))
  }
  guard !(effort == "none" && raw != 0) else {
    return .failure(raonFail3389("none_steering_nonzero_alpha",
                                 "Effort 'none' forbids non-zero steering alpha"))
  }
  let alpha = raw == 0 ? 0 : raw
  return .ok(.init(effort: effort, alpha: alpha, injectVector: alpha > 0,
                   goldenZeroPerturbationRequired: effort == "none"))
}

func applyRaonActivationSteering3389(_ baseLogits: [Double], _ steeringVector: [Double],
                                    _ effort: String, overrides: [String: Double] = [:])
  -> RaonContractResult3389<SteeringOutput3389> {
  let resolved: SteeringResolution3389
  switch resolveRaonSteeringAlpha3389(effort, overrides: overrides) {
  case .failure(let failure): return .failure(failure)
  case .ok(let value): resolved = value
  }
  guard !baseLogits.isEmpty, baseLogits.count == steeringVector.count else {
    return .failure(raonFail3389("steering_dimension_mismatch",
                                 "Base logits and steering vector must have matching non-zero length"))
  }
  guard baseLogits.allSatisfy(\.isFinite), steeringVector.allSatisfy(\.isFinite) else {
    return .failure(raonFail3389("non_finite_steering_values",
                                 "Logits and steering vector must contain finite numbers"))
  }
  guard resolved.injectVector else {
    return .ok(.init(effort: resolved.effort, alpha: 0, vectorInjected: false,
                     logits: baseLogits, maxAbsDelta: 0))
  }
  var out: [Double] = []
  var maxAbsDelta = 0.0
  for i in baseLogits.indices {
    let steered = baseLogits[i] + resolved.alpha * steeringVector[i]
    guard steered.isFinite else {
      return .failure(raonFail3389("steering_overflow", "Activation steering produced non-finite output"))
    }
    out.append(steered)
    maxAbsDelta = max(maxAbsDelta, abs(steered - baseLogits[i]))
  }
  return .ok(.init(effort: resolved.effort, alpha: resolved.alpha, vectorInjected: true,
                   logits: out, maxAbsDelta: maxAbsDelta))
}

func verifyNoneSteeringGoldenLogits3389(_ unsteeredLogits: [Double], _ steeredLogits: [Double])
  -> RaonContractResult3389<Int> {
  guard !unsteeredLogits.isEmpty, unsteeredLogits.count == steeredLogits.count else {
    return .failure(raonFail3389("golden_logit_length_mismatch",
                                 "Golden and steered logit vectors must share non-zero length"))
  }
  for i in unsteeredLogits.indices {
    guard unsteeredLogits[i].isFinite, steeredLogits[i].isFinite else {
      return .failure(raonFail3389("non_finite_golden_logit", "Non-finite logit at \(i)"))
    }
    guard unsteeredLogits[i].bitPattern == steeredLogits[i].bitPattern else {
      return .failure(raonFail3389("golden_logit_perturbation", "Bit-level logit drift detected at index \(i)"))
    }
  }
  return .ok(unsteeredLogits.count)
}

enum ToolParamKind3389: String, Equatable, Sendable {
  case string, number, boolean, object, array
}

struct DeclaredToolSpec3389: Equatable, Sendable {
  let name: String
  let parameters: [String: ToolParamKind3389]
  let required: [String]
  let additionalProperties: Bool?
}

struct NormalizedToolCall3389: Equatable, Sendable {
  let executionOrder: Int
  let callId: String
  let name: String
  let arguments: [String: RaonJSONValue3389]
  let canonicalArgumentsJson: String
}

struct ToolEnvelopeResult3389: Equatable, Sendable {
  let format: String
  let calls: [NormalizedToolCall3389]
}

private let raonForbiddenKeys3389: Set<String> = ["__proto__", "constructor", "prototype"]

private func raonCheckDepthAndKeys3389(_ value: RaonJSONValue3389, _ depth: Int, _ maxDepth: Int) -> Bool {
  if depth > maxDepth { return false }
  switch value {
  case .array(let items):
    return items.allSatisfy { raonCheckDepthAndKeys3389($0, depth + 1, maxDepth) }
  case .object(let record):
    return record.allSatisfy { !raonForbiddenKeys3389.contains($0.key)
                               && raonCheckDepthAndKeys3389($0.value, depth + 1, maxDepth) }
  default: return true
  }
}

private func raonMatchesParamKind3389(_ value: RaonJSONValue3389, _ kind: ToolParamKind3389) -> Bool {
  switch kind {
  case .array: if case .array = value { return true }
  case .object: if case .object = value { return true }
  case .number: if case .number(let number) = value, number.isFinite { return true }
  case .string: if case .string = value { return true }
  case .boolean: if case .bool = value { return true }
  }
  return false
}

struct ToolEnvelopeOptions3389: Equatable, Sendable {
  let maxParallelCalls: Int
  let maxArgumentBytes: Int
  let maxArgumentDepth: Int
}

func parseSimultaneousToolCallEnvelope3389(_ input: RaonJSONValue3389,
                                           declaredTools: [DeclaredToolSpec3389],
                                           options: ToolEnvelopeOptions3389? = nil)
  -> RaonContractResult3389<ToolEnvelopeResult3389> {
  guard let env = raonAsRecord3389(input),
        raonString3389(env["format"]) == "openai" || raonString3389(env["format"]) == "anthropic",
        case .array(let rawCalls)? = env["calls"] else {
    return .failure(raonFail3389("invalid_tool_envelope",
                                 "Envelope must specify format ('openai' | 'anthropic') and calls array"))
  }
  let format = raonString3389(env["format"])!
  let maxCalls = options?.maxParallelCalls ?? 16
  let maxBytes = options?.maxArgumentBytes ?? 32_768
  let maxDepth = options?.maxArgumentDepth ?? 8
  guard !rawCalls.isEmpty, rawCalls.count <= maxCalls else {
    return .failure(raonFail3389("invalid_parallel_call_count", "Call count must be 1..\(maxCalls)"))
  }
  var toolMap: [String: DeclaredToolSpec3389] = [:]
  for spec in declaredTools {
    guard !spec.name.trimmingCharacters(in: .whitespaces).isEmpty, toolMap[spec.name] == nil else {
      return .failure(raonFail3389("invalid_declared_tools",
                                   "Declared tools must have unique non-empty names"))
    }
    toolMap[spec.name] = spec
  }
  var seenIds = Set<String>()
  var calls: [NormalizedToolCall3389] = []
  for (i, rawCall) in rawCalls.enumerated() {
    guard let raw = raonAsRecord3389(rawCall) else {
      return .failure(raonFail3389("invalid_tool_call_entry", "Call at index \(i) must be an object"))
    }
    let callId = (raonString3389(raw["id"]) ?? "").trimmingCharacters(in: .whitespaces)
    let fnRec = format == "openai" ? raonAsRecord3389(raw["function"]) : raw
    let name = (fnRec.flatMap { raonString3389($0["name"]) } ?? "").trimmingCharacters(in: .whitespaces)
    guard !callId.isEmpty, !seenIds.contains(callId) else {
      return .failure(raonFail3389("duplicate_or_empty_call_id", "Invalid or duplicate callId at \(i)"))
    }
    guard let spec = toolMap[name] else {
      return .failure(raonFail3389("undeclared_tool_name", "Tool '\(name)' is not declared"))
    }
    seenIds.insert(callId)
    var argsObj: [String: RaonJSONValue3389]? = nil
    if format == "openai" {
      guard let rawArgs = fnRec.flatMap({ raonString3389($0["arguments"]) }),
            rawArgs.utf8.count <= maxBytes else {
        return .failure(raonFail3389("invalid_tool_arguments", "Invalid OpenAI arguments for '\(callId)'"))
      }
      guard let parsed = raonParseJSON3389(rawArgs), let record = raonAsRecord3389(parsed) else {
        return .failure(raonFail3389("malformed_tool_arguments_json", "Malformed JSON for '\(callId)'"))
      }
      argsObj = record
    } else {
      argsObj = raonAsRecord3389(raw["input"])
      if let argsObj, raonCanonicalJSON3389(.object(argsObj)).utf8.count > maxBytes {
        return .failure(raonFail3389("invalid_tool_arguments", "Anthropic input exceeds maxArgumentBytes"))
      }
    }
    guard let argsObj, raonCheckDepthAndKeys3389(.object(argsObj), 0, maxDepth) else {
      return .failure(raonFail3389("unsafe_tool_arguments", "Arguments failed structure/depth checks"))
    }
    for req in spec.required {
      guard argsObj[req] != nil else {
        return .failure(raonFail3389("missing_required_tool_param", "Missing '\(req)' for '\(name)'"))
      }
    }
    for (key, value) in argsObj {
      if let kind = spec.parameters[key] {
        guard raonMatchesParamKind3389(value, kind) else {
          return .failure(raonFail3389("invalid_tool_param_type", "Bad type for '\(key)'"))
        }
      } else if spec.additionalProperties == false {
        return .failure(raonFail3389("unexpected_tool_param", "Unexpected parameter '\(key)'"))
      }
    }
    calls.append(.init(executionOrder: i, callId: callId, name: name, arguments: argsObj,
                       canonicalArgumentsJson: raonCanonicalJSON3389(.object(argsObj))))
  }
  return .ok(.init(format: format, calls: calls))
}

struct Raon1NanoAdmissionPlan3389: Equatable, Sendable {
  let modelType: String
  let spdxLicense: String
  let macTierGiB: Int
  let recommendedQuant: String
  let weightBytes: Int
  let kvBytesPerToken: Int
  let recommendedMaxContextTokens: Int
  let kvBudgetBytes: Int
  let osHeadroomFloorGiB: Double
  let appliedOsReserveGiB: Double
  let remainingHeadroomGiB: Double
  let projectedSwapBytes: Int
  let supportsToolCalling: Bool
  let supportsReasoningEffortSteering: Bool
}

struct RaonNanoAdmissionInput3389: Equatable, Sendable {
  var modelType: String? = nil
  var spdxLicense: String? = nil
  var unifiedMemoryGiB: Int? = nil
  var osReserveGiB: Double? = nil
  var metalOverheadGiB: Double? = nil
  var maxPositionEmbeddings: Int? = nil
  var kvBytesPerToken: Int? = nil
  var kvPageTokens: Int? = nil
  var minContextTokens: Int? = nil
  var desiredContextTokens: Int? = nil
  var quantWeightGiB: [String: Double]? = nil
  var requestedQuant: String? = nil
}

func planRaon1NanoMacAdmission3389(_ input: RaonNanoAdmissionInput3389)
  -> RaonContractResult3389<Raon1NanoAdmissionPlan3389> {
  guard (input.modelType ?? "raon1_nano") == "raon1_nano" else {
    return .failure(raonFail3389("invalid_model_type", "Expected 'raon1_nano'"))
  }
  guard (input.spdxLicense ?? "Apache-2.0") == "Apache-2.0" else {
    return .failure(raonFail3389("license_gate_rejected", "Raon-1 Nano requires Apache-2.0"))
  }
  guard let tier = input.unifiedMemoryGiB, let osFloor = raonNanoOsHeadroomFloorGiB3389[tier] else {
    return .failure(raonFail3389("unsupported_smaller_mac_tier", "Tier must be 8, 16, 24, or 36 GiB"))
  }
  let osReserve = input.osReserveGiB ?? osFloor
  let metalGiB = input.metalOverheadGiB ?? 0.5
  guard osReserve.isFinite, osReserve >= osFloor else {
    return .failure(raonFail3389("os_headroom_floor_violated", "OS reserve violates \(osFloor) GiB floor"))
  }
  guard metalGiB.isFinite, metalGiB >= 0, osReserve + metalGiB < Double(tier) else {
    return .failure(raonFail3389("invalid_memory_overhead", "Invalid metal overhead"))
  }
  let maxPos = input.maxPositionEmbeddings ?? 131_072
  let kvPerTok = input.kvBytesPerToken ?? 4096
  let pageTokens = input.kvPageTokens ?? 1024
  let minCtx = input.minContextTokens ?? 4096
  let desiredCtx = input.desiredContextTokens ?? 32_768
  guard maxPos >= 4096, kvPerTok >= 256, pageTokens >= 64, minCtx >= 1024,
        desiredCtx >= minCtx, desiredCtx <= maxPos else {
    return .failure(raonFail3389("invalid_nano_context_bounds",
                                 "Invalid Raon-1 Nano context or KV geometry parameters"))
  }
  let qMap = input.quantWeightGiB ?? ["4bit": 3.2, "6bit": 4.8, "8bit": 6.4]
  let candidates: [String]
  if let requested = input.requestedQuant {
    candidates = ["4bit", "6bit", "8bit"].contains(requested) ? [requested] : []
  } else {
    candidates = ["8bit", "6bit", "4bit"]
  }
  guard !candidates.isEmpty else {
    return .failure(raonFail3389("invalid_quantization_tier", "Quantization must be 4bit, 6bit, or 8bit"))
  }
  let gib = 1024.0 * 1024.0 * 1024.0
  let usableBytes = Int(((Double(tier) - osReserve - metalGiB) * gib).rounded(.down))
  let minKv = ((minCtx + pageTokens - 1) / pageTokens) * pageTokens * kvPerTok
  let desiredKv = ((desiredCtx + pageTokens - 1) / pageTokens) * pageTokens * kvPerTok
  var fallback: Raon1NanoAdmissionPlan3389? = nil
  for quant in candidates {
    guard let wGiB = qMap[quant], wGiB.isFinite, wGiB > 0 else {
      return .failure(raonFail3389("invalid_quant_weight", "Invalid weight size for \(quant)"))
    }
    let weightBytes = Int((wGiB * gib).rounded(.up))
    let kvAvail = usableBytes - weightBytes
    if kvAvail < minKv { continue }
    let maxCtx = min(maxPos, (kvAvail / (pageTokens * kvPerTok)) * pageTokens)
    let kvBudgetBytes = maxCtx * kvPerTok
    let plan = Raon1NanoAdmissionPlan3389(
      modelType: "raon1_nano", spdxLicense: "Apache-2.0", macTierGiB: tier,
      recommendedQuant: quant, weightBytes: weightBytes, kvBytesPerToken: kvPerTok,
      recommendedMaxContextTokens: maxCtx, kvBudgetBytes: kvBudgetBytes,
      osHeadroomFloorGiB: osFloor, appliedOsReserveGiB: osReserve,
      remainingHeadroomGiB: Double(usableBytes - weightBytes - kvBudgetBytes) / gib,
      projectedSwapBytes: 0, supportsToolCalling: true, supportsReasoningEffortSteering: true)
    if kvAvail >= desiredKv { return .ok(plan) }
    if fallback == nil { fallback = plan }
  }
  if let fallback { return .ok(fallback) }
  return .failure(raonFail3389("insufficient_uma_for_raon1_nano",
                               "Raon-1 Nano cannot fit \(tier) GiB Mac with swap=0"))
}
