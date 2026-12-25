// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// A trained LoRA/DoRA adapter from Orvlet's adapters folder, checked and ready to apply at load
/// (specs/train-and-export.md, "Try an adapter in the engine").
///
/// An adapter is a **load setting** (`load {adapter}` or a preset's `adapter`), never a request
/// parameter: an API request cannot choose, add or swap one. The adapter must live in the adapters
/// folder Main names in the options, carry Orvlet's record (`.orvlet-adapter.json`) naming the
/// base model it was trained on, and match that record's SHA-256.
struct EngineResolvedAdapter: Sendable, Equatable {
  static let recordName = ".orvlet-adapter.json"
  /// Main's record for a vision-language adapter bundle (rows 1557, 1635): the same checksum and
  /// base-model fields as `recordName`, written beside mlx-vlm's `adapters.safetensors`.
  static let visionRecordName = ".orvlet-vlm-adapter.json"
  static let visionRecordFormat = "orvlet.vlm-adapter"
  static let weightsName = "adapters.safetensors"
  static let ggufWeightsNames = ["adapter.gguf", "adapters.gguf"]
  static let configurationName = "adapter_config.json"
  /// The weights LoRA and DoRA layers add (`m` is DoRA's magnitude).
  static let adapterParameterNames: Set<String> = ["lora_a", "lora_b", "m"]

  let id: String
  let directory: URL
  let baseModel: String
  let fineTuneType: LoRAConfiguration.FineTuneType
  /// mlx-lm's `num_layers`: the last N transformer blocks; -1 means all of them.
  let numLayers: Int
  let rank: Int
  let scale: Float
  let keys: [String]?
  let weightsSHA256: String
  let weightsBytes: UInt64
  /// Which model family the adapter was trained on: a text adapter (mlx-lm) loads onto MLX text
  /// models, a vision-language adapter (mlx-vlm, language-model blocks only) onto MLX vision models.
  var modality: Modality = .text
  /// Whether this adapter is an MLX safetensors bundle or a llama.cpp GGUF LoRA file.
  var format: AdapterFormat = .mlx
  /// Relative filename of the validated weights artifact inside `directory`.
  var weightsFileName: String = EngineResolvedAdapter.weightsName
  var weightsURL: URL { directory.appendingPathComponent(weightsFileName) }

  enum Modality: String, Sendable, Equatable { case text, vision }
  enum AdapterFormat: String, Sendable, Equatable { case mlx, gguf }

  /// Adapter ids are the folder names Orvlet creates: lowercase letters, digits and `-`.
  static func validID(_ id: String) -> Bool {
    (1...64).contains(id.utf8.count) && id.utf8.allSatisfy { (97...122).contains($0) || (48...57).contains($0) || $0 == 45 }
      && !id.hasPrefix("-")
  }

  /// Lightweight catalog discovery check for `GET /lora-adapters` (does not hash weights).
  static func isDiscoverableFolder(_ folder: URL, fileManager: FileManager = .default) -> Bool {
    let recordPath = folder.appendingPathComponent(recordName).path
    guard fileManager.fileExists(atPath: recordPath) else { return false }
    if fileManager.fileExists(atPath: folder.appendingPathComponent(configurationName).path),
      fileManager.fileExists(atPath: folder.appendingPathComponent(weightsName).path) {
      return true
    }
    if let gguf = try? ggufWeightsFileName(in: folder, record: nil, fileManager: fileManager),
      fileManager.fileExists(atPath: folder.appendingPathComponent(gguf).path) {
      return true
    }
    if let record = try? json(folder.appendingPathComponent(recordName), what: "record"),
      let gguf = try? ggufWeightsFileName(in: folder, record: record, fileManager: fileManager),
      fileManager.fileExists(atPath: folder.appendingPathComponent(gguf).path) {
      return true
    }
    return false
  }

  /// Lightweight base-model and format summary read from `.orvlet-adapter.json` without hashing weights.
  static func recordedSummary(_ id: String, adaptersDirectory: String?) -> (baseModel: String, format: AdapterFormat)? {
    guard validID(id), let adaptersDirectory, !adaptersDirectory.isEmpty else { return nil }
    let folder = URL(fileURLWithPath: adaptersDirectory, isDirectory: true).appendingPathComponent(id, isDirectory: true)
    let recordURL = folder.appendingPathComponent(recordName)
    guard let data = try? Data(contentsOf: recordURL),
      let record = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let baseModel = record["baseModel"] as? String, !baseModel.isEmpty else { return nil }
    let fileManager = FileManager.default
    let isGGUF = Self.isGGUFAdapter(folder: folder, record: record, fileManager: fileManager)
    return (baseModel, isGGUF ? .gguf : .mlx)
  }

  private static func isGGUFAdapter(folder: URL, record: [String: Any], fileManager: FileManager) -> Bool {
    if let declared = (record["adapterFormat"] as? String)?.lowercased() {
      return declared == "gguf"
    }
    if (record["format"] as? String) == "orvlet.gguf-adapter" { return true }
    if let weightFile = (record["weightFile"] as? String) ?? (record["weightsFile"] as? String),
      weightFile.lowercased().hasSuffix(".gguf") { return true }
    let hasMLX = fileManager.fileExists(atPath: folder.appendingPathComponent(configurationName).path)
      || fileManager.fileExists(atPath: folder.appendingPathComponent(weightsName).path)
    if hasMLX { return false }
    let names = (try? fileManager.contentsOfDirectory(atPath: folder.path)) ?? []
    return names.contains { $0.lowercased().hasSuffix(".gguf") }
  }

