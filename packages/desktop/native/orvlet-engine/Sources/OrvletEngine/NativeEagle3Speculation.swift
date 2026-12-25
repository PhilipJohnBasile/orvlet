// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// Admission and loading of a local EAGLE-3 draft head for a Qwen3 MLX text target
/// (specs/orvlet-engine-eagle3-speculation-row-603.md). The head folder must hold the `speculators`
/// layout (`config.json` with `speculators_model_type: eagle3` and one `model.safetensors`). It is
/// matched to the loaded target by architecture and dimensions, never by a repository name, and it is
/// never downloaded.
enum NativeEagle3Head {
  static let weightsName = "model.safetensors"

  struct Prepared: Sendable {
    let directory: URL
    let configuration: NativeEagle3Configuration
    let weights: LocalMLXModel.FileIdentity
  }

  /// Whether a folder declares an EAGLE-3 speculator, without validating it against a target.
  static func declaresEagle3(_ directory: URL) -> Bool {
    guard let root = try? readConfig(directory.appendingPathComponent("config.json")) else { return false }
    return root["speculators_model_type"] as? String == "eagle3"
  }

  private static func readConfig(_ link: URL) throws -> [String: Any] {
    // Model folders may hold symbolic links to snapshot files; the file behind the link is read.
    let url = link.resolvingSymlinksInPath()
    let values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
    guard values.isRegularFile == true, let size = values.fileSize, size > 0, size <= 1 << 20,
      let root = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
    else { throw unsupported("The EAGLE-3 head folder needs a readable config.json.") }
    return root
  }

  /// Checks the head's declared verifier architecture and dimensions against the target's config.
  static func prepare(directory: URL, target: LocalMLXModel) throws -> Prepared {
    let root = directory.standardizedFileURL
    let head = try readConfig(root.appendingPathComponent("config.json"))
    guard head["speculators_model_type"] as? String == "eagle3",
      let layer = head["transformer_layer_config"] as? [String: Any],
      let speculators = head["speculators_config"] as? [String: Any],
      let verifier = speculators["verifier"] as? [String: Any],
      (verifier["architectures"] as? [String])?.contains("Qwen3ForCausalLM") == true
    else { throw unsupported("The selected head is not an EAGLE-3 speculator for a Qwen3 target.") }
    let targetConfig = try readConfig(target.directory.appendingPathComponent("config.json"))
    guard targetConfig["model_type"] as? String == "qwen3", target.loader == .language,
      let targetHidden = targetConfig["hidden_size"] as? Int,
      let targetLayers = targetConfig["num_hidden_layers"] as? Int, targetLayers >= 6,
      let targetVocabulary = targetConfig["vocab_size"] as? Int
    else { throw unsupported("EAGLE-3 heads draft for a local Qwen3 MLX text target.") }

    func integer(_ key: String) throws -> Int {
      guard let value = layer[key] as? Int, value > 0, value <= 1 << 20 else {
        throw unsupported("The EAGLE-3 head config has no valid \(key).")
      }
      return value
    }
    let hidden = try integer("hidden_size")
    let heads = try integer("num_attention_heads")
    let headDimension = (layer["head_dim"] as? Int) ?? hidden / heads
    let declaredTargetHidden = (head["target_hidden_size"] as? Int) ?? hidden
    guard (layer["num_hidden_layers"] as? Int) == 1, (layer["mlp_bias"] as? Bool) != true,
      (layer["attention_bias"] as? Bool) != true, layer["rope_scaling"] == nil || layer["rope_scaling"] is NSNull,
      declaredTargetHidden == targetHidden, try integer("vocab_size") == targetVocabulary,
      let draftVocabulary = head["draft_vocab_size"] as? Int, (1...targetVocabulary).contains(draftVocabulary),
      headDimension > 0
    else { throw unsupported("The EAGLE-3 head does not match the loaded target's dimensions or vocabulary.") }
    // The `speculators` default reads the residual stream entering layers 2, L/2 and L-3.
    let declared = head["eagle_aux_hidden_state_layer_ids"] as? [Int]
    let auxiliary = declared ?? [2, targetLayers / 2, targetLayers - 3]
    guard auxiliary.count == 3, auxiliary.allSatisfy({ (0..<targetLayers).contains($0) }) else {
      throw unsupported("The EAGLE-3 head names target layers outside the loaded model.")
    }
    let configuration = NativeEagle3Configuration(
      hiddenSize: hidden, intermediateSize: try integer("intermediate_size"), attentionHeads: heads,
      kvHeads: try integer("num_key_value_heads"), headDimension: headDimension,
      rmsNormEps: Float((layer["rms_norm_eps"] as? Double) ?? 1e-6),
      ropeTheta: Float((layer["rope_theta"] as? Double) ?? 1_000_000),
      targetVocabularySize: targetVocabulary, draftVocabularySize: draftVocabulary, targetHiddenSize: targetHidden,
      normBeforeResidual: (head["norm_before_residual"] as? Bool) ?? false, auxiliaryLayers: auxiliary)
    let weightsURL = root.appendingPathComponent(weightsName)
    let weights = try LocalMLXModel.fileIdentity(weightsURL)
    guard weights.size > 8 else { throw unsupported("The EAGLE-3 head folder has no completed model.safetensors.") }
    return Prepared(directory: root, configuration: configuration, weights: weights)
  }

