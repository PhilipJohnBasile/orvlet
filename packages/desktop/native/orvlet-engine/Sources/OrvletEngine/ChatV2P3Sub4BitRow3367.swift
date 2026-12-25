// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the chatv2p3 wire codec and checkpoint admission
// in `packages/shared/src/wave-a3/chatv2p3-and-sub4bit-manifests.ts`.
// No networking or I/O. Admission inputs are JSON values, mirroring the
// TS `unknown`-typed contract surface.

import Foundation

enum ChatJSONValue3367: Equatable, Sendable {
  case null
  case bool(Bool)
  case number(Double)
  case string(String)
  case array([ChatJSONValue3367])
  case object([String: ChatJSONValue3367])
}

private func chatAsRecord3367(_ value: ChatJSONValue3367?) -> [String: ChatJSONValue3367]? {
  guard case .object(let record)? = value else { return nil }
  return record
}

private func chatString3367(_ value: ChatJSONValue3367?) -> String? {
  guard case .string(let string)? = value else { return nil }
  return string
}

private func chatNumber3367(_ value: ChatJSONValue3367?) -> Double? {
  guard case .number(let number)? = value else { return nil }
  return number
}

private func chatBool3367(_ value: ChatJSONValue3367?) -> Bool? {
  guard case .bool(let flag)? = value else { return nil }
  return flag
}

private func chatArray3367(_ value: ChatJSONValue3367?) -> [ChatJSONValue3367]? {
  guard case .array(let items)? = value else { return nil }
  return items
}

private func chatFail3367(_ message: String) -> CoreFailure {
  CoreFailure(code: "invalid_input", message: message)
}

private func chatRequire3367(_ condition: Bool, _ message: String) throws {
  if !condition { throw chatFail3367(message) }
}

private func chatCount3367(_ value: ChatJSONValue3367?, _ minimum: Int = 0) throws -> Int {
  guard case .number(let number)? = value, number.isFinite, number == number.rounded(),
        number >= Double(minimum), number <= 9_007_199_254_740_991 else {
    throw chatFail3367("Invalid size")
  }
  return Int(number)
}

private func chatCheckedAdd3367(_ a: Int, _ b: Int) throws -> Int {
  let (result, overflow) = a.addingReportingOverflow(b)
  guard !overflow else { throw chatFail3367("Invalid size") }
  return result
}

private func chatCheckedMul3367(_ a: Int, _ b: Int) throws -> Int {
  let (result, overflow) = a.multipliedReportingOverflow(by: b)
  guard !overflow else { throw chatFail3367("Invalid size") }
  return result
}

private func chatRecord3367(_ value: ChatJSONValue3367?) throws -> [String: ChatJSONValue3367] {
  guard let record = chatAsRecord3367(value) else { throw chatFail3367("Expected manifest object") }
  return record
}

private func chatRegexMatches3367(_ pattern: String, _ text: String, caseInsensitive: Bool = false) -> Bool {
  guard let regex = try? NSRegularExpression(pattern: pattern, options: caseInsensitive ? [.caseInsensitive] : []) else {
    return false
  }
  return regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
}

private func chatMatchAt3367(_ pattern: String, _ text: String, _ offset: Int)
  -> (captures: [String], endOffset: Int)? {
  guard offset >= 0, offset <= text.count,
        let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
  let startIndex = text.index(text.startIndex, offsetBy: offset)
  guard let match = regex.firstMatch(in: text, range: NSRange(startIndex..., in: text)) else { return nil }
  var captures: [String] = []
  for group in 1..<match.numberOfRanges {
    let range = match.range(at: group)
    captures.append(range.location == NSNotFound ? "" : (text as NSString).substring(with: range))
  }
  return (captures, match.range.location + match.range.length)
}

private let chatStart3367 = "< |ernie:im_start|>"
private let chatEnd3367 = "< |ernie:im_end|>"
private let chatThink3367 = "<ernie:think>"
private let chatThoughtEnd3367 = "</ernie:think>"
private let chatCall3367 = "<ernie:tool_call>"
private let chatCallEnd3367 = "</ernie:tool_call>"