  private static func ggufWeightsFileName(in folder: URL, record: [String: Any]?, fileManager: FileManager) throws -> String {
    if let declared = (record?["weightFile"] as? String) ?? (record?["weightsFile"] as? String), !declared.isEmpty {
      guard !declared.contains("/"), !declared.contains("\\"), declared != ".", declared != "..",
        declared.lowercased().hasSuffix(".gguf") else {
        throw CoreFailure(code: "invalid_input", message: "The GGUF adapter record names an invalid weightFile '\(declared)'.")
      }
      return declared
    }
    for preferred in ggufWeightsNames {
      if fileManager.fileExists(atPath: folder.appendingPathComponent(preferred).path) { return preferred }
    }
    let matches = ((try? fileManager.contentsOfDirectory(atPath: folder.path)) ?? [])
      .filter { $0.lowercased().hasSuffix(".gguf") }.sorted()
    guard matches.count == 1 else {
      throw CoreFailure(code: "model_not_found",
        message: matches.isEmpty ? "The GGUF adapter has no .gguf weights file."
          : "The GGUF adapter folder contains multiple .gguf files; set weightFile in .orvlet-adapter.json.")
    }
    return matches[0]
  }

  /// Resolves `id` inside `adaptersDirectory` and checks its files. Throws a `CoreFailure` naming
  /// what is wrong; nothing is loaded here.
  static func resolve(_ id: String, adaptersDirectory: String?) throws -> EngineResolvedAdapter {
    guard validID(id) else {
      throw CoreFailure(code: "invalid_input", message: "An adapter id is 1 to 64 lowercase letters, digits and '-'.")
    }
    guard let adaptersDirectory, !adaptersDirectory.isEmpty else {
      throw CoreFailure(code: "unavailable_capability", message: "This engine has no adapters folder.")
    }
    let root = URL(fileURLWithPath: adaptersDirectory, isDirectory: true).resolvingSymlinksInPath()
    let directory = root.appendingPathComponent(id, isDirectory: true).resolvingSymlinksInPath()
    guard directory.deletingLastPathComponent().path == root.path else {
      throw CoreFailure(code: "invalid_input", message: "The adapter '\(id)' is not in Orvlet's adapters folder.")
    }
    let fileManager = FileManager.default
    var isDirectory: ObjCBool = false
    guard fileManager.fileExists(atPath: directory.path, isDirectory: &isDirectory), isDirectory.boolValue else {
      throw CoreFailure(code: "model_not_found", message: "No adapter named '\(id)' was found. Refresh the adapter list.")
    }
    // A text adapter carries `.orvlet-adapter.json`; a vision-language bundle carries Main's
    // `.orvlet-vlm-adapter.json` instead.
    let textRecord = directory.appendingPathComponent(recordName)
    let visionRecord = directory.appendingPathComponent(visionRecordName)
    let modality: Modality = !fileManager.fileExists(atPath: textRecord.path) && fileManager.fileExists(atPath: visionRecord.path)
      ? .vision : .text
    let record = try json(modality == .vision ? visionRecord : textRecord, what: "record")
    guard let baseModel = record["baseModel"] as? String, !baseModel.isEmpty,
      let expected = (record["adapterSHA256"] as? String)?.lowercased(), expected.count == 64,
      expected.allSatisfy({ $0.isHexDigit }) else {
      throw CoreFailure(code: "invalid_input", message: "The adapter '\(id)' has no complete Orvlet record; it may still be training.")
    }
    if let declaredFormat = (record["adapterFormat"] as? String)?.lowercased(),
      declaredFormat != "mlx" && declaredFormat != "gguf" {
      throw CoreFailure(code: "invalid_input", message: "The adapter '\(id)' declares unsupported adapterFormat '\(declaredFormat)'.")
    }
    if modality == .vision {
      guard record["format"] as? String == visionRecordFormat, record["id"] as? String == id else {
        throw CoreFailure(code: "invalid_input", message: "The adapter '\(id)' has a vision-language record for another adapter.")
      }
    }
    if isGGUFAdapter(folder: directory, record: record, fileManager: fileManager) {
      guard modality == .text else {
        throw CoreFailure(code: "unavailable_capability", message: "GGUF LoRA adapters apply to GGUF chat models, not MLX vision-language models.")
      }
      let fileName = try ggufWeightsFileName(in: directory, record: record, fileManager: fileManager)
      let rawWeights = directory.appendingPathComponent(fileName)
      let resolvedWeights = rawWeights.resolvingSymlinksInPath()
      guard resolvedWeights.deletingLastPathComponent().path == directory.path,
        (try? fileManager.destinationOfSymbolicLink(atPath: rawWeights.path)) == nil else {
        throw CoreFailure(code: "invalid_input", message: "The GGUF adapter '\(id)' weight file must be a regular file inside its adapter folder.")
      }
      guard let attributes = try? fileManager.attributesOfItem(atPath: rawWeights.path),
        attributes[.type] as? FileAttributeType == .typeRegular,
        let size = (attributes[.size] as? NSNumber)?.uint64Value, size > 0 else {
        throw CoreFailure(code: "model_not_found", message: "The adapter '\(id)' has no readable \(fileName).")
      }
      let actual = try sha256(rawWeights)
      guard actual == expected else {
        throw CoreFailure(code: "invalid_input", message: "The adapter '\(id)' changed after training (its checksum does not match its record).")
      }
      let reader = try EngineGGUFToMLXCommand.Reader(path: rawWeights.path)
      let metadata = try reader.metadata()
      guard (metadata["general.type"] as? String)?.lowercased() == "adapter" else {
        throw CoreFailure(code: "invalid_input", message: "The GGUF file '\(fileName)' in adapter '\(id)' is not a GGUF adapter (general.type must be 'adapter').")
      }
      guard (metadata["adapter.type"] as? String)?.lowercased() == "lora" else {
        throw CoreFailure(code: "unavailable_capability",
          message: "The GGUF adapter '\(id)' has unsupported adapter.type '\(metadata["adapter.type"] as? String ?? "unknown")'; only LoRA is supported.")
      }
      let tensors = try reader.tensors()
      var ranksA: [String: Int] = [:], ranksB: [String: Int] = [:]
      for tensor in tensors {
        if tensor.name.hasSuffix(".lora_a") {
          guard tensor.dimensions.count == 2, tensor.dimensions[1] > 0 else {
            throw CoreFailure(code: "invalid_input", message: "The GGUF LoRA tensor '\(tensor.name)' has invalid dimensions.")
          }
          ranksA[String(tensor.name.dropLast(".lora_a".count))] = tensor.dimensions[1]
        } else if tensor.name.hasSuffix(".lora_b") {
          guard tensor.dimensions.count == 2, tensor.dimensions[0] > 0 else {
            throw CoreFailure(code: "invalid_input", message: "The GGUF LoRA tensor '\(tensor.name)' has invalid dimensions.")
          }
          ranksB[String(tensor.name.dropLast(".lora_b".count))] = tensor.dimensions[0]
        }
      }
      guard !ranksA.isEmpty, Set(ranksA.keys) == Set(ranksB.keys),
        ranksA.allSatisfy({ ranksB[$0.key] == $0.value }),
        let rank = ranksB.values.max(), rank > 0 else {
        throw CoreFailure(code: "invalid_input", message: "The GGUF LoRA '\(id)' has incomplete or mismatched lora_a/lora_b tensor pairs.")
      }
      let alpha = (metadata["adapter.lora.alpha"] as? NSNumber)?.doubleValue ?? 0
      let scale: Float = alpha > 0 ? Float(alpha / Double(rank)) : 1.0
      return EngineResolvedAdapter(id: id, directory: directory, baseModel: baseModel, fineTuneType: .lora,
        numLayers: -1, rank: rank, scale: scale, keys: nil, weightsSHA256: actual, weightsBytes: size,
        modality: .text, format: .gguf, weightsFileName: fileName)
    }
    let configuration = try json(directory.appendingPathComponent(configurationName), what: "configuration")
    let type = (configuration["fine_tune_type"] as? String) ?? "lora"
    guard let fineTuneType = LoRAConfiguration.FineTuneType(rawValue: type) else {
      throw CoreFailure(code: "unavailable_capability", message: "The engine applies LoRA and DoRA adapters; '\(id)' is a \(type) fine-tune.")
    }
    guard let numLayers = configuration["num_layers"] as? Int, numLayers == -1 || numLayers > 0,
      let parameters = configuration["lora_parameters"] as? [String: Any],
      let rank = (parameters["rank"] as? NSNumber)?.intValue, rank > 0, rank <= 1024,
      let scale = (parameters["scale"] as? NSNumber)?.floatValue, scale.isFinite else {
      throw CoreFailure(code: "invalid_input", message: "The adapter '\(id)' has an incomplete adapter_config.json.")
    }
    let keys = try layerRelativeKeys(parameters["keys"] as? [String], numLayers: numLayers, id: id)
    let weights = directory.appendingPathComponent(weightsName)
    guard let attributes = try? fileManager.attributesOfItem(atPath: weights.path),
      let size = (attributes[.size] as? NSNumber)?.uint64Value, size > 0 else {
      throw CoreFailure(code: "model_not_found", message: "The adapter '\(id)' has no adapters.safetensors.")
    }
    let actual = try sha256(weights)
    guard actual == expected else {
      throw CoreFailure(code: "invalid_input", message: "The adapter '\(id)' changed after training (its checksum does not match its record).")
    }
    return EngineResolvedAdapter(id: id, directory: directory, baseModel: baseModel, fineTuneType: fineTuneType,
      numLayers: numLayers, rank: rank, scale: scale, keys: keys, weightsSHA256: actual, weightsBytes: size,
      modality: modality, format: .mlx, weightsFileName: weightsName)
  }

