// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXVLM

enum NativePrismHadamardBonsai25VLM {
  struct Geometry: Sendable, Equatable {
    let hidden: Int
    let intermediate: Int
    let vocabulary: Int
    let attentionHeads: Int
    let kvHeads: Int
    let headWidth: Int
  }

  /// Validate the text geometry shared by both the vision admission and MTP v2 sidecar discovery
  /// (works for text-only and vision-capable Bonsai 2.5 packs alike).
  static func textGeometry(configuration: Data) throws -> Geometry {
    guard configuration.count <= 4 << 20,
      let root = try JSONSerialization.jsonObject(with: configuration) as? [String: Any],
      root["model_type"] as? String == NativePrismHadamardQwen35Contract.modelType,
      root["base_model_type"] as? String == "qwen3_5",
      let components = root["components"] as? [String: Any],
      NativePrismHadamardManifest.boolean(components["text"]) == true,
      NativePrismHadamardManifest.boolean(components["mtp"]) == false,
      let text = root["text_config"] as? [String: Any], text["model_type"] as? String == "qwen3_5_text",
      NativePrismHadamardManifest.boolean(text["tie_word_embeddings"]) == false
    else { throw invalid("The Bonsai 2.5 pack needs an untied Qwen3.5 text configuration.") }

    func positive(_ object: [String: Any], _ key: String) throws -> Int {
      guard let number = NativePrismHadamardManifest.integer(object[key]), (1...(1 << 20)).contains(number) else {
        throw invalid("The Bonsai 2.5 config needs a positive \(key).")
      }
      return number
    }

    let hidden = try positive(text, "hidden_size")
    let heads = try positive(text, "num_attention_heads")
    let kvHeads = try positive(text, "num_key_value_heads")
    guard heads.isMultiple(of: kvHeads) else {
      throw invalid("The Bonsai 2.5 text attention geometry is incompatible.")
    }
    return Geometry(hidden: hidden, intermediate: try positive(text, "intermediate_size"),
      vocabulary: try positive(text, "vocab_size"), attentionHeads: heads, kvHeads: kvHeads,
      headWidth: try positive(text, "head_dim"))
  }

  /// Validate the vision declaration independently of the packed text modules.
  static func admit(configuration: Data) throws -> Geometry {
    let geometry = try textGeometry(configuration: configuration)
    guard let root = try JSONSerialization.jsonObject(with: configuration) as? [String: Any],
      let components = root["components"] as? [String: Any],
      NativePrismHadamardManifest.boolean(components["vision"]) == true,
      let vision = root["vision_config"] as? [String: Any], vision["model_type"] as? String == "qwen3_5"
    else { throw invalid("The Bonsai 2.5 pack needs an untied Qwen3.5 text model and a vision tower.") }

    func positive(_ object: [String: Any], _ key: String) throws -> Int {
      guard let number = NativePrismHadamardManifest.integer(object[key]), (1...(1 << 20)).contains(number) else {
        throw invalid("The Bonsai 2.5 config needs a positive \(key).")
      }
      return number
    }

    let visionHidden = try positive(vision, "hidden_size")
    let visionHeads = try positive(vision, "num_heads")
    guard geometry.hidden == (try positive(vision, "out_hidden_size")),
      visionHidden.isMultiple(of: visionHeads) else {
      throw invalid("The Bonsai 2.5 text and vision geometry is incompatible.")
    }
    for key in ["depth", "in_channels", "intermediate_size", "num_position_embeddings",
      "patch_size", "spatial_merge_size", "temporal_patch_size"] {
      _ = try positive(vision, key)
    }
    return geometry
  }

