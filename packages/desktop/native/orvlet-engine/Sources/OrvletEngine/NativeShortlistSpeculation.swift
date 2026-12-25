// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// Admission and loading of an Orvlet shortlist drafter for a local Qwen3 MLX text target
/// (specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md, row 1688). The folder holds the
/// Orvlet drafter format (`config.json` with `model_type: orvlet_shortlist_drafter` and one
/// `model.safetensors`). It is matched to the loaded target by its declared target dimensions and
/// checked tensor by tensor. Nothing is downloaded, and third-party EAGLE-4 exports are refused.
enum NativeShortlistHead {
  static let modelType = "orvlet_shortlist_drafter"
  static let formatVersion = 1
  static let weightsName = "model.safetensors"
  static let maximumCandidates = 1024

  struct Prepared: Sendable {
    let directory: URL
    let configuration: NativeShortlistConfiguration
    let weights: LocalMLXModel.FileIdentity
  }

  /// Whether a folder declares an Orvlet shortlist drafter, without validating it against a target.
  static func declaresShortlist(_ directory: URL) -> Bool {
    guard let root = try? readConfig(directory.appendingPathComponent("config.json")) else { return false }
    return root["model_type"] as? String == modelType
  }

  /// Whether a folder is a third-party EAGLE-4 draft export, which the Engine does not load.
  static func declaresForeignExport(_ directory: URL) -> Bool {
    guard let root = try? readConfig(directory.appendingPathComponent("config.json")) else { return false }
    return isForeignExport(root)
  }

  static func isForeignExport(_ root: [String: Any]) -> Bool {
    let architectures = (root["architectures"] as? [String]) ?? []
    let licenses = [root["license"], root["license_name"]].compactMap { $0 as? String }.map { $0.lowercased() }
    return architectures.contains("LlamaForCausalLMEagle4") || licenses.contains("eagle-4")
  }

  static let foreignExportMessage = "EAGLE-4 draft exports are not supported. Orvlet loads its own shortlist drafter format; "
    + "train one for this target in the train worker (drafter-train)."

  private static func readConfig(_ link: URL) throws -> [String: Any] {
    let url = link.resolvingSymlinksInPath()
    let values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
    guard values.isRegularFile == true, let size = values.fileSize, size > 0, size <= 1 << 20,
      let root = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
    else { throw unsupported("The drafter folder needs a readable config.json.") }
    return root
  }

  /// Checks the drafter's declared target, layer and shortlist against the loaded target's config.
  static func prepare(directory: URL, target: LocalMLXModel) throws -> Prepared {
    let root = directory.standardizedFileURL
    let config = try readConfig(root.appendingPathComponent("config.json"))
    if isForeignExport(config) { throw unsupported(foreignExportMessage) }
    guard config["model_type"] as? String == modelType else {
      throw unsupported("The selected folder is not an Orvlet shortlist drafter.")
    }
    guard config["orvlet_drafter_format"] as? Int == formatVersion else {
      throw unsupported("The drafter uses an unknown Orvlet drafter format version.")
    }
    guard let declared = config["target"] as? [String: Any], let layer = config["layer"] as? [String: Any] else {
      throw unsupported("The drafter config has no target or layer block.")
    }
    let targetConfig = try readConfig(target.directory.appendingPathComponent("config.json"))
    guard targetConfig["model_type"] as? String == "qwen3", target.loader == .language,
      let targetHidden = targetConfig["hidden_size"] as? Int,
      let targetLayers = targetConfig["num_hidden_layers"] as? Int, targetLayers >= 6,
      let targetVocabulary = targetConfig["vocab_size"] as? Int
    else { throw unsupported("Shortlist drafters draft for a local Qwen3 MLX text target.") }
    guard declared["model_type"] as? String == "qwen3", declared["hidden_size"] as? Int == targetHidden,
      declared["num_hidden_layers"] as? Int == targetLayers, declared["vocab_size"] as? Int == targetVocabulary
    else { throw unsupported("The drafter was made for a different target (hidden size, layers or vocabulary differ).") }

    func integer(_ key: String) throws -> Int {
      guard let value = layer[key] as? Int, value > 0, value <= 1 << 20 else {
        throw unsupported("The drafter layer config has no valid \(key).")
      }
      return value
    }
    let hidden = try integer("hidden_size")
    let heads = try integer("num_attention_heads")
    let kvHeads = try integer("num_key_value_heads")
    let headDimension = (layer["head_dim"] as? Int) ?? hidden / heads
    guard hidden == targetHidden, headDimension > 0, heads % kvHeads == 0 else {
      throw unsupported("The drafter layer does not match the target hidden size.")
    }
    let window = try integer("attention_window")
    guard window >= 16 else { throw unsupported("The drafter attention window must be at least 16 positions.") }
    guard let featureLayers = config["feature_layers"] as? [Int], featureLayers.count == 3,
      featureLayers.allSatisfy({ (0 ..< targetLayers).contains($0) })
    else { throw unsupported("The drafter must name three feature layers inside the target.") }
    var rank: Int?, candidates: Int?
    if let shortlist = config["shortlist"] as? [String: Any] {
      guard let r = shortlist["rank"] as? Int, let k = shortlist["candidates"] as? Int,
        (1 ... hidden).contains(r), (1 ... min(maximumCandidates, targetVocabulary)).contains(k)
      else { throw unsupported("The drafter shortlist rank or candidate count is out of range.") }
      rank = r
      candidates = k
    } else if let value = config["shortlist"], !(value is NSNull) {
      throw unsupported("The drafter shortlist block is malformed.")
    }
    let configuration = NativeShortlistConfiguration(
      layer: NativeEagle3Configuration(hiddenSize: hidden, intermediateSize: try integer("intermediate_size"),
        attentionHeads: heads, kvHeads: kvHeads, headDimension: headDimension,
        rmsNormEps: Float((layer["rms_norm_eps"] as? Double) ?? 1e-6),
        ropeTheta: Float((layer["rope_theta"] as? Double) ?? 1_000_000),
        targetVocabularySize: targetVocabulary, draftVocabularySize: targetVocabulary, targetHiddenSize: targetHidden,
        normBeforeResidual: true, auxiliaryLayers: featureLayers),
      window: window, rank: rank, candidates: candidates, featureNorm: (config["feature_norm"] as? Bool) ?? false)
    let weightsURL = root.appendingPathComponent(weightsName)
    let weights = try LocalMLXModel.fileIdentity(weightsURL)
    guard weights.size > 8 else { throw unsupported("The drafter folder has no completed model.safetensors.") }
    return Prepared(directory: root, configuration: configuration, weights: weights)
  }

