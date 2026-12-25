// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the reasoning-effort discovery and Qwen3.8
// OpenCode profile validation in
// `packages/shared/src/wave-a4/holo4-mrope-opencode-and-qwen36-longctx.ts`
// (`discoverReasoningEffortCapabilities`,
// `validateQwen38OpenCodeProfile`). No networking or I/O. Inputs are
// JSON values, mirroring the TS `unknown`-typed contract surface.

import Foundation

enum DiscoveryJSONValue3373: Equatable, Sendable {
  case null
  case bool(Bool)
  case number(Double)
  case string(String)
  case array([DiscoveryJSONValue3373])
  case object([String: DiscoveryJSONValue3373])
}

private func discoveryAsRecord3373(_ value: DiscoveryJSONValue3373?) -> [String: DiscoveryJSONValue3373]? {
  guard case .object(let record)? = value else { return nil }
  return record
}

private func discoveryIsSafeInt3373(_ value: DiscoveryJSONValue3373?, _ minimum: Int = 0) -> Bool {
  guard case .number(let number)? = value, number.isFinite, number == number.rounded(),
        number >= Double(minimum), number <= 9_007_199_254_740_991 else { return false }
  return true
}

private func discoveryIsFiniteNum3373(_ value: DiscoveryJSONValue3373?) -> Bool {
  guard case .number(let number)? = value else { return false }
  return number.isFinite
}

private func discoveryNumber3373(_ value: DiscoveryJSONValue3373?) -> Double? {
  guard case .number(let number)? = value else { return nil }
  return number
}

private func discoveryString3373(_ value: DiscoveryJSONValue3373?) -> String? {
  guard case .string(let string)? = value else { return nil }
  return string
}

private func discoveryTrimmedString3373(_ value: DiscoveryJSONValue3373?) -> String? {
  guard let string = discoveryString3373(value) else { return nil }
  let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
  return trimmed.isEmpty ? nil : trimmed
}

private func discoveryFail3373(_ code: String, _ message: String) -> CoreFailure {
  CoreFailure(code: code, message: message)
}

private let commercialSPDX3373: Set<String> = ["Apache-2.0", "MIT", "BSD-3-Clause", "BSD-2-Clause"]

private func discoveryIsNoncommercial3373(_ text: String) -> Bool {
  let lowered = text.lowercased()
  return lowered.contains("gigachat") || lowered.contains("non-commercial")
    || lowered.contains("non_commercial") || lowered.contains("non commercial")
    || lowered.contains("cc-by-nc") || lowered.contains("cc_by_nc") || lowered.contains("cc by nc")
    || lowered.contains("research-only") || lowered.contains("research_only") || lowered.contains("research only")
}

enum DiscoveredReasoningMode3373: String, Equatable, Sendable {
  case activationSteering = "activation_steering"
  case templateFlag = "template_flag"
  case thinkTags = "think_tags"
  case none
}

struct ReasoningCapabilityDiscovery3373: Equatable, Sendable {
  let modelId: String
  let spdxLicense: String
  let mode: DiscoveredReasoningMode3373
  let supportedEfforts: [String]
  let supportsThinkingToggle: Bool
  let defaultEffort: String?
}

func discoverReasoningEffortCapabilities3373(
  metadataInput: DiscoveryJSONValue3373
) throws -> ReasoningCapabilityDiscovery3373 {
  guard let m = discoveryAsRecord3373(metadataInput),
        let modelId = discoveryTrimmedString3373(m["modelId"]) else {
    throw discoveryFail3373("invalid_model_metadata", "Requires modelId")
  }
  let license = discoveryString3373(m["spdxLicense"])?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  if discoveryIsNoncommercial3373(modelId) || discoveryIsNoncommercial3373(license)
      || !commercialSPDX3373.contains(license) {
    throw discoveryFail3373("noncommercial_model_skipped",
                            "Model '\(modelId)' rejected by commercial SPDX license policy")
  }
  let template = discoveryString3373(m["chatTemplate"]) ?? ""
  var specialTokens: [String] = []
  if case .array(let items)? = m["specialTokens"] {
    specialTokens = items.compactMap { if case .string(let s) = $0 { return s }; return nil }
  }
  let steering = discoveryAsRecord3373(m["reasoningEffortSteering"])
  var declared: [String] = []
  if case .array(let items)? = m["supportedReasoningEfforts"] {
    for item in items {
      if case .string(let s) = item {
        let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { declared.append(trimmed) }
      }
    }
  }
  let hasThinkTags = specialTokens.contains("<think>") || specialTokens.contains("</think>")
    || template.contains("<think>")
  let hasEnableThinking = template.contains("enable_thinking")
  let hasTemplateEffort = template.contains("reasoning_effort")
  var mode: DiscoveredReasoningMode3373 = .none
  var efforts: [String] = []
  if let steering, !steering.isEmpty {
    mode = .activationSteering
    efforts = Array(steering.keys)
  } else if hasTemplateEffort || !declared.isEmpty {
    mode = .templateFlag
    efforts = declared.isEmpty ? ["none", "low", "medium", "high"]
      : declared.reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }
  } else if hasThinkTags || hasEnableThinking {
    mode = .thinkTags
    efforts = hasEnableThinking ? ["none", "medium"] : ["medium"]
  }
  let defaultEffort: String? = efforts.isEmpty ? nil : (efforts.contains("medium") ? "medium" : efforts[0])
  return ReasoningCapabilityDiscovery3373(
    modelId: modelId, spdxLicense: license, mode: mode, supportedEfforts: efforts,
    supportsThinkingToggle: hasEnableThinking || mode == .activationSteering || mode == .templateFlag,
    defaultEffort: defaultEffort)
}