  /// mlx-swift-lm matches `keys` against the module paths inside each adapted block
  /// (`self_attn.q_proj`). mlx-lm writes them that way; mlx-vlm writes full model paths
  /// (`language_model.layers.31.self_attn.q_proj`). Full paths are reduced to the block-relative
  /// form only when every adapted block names the same set and the blocks are the last contiguous
  /// run `num_layers` describes, so the reduction cannot widen the adapter; the later name-and-shape
  /// check still compares every weight with the model.
  static func layerRelativeKeys(_ keys: [String]?, numLayers: Int, id: String) throws -> [String]? {
    guard let keys, keys.contains(where: { $0.hasPrefix("layers.") || $0.contains(".layers.") }) else { return keys }
    var byLayer: [Int: Set<String>] = [:]
    var prefixes = Set<String>()
    for key in keys {
      let parts = key.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
      guard let index = parts.firstIndex(of: "layers"), index + 2 < parts.count,
        let layer = Int(parts[index + 1]), layer >= 0, !parts.contains("") else {
        throw CoreFailure(code: "invalid_input", message: "The adapter '\(id)' names a layer the engine cannot place (\(key)).")
      }
      prefixes.insert(parts[..<index].joined(separator: "."))
      byLayer[layer, default: []].insert(parts[(index + 2)...].joined(separator: "."))
    }
    let layers = byLayer.keys.sorted()
    guard prefixes.count == 1, Set(byLayer.values).count == 1, let relative = byLayer.values.first,
      let first = layers.first, let last = layers.last, layers.count == last - first + 1,
      numLayers == -1 ? first == 0 : layers.count == numLayers else {
      throw CoreFailure(code: "invalid_input",
        message: "The adapter '\(id)' adapts different modules in different blocks; the engine applies one set to its last blocks.")
    }
    return relative.sorted()
  }

