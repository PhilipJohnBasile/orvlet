// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// The `config.json` contract of a Prism Hadamard Qwen3.5 text pack
/// (specs/orvlet-engine-prism-hadamard-qwen35.md, "Contract"). Pure validation: it reads no file and
/// builds no layer. Anything outside the reviewed layout is refused, never reinterpreted.
struct NativePrismHadamardQwen35Contract: Sendable, Equatable {
  static let modelType = "prism_hadamard_qwen35"
  static let embeddingPath = "model.embed_tokens"
  static let namespace = "language_model."

  /// One packed module: its path below `language_model.`, the transform block, whether it is the
  /// embedding (inverse transform), and its `[rows, input]` geometry in the text network.
  struct PackedModule: Sendable, Equatable {
    let path: String
    let block: Int
    let embedding: Bool
    let rows: Int
    let input: Int
    var weightName: String { NativePrismHadamardQwen35Contract.namespace + path + ".weight" }
    var tensorPrefix: String { NativePrismHadamardQwen35Contract.namespace + path }
  }

  let modules: [PackedModule]
  let block: Int
  let hiddenSize: Int
  let vocabularySize: Int
  let layers: Int
  let fullAttention: [Bool]

  init(data: Data) throws {
    guard data.count <= 4 << 20,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw Self.invalid("config.json is not a JSON object.")
    }
    func string(_ key: String) -> String? { root[key] as? String }
    guard root["model_type"] as? String == Self.modelType else {
      throw Self.invalid("config.json does not declare model_type \(Self.modelType).")
    }
    guard NativePrismHadamardManifest.integer(root["schema_version"]) == 2,
      string("base_model_type") == "qwen3_5", string("tensor_namespace") == "mlx-vlm-qwen3_5",
      string("gdn_activation_layout") == "grouped", string("hadamard_config") == "hadamard.json" else {
      throw Self.invalid("Only schema 2 Prism Hadamard packs of a Qwen3.5 base in the mlx-vlm namespace, with grouped Gated DeltaNet activations and hadamard.json, are supported.")
    }
    guard let components = root["components"] as? [String: Any],
      NativePrismHadamardManifest.boolean(components["text"]) == true,
      NativePrismHadamardManifest.boolean(components["mtp"]) == false else {
      throw Self.invalid("The pack must declare its text component and no MTP head.")
    }
    guard let quantization = root["quantization"] as? [String: Any], quantization.count == 3,
      NativePrismHadamardManifest.integer(quantization["bits"]) == NativePrismHadamardLinear.packedBits,
      NativePrismHadamardManifest.integer(quantization["group_size"]) == NativePrismHadamardLinear.packedGroupSize,
      quantization["mode"] as? String == "affine" else {
      throw Self.invalid("Prism Hadamard packs must be affine 2-bit with group size 128.")
    }
    guard NativePrismHadamardManifest.boolean(root["tie_word_embeddings"]) != true,
      let text = root["text_config"] as? [String: Any], text["model_type"] as? String == "qwen3_5_text" else {
      throw Self.invalid("The pack needs an untied qwen3_5_text text configuration.")
    }
    func positive(_ key: String) throws -> Int {
      guard let value = NativePrismHadamardManifest.integer(text[key]), value > 0, value <= 1 << 22 else {
        throw Self.invalid("text_config needs a positive \(key).")
      }
      return value
    }
    let hidden = try positive("hidden_size")
    let intermediate = try positive("intermediate_size")
    let vocabulary = try positive("vocab_size")
    let layers = try positive("num_hidden_layers")
    let heads = try positive("num_attention_heads")
    let kvHeads = try positive("num_key_value_heads")
    let headDim = try positive("head_dim")
    let keyHeads = try positive("linear_num_key_heads")
    let valueHeads = try positive("linear_num_value_heads")
    let keyDim = try positive("linear_key_head_dim")
    let valueDim = try positive("linear_value_head_dim")
    _ = try positive("linear_conv_kernel_dim")
    let interval = try positive("full_attention_interval")
    guard NativePrismHadamardManifest.boolean(text["tie_word_embeddings"]) == false,
      NativePrismHadamardManifest.integer(text["mtp_num_hidden_layers"] ?? 0) == 0,
      NativePrismHadamardManifest.boolean(text["attn_output_gate"]) == true,
      text["hidden_act"] as? String == "silu",
      ["swish", "silu"].contains(text["output_gate_type"] as? String ?? "swish"),
      NativePrismHadamardManifest.integer(text["num_experts"] ?? 0) == 0,
      heads % kvHeads == 0, valueHeads % keyHeads == 0, interval <= layers else {
      throw Self.invalid("The pack's text configuration is outside the reviewed dense Qwen3.5 layout.")
    }
    let schedule = (0..<layers).map { ($0 + 1) % interval == 0 }
    if let types = text["layer_types"] {
      guard let names = types as? [String],
        names == schedule.map({ $0 ? "full_attention" : "linear_attention" }) else {
        throw Self.invalid("text_config.layer_types must match the full-attention interval.")
      }
    }
    guard let records = root["modules"] as? [Any], !records.isEmpty else {
      throw Self.invalid("config.json lists no packed modules.")
    }
    let geometry = Geometry(
      hidden: hidden, intermediate: intermediate, vocabulary: vocabulary, heads: heads, kvHeads: kvHeads,
      headDim: headDim, keyHeads: keyHeads, valueHeads: valueHeads, keyDim: keyDim, valueDim: valueDim)
    var modules: [PackedModule] = []
    var paths = Set<String>()
    var block: Int?
    for record in records {
      guard let entry = record as? [String: Any], entry.count == 4, let path = entry["path"] as? String,
        let moduleBlock = NativePrismHadamardManifest.integer(entry["block"]),
        let embedding = NativePrismHadamardManifest.boolean(entry["embedding"]),
        entry["dtype"] as? String == "float16" else {
        throw Self.invalid("Each packed module needs exactly a path, a block, an embedding flag and dtype float16.")
      }
      guard paths.insert(path).inserted else { throw Self.invalid("config.json lists \(path) twice.") }
      guard moduleBlock > 0 else { throw Self.invalid("\(path) is packed without a transform; unrotated packed modules are not supported.") }
      guard block == nil || block == moduleBlock else { throw Self.invalid("Packed modules must share one transform block.") }
      block = moduleBlock
      guard let shape = geometry.shape(path: path, fullAttention: schedule) else {
        throw Self.invalid("\(path) is not a packed projection of this Qwen3.5 text network.")
      }
      guard embedding == (path == Self.embeddingPath) else {
        throw Self.invalid("Only \(Self.embeddingPath) may be, and must be, the packed embedding.")
      }
      guard shape.1 % moduleBlock == 0, shape.1 % NativePrismHadamardLinear.packedGroupSize == 0 else {
        throw Self.invalid("\(path) has an input width the transform block or quantization group does not divide.")
      }
      modules.append(PackedModule(path: path, block: moduleBlock, embedding: embedding, rows: shape.0, input: shape.1))
    }
    // The reviewed pack packs every projection; a partial set is a different, unreviewed variant.
    let expected = geometry.packedPaths(fullAttention: schedule)
    guard paths == expected else {
      throw Self.invalid("config.json must pack exactly the embedding, the head and every attention, Gated DeltaNet and MLP projection.")
    }
    self.modules = modules
    self.block = block!
    hiddenSize = hidden
    vocabularySize = vocabulary
    self.layers = layers
    fullAttention = schedule
  }

  /// The packed projections of a dense Qwen3.5 text network and their `[rows, input]` shapes, as
  /// the pinned `Qwen35TextModel` constructs them.
  private struct Geometry {
    let hidden, intermediate, vocabulary, heads, kvHeads, headDim, keyHeads, valueHeads, keyDim, valueDim: Int

    func packedPaths(fullAttention: [Bool]) -> Set<String> {
      var paths: Set<String> = ["lm_head", NativePrismHadamardQwen35Contract.embeddingPath]
      for (layer, full) in fullAttention.enumerated() {
        let prefix = "model.layers.\(layer)."
        for name in ["mlp.gate_proj", "mlp.up_proj", "mlp.down_proj"] { paths.insert(prefix + name) }
        let mixer = full
          ? ["self_attn.q_proj", "self_attn.k_proj", "self_attn.v_proj", "self_attn.o_proj"]
          : ["linear_attn.in_proj_qkv", "linear_attn.in_proj_z", "linear_attn.out_proj"]
        for name in mixer { paths.insert(prefix + name) }
      }
      return paths
    }

    func shape(path: String, fullAttention: [Bool]) -> (Int, Int)? {
      if path == "lm_head" || path == NativePrismHadamardQwen35Contract.embeddingPath { return (vocabulary, hidden) }
      let parts = path.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
      guard parts.count == 5, parts[0] == "model", parts[1] == "layers", let layer = Int(parts[2]),
        String(layer) == parts[2], fullAttention.indices.contains(layer) else { return nil }
      let full = fullAttention[layer]
      switch (parts[3], parts[4]) {
      case ("mlp", "gate_proj"), ("mlp", "up_proj"): return (intermediate, hidden)
      case ("mlp", "down_proj"): return (hidden, intermediate)
      case ("linear_attn", "in_proj_qkv") where !full: return (2 * keyHeads * keyDim + valueHeads * valueDim, hidden)
      case ("linear_attn", "in_proj_z") where !full: return (valueHeads * valueDim, hidden)
      case ("linear_attn", "out_proj") where !full: return (hidden, valueHeads * valueDim)
      case ("self_attn", "q_proj") where full: return (2 * heads * headDim, hidden)
      case ("self_attn", "k_proj") where full, ("self_attn", "v_proj") where full: return (kvHeads * headDim, hidden)
      case ("self_attn", "o_proj") where full: return (hidden, heads * headDim)
      default: return nil
      }
    }
  }

  /// Whether the folder's `config.json` names this family (metadata only).
  static func declares(directory: URL) -> Bool {
    HubModelFiles.json(directory.appendingPathComponent("config.json"))?["model_type"] as? String == modelType
  }

  /// Replaces the stock dense projections of a freshly constructed Qwen3.5 model (any root that holds
  /// the text model under `language_model`) with packed Prism layers of the same geometry. Called before any weight is loaded; the loader's strict update
  /// then fills every array, the per-tensor `signs` included.
  func install(into model: Module) throws {
    let leaves = Dictionary(model.leafModules().flattened(), uniquingKeysWith: { first, _ in first })
    var updates: [(String, Module)] = []
    for module in modules {
      let key = Self.namespace + module.path
      if module.embedding {
        guard let existing = leaves[key] as? Embedding, existing.shape == (module.rows, module.input) else {
          throw Self.invalid("The Qwen3.5 text network has no \(module.rows)×\(module.input) embedding at \(module.path).")
        }
        updates.append((key, NativePrismHadamardEmbedding(
          embeddingCount: module.rows, dimensions: module.input, block: module.block)))
      } else {
        guard let existing = leaves[key] as? Linear, existing.bias == nil,
          existing.shape == (module.rows, module.input) else {
          throw Self.invalid("The Qwen3.5 text network has no \(module.rows)×\(module.input) projection at \(module.path).")
        }
        updates.append((key, NativePrismHadamardLinear(
          inputDimensions: module.input, outputDimensions: module.rows, block: module.block)))
      }
    }
    try model.update(modules: ModuleChildren.unflattened(updates), verify: [.noUnusedKeys])
    let installed = Set(model.leafModules().flattened().filter {
      $0.1 is NativePrismHadamardLinear || $0.1 is NativePrismHadamardEmbedding
    }.map(\.0))
    guard installed == Set(modules.map { Self.namespace + $0.path }) else {
      throw Self.invalid("The packed Prism layers could not be installed at every declared module.")
    }
  }

  static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_model", message: message) }
}

