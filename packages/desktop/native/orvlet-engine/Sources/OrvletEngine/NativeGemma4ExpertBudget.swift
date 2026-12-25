// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Gemma 4 26B-A4B SSD expert budget (parity row 1975). The row asks for a 26B-A4B MoE to run on an
/// 8 GB Mac by keeping a small shared core plus FP16 key/value cache resident and streaming only the
/// routed 4-bit experts from disk. This planner answers, from the config and the safetensors headers
/// alone, whether a given pack fits: what the core costs at a declared width, what the KV cache costs
/// at a context, what one token reads from disk, and how much room is left on the machine.
///
/// The published `google/gemma-4-26B-A4B-it` stores every layer's experts stacked as
/// `model.language_model.layers.<i>.experts.gate_up_proj` (`[experts, 2·moe_intermediate, hidden]`)
/// and `.experts.down_proj` (`[experts, hidden, moe_intermediate]`), with the shared feed-forward at
/// `layers.<i>.mlp.{gate,up,down}_proj`. At BF16 the experts are 42.5 GiB of the 51.6 GB checkpoint;
/// at 4 bits they are ~12.1 GB on disk, and one token routes 30 layers × 8 experts ≈ 760 MB of reads.
///
/// Foundation only, so the arithmetic compiles and runs under plain `swiftc`.
enum NativeGemma4ExpertBudget {
  static let families: Set<String> = ["gemma4", "gemma4_text"]
  static let defaultBudgetBytes = 8_000_000_000
  static let defaultWorkspaceBytes = 256 << 20

  struct Geometry: Sendable, Equatable {
    var layers: Int
    var layerTypes: [String]
    var experts: Int
    var expertsPerToken: Int
    var hiddenSize: Int
    var moeIntermediateSize: Int
    var vocabularySize: Int
    var headCount: Int
    var headDimension: Int
    var keyValueHeads: Int
    var globalKeyValueHeads: Int
    var globalHeadDimension: Int
    var slidingWindow: Int
    var sharedKVLayers: Int = 0
    var ownedLayers: Int { max(0, layers - max(0, min(sharedKVLayers, layers))) }
    var fullAttentionLayers: Int { layerTypes.prefix(ownedLayers).filter { $0 == "full_attention" }.count }
    var slidingLayers: Int { ownedLayers - fullAttentionLayers }
  }

  struct Storage: Sendable, Equatable {
    var bits: Int
    var groupSize: Int
    /// Bytes one parameter occupies: the packed weight plus its group scale.
    var bytesPerParameter: Double {
      Double(bits) / 8 + (groupSize > 0 ? 2 / Double(groupSize) : 0)
    }
  }

  struct Plan: Sendable {
    var geometry: Geometry
    var coreParameters: Int
    var expertParameters: Int
    var coreStorage: Storage
    var expertStorage: Storage
    var contextTokens: Int
    var budgetBytes: Int
    var workspaceBytes: Int

    var coreBytes: Int { Int(Double(coreParameters) * coreStorage.bytesPerParameter) }
    var expertPackBytes: Int { Int(Double(expertParameters) * expertStorage.bytesPerParameter) }
    /// One resident set of the experts a single token routes, in bytes at `expertStorage` width.
    var perTokenExpertBytes: Int {
      let perExpert = expertParameters / max(geometry.experts, 1) / max(geometry.layers, 1)
      let activeParameters = perExpert * geometry.expertsPerToken * geometry.layers
      return Int(Double(activeParameters) * expertStorage.bytesPerParameter)
    }
    /// Sliding layers cap their cache at the window; full layers grow to the context.
    var keyValueBytes: Int {
      let element = 2
      let sliding = geometry.slidingLayers * geometry.keyValueHeads * geometry.headDimension * 2 * element
        * min(contextTokens, geometry.slidingWindow)
      let full = geometry.fullAttentionLayers * geometry.globalKeyValueHeads * geometry.globalHeadDimension
        * 2 * element * contextTokens
      return sliding + full
    }
    var residentBytes: Int { coreBytes + keyValueBytes + workspaceBytes }
    var fits: Bool { residentBytes <= budgetBytes }
    var headroomBytes: Int { budgetBytes - residentBytes }
    /// Bytes of expert reads one token needs when nothing is cached.
    var streamedBytesPerToken: Int { perTokenExpertBytes }
  }

  static func family(_ configuration: [String: Any]) -> String? {
    let text = configuration["text_config"] as? [String: Any] ?? configuration
    for candidate in [configuration["model_type"] as? String, text["model_type"] as? String] {
      if let candidate, families.contains(candidate) { return candidate }
    }
    return nil
  }