  /// Prepares a validated adapter container without installing it.
  func makeContainer(for model: any LanguageModel) throws -> LoRAContainer {
    let (configuration, arrays) = try checked(for: model)
    return LoRAContainer(configuration: configuration, parameters: ModuleParameters.unflattened(arrays))
  }

  /// Installs this adapter and returns its retained container for later removal.
  func install(on model: any LanguageModel) throws -> LoRAContainer {
    let container = try makeContainer(for: model)
    do {
      try model.load(adapter: container)
      return container
    } catch {
      model.unload(adapter: container)
      throw CoreFailure(code: "invalid_input",
        message: "The adapter '\(id)' does not fit this model (\(error.localizedDescription)). Was it trained on \(baseModel)?")
    }
  }

  /// Applies the adapter to a model that currently has no adapter installed.
  func apply(to model: any LanguageModel) throws { _ = try install(on: model) }

  /// The adapter's configuration for `model` and its weights, after comparing every weight's name and
  /// shape with the layer it belongs to. Leaves the model unchanged.
  func checked(for model: any LanguageModel) throws -> (LoRAConfiguration, [String: MLXArray]) {
    guard let lora = model as? LoRAModel else {
      throw CoreFailure(code: "unavailable_capability", message: "This model's architecture does not support adapters in the engine.")
    }
    // Packed Prism projections store rotated weights; an adapter layer would multiply them by an
    // unrotated input (specs/orvlet-engine-prism-hadamard-qwen35.md, "Refusals").
    guard !NativePrismHadamard.containsRotatedProjections(model) else {
      throw CoreFailure(code: "unavailable_capability", message: NativePrismHadamard.adapterRefusal)
    }
    let layerCount = lora.loraLayers.count
    guard numLayers == -1 || numLayers <= layerCount else {
      throw CoreFailure(code: "invalid_input", message: "The adapter names \(numLayers) layers; the model has \(layerCount).")
    }
    let configuration = LoRAConfiguration(
      numLayers: numLayers == -1 ? layerCount : numLayers, fineTuneType: fineTuneType,
      // Dropout only matters while training.
      loraParameters: .init(rank: rank, scale: scale, dropout: 0, keys: keys))
    let arrays = try MLX.loadArrays(url: directory.appendingPathComponent(Self.weightsName))
    // `update` does not compare shapes, and a wrong-shaped adapter would fail inside a later matrix
    // product (a crash, not an error). Build the adapter layers empty first, compare every weight
    // with the layer it belongs to, then revert and load the real weights.
    let empty = LoRAContainer(configuration: configuration, parameters: ModuleParameters.unflattened([String: MLXArray]()))
    do { try model.load(adapter: empty) } catch {
      model.unload(adapter: empty)
      throw CoreFailure(code: "invalid_input", message: "The adapter '\(id)' does not fit this model's layers.")
    }
    let expected = Dictionary(model.parameters().flattened().filter { key, _ in
      Self.adapterParameterNames.contains(key.split(separator: ".").last.map(String.init) ?? "")
    }, uniquingKeysWith: { first, _ in first })
    model.unload(adapter: empty)
    let mismatch: String? = {
      if Set(expected.keys) != Set(arrays.keys) {
        let missing = expected.keys.filter { arrays[$0] == nil }.count
        let extra = arrays.keys.filter { expected[$0] == nil }.count
        return "\(missing) adapter weights missing and \(extra) not in the model"
      }
      if let key = arrays.keys.sorted().first(where: { arrays[$0]!.shape != expected[$0]!.shape }) {
        return "\(key) is \(arrays[key]!.shape), the model needs \(expected[key]!.shape)"
      }
      return nil
    }()
    if let mismatch {
      throw CoreFailure(code: "invalid_input",
        message: "The adapter '\(id)' does not fit this model (\(mismatch)). Was it trained on \(baseModel)?")
    }
    return (configuration, arrays)
  }

