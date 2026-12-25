// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Standalone proof harness for parity row 1975 (Gemma 4 26B-A4B SSD expert budget). Compiled with
// plain `swiftc` against CoreFailure, NativeSafetensorsHeaders and NativeGemma4ExpertBudget.
//
// It builds a tiny 4-bit expert pack that follows the published layout, then checks the admission
// rules and the budget arithmetic. With a second argument it also prices a header-only replica of a
// published pack (sparse files, no payload bytes), which is how the real 26B-A4B numbers in the
// receipt were produced.

import Foundation

struct Failure: Error, CustomStringConvertible { let description: String }

func write(_ tensors: [String: (dtype: String, shape: [Int], bytes: Data)], to directory: URL) throws {
  try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  var header: [String: Any] = [:]
  var payload = Data()
  for name in tensors.keys.sorted() {
    let tensor = tensors[name]!
    header[name] = ["dtype": tensor.dtype, "shape": tensor.shape,
      "data_offsets": [payload.count, payload.count + tensor.bytes.count]]
    payload.append(tensor.bytes)
  }
  var json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
  while (json.count + 8) % 8 != 0 { json.append(0x20) }
  var length = UInt64(json.count)
  var file = Data()
  withUnsafeBytes(of: &length) { file.append(contentsOf: $0) }
  file.append(json)
  file.append(payload)
  try file.write(to: directory.appendingPathComponent("model.safetensors"))
}

func zeros(_ shape: [Int], _ width: Int) -> Data {
  Data(repeating: 0, count: shape.reduce(1, *) * width)
}

/// A 4-bit pack: experts packed U32 with one BF16 scale per 64 values, core weights BF16.
func pack(layers: Int, experts: Int, hidden: Int, moe: Int) -> [String: (String, [Int], Data)] {
  var tensors: [String: (String, [Int], Data)] = [
    "model.language_model.embed_tokens.weight": ("BF16", [64, hidden], zeros([64, hidden], 2)),
    "model.language_model.norm.weight": ("BF16", [hidden], zeros([hidden], 2)),
  ]
  for layer in 0 ..< layers {
    let prefix = "model.language_model.layers.\(layer)."
    tensors[prefix + "mlp.gate_proj.weight"] = ("BF16", [2 * hidden, hidden], zeros([2 * hidden, hidden], 2))
    // 128 values per 32-bit word would be 16-bit; at 4 bits a U32 holds 8 values.
    tensors[prefix + "experts.gate_up_proj"] = ("U32", [experts, 2 * moe, hidden / 8],
      zeros([experts, 2 * moe, hidden / 8], 4))
    tensors[prefix + "experts.gate_up_proj.scales"] = ("BF16", [experts, 2 * moe, hidden / 64],
      zeros([experts, 2 * moe, hidden / 64], 2))
    tensors[prefix + "experts.down_proj"] = ("U32", [experts, hidden, moe / 8], zeros([experts, hidden, moe / 8], 4))
    tensors[prefix + "experts.down_proj.scales"] = ("BF16", [experts, hidden, moe / 64],
      zeros([experts, hidden, moe / 64], 2))
  }
  return tensors
}

func config(layers: Int, experts: Int, hidden: Int, moe: Int) -> [String: Any] {
  ["model_type": "gemma4", "text_config": ["model_type": "gemma4_text",
    "num_hidden_layers": layers, "hidden_size": hidden, "num_experts": experts, "top_k_experts": 2,
    "moe_intermediate_size": moe, "vocab_size": 64, "num_attention_heads": 2,
    "num_key_value_heads": 2, "head_dim": 8, "num_global_key_value_heads": 1,
    "global_head_dim": 16, "sliding_window": 4,
    "layer_types": Array(repeating: "sliding_attention", count: layers)]]
}

/// Parameters of a header-only replica, split core versus experts.
func parameters(in directory: URL) throws -> (core: Int, experts: Int) {
  var core = 0, experts = 0
  for (name, pair) in try NativeSafetensorsHeaders.index(in: directory) {
    guard name.contains("layers.") || name.contains("embed_tokens"),
      !name.contains("vision"), !name.contains("audio"), !name.contains("embed_vision")
    else { continue }
    if name.contains(".experts.") { experts += pair.1.elementCount } else { core += pair.1.elementCount }
  }
  return (core, experts)
}