private func chatEscape3367(_ text: String) -> String {
  text.replacingOccurrences(of: "&", with: "&amp;")
    .replacingOccurrences(of: "<", with: "&lt;")
    .replacingOccurrences(of: "\"", with: "&quot;")
}

private func chatUnescape3367(_ text: String) -> String {
  text.replacingOccurrences(of: "&quot;", with: "\"")
    .replacingOccurrences(of: "&lt;", with: "<")
    .replacingOccurrences(of: "&amp;", with: "&")
}

struct AssistantCall3367: Equatable, Sendable {
  let name: String
  let parameters: [String: String]
}

struct AssistantBody3367: Equatable, Sendable {
  let thinking: String
  let content: String
  let calls: [AssistantCall3367]
}

func encodeAssistant3367(_ body: AssistantBody3367) throws -> String {
  var encodedCalls: [String] = []
  for call in body.calls {
    try chatRequire3367(!call.name.isEmpty, "Empty function name")
    var fields: [String] = []
    for key in call.parameters.keys.sorted() {
      try chatRequire3367(!key.isEmpty, "Empty parameter name")
      fields.append("<parameter name=\"\(chatEscape3367(key))\">\(chatEscape3367(call.parameters[key]!))</parameter>")
    }
    encodedCalls.append("<invoke name=\"\(chatEscape3367(call.name))\">\(fields.joined())</invoke>\n")
  }
  return chatThink3367 + chatEscape3367(body.thinking) + chatThoughtEnd3367 + chatEscape3367(body.content)
    + (encodedCalls.isEmpty ? "" : chatCall3367 + "\n" + encodedCalls.joined() + chatCallEnd3367)
    + chatEnd3367
}