/// Directory admission for a Prism Hadamard pack, before any weight byte is loaded into the model
/// (specs/orvlet-engine-prism-hadamard-qwen35.md, "Transform contract"). Reads `config.json`,
/// `hadamard.json`, the safetensors header and the per-tensor sign vectors only.
enum NativePrismHadamardPreflight {
  struct Prepared: Sendable {
    let configurationDigest: Data
    let contract: NativePrismHadamardQwen35Contract
    let manifest: NativePrismHadamardManifest
  }

  @TaskLocal static var prepared: Prepared?

  /// Admits the folder, then runs `load` with the admitted contract bound. Other families pass through.
  static func loading<Result>(directory: URL, _ load: () async throws -> Result) async throws -> Result {
    try await $prepared.withValue(try inspect(directory: directory)) { try await load() }
  }

  static func digest(_ data: Data) -> Data { Data(SHA256.hash(data: data)) }

  /// Nil when the folder does not declare `prism_hadamard_qwen35`.
  static func inspect(directory: URL) throws -> Prepared? {
    guard let configuration = try? Data(contentsOf: directory.appendingPathComponent("config.json")),
      configuration.count <= 4 << 20,
      let root = try? JSONSerialization.jsonObject(with: configuration) as? [String: Any],
      root["model_type"] as? String == NativePrismHadamardQwen35Contract.modelType else { return nil }
    let contract = try NativePrismHadamardQwen35Contract(data: configuration)
    let manifestURL = directory.appendingPathComponent("hadamard.json")
    guard let size = try? manifestURL.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 64 << 20,
      let manifestData = try? Data(contentsOf: manifestURL) else {
      throw NativePrismHadamardQwen35Contract.invalid("The pack's hadamard.json is missing or too large.")
    }
    let manifest = try NativePrismHadamardManifest(data: manifestData)
    try check(contract: contract, manifest: manifest)
    try checkWeights(directory: directory, contract: contract, manifest: manifest)
    return Prepared(configurationDigest: digest(configuration), contract: contract, manifest: manifest)
  }