  private static func json(_ url: URL, what: String) throws -> [String: Any] {
    guard let data = try? Data(contentsOf: url), data.count <= 1 << 20,
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw CoreFailure(code: "invalid_input", message: "The adapter's \(what) (\(url.lastPathComponent)) is missing or not JSON.")
    }
    return object
  }

  static func sha256(_ url: URL) throws -> String {
    guard let handle = try? FileHandle(forReadingFrom: url) else {
      throw CoreFailure(code: "model_not_found", message: "\(url.lastPathComponent) could not be read.")
    }
    defer { try? handle.close() }
    var digest = SHA256()
    while let chunk = try handle.read(upToCount: 4 << 20), !chunk.isEmpty { digest.update(data: chunk) }
    return digest.finalize().map { String(format: "%02x", $0) }.joined()
  }
}

/// A separately trained Qwen MTP-head LoRA. Its delta is fused into a freshly loaded drafter only;
/// this never enters the ordinary target LanguageModel LoRA/DoRA path above.
struct EngineResolvedMTPAdapter: Sendable, Equatable {
  static let manifestName = "orvlet-mtp-adapter.json"
  static let weightsName = "mtp-adapters.safetensors"
  private static let tokenizerArtifactNames: Set<String> = [
    "tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "added_tokens.json",
    "vocab.json", "merges.txt", "vocab.txt", "spiece.model", "sentencepiece.bpe.model", "chat_template.jinja",
  ]
  private static let supportedTargets: Set<String> = [
    "mtp.fc", "mtp.layers.0.self_attn.q_proj", "mtp.layers.0.self_attn.k_proj",
    "mtp.layers.0.self_attn.v_proj", "mtp.layers.0.self_attn.o_proj",
    "mtp.layers.0.mlp.gate_proj", "mtp.layers.0.mlp.up_proj", "mtp.layers.0.mlp.down_proj",
  ]

  let id: String
  let directory: URL
  let baseModel: String
  let baseCheckpointSHA256: String
  let tokenizerSHA256: String
  let rank: Int
  let scale: Float
  let targets: [String]
  let weightsSHA256: String

  /// Computes the same tokenizer subset digest as the Python preflight. The complete checkpoint
  /// identity remains the stronger match; this separate digest makes manifest provenance explicit.
  static func tokenizerSHA256(for selection: LocalMLXModel) throws -> String {
    let files = selection.files.filter { tokenizerArtifactNames.contains($0.name) }.sorted { $0.name < $1.name }
    guard files.contains(where: { $0.name == "tokenizer.json" }),
      files.contains(where: { $0.name == "tokenizer_config.json" }) else {
      throw CoreFailure(code: "invalid_input", message: "The local MTP checkpoint has no complete tokenizer contract.")
    }
    var digest = SHA256()
    for file in files {
      let url = selection.directory.appendingPathComponent(file.name)
      guard try LocalMLXModel.fileIdentity(url) == file else {
        throw CoreFailure(code: "invalid_input", message: "The MTP tokenizer changed after model selection.")
      }
      digest.update(data: Data((file.name + "\u{0}" + String(file.size) + "\u{0}").utf8))
      let input = try FileHandle(forReadingFrom: url)
      do {
        while let chunk = try input.read(upToCount: 4 << 20), !chunk.isEmpty { digest.update(data: chunk) }
        try input.close()
      } catch {
        try? input.close()
        throw error
      }
      guard try LocalMLXModel.fileIdentity(url) == file else {
        throw CoreFailure(code: "invalid_input", message: "The MTP tokenizer changed during adapter validation.")
      }
    }
    return digest.finalize().map { String(format: "%02x", $0) }.joined()
  }