struct ValidatedOpenCodeProfile3373: Equatable, Sendable {
  let modelId: String
  let variant: String
  let toolFormat: String
  let declaredTools: [String]
  let maxContextTokens: Int
  let deterministicMode: Bool
  let temperature: Double
  let topP: Double
  let presencePenalty: Double
  let maxTurnBudget: Int
}

func validateQwen38OpenCodeProfile3373(
  profileInput: DiscoveryJSONValue3373
) throws -> ValidatedOpenCodeProfile3373 {
  guard let p = discoveryAsRecord3373(profileInput),
        let modelId = discoveryTrimmedString3373(p["modelId"]) else {
    throw discoveryFail3373("invalid_opencode_profile", "Requires modelId")
  }
  let license = discoveryString3373(p["spdxLicense"])?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  if discoveryIsNoncommercial3373(modelId) || !commercialSPDX3373.contains(license) {
    throw discoveryFail3373("noncommercial_model_skipped", "Commercial SPDX required")
  }
  guard let family = discoveryString3373(p["modelFamily"]),
        family == "qwen3_8" || family == "qwen3_5" || family == "qwen3_5_dense" else {
    throw discoveryFail3373("invalid_qwen38_family", "Expected Qwen3.8-27B / Qwen3.5 dense family")
  }
  guard let paramsB = discoveryNumber3373(p["paramsB"]), paramsB.isFinite, paramsB >= 26, paramsB <= 28 else {
    throw discoveryFail3373("invalid_qwen38_param_scale", "Expected ~27B scale")
  }
  guard let variant = discoveryString3373(p["variant"]),
        variant == "opencode_adapted" || variant == "think_pi" else {
    throw discoveryFail3373("invalid_opencode_variant", "Invalid variant")
  }
  guard let toolFormat = discoveryString3373(p["toolFormat"]),
        toolFormat == "xml_tool_call" || toolFormat == "json_tool_call" || toolFormat == "opencode_patch" else {
    throw discoveryFail3373("invalid_opencode_tool_format", "Unsupported OpenCode tool format")
  }
  guard case .array(let rawTools)? = p["declaredTools"], !rawTools.isEmpty,
        rawTools.allSatisfy({ if case .string(let s) = $0 { return !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }; return false }) else {
    throw discoveryFail3373("invalid_opencode_tools", "declaredTools must be non-empty strings")
  }
  let tools = rawTools.compactMap { if case .string(let s) = $0 { return s.trimmingCharacters(in: .whitespacesAndNewlines) }; return nil }
  guard Set(tools).count == tools.count else {
    throw discoveryFail3373("duplicate_opencode_tools", "declaredTools contains duplicates")
  }
  let toolSet = Set(tools)
  guard toolSet.contains("read") || toolSet.contains("read_file"),
        toolSet.contains("edit") || toolSet.contains("patch") || toolSet.contains("apply_patch"),
        toolSet.contains("bash") || toolSet.contains("shell") || toolSet.contains("run_command") else {
    throw discoveryFail3373("incomplete_opencode_repo_tools", "Requires read, edit/patch, and bash/shell tools")
  }
  guard discoveryIsSafeInt3373(p["maxContextTokens"], 32_768),
        let maxContext = discoveryNumber3373(p["maxContextTokens"]), maxContext <= 262_144 else {
    throw discoveryFail3373("invalid_opencode_context_ceiling", "Context ceiling must be in [32_768, 262_144]")
  }
  let deterministicMode = p["deterministicMode"] == .bool(true)
  // TS `??` defaults apply only when the key is absent (or null); a
  // present non-number must fail the finite checks below, not fall back.
  let temperature = p["temperature"] == nil || p["temperature"] == .null
    ? (deterministicMode ? 0 : 0.2) : (discoveryNumber3373(p["temperature"]) ?? .nan)
  let topP = p["topP"] == nil || p["topP"] == .null
    ? (deterministicMode ? 1.0 : 0.95) : (discoveryNumber3373(p["topP"]) ?? .nan)
  let presencePenalty = p["presencePenalty"] == nil || p["presencePenalty"] == .null
    ? 0 : (discoveryNumber3373(p["presencePenalty"]) ?? .nan)
  let maxTurnBudgetValue = p["maxTurnBudget"] == nil || p["maxTurnBudget"] == .null
    ? 48 : (discoveryNumber3373(p["maxTurnBudget"]) ?? .nan)
  guard temperature.isFinite, temperature >= 0, temperature <= 0.7,
        !(deterministicMode && temperature != 0),
        topP.isFinite, topP > 0, topP <= 1,
        presencePenalty.isFinite, abs(presencePenalty) <= 2 else {
    throw discoveryFail3373("invalid_opencode_sampling", "Invalid deterministic or bounded sampling defaults")
  }
  guard maxTurnBudgetValue.isFinite, maxTurnBudgetValue == maxTurnBudgetValue.rounded(),
        maxTurnBudgetValue >= 1, maxTurnBudgetValue <= 200 else {
    throw discoveryFail3373("invalid_turn_budget", "maxTurnBudget must be 1..200")
  }
  return ValidatedOpenCodeProfile3373(
    modelId: modelId, variant: variant, toolFormat: toolFormat, declaredTools: tools,
    maxContextTokens: Int(maxContext), deterministicMode: deterministicMode,
    temperature: temperature, topP: topP, presencePenalty: presencePenalty,
    maxTurnBudget: Int(maxTurnBudgetValue))
}