func main() throws -> [String: Any] {
  guard CommandLine.arguments.count >= 2 else { throw Failure(description: "usage: harness <scratch> [published]") }
  let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
  let packDirectory = root.appendingPathComponent("pack", isDirectory: true)
  let configuration = config(layers: 2, experts: 4, hidden: 16, moe: 8)
  try write(pack(layers: 2, experts: 4, hidden: 16, moe: 8), to: packDirectory)
  try JSONSerialization.data(withJSONObject: configuration)
    .write(to: packDirectory.appendingPathComponent("config.json"))

  let plan = try NativeGemma4ExpertBudget.plan(directory: packDirectory, configuration: configuration,
    contextTokens: 8, budgetBytes: 64 << 20, workspaceBytes: 1 << 20)
  guard plan.fits, plan.perTokenExpertBytes > 0, plan.keyValueBytes > 0 else {
    throw Failure(description: "a small fitting pack was refused or priced at zero")
  }
  guard plan.contextTokens == 8, plan.geometry.expertsPerToken == 2 else {
    throw Failure(description: "geometry was misread")
  }

  // A BF16 expert pack declared 4-bit must be refused: that is a source checkpoint, not a pack.
  let source = root.appendingPathComponent("source", isDirectory: true)
  var bf16 = pack(layers: 2, experts: 4, hidden: 16, moe: 8)
  for layer in 0 ..< 2 {
    let prefix = "model.language_model.layers.\(layer)."
    bf16[prefix + "experts.gate_up_proj"] = ("BF16", [4, 16, 16], zeros([4, 16, 16], 2))
    bf16[prefix + "experts.down_proj"] = ("BF16", [4, 16, 8], zeros([4, 16, 8], 2))
    bf16.removeValue(forKey: prefix + "experts.gate_up_proj.scales")
    bf16.removeValue(forKey: prefix + "experts.down_proj.scales")
  }
  try write(bf16, to: source)
  try JSONSerialization.data(withJSONObject: configuration)
    .write(to: source.appendingPathComponent("config.json"))
  do {
    _ = try NativeGemma4ExpertBudget.plan(directory: source, configuration: configuration,
      contextTokens: 8, workspaceBytes: 1 << 20)
    throw Failure(description: "a BF16 expert pack passed 4-bit admission")
  } catch let failure as CoreFailure {
    guard failure.code == "unsupported_format" else { throw failure }
  }
  // The same source pack is admitted when priced at 16 bits, which is how a source checkpoint is read.
  _ = try NativeGemma4ExpertBudget.plan(directory: source, configuration: configuration, contextTokens: 8,
    budgetBytes: 1 << 30, coreStorage: .init(bits: 16, groupSize: 0),
    expertStorage: .init(bits: 16, groupSize: 0), workspaceBytes: 1 << 20)

  // A budget that cannot hold the pack must be refused by name.
  do {
    _ = try NativeGemma4ExpertBudget.plan(directory: packDirectory, configuration: configuration,
      contextTokens: 4096, budgetBytes: 1 << 20, workspaceBytes: 1 << 20)
    throw Failure(description: "an over-budget context was admitted")
  } catch let failure as CoreFailure {
    guard failure.code == "invalid_model" else { throw failure }
  }

  var result: [String: Any] = [
    "synthetic": ["coreParameters": plan.coreParameters, "expertParameters": plan.expertParameters,
      "coreBytes": plan.coreBytes, "keyValueBytes": plan.keyValueBytes,
      "residentBytes": plan.residentBytes, "perTokenExpertBytes": plan.perTokenExpertBytes,
      "expertPackBytes": plan.expertPackBytes],
    "refusals": ["bf16ExpertsDeclared4Bit": true, "overBudgetContextRefused": true],
  ]

  if CommandLine.arguments.count >= 3 {
    let published = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
    let data = try Data(contentsOf: published.appendingPathComponent("config.json"))
    let publishedConfig = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
    let counts = try parameters(in: published)
    // A source BF16 checkpoint is admitted when priced at 16 bits; this also proves the layer checks.
    _ = try NativeGemma4ExpertBudget.plan(directory: published, configuration: publishedConfig,
      contextTokens: 8192, budgetBytes: 8_000_000_000,
      coreStorage: .init(bits: 16, groupSize: 0), expertStorage: .init(bits: 16, groupSize: 0))
    let geometry = try NativeGemma4ExpertBudget.geometry(publishedConfig)
    let fourBit = NativeGemma4ExpertBudget.Storage(bits: 4, groupSize: 64)
    func resident(_ context: Int) -> (kv: Int, resident: Int) {
      let plan = NativeGemma4ExpertBudget.Plan(geometry: geometry, coreParameters: counts.core,
        expertParameters: counts.experts, coreStorage: fourBit, expertStorage: fourBit,
        contextTokens: context, budgetBytes: 8_000_000_000,
        workspaceBytes: NativeGemma4ExpertBudget.defaultWorkspaceBytes)
      return (plan.keyValueBytes, plan.residentBytes)
    }
    let at8k = resident(8192)
    let at32k = resident(32768)
    let perExpert = counts.experts / geometry.experts / geometry.layers
    result["published"] = ["coreParameters": counts.core, "expertParameters": counts.experts,
      "layers": geometry.layers, "experts": geometry.experts,
      "expertsPerToken": geometry.expertsPerToken,
      "slidingLayers": geometry.slidingLayers, "fullAttentionLayers": geometry.fullAttentionLayers,
      "coreBf16Bytes": Int(Double(counts.core) * 2),
      "expertBf16Bytes": Int(Double(counts.experts) * 2),
      "projectedCore4BitBytes": Int(Double(counts.core) * fourBit.bytesPerParameter),
      "projectedExpert4BitBytes": Int(Double(counts.experts) * fourBit.bytesPerParameter),
      "keyValueAt8k": at8k.kv, "projectedResidentAt8k": at8k.resident,
      "keyValueAt32k": at32k.kv, "projectedResidentAt32k": at32k.resident,
      "headroomAt8k": 8_000_000_000 - at8k.resident,
      "streamedBytesPerToken4Bit": Int(Double(perExpert * geometry.expertsPerToken * geometry.layers)
        * fourBit.bytesPerParameter)] as [String: Any]
  }
  return result
}

do {
  let result = try main()
  let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys, .prettyPrinted])
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
} catch {
  FileHandle.standardError.write(Data("FAIL: \(error)\n".utf8))
  exit(1)
}