  /// Header-only check mirroring `route(weights:)` before any weight bytes are mapped by
  /// `VLMModelFactory`: every vision tensor must be unrotated floating point (`.weight`/`.bias`),
  /// both vision and text branches must be present, and normalized names must not collide.
  static func checkVisionWeights(directory: URL) throws {
    let file = try NativePrismHadamardSafetensors(url: directory.appendingPathComponent("model.safetensors"))
    var seen = Set<String>()
    var hasVision = false
    var hasText = false
    for (raw, tensor) in file.tensors {
      let name: String
      if raw.hasPrefix("model.visual.") || raw.hasPrefix("vision_tower.") {
        guard ["F16", "BF16", "F32"].contains(tensor.dtype), raw.hasSuffix(".weight") || raw.hasSuffix(".bias") else {
          throw invalid("Bonsai 2.5 needs unrotated floating-point vision weights.")
        }
        let prefix = raw.hasPrefix("model.visual.") ? "model.visual." : "vision_tower."
        name = "vision_tower." + raw.dropFirst(prefix.count)
        hasVision = true
      } else if raw.hasPrefix("language_model.model.") || raw.hasPrefix("language_model.lm_head.") {
        name = raw
        hasText = true
      } else if raw.hasPrefix("model.language_model.") {
        name = "language_model.model." + raw.dropFirst("model.language_model.".count)
        hasText = true
      } else if (raw.hasPrefix("model.") && !raw.hasPrefix("model.visual")) || raw.hasPrefix("lm_head.") {
        name = "language_model." + raw
        hasText = true
      } else {
        throw invalid("Bonsai 2.5 has a tensor outside its vision and language namespaces.")
      }
      guard name.split(separator: ".", omittingEmptySubsequences: false).allSatisfy({ !$0.isEmpty }),
        seen.insert(name).inserted else {
        throw invalid("Bonsai 2.5 has ambiguous or malformed tensor names.")
      }
    }
    guard hasVision, hasText else { throw invalid("Bonsai 2.5 vision loading requires both parameter branches.") }
  }

  /// Resolves `Qwen3VLProcessor` for `prism_hadamard_qwen35` packs, mirroring
  /// `Qwen35ProcessorLoadingResolver` when processor metadata is omitted.
  struct ProcessorResolver: VLMProcessorLoadingResolver {
    func fallbackProcessorConfiguration(for context: VLMProcessorLoadingContext) throws -> VLMProcessorConfiguration? {
      guard context.modelType == NativePrismHadamardQwen35Contract.modelType else { return nil }
      return try Qwen35ProcessorLoadingResolver().fallbackProcessorConfiguration(
        for: VLMProcessorLoadingContext(
          modelId: context.modelId, modelType: "qwen3_5", configurationData: context.configurationData))
    }

    func processorType(for context: VLMProcessorLoadingContext, declaredProcessorType: String?) throws -> String? {
      guard context.modelType == NativePrismHadamardQwen35Contract.modelType else { return nil }
      return declaredProcessorType ?? "Qwen3VLProcessor"
    }
  }

  private static let registration = Task {
    await VLMTypeRegistry.shared.registerModelType(NativePrismHadamardQwen35Contract.modelType) { data in
      guard let prepared = NativePrismHadamardPreflight.prepared else {
        throw invalid(
          "A Prism Hadamard vision pack loads only through the engine's model loader, which admits its transform files first.")
      }
      guard prepared.configurationDigest == NativePrismHadamardPreflight.digest(data) else {
        throw invalid("config.json changed after it was admitted. Reload the model.")
      }
      return try makeModel(configuration: data)
    }
    VLMProcessorLoadingRegistry.shared.register(ProcessorResolver())
  }

  static func register() async { await registration.value }

  /// `.vision` only for a `prism_hadamard_qwen35` folder with processor metadata, an admitted
  /// packed-text contract, and a valid Qwen3.5 vision tower; text-only packs stay on `.language`.
  static func readiness(family: String, data: Data, hasProcessor: Bool) async -> NativeModelReadiness? {
    guard family == NativePrismHadamardQwen35Contract.modelType, hasProcessor,
      (try? NativePrismHadamardQwen35Contract(data: data)) != nil,
      (try? admit(configuration: data)) != nil
    else { return nil }
    await register()
    return .init(loader: .vision, reason: "MLX vision model: accepts images and text. Files and memory are checked when loading.")
  }

