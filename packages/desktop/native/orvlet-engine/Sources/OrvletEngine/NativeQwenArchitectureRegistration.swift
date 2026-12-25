// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// Stacks Hugging Face per-expert safetensors (`experts.<e>.{gate_proj,up_proj,down_proj}.{weight,scales,biases}`,
/// as shipped in `InternScience/Sage-A1.5`, row 1594) into `switch_mlp.*` before `Qwen35MoEModel.sanitize`
/// runs, without altering the concrete `Qwen35MoEModel` type or impacting fused checkpoints.
enum NativeQwen35MoEPerExpertStacker {
  static func expertDimensions(from data: Data) -> (modelType: String, hiddenLayers: Int, numExperts: Int) {
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return ("", 0, 0) }
    let modelType = (root["model_type"] as? String) ?? ""
    let text = (root["text_config"] as? [String: Any]) ?? root
    let layers = (text["num_hidden_layers"] as? Int) ?? (root["num_hidden_layers"] as? Int) ?? 0
    let experts = (text["num_experts"] as? Int) ?? (root["num_experts"] as? Int) ?? 0
    return (modelType, layers, experts)
  }

  static func needsPerExpertStacking(directory: URL) -> (hiddenLayers: Int, numExperts: Int)? {
    guard let configData = try? Data(contentsOf: directory.appendingPathComponent("config.json")) else { return nil }
    let dims = expertDimensions(from: configData)
    guard dims.modelType == "qwen3_5_moe" || dims.modelType == "qwen3_5_moe_text",
      dims.hiddenLayers > 0, dims.numExperts > 0 else { return nil }
    let indexURL = directory.appendingPathComponent("model.safetensors.index.json")
    guard let indexData = try? Data(contentsOf: indexURL),
      let text = String(data: indexData, encoding: .utf8),
      text.contains(".mlp.experts.0.") else { return nil }
    return (dims.hiddenLayers, dims.numExperts)
  }

  static func stackPerExpertWeights(
    _ weights: [String: MLXArray], hiddenLayers: Int, numExperts: Int, evaluateStacked: Bool = false
  ) -> [String: MLXArray] {
    guard hiddenLayers > 0, numExperts > 0 else { return weights }
    var result = weights
    for layer in 0..<hiddenLayers {
      let prefixes = [
        "model.language_model.layers.\(layer).mlp",
        "language_model.model.layers.\(layer).mlp",
        "model.layers.\(layer).mlp",
      ]
      for prefix in prefixes {
        guard result["\(prefix).experts.0.up_proj.weight"] != nil
          || result["\(prefix).experts.0.gate_proj.weight"] != nil
          || result["\(prefix).experts.0.down_proj.weight"] != nil else { continue }
        for projection in ["gate_proj", "up_proj", "down_proj"] {
          for suffix in ["weight", "scales", "biases", "global_scale"] {
            let target = "\(prefix).switch_mlp.\(projection).\(suffix)"
            guard result[target] == nil else { continue }
            let source = (0..<numExperts).map { "\(prefix).experts.\($0).\(projection).\(suffix)" }
            var tensors: [MLXArray] = []
            tensors.reserveCapacity(numExperts)
            var complete = true
            for key in source {
              guard let t = result[key] else { complete = false; break }
              tensors.append(t)
            }
            if complete, let shape = tensors.first?.shape, tensors.allSatisfy({ $0.shape == shape }) {
              let combined = stacked(tensors)
              if evaluateStacked { eval(combined) }
              result[target] = combined
              source.forEach { result[$0] = nil }
            }
          }
        }
      }
    }
    return result
  }

  static func weightLoading(directory: URL, skipVision: Bool) -> OrvletWeightLoading? {
    guard let dims = needsPerExpertStacking(directory: directory) else { return nil }
    return OrvletWeightLoading { model, weightURLs, perLayerQuantization in
      var weights: [String: MLXArray] = [:]
      var metadata: [String: String] = [:]
      for url in weightURLs {
        let (arrays, fileMetadata) = try loadArraysAndMetadata(url: url, stream: .gpu)
        for (key, value) in arrays {
          if key.hasPrefix("mtp.") { continue }
          if skipVision && (key.hasPrefix("model.visual.") || key.hasPrefix("vision_tower.")) { continue }
          weights[key] = value
        }
        metadata.merge(fileMetadata) { _, new in new }
        // Stack any completed layers incrementally so 256 per-expert buffers release immediately.
        weights = Self.stackPerExpertWeights(
          weights, hiddenLayers: dims.hiddenLayers, numExperts: dims.numExperts, evaluateStacked: true)
      }
      weights = model.sanitize(weights: weights, metadata: metadata)
      if let perLayerQuantization {
        quantize(model: model) { path, module in
          if weights["\(path).scales"] != nil {
            return perLayerQuantization.quantization(layer: path)?.asTuple
          }
          return nil
        }
      }
      _ = try NativeNVFP4GlobalScaleMoELoader.installGlobalScaleSwitchModules(in: model, weights: weights)
      try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
      NativeNVFP4GlobalScaleMoELoader.syncInstalledModules(in: model)
      weights = [:]
      try model.prepare()
      eval(model)
    }
  }
}