  static func geometry(_ configuration: [String: Any]) throws -> Geometry {
    let text = configuration["text_config"] as? [String: Any] ?? configuration
    func integer(_ key: String, _ fallback: Int = 0) -> Int {
      (text[key] as? Int) ?? (configuration[key] as? Int) ?? fallback
    }
    let layers = integer("num_hidden_layers")
    let hidden = integer("hidden_size")
    let experts = integer("num_experts")
    guard layers > 0, hidden > 0, experts > 0 else {
      throw CoreFailure(code: "invalid_model",
        message: "The gemma4 config does not state num_hidden_layers, hidden_size and num_experts; the expert budget cannot be priced.")
    }
    let types = text["layer_types"] as? [String] ?? Array(repeating: "sliding_attention", count: layers)
    guard types.count == layers else {
      throw CoreFailure(code: "invalid_model",
        message: "layer_types names \(types.count) layers but num_hidden_layers is \(layers).")
    }
    let heads = integer("num_attention_heads")
    return Geometry(layers: layers, layerTypes: types, experts: experts,
      expertsPerToken: integer("top_k_experts", 1), hiddenSize: hidden,
      moeIntermediateSize: integer("moe_intermediate_size"), vocabularySize: integer("vocab_size"),
      headCount: heads, headDimension: integer("head_dim", heads > 0 ? hidden / heads : 0),
      keyValueHeads: integer("num_key_value_heads", heads),
      globalKeyValueHeads: integer("num_global_key_value_heads", integer("num_key_value_heads", heads)),
      globalHeadDimension: integer("global_head_dim", integer("head_dim")),
      slidingWindow: integer("sliding_window", 1024),
      sharedKVLayers: max(0, integer("num_kv_shared_layers", 0)))
  }

  /// Admits a pack: every layer must carry both stacked expert tensors with the config's expert axis,
  /// and a 4-bit pack must store them packed with scales. Returns the plan; throws by name otherwise.
  static func plan(directory: URL, configuration: [String: Any], contextTokens: Int,
    budgetBytes: Int = defaultBudgetBytes,
    coreStorage: Storage = Storage(bits: 4, groupSize: 64),
    expertStorage: Storage = Storage(bits: 4, groupSize: 64),
    workspaceBytes: Int = defaultWorkspaceBytes) throws -> Plan
  {
    guard family(configuration) != nil else {
      throw CoreFailure(code: "invalid_input", message: "This folder does not declare a gemma4 text config.")
    }
    let geometry = try geometry(configuration)
    guard contextTokens > 0 else {
      throw CoreFailure(code: "invalid_input", message: "The context must be at least one token.")
    }
    let index = try NativeSafetensorsHeaders.index(in: directory)
    var coreParameters = 0
    var expertParameters = 0
    for (name, pair) in index where name.hasPrefix("model.language_model.") || name.hasPrefix("language_model.") {
      guard name.hasSuffix(".weight") || name.hasSuffix(".gate_up_proj") || name.hasSuffix(".down_proj")
        || name.hasSuffix(".gate_up_proj.weight")
      else { continue }
      let count = pair.1.elementCount
      if name.contains(".experts.") { expertParameters += count } else { coreParameters += count }
    }
    guard coreParameters > 0, expertParameters > 0 else {
      throw CoreFailure(code: "invalid_model",
        message: "The pack has no text core or no expert tensors; an expert-streaming plan needs both.")
    }
    for layer in 0 ..< geometry.layers {
      let prefix = "model.language_model.layers.\(layer).experts."
      guard let gate = index[prefix + "gate_up_proj"] ?? index[prefix + "gate_up_proj.weight"],
        let down = index[prefix + "down_proj"] ?? index[prefix + "down_proj.weight"]
      else {
        throw CoreFailure(code: "invalid_model",
          message: "Layer \(layer) has no stacked expert tensors; the SSD pack must hold every layer's experts.")
      }
      guard gate.1.shape.count == 3, down.1.shape.count == 3,
        gate.1.shape[0] == geometry.experts, down.1.shape[0] == geometry.experts
      else {
        throw CoreFailure(code: "invalid_model",
          message: "Layer \(layer) experts have shapes \(gate.1.shape) and \(down.1.shape); expected [\(geometry.experts), …, …].")
      }
      if expertStorage.bits < 16 {
        guard gate.1.dtype == "U32", down.1.dtype == "U32",
          index[prefix + "gate_up_proj.scales"] != nil, index[prefix + "down_proj.scales"] != nil
        else {
          throw CoreFailure(code: "unsupported_format",
            message: "Layer \(layer) is declared \(expertStorage.bits)-bit but its experts are not packed U32 with scales; this is not a 4-bit expert pack.")
        }
      }
    }
    let plan = Plan(geometry: geometry, coreParameters: coreParameters,
      expertParameters: expertParameters, coreStorage: coreStorage, expertStorage: expertStorage,
      contextTokens: contextTokens, budgetBytes: budgetBytes, workspaceBytes: workspaceBytes)
    guard plan.fits else {
      throw CoreFailure(code: "invalid_model",
        message: "The pack needs \(plan.residentBytes) resident bytes (core \(plan.coreBytes) + KV \(plan.keyValueBytes) + workspace \(plan.workspaceBytes)) against a \(budgetBytes)-byte budget at \(contextTokens) tokens.")
    }
    return plan
  }
}