  /// Builds the drafter and loads exactly its declared tensors; any missing, extra or mis-shaped
  /// tensor refuses it.
  static func load(_ prepared: Prepared) throws -> NativeShortlistDrafter {
    let url = prepared.directory.appendingPathComponent(weightsName)
    guard try LocalMLXModel.fileIdentity(url) == prepared.weights else {
      throw CoreFailure(code: "provider_changed", message: "The drafter changed before loading.")
    }
    let arrays = try MLX.loadArrays(url: url)
    let drafter = try build(prepared.configuration, arrays: arrays)
    guard try LocalMLXModel.fileIdentity(url) == prepared.weights else {
      throw CoreFailure(code: "provider_changed", message: "The drafter changed while it was loading.")
    }
    return drafter
  }

  /// The drafter for `configuration` with exactly `arrays` as its parameters.
  static func build(_ configuration: NativeShortlistConfiguration, arrays: [String: MLXArray]) throws
    -> NativeShortlistDrafter {
    let drafter = NativeShortlistDrafter(configuration)
    let expected = Dictionary(drafter.parameters().flattened(), uniquingKeysWith: { first, _ in first })
    let missing = Set(expected.keys).subtracting(arrays.keys).sorted()
    let extra = Set(arrays.keys).subtracting(expected.keys).sorted()
    guard missing.isEmpty, extra.isEmpty else {
      throw unsupported("The drafter's tensors do not match its config (missing: "
        + "\(missing.prefix(4).joined(separator: ", ")); unexpected: \(extra.prefix(4).joined(separator: ", "))).")
    }
    if let wrong = arrays.first(where: { key, value in expected[key]?.shape != value.shape }) {
      throw unsupported("The drafter tensor \(wrong.key) has shape \(wrong.value.shape), expected "
        + "\(expected[wrong.key]?.shape ?? []).")
    }
    try drafter.update(parameters: ModuleParameters.unflattened(arrays), verify: .all)
    eval(drafter.parameters())
    return drafter
  }

  private static func unsupported(_ message: String) -> CoreFailure {
    CoreFailure(code: "unavailable_capability", message: message)
  }
}

extension NativeMTPModel {
  /// Loads an Orvlet shortlist drafter as the Qwen3 target's feature head. Its weights are a
  /// separate folder, so they are reserved here with its private key/value cache.
  static func loadShortlist(_ selection: LocalMLXModel, head: EngineCatalogEntry, depth: Int,
    core: EngineGovernor) async throws -> NativeMTPModel {
    guard depthRange.contains(depth) else {
      throw CoreFailure(code: "invalid_input", message: "mtpDepth must be from 1 to 3.")
    }
    try selection.validate()
    let prepared = try NativeShortlistHead.prepare(directory: URL(fileURLWithPath: head.path, isDirectory: true),
      target: selection)
    let layer = prepared.configuration.layer
    let cacheBytes = try LocalMLXModel.checkedProduct([UInt64(layer.kvHeads), UInt64(layer.headDimension), 4,
      UInt64(max(1, selection.contextTokens))])
    let lease = try core.reserveModelMemory(
      NativeMemoryEstimate(weightsBytes: prepared.weights.size, cacheBytes: cacheBytes, overheadBytes: 256 << 20),
      job: UUID().uuidString, advice: "Load the model with a shorter context or without the drafter.")
    try Task.checkCancellation()
    let mlxPoolLease = EngineMLXMemoryPool.shared.acquire()
    defer { withExtendedLifetime(mlxPoolLease) {} }
    let drafter = try NativeShortlistHead.load(prepared)
    try Task.checkCancellation()
    try selection.validate()
    let container = MTPDrafterContainer(context: MTPDrafterContext(
      configuration: ModelConfiguration(directory: prepared.directory, defaultPrompt: ""), model: drafter))
    guard supportedDepths(maximumBlockSize: drafter.maximumBlockSize).contains(depth) else {
      throw CoreFailure(code: "unavailable_capability", message: "The drafter does not support the requested depth.")
    }
    return NativeMTPModel(eagle3: container, depth: depth, maximumBlockSize: drafter.maximumBlockSize,
      selectionIdentity: selection.identity, headID: head.id,
      headIdentity: [head.id, String(prepared.weights.size), String(prepared.weights.modified.timeIntervalSince1970)]
        .joined(separator: "|"),
      auxiliaryLayers: layer.auxiliaryLayers, cacheLease: lease, mlxPoolLease: mlxPoolLease)
  }
}