/// One registration task completes before callers query the shared MLX registry or load a model.
/// The factory still validates and loads local artifacts through its ordinary path.
enum NativeQwenArchitectureRegistration {
  private static let registration = Task {
    await LLMTypeRegistry.shared.registerModelType("qwen2_moe") { data in
      NativeQwen2MoEModel(try NativeQwen2MoEConfiguration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("flint") { data in
      NativeFlintModel(try NativeFlintConfiguration(data: data))
    }
    await LLMTypeRegistry.shared.registerModelType("nemotron_h") { data in
      if let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        ((root["moe_latent_size"] as? Int) ?? ((root["llm_config"] as? [String: Any])?["moe_latent_size"] as? Int) ?? 0) > 0 {
        return try NativeNemotronHOmniVLM(configurationData: data, includeVision: false)
      }
      return NemotronHModel(try JSONDecoder().decode(NemotronHConfiguration.self, from: try denseNemotronHConfiguration(data)))
    }
    await LLMTypeRegistry.shared.registerModelType("nemotron_h_omni") { data in
      try NativeNemotronHOmniVLM(configurationData: data, includeVision: false)
    }
    await NativeNemotronHOmniRegistration.register()
    await LLMTypeRegistry.shared.registerModelType("qwen3_5_moe_text") { data in
      try validateQwen35MoEText(data)
      // Qwen35MoEModel's public decoder accepts a flat text config. Its sanitizer handles
      // both model.* and language_model.* weights, including fused gate/up expert tensors.
      return Qwen35MoEModel(try JSONDecoder().decode(Qwen35Configuration.self, from: data))
    }
  }

  /// Dense Nemotron-H (Nano 4B, Nano 9B v2) has no mixture-of-experts keys. The pinned
  /// `NemotronHConfiguration` decodes them as required, so a dense pattern (no `E` block) gets
  /// inert placeholders; they are never read because no layer builds a router.
  static func denseNemotronHConfiguration(_ data: Data) throws -> Data {
    guard var root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw invalid("Nemotron-H config.json must be a JSON object.")
    }
    if root["hybrid_override_pattern"] == nil, let kinds = root["layers_block_type"] as? [String] {
      // Nemotron 3.5 packs name their layers instead of spelling the pattern; the MTP head is a
      // separate block list (`mtp_layers_block_type`) and is not part of the 52-layer stack.
      guard !kinds.isEmpty else { throw invalid("Nemotron-H layers_block_type must not be empty.") }
      let letters = ["mamba": "M", "attention": "*", "mlp": "-", "moe": "E"]
      let mapped = kinds.compactMap { letters[$0] }
      guard mapped.count == kinds.count else { throw invalid("Nemotron-H layers_block_type has an unknown block kind.") }
      root["hybrid_override_pattern"] = mapped.joined()
    }
    let pattern: String
    if let text = root["hybrid_override_pattern"] as? String { pattern = text }
    else if let parts = root["hybrid_override_pattern"] as? [String] { pattern = parts.joined() }
    else { throw invalid("Nemotron-H requires hybrid_override_pattern or layers_block_type.") }
    guard !pattern.isEmpty, pattern.allSatisfy({ "M*-E".contains($0) }), pattern.contains("M") else {
      throw invalid("Nemotron-H hybrid_override_pattern may only use M, *, - and E blocks.")
    }
    if let declaredLayers = root["num_hidden_layers"] as? Int {
      if pattern.count != declaredLayers {
        throw invalid("Nemotron-H layer schedule length (\(pattern.count)) does not match num_hidden_layers (\(declaredLayers)).")
      }
    } else {
      root["num_hidden_layers"] = pattern.count
    }
    if !pattern.contains("E") {
      for key in ["moe_intermediate_size", "moe_shared_expert_intermediate_size", "n_routed_experts",
        "num_experts_per_tok"] where root[key] == nil { root[key] = 1 }
    }
    return try JSONSerialization.data(withJSONObject: root)
  }

  static func register() async {
    // Row 2448: the reviewed mlx-swift-lm patch set routes Gated DeltaNet layers through MLX core's
    // fused kernel. An unpatched checkout would silently decode on the slower Orvlet kernel.
    precondition(orvletFastGatedDeltaRevision == 1,
      "The pinned mlx-swift-lm is missing the row 2448 fused gated-delta route; restore the reviewed patch set.")
    // Rows 2166/2225: speculative verification runs the decode step's own Gated DeltaNet
    // arithmetic; without the patch a verify row can round differently from plain decoding.
    precondition(orvletExactSpeculativeGatedDeltaRevision == 1,
      "The pinned mlx-swift-lm is missing the rows 2166/2225 exact speculative gated-delta route; restore the reviewed patch set.")
    await registration.value
  }

  static func validateQwen35MoEText(_ data: Data) throws {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      root["model_type"] as? String == "qwen3_5_moe_text", root["text_config"] == nil,
      (root["vision_config"] as? [String: Any] ?? [:]).isEmpty else {
      throw invalid("Qwen3.5 MoE text requires its flat text-only configuration.")
    }
    func positive(_ name: String, default fallback: Int? = nil) throws -> Int {
      guard let value = root[name] as? Int ?? fallback, (1...4_194_304).contains(value) else {
        throw invalid("Qwen3.5 MoE text requires a positive \(name).")
      }
      return value
    }
    let hidden = try positive("hidden_size")
    let heads = try positive("num_attention_heads")
    let keyHeads = try positive("num_key_value_heads")
    let experts = try positive("num_experts")
    let topK = try positive("num_experts_per_tok")
    let headDimension = try positive("head_dim", default: hidden / heads)
    let layers = try positive("num_hidden_layers")
    _ = try positive("vocab_size")
    _ = try positive("moe_intermediate_size")
    _ = try positive("shared_expert_intermediate_size")
    let interval = try positive("full_attention_interval", default: 4)
    let linearKeys = try positive("linear_num_key_heads", default: 16)
    let linearValues = try positive("linear_num_value_heads", default: 64)
    _ = try positive("linear_key_head_dim", default: 192)
    _ = try positive("linear_value_head_dim", default: 128)
    _ = try positive("linear_conv_kernel_dim", default: 4)
    guard heads % keyHeads == 0, headDimension % 2 == 0, topK <= experts,
      linearValues % linearKeys == 0 else {
      throw invalid("Qwen3.5 MoE text attention and expert dimensions are inconsistent.")
    }
    // output_gate_type describes the GDN gated RMSNorm. The pinned implementation uses
    // SiLU (Swish) there; full-attention output gating separately remains sigmoid.
    guard ["swish", "silu"].contains(root["output_gate_type"] as? String ?? "swish"),
      root["attn_output_gate"] as? Bool != false,
      (root["hidden_act"] as? String ?? "silu") == "silu",
      (root["decoder_sparse_step"] as? Int ?? 1) == 1,
      (root["mlp_only_layers"] as? [Int] ?? []).isEmpty else {
      throw invalid("Qwen3.5 MoE text requires its SiLU gated normalization and complete expert layers.")
    }
    if let types = root["layer_types"] as? [String],
      types != (0..<layers).map({ ($0 + 1) % interval == 0 ? "full_attention" : "linear_attention" }) {
      throw invalid("Qwen3.5 MoE text layer types must match the declared full-attention interval.")
    }
    let rotary = root["rope_parameters"] as? [String: Any] ?? root["rope_scaling"] as? [String: Any] ?? [:]
    let fraction = (rotary["partial_rotary_factor"] as? NSNumber)?.doubleValue
      ?? (root["partial_rotary_factor"] as? NSNumber)?.doubleValue ?? 0.25
    let dimensions = Double(headDimension) * fraction
    guard fraction.isFinite, fraction > 0, fraction <= 1, dimensions >= 2,
      dimensions <= Double(headDimension), Int(dimensions) % 2 == 0 else {
      throw invalid("Qwen3.5 MoE text requires a positive, even partial rotary dimension.")
    }
  }

  private static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_model", message: message) }
}