  /// Builds the drafter and loads exactly its declared tensors; any missing, extra or mis-shaped
  /// tensor refuses the head.
  static func load(_ prepared: Prepared) throws -> NativeEagle3Drafter {
    let url = prepared.directory.appendingPathComponent(weightsName)
    guard try LocalMLXModel.fileIdentity(url) == prepared.weights else {
      throw CoreFailure(code: "provider_changed", message: "The EAGLE-3 head changed before loading.")
    }
    var arrays = try MLX.loadArrays(url: url)
    guard let offsets = arrays.removeValue(forKey: "d2t") else {
      throw unsupported("The EAGLE-3 head has no d2t draft-to-target map.")
    }
    arrays.removeValue(forKey: "t2d")
    let drafter = NativeEagle3Drafter(prepared.configuration)
    let expected = Dictionary(drafter.parameters().flattened(), uniquingKeysWith: { first, _ in first })
    guard Set(arrays.keys) == Set(expected.keys),
      arrays.allSatisfy({ key, value in expected[key]?.shape == value.shape })
    else { throw unsupported("The EAGLE-3 head's tensors do not match its declared layout.") }
    try drafter.update(parameters: ModuleParameters.unflattened(arrays), verify: .all)
    try drafter.setDraftToTarget(offsets)
    eval(drafter.parameters())
    guard try LocalMLXModel.fileIdentity(url) == prepared.weights else {
      throw CoreFailure(code: "provider_changed", message: "The EAGLE-3 head changed while it was loading.")
    }
    return drafter
  }

  /// Points the loaded Qwen3 target at the head's feature layers, or clears them (nil).
  static func attach(_ layers: [Int]?, to model: any LanguageModel) throws {
    guard let qwen = model as? Qwen3Model else {
      throw unsupported("EAGLE-3 heads draft for a local Qwen3 MLX text target.")
    }
    qwen.orvletAuxiliaryHiddenLayers = layers
  }

  private static func unsupported(_ message: String) -> CoreFailure {
    CoreFailure(code: "unavailable_capability", message: message)
  }
}

extension NativeMTPModel {
  /// Loads an installed EAGLE-3 head as the Qwen3 target's drafter. Its weights are a separate
  /// folder, so they are reserved here with the head's private key/value cache.
  static func loadEagle3(_ selection: LocalMLXModel, head: EngineCatalogEntry, depth: Int,
    core: EngineGovernor) async throws -> NativeMTPModel {
    guard depthRange.contains(depth) else {
      throw CoreFailure(code: "invalid_input", message: "mtpDepth must be from 1 to 3.")
    }
    try selection.validate()
    let prepared = try NativeEagle3Head.prepare(directory: URL(fileURLWithPath: head.path, isDirectory: true),
      target: selection)
    let configuration = prepared.configuration
    let cacheBytes = try LocalMLXModel.checkedProduct([UInt64(configuration.kvHeads),
      UInt64(configuration.headDimension), 4, UInt64(max(1, selection.contextTokens))])
    let lease = try core.reserveModelMemory(
      NativeMemoryEstimate(weightsBytes: prepared.weights.size, cacheBytes: cacheBytes, overheadBytes: 256 << 20),
      job: UUID().uuidString, advice: "Load the model with a shorter context or without the EAGLE-3 head.")
    try Task.checkCancellation()
    let mlxPoolLease = EngineMLXMemoryPool.shared.acquire()
    defer { withExtendedLifetime(mlxPoolLease) {} }
    let drafter = try NativeEagle3Head.load(prepared)
    try Task.checkCancellation()
    try selection.validate()
    let container = MTPDrafterContainer(context: MTPDrafterContext(
      configuration: ModelConfiguration(directory: prepared.directory, defaultPrompt: ""), model: drafter))
    guard supportedDepths(maximumBlockSize: drafter.maximumBlockSize).contains(depth) else {
      throw CoreFailure(code: "unavailable_capability", message: "The EAGLE-3 head does not support the requested depth.")
    }
    return NativeMTPModel(eagle3: container, depth: depth, maximumBlockSize: drafter.maximumBlockSize,
      selectionIdentity: selection.identity, headID: head.id,
      headIdentity: [head.id, String(prepared.weights.size), String(prepared.weights.modified.timeIntervalSince1970)]
        .joined(separator: "|"),
      auxiliaryLayers: configuration.auxiliaryLayers,
      cacheLease: lease, mlxPoolLease: mlxPoolLease)
  }
}