  /// The transform manifest names exactly the config's packed modules, with the embedding alone inverse.
  static func check(contract: NativePrismHadamardQwen35Contract, manifest: NativePrismHadamardManifest) throws {
    guard manifest.blockSize == contract.block else {
      throw NativePrismHadamardQwen35Contract.invalid("hadamard.json and config.json declare different transform blocks.")
    }
    let inverse = Set(contract.modules.filter(\.embedding).map(\.weightName))
    let forward = Set(contract.modules.filter { !$0.embedding }.map(\.weightName))
    guard manifest.inverseWeightNames == inverse, manifest.weightNames == forward else {
      throw NativePrismHadamardQwen35Contract.invalid("hadamard.json must name exactly the packed modules of config.json, with only the embedding inverse.")
    }
    for module in contract.modules where manifest.signs[module.input] == nil {
      throw NativePrismHadamardQwen35Contract.invalid("hadamard.json has no sign vector for the \(module.input)-wide input of \(module.path).")
    }
  }

  /// One `model.safetensors` whose packed tensors have the contract's dtypes and shapes and whose
  /// stored sign vectors equal the manifest's, value for value.
  static func checkWeights(directory: URL, contract: NativePrismHadamardQwen35Contract,
    manifest: NativePrismHadamardManifest) throws {
    let names = try FileManager.default.contentsOfDirectory(atPath: directory.path)
    guard !names.contains("model.safetensors.index.json"),
      names.filter({ $0.hasSuffix(".safetensors") }) == ["model.safetensors"] else {
      throw NativePrismHadamardQwen35Contract.invalid("A Prism Hadamard pack must hold its weights in one model.safetensors.")
    }
    let file = try NativePrismHadamardSafetensors(url: directory.appendingPathComponent("model.safetensors"))
    for module in contract.modules {
      let groups = module.input / NativePrismHadamardLinear.packedGroupSize
      let expected: [(String, String, [Int])] = [
        ("weight", "U32", [module.rows, module.input * NativePrismHadamardLinear.packedBits / 32]),
        ("scales", "F16", [module.rows, groups]),
        ("biases", "F16", [module.rows, groups]),
        ("signs", "F32", [module.input]),
      ]
      for (suffix, dtype, shape) in expected {
        let name = module.tensorPrefix + "." + suffix
        guard let tensor = file.tensors[name], tensor.dtype == dtype, tensor.shape == shape else {
          throw NativePrismHadamardQwen35Contract.invalid("\(name) must be \(dtype) \(shape) in model.safetensors.")
        }
      }
      let stored = try file.float32Values(module.tensorPrefix + ".signs")
      guard stored == manifest.signs[module.input] else {
        throw NativePrismHadamardQwen35Contract.invalid("\(module.tensorPrefix).signs differs from hadamard.json's sign vector for width \(module.input).")
      }
    }
  }
}