func decodeAssistant3367(_ wire: String) throws -> AssistantBody3367 {
  try chatRequire3367(wire.hasPrefix(chatThink3367) && wire.hasSuffix(chatEnd3367), "Incomplete assistant frame")
  guard let stopRange = wire.range(of: chatThoughtEnd3367, options: [], range: wire.index(wire.startIndex, offsetBy: chatThink3367.count)..<wire.endIndex) else {
    throw chatFail3367("Incomplete thought")
  }
  let text = String(wire[stopRange.upperBound..<wire.dropLast(chatEnd3367.count).endIndex])
  let splitRange = text.range(of: chatCall3367)
  let content = splitRange.map { String(text[..<$0.lowerBound]) } ?? text
  let thinking = String(wire[wire.index(wire.startIndex, offsetBy: chatThink3367.count)..<stopRange.lowerBound])
  try chatRequire3367(!chatRegexMatches3367(#"<(?:\|ernie:|\/?ernie:)"#, content + thinking, caseInsensitive: true),
                      "Unexpected control marker")
  var calls: [AssistantCall3367] = []
  if let split = splitRange {
    try chatRequire3367(text.hasSuffix(chatCallEnd3367), "Incomplete tool block")
    let block = String(text[split.upperBound..<text.dropLast(chatCallEnd3367.count).endIndex])
      .trimmingCharacters(in: .whitespacesAndNewlines)
    var offset = 0
    while offset < block.count {
      guard let invoke = chatMatchAt3367(#"<invoke name="([^"<]+)">"#, block, offset) else {
        throw chatFail3367("Invalid invocation")
      }
      offset = invoke.endOffset
      var parameters: [String: String] = [:]
      while !block.dropFirst(offset).hasPrefix("</invoke>") {
        guard let field = chatMatchAt3367(#"<parameter name="([^"<]+)">([\s\S]*?)</parameter>"#, block, offset),
              !field.captures[1].contains("<") else {
          throw chatFail3367("Invalid parameter")
        }
        let key = chatUnescape3367(field.captures[0])
        try chatRequire3367(parameters[key] == nil, "Duplicate parameter")
        parameters[key] = chatUnescape3367(field.captures[1])
        offset = field.endOffset
      }
      calls.append(AssistantCall3367(name: chatUnescape3367(invoke.captures[0]), parameters: parameters))
      offset += "</invoke>".count
      while offset < block.count, block[block.index(block.startIndex, offsetBy: offset)].isWhitespace {
        offset += 1
      }
    }
    try chatRequire3367(!calls.isEmpty, "Empty tool block")
  }
  return AssistantBody3367(thinking: chatUnescape3367(thinking), content: chatUnescape3367(content), calls: calls)
}

enum ReasoningEffort3367: String, Equatable, Sendable {
  case off, low, medium, high
}

struct ReasoningControl3367: Equatable, Sendable {
  let budget: Int
  let setting: String
  let prefix: String
}

func reasoningControl3367(_ level: ReasoningEffort3367) -> ReasoningControl3367 {
  let budget: Int
  switch level {
  case .off: budget = 0
  case .low: budget = 1024
  case .medium: budget = 4096
  case .high: budget = 16384
  }
  return ReasoningControl3367(
    budget: budget,
    setting: level == .off ? "" : "\nreasoning_effort=\(level.rawValue)",
    prefix: level == .off ? chatThink3367 + chatThoughtEnd3367 : chatThink3367)
}

enum ChatMessage3367: Equatable, Sendable {
  case system(String)
  case user(String)
  case tool(String)
  case assistant(AssistantBody3367)
}

func encodePrompt3367(_ messages: [ChatMessage3367], _ level: ReasoningEffort3367) throws -> String {
  let control = reasoningControl3367(level)
  var result = "< |ERNIE_MASK|>" + chatStart3367 + "system\n"
  if case .system(let firstContent) = messages.first {
    result += "<ernie:system_setting>\n" + chatEscape3367(firstContent) + "\n</ernie:system_setting>\n"
  }
  result += "<ernie:global_setting>" + control.setting + "\n</ernie:global_setting>" + chatEnd3367
  let startIndex = messages.first.map { if case .system = $0 { return 1 }; return 0 } ?? 0
  for index in startIndex..<messages.count {
    switch messages[index] {
    case .tool(let content):
      if index == 0 || !{ if case .tool = messages[index - 1] { return true }; return false }() {
        result += "\n" + chatStart3367 + "tool"
      }
      result += "\n<ernie:tool_output>" + chatEscape3367(content) + "</ernie:tool_output>"
      let nextIsTool = index + 1 < messages.count && { if case .tool = messages[index + 1] { return true }; return false }()
      if !nextIsTool { result += chatEnd3367 }
    case .assistant(let body):
      let encoded = try encodeAssistant3367(body)
      result += "\n" + chatStart3367 + "assistant\n" + encoded
    case .system(let content), .user(let content):
      let role = { if case .system = messages[index] { return "system" }; return "user" }()
      result += "\n" + chatStart3367 + role + "\n" + chatEscape3367(content) + chatEnd3367
    }
  }
  return result + "\n" + chatStart3367 + "assistant\n" + control.prefix
}

struct AdmittedErnie3367: Equatable, Sendable {
  let context: Int
  let dspark: Bool
  let quantization: String
}

func admitErnie3367(_ configInput: ChatJSONValue3367) throws -> AdmittedErnie3367 {
  let c = try chatRecord3367(configInput)
  let required: [(String, ChatJSONValue3367)] = [
    ("model_type", .string("ernie5_5_moe")), ("num_hidden_layers", .number(43)),
    ("first_k_dense_replace", .number(1)), ("hybrid_mla_attention", .string("mqa_dsa")),
    ("sliding_window", .number(128)), ("index_topk", .number(2048)),
    ("index_head_dim", .number(128)), ("o_groups", .number(8)), ("o_lora_rank", .number(1024)),
    ("enable_hyper_connections", .bool(true)), ("hc_mult", .number(4)),
    ("hc_sinkhorn_iters", .number(20)), ("max_position_embeddings", .number(1048576)),
    ("moe_latent_size", .number(2048)), ("moe_split_feature_routing", .bool(true)),
    ("n_routed_experts", .number(512)), ("n_shared_experts", .number(1)),
    ("num_experts_per_tok", .number(10)), ("scoring_func", .string("sigmoid")),
    ("routed_scaling_factor", .number(3)), ("routed_scaling_factor_learnable", .bool(true)),
    ("hidden_act", .string("situ")), ("activation_situ_beta", .number(4)),
    ("activation_situ_linear_beta", .number(25)),
  ]
  for (key, expected) in required {
    try chatRequire3367(c[key] == expected, "Invalid \(key)")
  }
  guard let ratios = chatArray3367(c["compress_ratios"]), ratios.count == 43 else {
    throw chatFail3367("Invalid attention layout")
  }
  for (index, ratio) in ratios.enumerated() {
    let expected: ChatJSONValue3367 = index != 0 && index % 7 == 0 ? .number(-2) : .number(128)
    try chatRequire3367(ratio == expected, "Invalid attention layer")
  }
  let repack = c["quantization_config"] == nil && c["jangt"] != nil
  if repack {
    let jangt = try chatRecord3367(c["jangt"])
    try chatRequire3367(chatString3367(jangt["code"]) == "v2_halfbits", "Unsupported trellis code")
    let quantization = try chatRecord3367(c["quantization"])
    try chatRequire3367(!quantization.isEmpty, "Missing repack quantization map")
  } else {
    let q = try chatRecord3367(c["quantization_config"])
    let blockSize = chatArray3367(q["weight_block_size"])
    let expectedBlockSize: [ChatJSONValue3367] = [.number(128), .number(128)]
    try chatRequire3367(
      chatString3367(q["quant_method"]) == "fp8" && chatString3367(q["fmt"]) == "e4m3"
        && chatString3367(q["scale_fmt"]) == "ue8m0" && chatString3367(q["expert_dtype"]) == "mxfp4"
        && blockSize == expectedBlockSize,
      "Invalid direct quantization")
  }
  let dspark = c.keys.contains { $0.hasPrefix("dspark_") }
  if dspark {
    let targetIds = chatArray3367(c["dspark_target_layer_ids"])
    let expectedTargetIds: [ChatJSONValue3367] = [.number(40), .number(41), .number(42)]
    try chatRequire3367(
      chatNumber3367(c["dspark_block_size"]) == 7 && chatNumber3367(c["dspark_markov_rank"]) == 256
        && targetIds == expectedTargetIds,
      "Invalid DSpark geometry")
  }
  return AdmittedErnie3367(context: 1048576, dspark: dspark, quantization: repack ? "jangt-repack" : "direct-fp8")
}

struct FootprintDisclosure3367: Equatable, Sendable {
  let bpw: Double
  let weightBytes: Int
  let residentBytes: Int
  let fits: Bool
  let warnings: [String]
}

private func chatDiscloseFootprint3367(_ weightBytes: Int, _ bpw: Double, _ residentBytes: Int) -> FootprintDisclosure3367 {
  var warnings: [String] = []
  if bpw < 4 { warnings.append("Coding token agreement requires qualification.") }
  if bpw < 3 { warnings.append("Terminal token agreement may degrade under sub-3-bit compression.") }
  return FootprintDisclosure3367(bpw: bpw, weightBytes: weightBytes, residentBytes: residentBytes,
                                 fits: residentBytes <= 128_000_000_000, warnings: warnings)
}

func planSub4Bit3367(_ input: ChatJSONValue3367) throws -> FootprintDisclosure3367 {
  let m = try chatRecord3367(input)
  let format = chatString3367(m["format"])
  let jang = format == "JANGHT"
  try chatRequire3367(jang || format == "oQ3.5h" || format == "oQ2.5h", "Unsupported quantization")
  let j = jang ? try chatRecord3367(m["jangt"]) : [:]
  if jang {
    try chatRequire3367(chatString3367(j["code"]) == "v2_halfbits", "Unsupported trellis code")
  }
  let outliers = jang ? try chatRecord3367(j["outlier_columns"]) : [:]
  let units = try chatRecord3367(m["expert_units"])
  try chatRequire3367(!units.isEmpty && outliers.keys.allSatisfy { units[$0] != nil }, "Unknown projection")
  var parameters = 0
  var packed = 0
  for (name, raw) in units {
    let u = try chatRecord3367(raw)
    let rows = try chatCount3367(u["rows"], 1)
    let width = try chatCount3367(u["columns"], 1)
    let out = outliers[name].map { try! chatCount3367($0) } ?? 0
    try chatRequire3367(out <= width, "Excess outlier columns")
    var bits: Double = format == "oQ3.5h" ? 3.5 : 2.5
    if jang {
      if chatString3367(u["mode"]) == "jangt" && chatNumber3367(u["kbits"]) == 2 {
        bits = 2
      } else if chatString3367(u["mode"]) == "jangtq2" && chatString3367(u["rotation"]) == "hadamard32",
                let unitBits = chatNumber3367(u["bits"]), unitBits == 2 || unitBits == 3 {
        bits = unitBits
      } else if chatString3367(u["mode"]) == "expert_fp8" && chatBool3367(m["expert_fp8"]) == true {
        bits = 8
      } else {
        throw chatFail3367("Unsupported expert unit")
      }
    } else {
      try chatRequire3367(chatString3367(u["mode"]) == format, "Invalid oQh unit")
    }
    parameters = try chatCheckedAdd3367(parameters, try chatCheckedMul3367(rows, width))
    packed = try chatCheckedAdd3367(packed, rows * Int(ceil(((Double(width - out) * bits + Double(out) * 16) / 8))))
  }
  let expectedParameters = try chatCount3367(m["parameters"], 1)
  try chatRequire3367(parameters == expectedParameters, "Parameter count mismatch")
  let metadataBytes = try chatCount3367(m["metadataBytes"])
  let weightBytes = try chatCheckedAdd3367(packed, metadataBytes)
  let expectedWeightBytes = try chatCount3367(m["weightBytes"], 1)
  try chatRequire3367(weightBytes == expectedWeightBytes, "Packed byte count mismatch")
  let bpw = Double(weightBytes) * 8 / Double(parameters)
  let residentBytes = try chatCheckedAdd3367(
    try chatCheckedAdd3367(
      try chatCheckedAdd3367(weightBytes, try chatCount3367(m["sidecarBytes"])),
      try chatCount3367(m["kvBytes"])),
    try chatCount3367(m["workspaceBytes"]))
  return chatDiscloseFootprint3367(weightBytes, bpw, residentBytes)
}

struct JangBundleInventory3367: Equatable, Sendable {
  let targetShardBytes: [Int]
  let sidecarBytes: Int
  let workspaceBytes: Int
  let kvBytes: Int
}

func planJangBundle3367(_ configInput: ChatJSONValue3367, _ manifestInput: ChatJSONValue3367,
                        _ inventory: JangBundleInventory3367) throws -> FootprintDisclosure3367 {
  let m = try chatRecord3367(manifestInput)
  let j = try chatRecord3367(chatRecord3367(configInput)["jangt"])
  try chatRequire3367(
    chatString3367(m["format"]) == "jangtq2" && chatBool3367(m["expert_fp8"]) == true
      && chatString3367(j["code"]) == "v2_halfbits" && chatString3367(j["rotation"]) == "hadamard128-signs"
      && chatNumber3367(j["state_bits"]) == 12,
    "Unsupported JANGHT bundle")
  let units = try chatRecord3367(m["expert_units"])
  try chatRequire3367(!units.isEmpty, "Missing expert units")
  for raw in units.values {
    let unit = try chatRecord3367(raw)
    try chatRequire3367(
      (chatString3367(unit["mode"]) == "jangt" && chatNumber3367(unit["kbits"]) == 2)
        || (chatString3367(unit["mode"]) == "jangtq2" && chatString3367(unit["rotation"]) == "hadamard32"
            && (chatNumber3367(unit["bits"]) == 2 || chatNumber3367(unit["bits"]) == 3)),
      "Unsupported expert")
  }
  let outlierColumns = try chatRecord3367(j["outlier_columns"])
  for (name, width) in outlierColumns {
    guard let unitRaw = units[name], let unit = chatAsRecord3367(unitRaw) else {
      throw chatFail3367("Unbound trellis outliers")
    }
    try chatRequire3367(chatString3367(unit["mode"]) == "jangt", "Unbound trellis outliers")
    _ = try chatCount3367(width, 1)
  }
  let sidecarBytes = try chatCount3367(.number(Double(inventory.sidecarBytes)))
  if m["draft"] != nil {
    let draft = try chatRecord3367(m["draft"])
    let d = try chatRecord3367(draft["native_checkpoint_dspark"])
    let targetIds = chatArray3367(d["dspark_target_layer_ids"])
    let expectedTargetIds: [ChatJSONValue3367] = [.number(40), .number(41), .number(42)]
    try chatRequire3367(
      chatBool3367(draft["included"]) == true && chatString3367(draft["path"]) == "dspark"
        && chatString3367(draft["format"]) == "jangh3-q4fit"
        && chatNumber3367(d["dspark_block_size"]) == 7 && chatNumber3367(d["dspark_markov_rank"]) == 256
        && targetIds == expectedTargetIds && sidecarBytes > 0,
      "Invalid JANGHT draft")
  } else {
    try chatRequire3367(sidecarBytes == 0, "Undeclared sidecar")
  }
  let budget = try chatRecord3367(m["bpw"])
  let parameters = try chatCount3367(budget["source_parameters"], 1)
  var weightBytes = 0
  for bytes in inventory.targetShardBytes {
    weightBytes = try chatCheckedAdd3367(weightBytes, try chatCount3367(.number(Double(bytes)), 1))
  }
  let bpw = Double(weightBytes) * 8 / Double(parameters)
  guard weightBytes > 0, let wholeModel = chatNumber3367(budget["whole_model"]),
        abs(bpw - wholeModel) <= 0.0005 else {
    throw chatFail3367("Shard inventory disagrees with declared bpw")
  }
  let residentBytes = try chatCheckedAdd3367(
    try chatCheckedAdd3367(
      try chatCheckedAdd3367(weightBytes, sidecarBytes),
      try chatCount3367(.number(Double(inventory.workspaceBytes)))),
    try chatCount3367(.number(Double(inventory.kvBytes))))
  return chatDiscloseFootprint3367(weightBytes, bpw, residentBytes)
}

struct OqhBundleInventory3367: Equatable, Sendable {
  let targetShardBytes: [Int]
  let parameters: Int?
  let sidecarBytes: Int
  let workspaceBytes: Int
  let kvBytes: Int
}

struct OqhBundleDisclosure3367: Equatable, Sendable {
  let bpw: Double?
  let weightBytes: Int
  let residentBytes: Int
  let fits: Bool
  let warnings: [String]
  let tensors: Int
  let tensorsByBits: [String: Int]
  let meanExpertBits: Double
}

func planOqhBundle3367(_ configInput: ChatJSONValue3367, _ inventory: OqhBundleInventory3367) throws -> OqhBundleDisclosure3367 {
  let c = try chatRecord3367(configInput)
  let oqh = try chatRecord3367(c["omlx_oqh"])
  try chatRequire3367(chatNumber3367(oqh["version"]) == 1, "Unsupported oQh version")
  let tensors = try chatRecord3367(oqh["tensors"])
  let affine = try chatRecord3367(c["quantization"])
  let names = Array(tensors.keys)
  try chatRequire3367(!names.isEmpty, "Missing oQh tensors")
  var tensorsByBits: [String: Int] = [:]
  var bitSum = 0
  for name in names {
    let tensor = try chatRecord3367(tensors[name])
    let bits = chatNumber3367(tensor["bits"])
    try chatRequire3367(chatRegexMatches3367(#"\.switch_mlp\.(gate|up|down)_proj$"#, name),
                        "oQh covers routed-expert projections")
    try chatRequire3367(affine[name] == nil, "Projection quantized twice")
    try chatRequire3367(bits == 2 || bits == 3 || bits == 4, "Unsupported oQh bits")
    try chatRequire3367(chatNumber3367(tensor["block"]) == 64 || chatNumber3367(tensor["block"]) == 128
                          || chatNumber3367(tensor["block"]) == 256, "Unsupported oQh block")
    tensorsByBits[String(Int(bits!))] = (tensorsByBits[String(Int(bits!))] ?? 0) + 1
    bitSum += Int(bits!)
  }
  var weightBytes = 0
  for bytes in inventory.targetShardBytes {
    weightBytes = try chatCheckedAdd3367(weightBytes, try chatCount3367(.number(Double(bytes)), 1))
  }
  try chatRequire3367(weightBytes > 0, "Missing shard inventory")
  let residentBytes = try chatCheckedAdd3367(
    try chatCheckedAdd3367(
      try chatCheckedAdd3367(weightBytes, try chatCount3367(.number(Double(inventory.sidecarBytes)))),
      try chatCount3367(.number(Double(inventory.workspaceBytes)))),
    try chatCount3367(.number(Double(inventory.kvBytes))))
  let meanExpertBits = Double(bitSum) / Double(names.count)
  let bpw = inventory.parameters.map { Double(weightBytes) * 8 / Double($0) }
  let disclosure = chatDiscloseFootprint3367(weightBytes, meanExpertBits, residentBytes)
  return OqhBundleDisclosure3367(
    bpw: bpw, weightBytes: disclosure.weightBytes, residentBytes: disclosure.residentBytes,
    fits: disclosure.fits, warnings: disclosure.warnings, tensors: names.count,
    tensorsByBits: tensorsByBits, meanExpertBits: meanExpertBits)
}

func decodeAssistantIds3367(_ ids: [Int], _ specialIds: [String: Int],
                            _ decodeOrdinary: ([Int]) -> String,
                            _ generationPrefix: String = "") throws -> AssistantBody3367 {
  try chatRequire3367(["", chatThink3367, chatThink3367 + chatThoughtEnd3367].contains(generationPrefix),
                      "Invalid assistant prefix")
  var markers: [Int: String] = [:]
  for marker in [chatStart3367, chatEnd3367, chatThink3367, chatThoughtEnd3367, chatCall3367, chatCallEnd3367, "< |ERNIE_MASK|>"] {
    guard let id = specialIds[marker] else { throw chatFail3367("Invalid size") }
    try chatRequire3367(markers[id] == nil, "Ambiguous control ID")
    markers[id] = marker
  }
  var parts: [String] = [generationPrefix]
  var ordinary: [Int] = []
  func flush() {
    guard !ordinary.isEmpty else { return }
    var decoded = decodeOrdinary(ordinary)
    var escaped = ""
    var index = decoded.startIndex
    while index < decoded.endIndex {
      if decoded[index] == "<" {
        let rest = String(decoded[decoded.index(after: index)...])
        if rest.hasPrefix("/ernie:") || rest.hasPrefix("ernie:") || rest.hasPrefix("|ernie:") || rest.hasPrefix("|ERNIE_MASK") {
          escaped += "&lt;"
          index = decoded.index(after: index)
          continue
        }
      }
      escaped.append(decoded[index])
      index = decoded.index(after: index)
    }
    parts.append(escaped)
    ordinary = []
  }
  for id in ids {
    if let marker = markers[id] {
      flush()
      parts.append(marker)
    } else {
      ordinary.append(id)
    }
  }
  flush()
  return try decodeAssistant3367(parts.joined())
}