  /// Resolve an adapter and bind it to the complete local checkpoint identity computed by the MTP
  /// loader. The catalog id, checkpoint digest and tokenizer digest are all required.
  static func resolve(_ id: String, adaptersDirectory: String?, baseModel: String,
    baseCheckpointSHA256: String, tokenizerSHA256: String) throws -> EngineResolvedMTPAdapter {
    guard EngineResolvedAdapter.validID(id) else {
      throw CoreFailure(code: "invalid_input", message: "The MTP adapter id is invalid.")
    }
    guard let adaptersDirectory, !adaptersDirectory.isEmpty else {
      throw CoreFailure(code: "unavailable_capability", message: "This engine has no adapters folder.")
    }
    guard !baseModel.isEmpty, baseCheckpointSHA256.count == 64,
      tokenizerSHA256.count == 64,
      baseCheckpointSHA256.allSatisfy({ $0.isHexDigit }), tokenizerSHA256.allSatisfy({ $0.isHexDigit }) else {
      throw CoreFailure(code: "invalid_input", message: "The Qwen MTP checkpoint identity is incomplete.")
    }
    let root = URL(fileURLWithPath: adaptersDirectory, isDirectory: true).resolvingSymlinksInPath()
    let directory = root.appendingPathComponent(id, isDirectory: true).resolvingSymlinksInPath()
    guard directory.deletingLastPathComponent().path == root.path else {
      throw CoreFailure(code: "invalid_input", message: "The MTP adapter is outside Orvlet's adapters folder.")
    }
    var isDirectory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: directory.path, isDirectory: &isDirectory), isDirectory.boolValue else {
      throw CoreFailure(code: "model_not_found", message: "No MTP adapter named '\(id)' was found.")
    }
    let url = directory.appendingPathComponent(manifestName)
    guard let manifestBytes = regularFileSize(url, maximum: 1 << 20),
      let data = try? Data(contentsOf: url), !data.isEmpty, UInt64(data.count) <= manifestBytes,
      let manifest = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      manifest["format"] as? String == "orvlet.mtp-adapter",
      (manifest["version"] as? NSNumber)?.intValue == 1,
      manifest["fineTuneType"] as? String == "mtp-lora",
      manifest["modelType"] as? String == "qwen3_5",
      (manifest["mtpDepth"] as? NSNumber)?.intValue == 1,
      manifest["baseModel"] as? String == baseModel,
      (manifest["baseCheckpointSHA256"] as? String)?.lowercased() == baseCheckpointSHA256.lowercased(),
      (manifest["tokenizerSHA256"] as? String)?.lowercased() == tokenizerSHA256.lowercased(),
      (manifest["weightsFile"] as? String) == weightsName,
      let expected = (manifest["weightsSHA256"] as? String)?.lowercased(), expected.count == 64,
      expected.allSatisfy({ $0.isHexDigit }),
      let rank = (manifest["rank"] as? NSNumber)?.intValue, (1...256).contains(rank),
      let scale = (manifest["scale"] as? NSNumber)?.floatValue, scale.isFinite, scale > 0, scale <= 1_000,
      let targets = manifest["targets"] as? [String], !targets.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "The MTP adapter manifest is missing or does not match this local checkpoint.")
    }
    let uniqueTargets = Set(targets)
    guard uniqueTargets.count == targets.count, uniqueTargets.isSubset(of: supportedTargets) else {
      throw CoreFailure(code: "invalid_input", message: "The MTP adapter manifest names an unsupported target module.")
    }
    let weightsURL = directory.appendingPathComponent(weightsName)
    guard let bytes = regularFileSize(weightsURL), bytes > 0 else {
      throw CoreFailure(code: "model_not_found", message: "The MTP adapter has no \(weightsName).")
    }
    let actual = try EngineResolvedAdapter.sha256(weightsURL)
    guard actual == expected else {
      throw CoreFailure(code: "invalid_input", message: "The MTP adapter changed after training (its checksum does not match its manifest).")
    }
    return EngineResolvedMTPAdapter(id: id, directory: directory, baseModel: baseModel,
      baseCheckpointSHA256: baseCheckpointSHA256.lowercased(), tokenizerSHA256: tokenizerSHA256.lowercased(),
      rank: rank, scale: scale, targets: targets.sorted(), weightsSHA256: actual)
  }

  /// Fuse the validated LoRA deltas into the MTP drafter's own parameters, after checking every
  /// module name and shape. A failed check leaves the drafter unchanged.
  func apply(to drafter: Module) throws {
    let weightsURL = directory.appendingPathComponent(Self.weightsName)
    guard let currentSize = Self.regularFileSize(weightsURL), currentSize > 0,
      try EngineResolvedAdapter.sha256(weightsURL) == weightsSHA256 else {
      throw CoreFailure(code: "invalid_input", message: "The MTP adapter changed after it was resolved.")
    }
    let adapterWeights = try MLX.loadArrays(url: weightsURL)
    let flattenedBaseWeights = drafter.parameters().flattened()
    let baseWeights = Dictionary(flattenedBaseWeights, uniquingKeysWith: { first, _ in first })
    guard baseWeights.count == flattenedBaseWeights.count else {
      throw CoreFailure(code: "invalid_input", message: "The MTP drafter exposes duplicate parameter names.")
    }
    guard !adapterWeights.isEmpty,
      adapterWeights.keys.allSatisfy({ $0.hasPrefix("mtp.") && ($0.hasSuffix(".lora_a") || $0.hasSuffix(".lora_b")) }) else {
      throw CoreFailure(code: "invalid_input", message: "The MTP adapter contains weights outside its MTP LoRA layers.")
    }
    var pairs: [String: (MLXArray, MLXArray)] = [:]
    for target in targets {
      guard let a = adapterWeights[target + ".lora_a"], let b = adapterWeights[target + ".lora_b"] else {
        throw CoreFailure(code: "invalid_input", message: "The MTP adapter is missing a LoRA pair for \(target).")
      }
      pairs[target] = (a, b)
    }
    guard adapterWeights.count == pairs.count * 2 else {
      throw CoreFailure(code: "invalid_input", message: "The MTP adapter has unlisted LoRA tensors.")
    }
    var updates: [String: MLXArray] = [:]
    for target in targets {
      guard let base = baseWeights[target + ".weight"], let pair = pairs[target],
        pair.0.shape.count == 2, pair.1.shape.count == 2,
        pair.0.shape[0] == base.shape[1], pair.0.shape[1] == rank,
        pair.1.shape[0] == rank, pair.1.shape[1] == base.shape[0] else {
        throw CoreFailure(code: "invalid_input", message: "The MTP adapter tensor shapes do not match \(target).")
      }
      let delta = matmul(pair.1.asType(.float32).T, pair.0.asType(.float32).T) * scale
      updates[target + ".weight"] = (base.asType(.float32) + delta).asType(base.dtype)
    }
    do {
      try drafter.update(parameters: ModuleParameters.unflattened(updates), verify: .shapeMismatch)
    } catch {
      throw CoreFailure(code: "invalid_input", message: "The MTP adapter could not be applied to its drafter's MTP head.")
    }
  }

  private static func regularFileSize(_ url: URL, maximum: UInt64? = nil) -> UInt64? {
    guard (try? FileManager.default.destinationOfSymbolicLink(atPath: url.path)) == nil,
      let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
      attributes[.type] as? FileAttributeType == .typeRegular,
      let size = (attributes[.size] as? NSNumber)?.uint64Value,
      maximum.map({ size <= $0 }) ?? true else { return nil }
    return size
  }
}