  /// Loads a vision-capable `prism_hadamard_qwen35` pack through `VLMModelFactory`, or returns nil
  /// for other families.
  static func load(_ model: LocalMLXModel) async throws -> ModelContainer? {
    let config = HubModelFiles.json(model.directory.appendingPathComponent("config.json"))
    guard config?["model_type"] as? String == NativePrismHadamardQwen35Contract.modelType else { return nil }
    await register()
    return try await NativePrismHadamardPreflight.loading(directory: model.directory) {
      try checkVisionWeights(directory: model.directory)
      var context = try await VLMModelFactory.shared._load(
        configuration: model.loadConfiguration.resolved,
        tokenizerLoader: NativeMLXTokenizerLoader(
          templates: model.chatTemplate?.sources, isolated: model.chatTemplate?.custom == true))
      context.processor = try await NativeCheckpointImageProcessor.wrap(context.processor, directory: model.directory,
        tokenizer: context.tokenizer, idefics: nil, pixtral: nil)
      return ModelContainer(context: context)
    }
  }

  /// The pinned Qwen3.5 VLM module owns the tower. Existing packed layers are installed only
  /// into the text branch. The caller supplies the separately admitted Hadamard manifest.
  static func makeModel(configuration: Data) throws -> Qwen35 {
    _ = try admit(configuration: configuration)
    let contract = try NativePrismHadamardQwen35Contract(data: configuration)
    let config = try JSONDecoder().decode(MLXVLM.Qwen35Configuration.self, from: configuration)
    let model = Qwen35(config)
    try contract.install(into: model)
    return model
  }

  static func route(weights: [String: MLXArray]) throws -> [String: MLXArray] {
    var routed: [String: MLXArray] = [:]
    var hasVision = false
    var hasText = false
    for (raw, weight) in weights {
      let name: String
      if raw.hasPrefix("model.visual.") || raw.hasPrefix("vision_tower.") {
        guard [.float16, .bfloat16, .float32].contains(weight.dtype), raw.hasSuffix(".weight") || raw.hasSuffix(".bias") else {
          throw invalid("Bonsai 2.5 needs unrotated floating-point vision weights.")
        }
        let prefix = raw.hasPrefix("model.visual.") ? "model.visual." : "vision_tower."
        name = "vision_tower." + raw.dropFirst(prefix.count)
        hasVision = true
      } else if raw.hasPrefix("language_model.model.") || raw.hasPrefix("language_model.lm_head.") {
        name = raw
        hasText = true
      } else if raw.hasPrefix("model.language_model.") {
        name = "language_model.model." + raw.dropFirst("model.language_model.".count)
        hasText = true
      } else if raw.hasPrefix("model.") && !raw.hasPrefix("model.visual") || raw.hasPrefix("lm_head.") {
        name = "language_model." + raw
        hasText = true
      } else {
        throw invalid("Bonsai 2.5 has a tensor outside its vision and language namespaces.")
      }
      guard name.split(separator: ".", omittingEmptySubsequences: false).allSatisfy({ !$0.isEmpty }),
        routed.updateValue(weight, forKey: name) == nil else {
        throw invalid("Bonsai 2.5 has ambiguous or malformed tensor names.")
      }
    }
    guard hasVision, hasText else { throw invalid("Bonsai 2.5 vision loading requires both parameter branches.") }
    return routed
  }

  struct MTPBinding {
    let source: LocalMLXModel.FileIdentity
    /// Source name to pinned one-layer MTP drafter name.
    let tensorNames: [String: String]
    let geometry: Geometry
    let quantization = NativeMTPHeadDraft.Quantization(groupSize: 32, bits: 4)
    let normsArePreshifted = true
    let sharesTargetEmbeddingAndHead = true
  }

  static let sidecarPath = "mtp/mtp-v2-head.safetensors"

  static func discoverHead(in directory: URL, geometry: Geometry) throws -> MTPBinding? {
    let root = directory.resolvingSymlinksInPath()
    let subdirectory = root.appendingPathComponent("mtp", isDirectory: true)
    let url = subdirectory.appendingPathComponent("mtp-v2-head.safetensors")
    let fileManager = FileManager.default
    for entry in [subdirectory, url] {
      if (try? fileManager.destinationOfSymbolicLink(atPath: entry.path)) != nil {
        throw invalid("The Bonsai 2.5 MTP sidecar path contains a symbolic link.")
      }
    }
    guard fileManager.fileExists(atPath: url.path) else { return nil }
    let identity = try LocalMLXModel.fileIdentity(url)
    let header = try NativeSafetensorsHeaders.read(url)
    let names = try validate(head: header, fileBytes: identity.size, geometry: geometry)
    guard try LocalMLXModel.fileIdentity(url) == identity else {
      throw invalid("The Bonsai 2.5 MTP sidecar changed during admission.")
    }
    return MTPBinding(source: identity, tensorNames: names, geometry: geometry)
  }