/// A single safetensors file's header (names, dtypes, shapes, byte ranges) and exact reads of
/// small tensors. Weight bytes other than the ones asked for are never read.
struct NativePrismHadamardSafetensors {
  struct Tensor: Equatable {
    let dtype: String
    let shape: [Int]
    let start: Int
    let end: Int
  }
  let url: URL
  let tensors: [String: Tensor]

  init(url: URL) throws {
    self.url = url
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    let size = Int(try handle.seekToEnd())
    try handle.seek(toOffset: 0)
    guard let prefix = try handle.read(upToCount: 8), prefix.count == 8 else {
      throw NativePrismHadamardQwen35Contract.invalid("model.safetensors is truncated.")
    }
    let length = Int(prefix.withUnsafeBytes { $0.loadUnaligned(as: UInt64.self) }.littleEndian)
    guard length > 1, length <= 64 << 20, 8 + length <= size, let header = try handle.read(upToCount: length),
      header.count == length, let root = try? JSONSerialization.jsonObject(with: header) as? [String: Any] else {
      throw NativePrismHadamardQwen35Contract.invalid("model.safetensors has an invalid header.")
    }
    let dataStart = 8 + length
    var tensors: [String: Tensor] = [:]
    for (name, value) in root where name != "__metadata__" {
      guard let entry = value as? [String: Any], let dtype = entry["dtype"] as? String,
        let shape = entry["shape"] as? [Int], let offsets = entry["data_offsets"] as? [Int], offsets.count == 2,
        offsets[0] >= 0, offsets[0] <= offsets[1], dataStart + offsets[1] <= size else {
        throw NativePrismHadamardQwen35Contract.invalid("model.safetensors has an invalid entry for \(name).")
      }
      tensors[name] = Tensor(dtype: dtype, shape: shape, start: dataStart + offsets[0], end: dataStart + offsets[1])
    }
    self.tensors = tensors
  }