/// Adapters applied together (specs/train-and-export.md, "Stacked adapters"). One adapter at weight 1
/// is applied exactly as a single adapter. Two or more LoRA adapters become one set of adapter layers
/// whose rank is the sum of theirs: `lora_a` side by side, `lora_b` stacked and multiplied by each
/// adapter's scale and weight, zero blocks where an adapter does not touch a layer. Nothing is merged
/// into the base weights.
struct EngineAdapterStack: Sendable, Equatable {
  struct Member: Sendable, Equatable {
    let adapter: EngineResolvedAdapter
    let weight: Float
  }

  static let maximumCount = 4
  static let weightRange: ClosedRange<Double> = -4...4
  /// The most adapter bytes an in-place swap may hold at once (outgoing kept for rollback plus
  /// incoming): the fixed overhead every resident MLX reservation already includes
  /// (specs/orvlet-engine-lora-hot-swap-v153-row-1107.md).
  static let maximumInPlaceTransitionBytes: UInt64 = 512 << 20

  /// The adapter files' total size; nil on overflow.
  var weightsBytes: UInt64? {
    var total: UInt64 = 0
    for member in members {
      let (sum, overflow) = total.addingReportingOverflow(member.adapter.weightsBytes)
      if overflow { return nil }
      total = sum
    }
    return total
  }

  /// Whether replacing `currentBytes` of applied adapter arrays with `next` stays within the bound.
  static func inPlaceTransitionFits(currentBytes: UInt64, next: EngineAdapterStack?) -> Bool {
    guard let incoming = next == nil ? 0 : next?.weightsBytes else { return false }
    let (total, overflow) = currentBytes.addingReportingOverflow(incoming)
    return !overflow && total <= maximumInPlaceTransitionBytes
  }

  let members: [Member]

  var isSingle: Bool { members.count == 1 && members[0].weight == 1 }

  /// Why this adapter or stack cannot load with `loader`, or nil. MLX text adapters load onto MLX
  /// text models, MLX vision-language adapters onto MLX vision models, and GGUF LoRA adapters onto
  /// GGUF models; none cross over.
  func loaderProblem(_ loader: NativeModelLoader) -> (code: String, message: String)? {
    switch loader {
    case .language:
      guard members.allSatisfy({ $0.adapter.format == .mlx }) else {
        return ("invalid_input", "GGUF LoRA adapters apply to GGUF models, not MLX models.")
      }
      guard members.allSatisfy({ $0.adapter.modality == .text }) else {
        return ("invalid_input", "A vision-language adapter loads onto its vision-language base model, not a text model.")
      }
      return nil
    case .vision:
      guard members.allSatisfy({ $0.adapter.format == .mlx }) else {
        return ("unavailable_capability", "GGUF LoRA adapters apply to GGUF models, not MLX vision-language models.")
      }
      guard members.allSatisfy({ $0.adapter.modality == .vision }) else {
        return ("unavailable_capability",
          "This is a vision-language model; it takes adapters trained on it with Model Lab's vision-language adapter card, not text adapters.")
      }
      return nil
    case .gguf:
      guard members.allSatisfy({ $0.adapter.format == .gguf }) else {
        return ("unavailable_capability", "Adapters apply to MLX models; GGUF models require GGUF LoRA adapters.")
      }
      return nil
    }
  }

  /// Keys kept prompt caches apart: one adapter keeps its old identity.
  var identity: String {
    if isSingle { return members[0].adapter.id + "@" + members[0].adapter.weightsSHA256 }
    return members.map { "\($0.adapter.id)@\($0.adapter.weightsSHA256)*\($0.weight)" }.joined(separator: "+")
  }