  /// Exact bundled v2 schema from Prism's pack. The plain pinned MTP loader cannot consume the
  /// original names, so the binding records the explicit rewrite required at staging time.
  private static func validate(head: NativeSafetensorsHeaders.Header, fileBytes: UInt64, geometry: Geometry)
    throws -> [String: String]
  {
    let hidden = geometry.hidden
    let q = geometry.attentionHeads * geometry.headWidth
    let kv = geometry.kvHeads * geometry.headWidth
    let layers = "layers.0."
    let attention = layers + "self_attn."
    let mlp = layers + "mlp."
    let projections: [(String, String, Int, Int)] = [
      ("nextn.eh_proj", "fc", hidden, 2 * hidden),
      ("attn_q", attention + "q_proj", 2 * q, hidden),
      ("attn_k", attention + "k_proj", kv, hidden),
      ("attn_v", attention + "v_proj", kv, hidden),
      ("attn_output", attention + "o_proj", hidden, q),
      ("ffn_gate", mlp + "gate_proj", geometry.intermediate, hidden),
      ("ffn_up", mlp + "up_proj", geometry.intermediate, hidden),
      ("ffn_down", mlp + "down_proj", hidden, geometry.intermediate),
    ]
    let norms: [(String, String, Int)] = [
      ("nextn.enorm", "pre_fc_norm_embedding", hidden),
      ("nextn.hnorm", "pre_fc_norm_hidden", hidden),
      ("nextn.shared_head_norm", "norm", hidden),
      ("attn_norm", layers + "input_layernorm", hidden),
      ("post_attention_norm", layers + "post_attention_layernorm", hidden),
      ("attn_q_norm", attention + "q_norm", geometry.headWidth),
      ("attn_k_norm", attention + "k_norm", geometry.headWidth),
    ]

    var names: [String: String] = [:]
    func require(_ source: String, _ target: String, shape: [Int], packed: Bool) throws {
      guard let tensor = head.tensors[source], tensor.shape == shape,
        packed ? tensor.dtype == "U32" : ["F16", "BF16", "F32"].contains(tensor.dtype) else {
        throw invalid("Bonsai 2.5 MTP tensor \(source) has the wrong shape or data type.")
      }
      let scalarBytes: UInt64 = packed || tensor.dtype == "F32" ? 4 : 2
      let bytes = try LocalMLXModel.checkedProduct(shape.map(UInt64.init) + [scalarBytes])
      guard UInt64(tensor.byteCount) == bytes else {
        throw invalid("Bonsai 2.5 MTP tensor \(source) has an inconsistent byte range.")
      }
      names[source] = "mtp." + target
    }
    for (source, target, rows, columns) in projections {
      guard columns.isMultiple(of: 32) else { throw invalid("Bonsai 2.5 MTP dimensions must align to group 32.") }
      try require(source + ".weight", target + ".weight", shape: [rows, columns / 8], packed: true)
      for suffix in [".scales", ".biases"] {
        try require(source + suffix, target + suffix, shape: [rows, columns / 32], packed: false)
      }
    }
    for (source, target, width) in norms {
      try require(source + ".weight", target + ".weight", shape: [width], packed: false)
    }
    guard names.count == head.tensors.count else { throw invalid("Bonsai 2.5 MTP contains unexpected tensors.") }
    var offset = head.dataStart
    for tensor in head.tensors.values.sorted(by: { $0.start < $1.start }) {
      guard tensor.start == offset else { throw invalid("Bonsai 2.5 MTP tensor data overlaps or has gaps.") }
      offset = tensor.end
    }
    guard UInt64(offset) == fileBytes else { throw invalid("Bonsai 2.5 MTP sidecar has trailing bytes.") }
    return names
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}