  /// The values of a small little-endian F32 tensor, read from the file.
  func float32Values(_ name: String) throws -> [Float] {
    guard let tensor = tensors[name], tensor.dtype == "F32",
      tensor.end - tensor.start == 4 * tensor.shape.reduce(1, *), tensor.end - tensor.start <= 64 << 20 else {
      throw NativePrismHadamardQwen35Contract.invalid("\(name) is not a readable float32 tensor.")
    }
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    try handle.seek(toOffset: UInt64(tensor.start))
    guard let data = try handle.read(upToCount: tensor.end - tensor.start), data.count == tensor.end - tensor.start else {
      throw NativePrismHadamardQwen35Contract.invalid("\(name) could not be read.")
    }
    return data.withUnsafeBytes { raw in
      (0..<(data.count / 4)).map { Float(bitPattern: raw.loadUnaligned(fromByteOffset: 4 * $0, as: UInt32.self).littleEndian) }
    }
  }
}

/// One registration task completes before callers query the shared MLX registry or load a model.
/// The model is `NativePrismHadamardQwen35Model` (the pinned stock text model under `language_model`
/// with the packed Prism layers installed, plus the engine's decode step); it can be constructed only
/// inside a load whose directory `NativePrismHadamardPreflight` admitted.
enum NativePrismHadamardRegistration {
  private static let registration = Task {
    await LLMTypeRegistry.shared.registerModelType(NativePrismHadamardQwen35Contract.modelType) { data in
      guard let prepared = NativePrismHadamardPreflight.prepared else {
        throw NativePrismHadamardQwen35Contract.invalid(
          "A Prism Hadamard pack loads only through the engine's model loader, which admits its transform files first.")
      }
      guard prepared.configurationDigest == NativePrismHadamardPreflight.digest(data) else {
        throw NativePrismHadamardQwen35Contract.invalid("config.json changed after it was admitted. Reload the model.")
      }
      let model = try NativePrismHadamardQwen35Model(
        textConfiguration: try NativePrismHadamardQwen35Model.textConfiguration(data),
        geometry: try NativePrismHadamardQwen35Geometry(contract: prepared.contract, configuration: data))
      try prepared.contract.install(into: model)
      return model
    }
  }

  static func register() async { await registration.value }
}