  /// Prepares the single MLX layer container for this adapter or stack without installing it.
  func makeContainer(for model: any LanguageModel) throws -> LoRAContainer {
    if isSingle { return try members[0].adapter.makeContainer(for: model) }
    guard let lora = model as? LoRAModel else {
      throw CoreFailure(code: "unavailable_capability", message: "This model's architecture does not support adapters in the engine.")
    }
    if let dora = members.first(where: { $0.adapter.fineTuneType != .lora }) {
      throw CoreFailure(code: "unavailable_capability",
        message: "The adapter '\(dora.adapter.id)' is DoRA, which rescales its layers' whole output and cannot be stacked with other adapters. Load it alone.")
    }
    // Every adapter is checked against the model on its own first.
    let parts = try members.map { member -> (LoRAConfiguration, [String: MLXArray], Float) in
      let (configuration, arrays) = try member.adapter.checked(for: model)
      return (configuration, arrays, member.adapter.scale * member.weight)
    }
    var keys = Set<String>()
    for (configuration, _, _) in parts { keys.formUnion(configuration.loraParameters.keys ?? lora.loraDefaultKeys) }
    let rank = parts.reduce(0) { $0 + $1.0.loraParameters.rank }
    let combined = LoRAConfiguration(
      numLayers: parts.map(\.0.numLayers).max() ?? 0, fineTuneType: .lora,
      loraParameters: .init(rank: rank, scale: 1, dropout: 0, keys: keys.sorted()))
    // The combined layers' shapes, from empty layers built once and removed again.
    let empty = LoRAContainer(configuration: combined, parameters: ModuleParameters.unflattened([String: MLXArray]()))
    do { try model.load(adapter: empty) } catch {
      model.unload(adapter: empty)
      throw CoreFailure(code: "invalid_input", message: "These adapters do not fit this model's layers together.")
    }
    let expected = Dictionary(model.parameters().flattened().filter { key, _ in key.hasSuffix(".lora_a") || key.hasSuffix(".lora_b") },
      uniquingKeysWith: { first, _ in first })
    model.unload(adapter: empty)
    var arrays: [String: MLXArray] = [:]
    for key in expected.keys where key.hasSuffix(".lora_a") {
      let layer = String(key.dropLast(".lora_a".count))
      guard let a = expected[layer + ".lora_a"], let b = expected[layer + ".lora_b"] else { continue }
      let inputs = a.shape[0], outputs = b.shape[1]
      var aParts: [MLXArray] = [], bParts: [MLXArray] = []
      for (configuration, weights, factor) in parts {
        let r = configuration.loraParameters.rank
        aParts.append(weights[layer + ".lora_a"]?.asType(.float32) ?? MLXArray.zeros([inputs, r], type: Float.self))
        bParts.append(weights[layer + ".lora_b"].map { $0.asType(.float32) * factor } ?? MLXArray.zeros([r, outputs], type: Float.self))
      }
      arrays[layer + ".lora_a"] = concatenated(aParts, axis: 1).asType(a.dtype)
      arrays[layer + ".lora_b"] = concatenated(bParts, axis: 0).asType(b.dtype)
    }
    // Every weight of every adapter found its place (the checks above make this hold; kept as a guard).
    for (index, (_, weights, _)) in parts.enumerated() {
      if let stray = weights.keys.first(where: { arrays[$0] == nil }) {
        throw CoreFailure(code: "invalid_input", message: "The adapter '\(members[index].adapter.id)' has \(stray), which the stack has no layer for.")
      }
    }
    return LoRAContainer(configuration: combined, parameters: ModuleParameters.unflattened(arrays))
  }

  /// Installs this adapter or stack and returns its container so the caller can later remove it.
  func install(on model: any LanguageModel) throws -> LoRAContainer {
    if isSingle { return try members[0].adapter.install(on: model) }
    let container = try makeContainer(for: model)
    do {
      try model.load(adapter: container)
      return container
    } catch {
      model.unload(adapter: container)
      throw CoreFailure(code: "invalid_input",
        message: "These adapters could not be applied together (\(error.localizedDescription)).")
    }
  }

  func apply(to model: any LanguageModel) throws { _ = try install(on: model) }

  /// Replaces one installed adapter container without replacing the base model. A failed candidate
  /// restores the old layers before the caller releases its exclusive model turn.
  static func replacing(current: LoRAContainer?, with next: EngineAdapterStack?, on model: any LanguageModel) throws -> LoRAContainer? {
    guard current != nil || next != nil else { return nil }
    if let current { model.unload(adapter: current) }
    guard let next else { return nil }
    do {
      return try next.install(on: model)
    } catch let applyError {
      guard let current else { throw applyError }
      do { try model.load(adapter: current) }
      catch let restoreError {
        throw EngineAdapterReplacementError.rollbackFailed(
          apply: String(describing: applyError), restore: String(describing: restoreError))
      }
      throw applyError
    }
  }
}

enum EngineAdapterReplacementError: Error, LocalizedError {
  case rollbackFailed(apply: String, restore: String)

  var requiresModelRetirement: Bool { true }

  var errorDescription: String? {
    switch self {
    case let .rollbackFailed(apply, restore):
      return "The adapter change failed and the previous adapter could not be restored; the loaded model must be retired. Apply: \(apply). Restore: \(restore)."
    }
  }
}

