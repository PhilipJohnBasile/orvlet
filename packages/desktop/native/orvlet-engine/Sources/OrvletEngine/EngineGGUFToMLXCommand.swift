// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import CryptoKit
import Foundation
import MLX
import Tokenizers

/// Offline GGUF-to-MLX conversion (specs/vmlx-model-conversions.md, "GGUF to MLX conversion").
///
/// Reads a local GGUF chat model of a reviewed architecture, dequantizes every
/// tensor with the pinned ggml's own converters, maps names and layouts to the MLX checkpoint the
/// engine's native loaders read, quantizes linear, expert and embedding weights to MLX affine
/// quantization, rebuilds the byte-level BPE tokenizer and chat template from the GGUF metadata, and
/// checks the rebuilt tokenizer against the GGUF's own vocabulary. Writes `<output>.partial`, then
/// renames it into place; nothing is fetched and the input is never modified.
enum EngineGGUFToMLXCommand {
  static let usage = "Usage: orvlet-engine convert-gguf-mlx --input <file.gguf> --output <folder> [--bits 4|8] [--group-size 32|64|128]"
  static let shardBytes = 4 << 30
  static let legacyArchitectures: Set<String> = ["qwen3", "qwen3moe"]
  static let modelTypeAliases: [String: String] = NativeModelTypeAliases.aliases
  static var architectures: Set<String> {
    legacyArchitectures
      .union(ArchitectureProfile.names.keys)
      .union(ArchitectureProfile.ggufAliases.keys)
  }

  static func canonicalModelType(_ modelType: String) -> String {
    NativeModelTypeAliases.canonical(modelType)
  }
  /// The tokenizer pre-tokenizers with a reviewed Hugging Face equivalent.
  static let qwen2Pattern = #"(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+"#
  /// Text the rebuilt tokenizer must split exactly as the GGUF vocabulary does.
  static let tokenizerProbes = [
    "Orvlet converts this GGUF model on a Mac.", "What is 2 + 2? Answer with only the digit.",
    "def add(a, b):\n    return a + b  # sum\n\n\n", "Ünïcödé — 日本語のテキスト, emoji 🙂 and   spaces.",
    "<|im_start|>user\nHello<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n", "1234567890 3.14159 -42",
  ]

  struct Options: Equatable {
    var input: String
    var output: String
    var bits = 4
    var groupSize = 64
  }

  struct Receipt: Encodable {
    let object = "orvlet.convert-gguf-mlx"
    let input: String
    let inputSHA256: String
    let inputBytes: Int64
    let architecture: String
    let output: String
    let bits: Int
    let groupSize: Int
    let mappedTensors: Int
    let rejectedTensors: Int
    let quantizedTensors: Int
    let sourceTypes: [String: Int]
    let outputFiles: [String: String]
    let tokenizerProbes: Int
    let tokenizerMismatches: Int
    let milliseconds: Int
  }

  struct Tensor: Decodable {
    let name: String
    let typeName: String
    let dimensions: [Int]
    let elements: Int
  }

  static func parse(_ arguments: [String]) throws -> Options {
    var values: [String: String] = [:]
    var index = 0
    while index < arguments.count {
      let key = arguments[index]
      guard ["--input", "--output", "--bits", "--group-size"].contains(key), index + 1 < arguments.count,
        values[key] == nil else { throw CoreFailure(code: "invalid_input", message: usage) }
      values[key] = arguments[index + 1]
      index += 2
    }
    guard let input = values["--input"], let output = values["--output"], !input.isEmpty, !output.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: usage)
    }
    var options = Options(input: input, output: output)
    if let bits = values["--bits"] {
      guard let value = Int(bits), [4, 8].contains(value) else { throw CoreFailure(code: "invalid_input", message: usage) }
      options.bits = value
    }
    if let group = values["--group-size"] {
      guard let value = Int(group), [32, 64, 128].contains(value) else { throw CoreFailure(code: "invalid_input", message: usage) }
      options.groupSize = value
    }
    return options
  }

  // MARK: Mapping

  /// The MLX key for a GGUF tensor name, or nil when the architecture has no reviewed mapping for it.
  static func mlxName(_ name: String, architecture: String) -> String? {
    guard legacyArchitectures.contains(architecture) else {
      return ArchitectureProfile.lookup(architecture)?.mlxName(name)
    }
    switch name {
    case "token_embd.weight": return "model.embed_tokens.weight"
    case "output_norm.weight": return "model.norm.weight"
    case "output.weight": return "lm_head.weight"
    default: break
    }
    let parts = name.split(separator: ".")
    guard parts.count == 4, parts[0] == "blk", let layer = Int(parts[1]), parts[3] == "weight" else { return nil }
    let prefix = "model.layers.\(layer)."
    let common: [Substring: String] = [
      "attn_norm": "input_layernorm", "attn_q": "self_attn.q_proj", "attn_k": "self_attn.k_proj",
      "attn_v": "self_attn.v_proj", "attn_output": "self_attn.o_proj", "attn_q_norm": "self_attn.q_norm",
      "attn_k_norm": "self_attn.k_norm", "ffn_norm": "post_attention_layernorm",
    ]
    let dense: [Substring: String] = ["ffn_gate": "mlp.gate_proj", "ffn_up": "mlp.up_proj", "ffn_down": "mlp.down_proj"]
    let sparse: [Substring: String] = [
      "ffn_gate_inp": "mlp.gate", "ffn_gate_exps": "mlp.switch_mlp.gate_proj",
      "ffn_up_exps": "mlp.switch_mlp.up_proj", "ffn_down_exps": "mlp.switch_mlp.down_proj",
    ]
    if let target = common[parts[2]] { return prefix + target + ".weight" }
    if architecture == "qwen3", let target = dense[parts[2]] { return prefix + target + ".weight" }
    if architecture == "qwen3moe", let target = sparse[parts[2]] { return prefix + target + ".weight" }
    return nil
  }

  /// Whether a mapped weight is quantized: every projection, expert stack, embedding and output head.
  /// Norms, biases, routers/gates and 1D convolutions stay in 16-bit across all mapped families.
  static func quantizes(_ key: String) -> Bool {
    !(key.hasSuffix("norm.weight")
      || key.hasSuffix("norm_f.weight")
      || key.hasSuffix("layernorm.weight")
      || key.hasSuffix(".bias")
      || key.hasSuffix("mlp.gate.weight")
      || key.hasSuffix("mlp.router.weight")
      || key.hasSuffix("mixer.gate.weight")
      || key.hasSuffix("mlp.shared_expert_gate.weight")
      || key.hasSuffix("conv1d.weight")
      || key.hasSuffix("conv.conv.weight"))
  }

  /// Quantizes one mapped tensor to MLX affine format when eligible, keeping norms, biases,
  /// routers, 1D convolutions and tensors whose trailing dimension is not divisible by `groupSize`
  /// in 16-bit bfloat16.
  static func quantizeMappedTensor(
    _ weight: MLXArray, key: String, bits: Int, groupSize: Int
  ) -> (arrays: [String: MLXArray], quantized: Bool) {
    let bf16 = weight.dtype == .bfloat16 ? weight : weight.asType(.bfloat16)
    let shape = bf16.shape
    if quantizes(key), shape.count >= 2, let last = shape.last, last % groupSize == 0 {
      let (packed, scales, biases) = MLX.quantized(bf16, groupSize: groupSize, bits: bits)
      let base = String(key.dropLast(".weight".count))
      var produced: [String: MLXArray] = [
        base + ".weight": packed,
        base + ".scales": scales,
      ]
      if let biases { produced[base + ".biases"] = biases }
      return (produced, true)
    }
    return ([key: bf16], false)
  }

  /// Pure-CPU-safe checkpoint writer used by conversion tests and offline materialization:
  /// writes `config.json`, safetensors shard(s) and `model.safetensors.index.json` into `directory`.
  static func writeMappedCheckpoint(
    tensors: [(key: String, weight: MLXArray)],
    configuration: [String: Any],
    bits: Int,
    groupSize: Int,
    to directory: URL,
    shardBytes: Int = shardBytes,
    clearGPUCache: Bool = false
  ) throws -> (weightMap: [String: String], quantizedTensors: Int, totalBytes: Int) {
    let fileManager = FileManager.default
    try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
    func writeJSON(_ object: Any, _ name: String) throws {
      try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
        .write(to: directory.appendingPathComponent(name))
    }
    try writeJSON(configuration, "config.json")

    var shard: [String: MLXArray] = [:]
    var shardSize = 0
    var shardFiles: [[String]] = []
    var temporaryNames: [String] = []
    var quantizedCount = 0
    var total = 0
    func flush() throws {
      guard !shard.isEmpty else { return }
      let name = "shard-\(temporaryNames.count).safetensors"
      try MLX.save(arrays: shard, metadata: ["format": "mlx"], url: directory.appendingPathComponent(name))
      temporaryNames.append(name)
      shardFiles.append(Array(shard.keys))
      shard = [:]
      shardSize = 0
      if clearGPUCache { MLX.GPU.clearCache() }
    }
    for (key, weight) in tensors {
      let result = quantizeMappedTensor(weight, key: key, bits: bits, groupSize: groupSize)
      if result.quantized { quantizedCount += 1 }
      eval(Array(result.arrays.values))
      for (name, array) in result.arrays {
        shard[name] = array
        shardSize += array.nbytes
        total += array.nbytes
      }
      if shardSize >= shardBytes { try flush() }
    }
    try flush()

    var weightMap: [String: String] = [:]
    for (offset, temporary) in temporaryNames.enumerated() {
      let name = temporaryNames.count == 1 ? "model.safetensors"
        : String(format: "model-%05d-of-%05d.safetensors", offset + 1, temporaryNames.count)
      try fileManager.moveItem(at: directory.appendingPathComponent(temporary), to: directory.appendingPathComponent(name))
      for key in shardFiles[offset] { weightMap[key] = name }
    }
    try writeJSON(["metadata": ["total_size": total], "weight_map": weightMap], "model.safetensors.index.json")
    return (weightMap, quantizedCount, total)
  }

  /// The MLX `config.json` for the GGUF's architecture metadata. Missing required values fail closed.
  static func configuration(metadata: [String: Any], architecture: String, vocabularySize: Int, tied: Bool,
    bits: Int, groupSize: Int) throws -> [String: Any] {
    if !legacyArchitectures.contains(architecture) {
      guard let profile = ArchitectureProfile.lookup(architecture) else {
        throw CoreFailure(code: "unavailable_capability", message: "This GGUF architecture has no MLX config mapping.")
      }
      return try profile.configuration(metadata: metadata, architecture: architecture,
        vocabulary: vocabularySize, tied: tied, bits: bits, groupSize: groupSize)
    }
    func integer(_ key: String) throws -> Int {
      guard let value = metadata["\(architecture).\(key)"] as? NSNumber else {
        throw CoreFailure(code: "invalid_input", message: "The GGUF metadata has no \(architecture).\(key); the model is not converted.")
      }
      return value.intValue
    }
    func number(_ key: String) throws -> Double {
      guard let value = metadata["\(architecture).\(key)"] as? NSNumber else {
        throw CoreFailure(code: "invalid_input", message: "The GGUF metadata has no \(architecture).\(key); the model is not converted.")
      }
      return value.doubleValue
    }
    let hidden = try integer("embedding_length")
    let heads = try integer("attention.head_count")
    let headDimension = (metadata["\(architecture).attention.key_length"] as? NSNumber)?.intValue ?? hidden / heads
    if let scaling = metadata["\(architecture).rope.scaling.type"] as? String, scaling != "none" {
      throw CoreFailure(code: "unavailable_capability", message: "GGUF RoPE scaling \(scaling) has no reviewed MLX mapping.")
    }
    var config: [String: Any] = [
      "architectures": [architecture == "qwen3moe" ? "Qwen3MoeForCausalLM" : "Qwen3ForCausalLM"],
      "model_type": architecture == "qwen3moe" ? "qwen3_moe" : "qwen3",
      "hidden_size": hidden, "num_hidden_layers": try integer("block_count"),
      "num_attention_heads": heads, "num_key_value_heads": try integer("attention.head_count_kv"),
      "head_dim": headDimension, "rms_norm_eps": try number("attention.layer_norm_rms_epsilon"),
      "rope_theta": try number("rope.freq_base"), "max_position_embeddings": try integer("context_length"),
      "vocab_size": vocabularySize, "tie_word_embeddings": tied, "hidden_act": "silu",
      "torch_dtype": "bfloat16",
      "quantization": ["group_size": groupSize, "bits": bits],
      "quantization_config": ["group_size": groupSize, "bits": bits],
    ]
    if architecture == "qwen3moe" {
      config["num_experts"] = try integer("expert_count")
      config["num_experts_per_tok"] = try integer("expert_used_count")
      config["moe_intermediate_size"] = try integer("expert_feed_forward_length")
      let expertWidth = try integer("expert_feed_forward_length")
      config["intermediate_size"] = (metadata["\(architecture).feed_forward_length"] as? NSNumber)?.intValue ?? expertWidth
      config["decoder_sparse_step"] = 1
      config["mlp_only_layers"] = [Int]()
      // llama.cpp's qwen3moe graph normalizes the selected experts' weights.
      config["norm_topk_prob"] = true
    } else {
      config["intermediate_size"] = try integer("feed_forward_length")
    }
    return config
  }

  /// A Hugging Face `tokenizer.json` (byte-level BPE) and `tokenizer_config.json` from the GGUF's
  /// `gpt2`/`qwen2` vocabulary. Other tokenizer models or pre-tokenizers fail closed.
  static func tokenizerFiles(metadata: [String: Any]) throws -> (tokenizer: [String: Any], config: [String: Any], vocabularySize: Int) {
    guard metadata["tokenizer.ggml.model"] as? String == "gpt2" else {
      throw CoreFailure(code: "unavailable_capability", message: "Only GGUF byte-level BPE (gpt2) vocabularies have a reviewed tokenizer mapping.")
    }
    guard metadata["tokenizer.ggml.pre"] as? String == "qwen2" else {
      throw CoreFailure(code: "unavailable_capability", message: "The GGUF pre-tokenizer \(metadata["tokenizer.ggml.pre"] as? String ?? "(none)") has no reviewed mapping.")
    }
    guard let tokens = metadata["tokenizer.ggml.tokens"] as? [String], !tokens.isEmpty,
      let merges = metadata["tokenizer.ggml.merges"] as? [String], !merges.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "The GGUF has no vocabulary or merges; the model is not converted.")
    }
    let types = (metadata["tokenizer.ggml.token_type"] as? [NSNumber])?.map(\.intValue) ?? Array(repeating: 1, count: tokens.count)
    guard types.count == tokens.count else {
      throw CoreFailure(code: "invalid_input", message: "The GGUF token types do not match its vocabulary.")
    }
    var vocabulary: [String: Int] = [:]
    var added: [[String: Any]] = []
    for (id, token) in tokens.enumerated() {
      switch types[id] {
      case 3, 4:
        added.append(["id": id, "content": token, "single_word": false, "lstrip": false, "rstrip": false,
          "normalized": false, "special": types[id] == 3])
      default:
        vocabulary[token] = id
      }
    }
    let byteLevel: [String: Any] = ["type": "ByteLevel", "add_prefix_space": false, "trim_offsets": false, "use_regex": false]
    let tokenizer: [String: Any] = [
      "version": "1.0", "truncation": NSNull(), "padding": NSNull(), "added_tokens": added,
      "normalizer": ["type": "NFC"],
      "pre_tokenizer": ["type": "Sequence", "pretokenizers": [
        ["type": "Split", "pattern": ["Regex": qwen2Pattern], "behavior": "Isolated", "invert": false], byteLevel,
      ]],
      "post_processor": byteLevel, "decoder": byteLevel,
      "model": ["type": "BPE", "dropout": NSNull(), "unk_token": NSNull(), "continuing_subword_prefix": "",
        "end_of_word_suffix": "", "fuse_unk": false, "byte_fallback": false, "ignore_merges": false,
        "vocab": vocabulary, "merges": merges],
    ]
    func token(_ key: String) -> Any {
      guard let id = (metadata[key] as? NSNumber)?.intValue, tokens.indices.contains(id) else { return NSNull() }
      return tokens[id]
    }
    var config: [String: Any] = [
      "tokenizer_class": "Qwen2Tokenizer", "model_max_length": 131_072, "clean_up_tokenization_spaces": false,
      "errors": "replace", "split_special_tokens": false,
      "bos_token": (metadata["tokenizer.ggml.add_bos_token"] as? Bool) == true ? token("tokenizer.ggml.bos_token_id") : NSNull(),
      "eos_token": token("tokenizer.ggml.eos_token_id"), "pad_token": token("tokenizer.ggml.padding_token_id"),
      "unk_token": NSNull(), "add_bos_token": (metadata["tokenizer.ggml.add_bos_token"] as? Bool) ?? false,
    ]
    if let template = metadata["tokenizer.chat_template"] as? String { config["chat_template"] = template }
    return (tokenizer, config, tokens.count)
  }

  // MARK: Reading

  final class Reader {
    let handle: OpaquePointer
    init(path: String) throws {
      var error = [CChar](repeating: 0, count: 512)
      guard let handle = lab_gguf_reader_open(path, &error, error.count) else {
        throw CoreFailure(code: "invalid_input", message: String(cString: error))
      }
      self.handle = handle
    }
    deinit { lab_gguf_reader_close(handle) }

    private func json(_ fill: (UnsafeMutablePointer<CChar>?, Int) -> Int) throws -> Any {
      let length = fill(nil, 0)
      var buffer = [CChar](repeating: 0, count: length + 1)
      guard fill(&buffer, buffer.count) == length else {
        throw CoreFailure(code: "provider_failure", message: "The GGUF description changed while it was read.")
      }
      let data = Data(bytes: buffer, count: length)
      return try JSONSerialization.jsonObject(with: data)
    }

    func metadata() throws -> [String: Any] {
      guard let value = try json({ lab_gguf_reader_metadata_json(handle, $0, $1) }) as? [String: Any] else {
        throw CoreFailure(code: "invalid_input", message: "The GGUF metadata is not readable.")
      }
      return value
    }

    func tensors() throws -> [Tensor] {
      let value = try json { lab_gguf_reader_tensors_json(handle, $0, $1) }
      return try JSONDecoder().decode([Tensor].self, from: JSONSerialization.data(withJSONObject: value))
    }

    func floats(_ index: Int, count: Int) throws -> [Float] {
      var values = [Float](repeating: 0, count: count)
      var error = [CChar](repeating: 0, count: 512)
      let status = values.withUnsafeMutableBufferPointer {
        lab_gguf_reader_tensor_f32(handle, Int64(index), $0.baseAddress, UInt64(count), &error, error.count)
      }
      guard status == 0 else { throw CoreFailure(code: "invalid_input", message: String(cString: error)) }
      return values
    }
  }

  static func ggufTokens(path: String, text: String) throws -> [Int] {
    var buffer = [Int32](repeating: 0, count: 4096)
    var error = [CChar](repeating: 0, count: 512)
    let count = lab_gguf_vocab_tokenize(path, text, true, &buffer, Int32(buffer.count), &error, error.count)
    guard count >= 0 else { throw CoreFailure(code: "provider_failure", message: String(cString: error)) }
    return buffer.prefix(Int(count)).map(Int.init)
  }

  static func sha256(_ url: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hasher = SHA256()
    while let chunk = try handle.read(upToCount: 16 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  // MARK: Run

  static func run(_ arguments: [String], write: @Sendable (String) -> Void) async -> Int32 {
    let started = Date()
    var partial: URL?
    do {
      let options = try parse(arguments)
      let fileManager = FileManager.default
      // A Hugging Face cache path is a symbolic link to its blob; size and hash describe the blob.
      let input = URL(fileURLWithPath: options.input).resolvingSymlinksInPath()
      let output = URL(fileURLWithPath: options.output, isDirectory: true)
      guard input.pathExtension.lowercased() == "gguf", fileManager.isReadableFile(atPath: input.path) else {
        throw CoreFailure(code: "invalid_input", message: "The input must be a readable local .gguf file.")
      }
      guard !fileManager.fileExists(atPath: output.path), !fileManager.fileExists(atPath: options.output + ".partial") else {
        throw CoreFailure(code: "invalid_input", message: "The output folder already exists; choose a new name.")
      }
      let reader = try Reader(path: input.path)
      let metadata = try reader.metadata()
      guard let architecture = metadata["general.architecture"] as? String, architectures.contains(architecture) else {
        throw CoreFailure(code: "unavailable_capability",
          message: "GGUF architecture \(metadata["general.architecture"] as? String ?? "(none)") has no reviewed MLX mapping.")
      }
      let tensors = try reader.tensors()
      var rejected: [String] = []
      var mapped: [(Int, Tensor, String)] = []
      for (index, tensor) in tensors.enumerated() {
        if let key = mlxName(tensor.name, architecture: architecture) { mapped.append((index, tensor, key)) }
        else { rejected.append(tensor.name) }
      }
      guard rejected.isEmpty else {
        throw CoreFailure(code: "unavailable_capability",
          message: "GGUF tensors without a reviewed mapping: \(rejected.prefix(5).joined(separator: ", ")); the model is not converted.")
      }
      let keys = Set(mapped.map(\.2))
      let tied = !keys.contains("lm_head.weight")
      let tokenizer = try tokenizerFiles(metadata: metadata)
      let config = try configuration(metadata: metadata, architecture: architecture, vocabularySize: tokenizer.vocabularySize,
        tied: tied, bits: options.bits, groupSize: options.groupSize)

      if let profile = ArchitectureProfile.lookup(architecture) {
        try profile.validatePublication(mapped.map { ($0.1, $0.2) }, configuration: config)
      }

      let staging = URL(fileURLWithPath: options.output + ".partial", isDirectory: true)
      partial = staging
      try fileManager.createDirectory(at: staging, withIntermediateDirectories: false)
      func writeJSON(_ object: Any, _ name: String) throws {
        try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
          .write(to: staging.appendingPathComponent(name))
      }
      try writeJSON(config, "config.json")
      try writeJSON(tokenizer.tokenizer, "tokenizer.json")
      try writeJSON(tokenizer.config, "tokenizer_config.json")
      var generation: [String: Any] = ["do_sample": true]
      if let eos = metadata["tokenizer.ggml.eos_token_id"] as? NSNumber { generation["eos_token_id"] = eos.intValue }
      if let bos = metadata["tokenizer.ggml.bos_token_id"] as? NSNumber { generation["bos_token_id"] = bos.intValue }
      try writeJSON(generation, "generation_config.json")

      // Tensors one at a time; each shard is written once it holds about 4 GiB.
      var shard: [String: MLXArray] = [:]
      var shardSize = 0
      var shardFiles: [[String]] = []
      var temporaryNames: [String] = []
      var sourceTypes: [String: Int] = [:]
      var quantizedCount = 0
      var total = 0
      func flush() throws {
        guard !shard.isEmpty else { return }
        let name = "shard-\(temporaryNames.count).safetensors"
        try MLX.save(arrays: shard, metadata: ["format": "mlx"], url: staging.appendingPathComponent(name))
        temporaryNames.append(name)
        shardFiles.append(Array(shard.keys))
        shard = [:]
        shardSize = 0
        MLX.GPU.clearCache()
      }
      for (index, tensor, key) in mapped {
        sourceTypes[tensor.typeName, default: 0] += 1
        let shape = Array(tensor.dimensions.reversed())
        guard shape.reduce(1, *) == tensor.elements, tensor.elements > 0 else {
          throw CoreFailure(code: "invalid_input", message: "GGUF tensor \(tensor.name) has an inconsistent shape.")
        }
        let values = try reader.floats(index, count: tensor.elements)
        let weight = MLXArray(values, shape).asType(.bfloat16)
        let quantized = quantizeMappedTensor(weight, key: key, bits: options.bits, groupSize: options.groupSize)
        if quantized.quantized { quantizedCount += 1 }
        let produced = quantized.arrays
        eval(Array(produced.values))
        for (name, array) in produced {
          shard[name] = array
          shardSize += array.nbytes
          total += array.nbytes
        }
        if shardSize >= shardBytes { try flush() }
      }
      try flush()
      // Final shard names follow the conventional pattern the loaders select.
      var weightMap: [String: String] = [:]
      var outputFiles: [String: String] = [:]
      for (offset, temporary) in temporaryNames.enumerated() {
        let name = temporaryNames.count == 1 ? "model.safetensors"
          : String(format: "model-%05d-of-%05d.safetensors", offset + 1, temporaryNames.count)
        try fileManager.moveItem(at: staging.appendingPathComponent(temporary), to: staging.appendingPathComponent(name))
        for key in shardFiles[offset] { weightMap[key] = name }
      }
      try writeJSON(["metadata": ["total_size": total], "weight_map": weightMap], "model.safetensors.index.json")

      // The rebuilt tokenizer must split the probe text exactly as the GGUF's own vocabulary does.
      let rebuilt = try await AutoTokenizer.from(modelFolder: staging)
      var mismatches = 0
      for probe in tokenizerProbes {
        let expected = try ggufTokens(path: input.path, text: probe)
        let actual = rebuilt.encode(text: probe, addSpecialTokens: false)
        if expected != actual {
          mismatches += 1
          try? FileHandle.standardError.write(contentsOf: Data(
            "[orvlet-engine] convert-gguf-mlx: tokenizer mismatch for probe \(probe.debugDescription): gguf \(expected.prefix(24)) mlx \(actual.prefix(24))\n".utf8))
        }
      }
      guard mismatches == 0 else {
        throw CoreFailure(code: "provider_failure", message: "The rebuilt tokenizer differs from the GGUF vocabulary on \(mismatches) probe(s); the model is not published.")
      }
      for name in try fileManager.contentsOfDirectory(atPath: staging.path).sorted() {
        outputFiles[name] = try sha256(staging.appendingPathComponent(name))
      }
      try fileManager.moveItem(at: staging, to: output)
      partial = nil

      let inputBytes = ((try? fileManager.attributesOfItem(atPath: input.path))?[.size] as? NSNumber)?.int64Value ?? 0
      let receipt = Receipt(input: options.input, inputSHA256: try sha256(input), inputBytes: inputBytes,
        architecture: architecture, output: options.output, bits: options.bits, groupSize: options.groupSize,
        mappedTensors: mapped.count, rejectedTensors: rejected.count, quantizedTensors: quantizedCount,
        sourceTypes: sourceTypes, outputFiles: outputFiles, tokenizerProbes: tokenizerProbes.count,
        tokenizerMismatches: mismatches, milliseconds: Int((Date().timeIntervalSince(started) * 1000).rounded()))
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
      write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
      return 0
    } catch {
      if let partial { try? FileManager.default.removeItem(at: partial) }
      let message = LocalModelServer.message(for: error)
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] convert-gguf-mlx: \(message)\n".utf8))
      if let data = try? JSONSerialization.data(withJSONObject: ["event": "error", "message": message], options: [.sortedKeys]) {
        write(String(decoding: data, as: UTF8.self))
      }
      return 1
    }
  }
}

extension EngineGGUFToMLXCommand {
  struct ArchitectureProfile: Sendable {
    enum Layout: Sendable {
      case dense, qwen2, experts, latentExperts, gemma, qwen35, qwen35MoE, glm, phi, shortConv, mamba, gptOSS
    }

    let modelType: String
    let modelClass: String
    let layout: Layout

    static let names: [String: ArchitectureProfile] = [
      "llama": .init(modelType: "llama", modelClass: "LlamaForCausalLM", layout: .dense),
      "mistral": .init(modelType: "mistral", modelClass: "MistralForCausalLM", layout: .dense),
      "mistral3": .init(modelType: "mistral3", modelClass: "Mistral3ForConditionalGeneration", layout: .dense),
      "gemma3": .init(modelType: "gemma3_text", modelClass: "Gemma3ForCausalLM", layout: .gemma),
      "gemma4": .init(modelType: "gemma4_text", modelClass: "Gemma4ForCausalLM", layout: .gemma),
      "qwen2": .init(modelType: "qwen2", modelClass: "Qwen2ForCausalLM", layout: .qwen2),
      "qwen2moe": .init(modelType: "qwen2_moe", modelClass: "Qwen2MoeForCausalLM", layout: .experts),
      "qwen3_5": .init(modelType: "qwen3_5", modelClass: "Qwen3_5ForConditionalGeneration", layout: .qwen35),
      "qwen3_5_moe": .init(modelType: "qwen3_5_moe", modelClass: "Qwen3_5MoeForConditionalGeneration", layout: .qwen35MoE),
      "deepseek": .init(modelType: "deepseek", modelClass: "DeepseekForCausalLM", layout: .experts),
      "deepseek2": .init(modelType: "deepseek_v2", modelClass: "DeepseekV2ForCausalLM", layout: .latentExperts),
      "deepseek_v41": .init(modelType: "deepseek_v41_text", modelClass: "DeepseekV41ForCausalLM", layout: .latentExperts),
      "glm4": .init(modelType: "glm4", modelClass: "Glm4ForCausalLM", layout: .glm),
      "glm4moe": .init(modelType: "glm4_moe", modelClass: "Glm4MoeForCausalLM", layout: .experts),
      "glm_moe_dsa": .init(modelType: "glm_moe_dsa", modelClass: "GlmMoeDsaForCausalLM", layout: .latentExperts),
      "lfm2": .init(modelType: "lfm2", modelClass: "Lfm2ForCausalLM", layout: .shortConv),
      "lfm3": .init(modelType: "lfm3", modelClass: "Lfm3ForCausalLM", layout: .shortConv),
      "nemotron_h": .init(modelType: "nemotron_h", modelClass: "NemotronHForCausalLM", layout: .mamba),
      "nemotron_h_nano_omni": .init(
        modelType: "NemotronH_Nano_Omni_Reasoning_V3",
        modelClass: "NemotronHForCausalLM",
        layout: .mamba
      ),
      "unlimited-ocr": .init(modelType: "unlimited_ocr", modelClass: "UnlimitedOCRForCausalLM", layout: .experts),
      "phi3": .init(modelType: "phi3", modelClass: "Phi3ForCausalLM", layout: .phi),
      "gpt_oss": .init(modelType: "gpt_oss", modelClass: "GptOssForCausalLM", layout: .gptOSS),
    ]

    static let ggufAliases = [
      "qwen35": "qwen3_5",
      "qwen35moe": "qwen3_5_moe",
      "glm-dsa": "glm_moe_dsa",
      "gpt-oss": "gpt_oss",
      "deepseek_v41_text": "deepseek_v41",
      "unlimited_ocr": "unlimited-ocr",
      "NemotronH_Nano_Omni_Reasoning_V3": "nemotron_h_nano_omni",
    ]

    static func lookup(_ architecture: String) -> Self? {
      let normalized = NativeModelTypeAliases.canonical(architecture)
      return names[ggufAliases[architecture] ?? ggufAliases[normalized] ?? normalized]
    }

    private var hybridQwen: Bool { layout == .qwen35 || layout == .qwen35MoE }

    private var moe: Bool {
      [.experts, .latentExperts, .qwen35MoE, .gptOSS].contains(layout)
    }

    func mlxName(_ name: String) -> String? {
      let backbone = layout == .mamba ? "backbone" : hybridQwen ? "language_model.model" : "model"
      let head = hybridQwen ? "language_model.lm_head" : "lm_head"
      switch name {
      case "token_embd.weight": return backbone + (layout == .mamba ? ".embeddings.weight" : ".embed_tokens.weight")
      case "output_norm.weight":
        if layout == .mamba { return backbone + ".norm_f.weight" }
        return backbone + (layout == .shortConv ? ".embedding_norm.weight" : ".norm.weight")
      case "output.weight": return head + ".weight"
      default: break
      }
      let path = name.split(separator: ".", omittingEmptySubsequences: false)
      guard path.count >= 4, path[0] == "blk", let layer = Int(path[1]), layer >= 0,
        String(layer) == path[1] else { return nil }
      let field = path.dropFirst(2).dropLast().joined(separator: ".")
      let suffix = path.last!
      guard suffix == "weight" || suffix == "bias" && allowsBias(field), let module = module(field) else { return nil }
      return "\(backbone).layers.\(layer).\(module).\(suffix)"
    }

    private func allowsBias(_ field: String) -> Bool {
      if layout == .qwen2 || modelType == "qwen2_moe" || layout == .glm || modelType == "glm4_moe" {
        return ["attn_q", "attn_k", "attn_v"].contains(field)
      }
      if layout == .mamba {
        return field == "ssm_conv1d"
      }
      if layout == .gptOSS {
        return ["attn_q", "attn_k", "attn_v", "attn_output", "ffn_gate_inp",
          "ffn_gate_exps", "ffn_up_exps", "ffn_down_exps"].contains(field)
      }
      return false
    }

    private func module(_ field: String) -> String? {
      let attention = [
        "attn_q": "q_proj", "attn_k": "k_proj", "attn_v": "v_proj", "attn_output": "o_proj",
      ]
      let dense = ["ffn_gate": "gate_proj", "ffn_up": "up_proj", "ffn_down": "down_proj"]
      if layout == .mamba {
        if field == "attn_norm" { return "norm" }
        let ssm = [
          "ssm_in": "in_proj", "ssm_out": "out_proj", "ssm_conv1d": "conv1d", "ssm_norm": "norm",
          "ffn_gate_inp": "gate",
          "ffn_up_exps": "switch_mlp.fc1", "ffn_down_exps": "switch_mlp.fc2",
          "ffn_up_shexp": "shared_experts.up_proj", "ffn_down_shexp": "shared_experts.down_proj",
        ]
        return (ssm[field] ?? attention[field] ?? dense[field]).map { "mixer." + $0 }
      }
      if layout == .shortConv {
        let specific = [
          "attn_norm": "operator_norm", "ffn_norm": "ffn_norm", "attn_output": "self_attn.out_proj",
          "attn_q_norm": "self_attn.q_layernorm", "attn_k_norm": "self_attn.k_layernorm",
          "shortconv.in_proj": "conv.in_proj", "shortconv.out_proj": "conv.out_proj", "shortconv.conv": "conv.conv",
          "ffn_gate": "feed_forward.w1", "ffn_down": "feed_forward.w2", "ffn_up": "feed_forward.w3",
        ]
        return specific[field] ?? attention[field].map { "self_attn." + $0 }
      }
      if layout == .phi {
        if field == "attn_qkv" { return "self_attn.qkv_proj" }
        if field == "ffn_gate_up" { return "mlp.gate_up_proj" }
        if ["attn_q", "attn_k", "attn_v", "ffn_gate", "ffn_up"].contains(field) { return nil }
      }
      if layout == .glm {
        if field == "post_attention_norm" { return "post_self_attn_layernorm" }
        if field == "post_ffw_norm" { return "post_mlp_layernorm" }
        if field == "ffn_gate_up" { return "mlp.gate_up_proj" }
        if ["ffn_gate", "ffn_up"].contains(field) { return nil }
      }
      if layout == .gemma {
        if field == "post_attention_norm" { return "post_attention_layernorm" }
        if field == "ffn_norm" { return "pre_feedforward_layernorm" }
        if field == "post_ffw_norm" { return "post_feedforward_layernorm" }
      }
      if layout == .latentExperts {
        let latent = [
          "attn_q_a": "q_a_proj", "attn_q_b": "q_b_proj", "attn_q_a_norm": "q_a_layernorm",
          "attn_kv_a_mqa": "kv_a_proj_with_mqa", "attn_kv_a_norm": "kv_a_layernorm", "attn_kv_b": "kv_b_proj",
        ]
        if let name = latent[field] { return "self_attn." + name }
        if field == "attn_k" || field == "attn_v" { return nil }
      }
      if hybridQwen {
        let linear = [
          "attn_qkv": "in_proj_qkv", "attn_qkv_gate": "in_proj_z", "ssm_conv1d": "conv1d",
          "ssm_alpha": "in_proj_a", "ssm_beta": "in_proj_b", "ssm_norm": "norm", "ssm_out": "out_proj",
        ]
        if let name = linear[field] { return "linear_attn." + name }
      }
      if moe {
        if field == "ffn_gate_inp" { return layout == .gptOSS ? "mlp.router" : "mlp.gate" }
        let projections = ["ffn_gate": "gate_proj", "ffn_up": "up_proj", "ffn_down": "down_proj"]
        for (key, module) in projections {
          if field == key + "_exps" {
            return (layout == .gptOSS ? "mlp.experts." : "mlp.switch_mlp.") + module
          }
          if field == key + "_shexp", layout != .gptOSS {
            let scope = hybridQwen || modelType == "qwen2_moe" ? "mlp.shared_expert." : "mlp.shared_experts."
            return scope + module
          }
        }
        if field == "ffn_gate_inp_shexp", hybridQwen || modelType == "qwen2_moe" { return "mlp.shared_expert_gate" }
        if layout == .gptOSS, field == "attn_sinks" { return nil }  // The target parameter has no weight suffix.
      }
      if field == "attn_norm" { return "input_layernorm" }
      if field == "ffn_norm" { return "post_attention_layernorm" }
      if layout == .gemma || hybridQwen || modelType == "mistral3" || modelType == "glm4_moe" {
        if field == "attn_q_norm" { return "self_attn.q_norm" }
        if field == "attn_k_norm" { return "self_attn.k_norm" }
      }
      return attention[field].map { "self_attn." + $0 } ?? dense[field].map { "mlp." + $0 }
    }

    /// Common config fields only. Profiles that require additional graph or packing metadata
    /// remain unavailable for publication until their individual validation is implemented.
    func configuration(metadata: [String: Any], architecture: String, vocabulary: Int,
      tied: Bool, bits: Int, groupSize: Int
    ) throws -> [String: Any] {
      let canonical = NativeModelTypeAliases.canonical(modelType)
      func metadataValue(_ key: String) -> Any? {
        metadata["\(architecture).\(key)"] ?? metadata["\(canonical).\(key)"]
      }
      func number(_ key: String) throws -> Double {
        guard let value = (metadataValue(key) as? NSNumber)?.doubleValue,
          value.isFinite, value > 0 else {
          throw CoreFailure(code: "invalid_input", message: "The GGUF needs positive \(architecture).\(key).")
        }
        return value
      }
      func integer(_ key: String) throws -> Int {
        let value = try number(key)
        guard let integer = Int(exactly: value), integer <= 1 << 30 else {
          throw CoreFailure(code: "invalid_input", message: "The GGUF has an invalid \(architecture).\(key).")
        }
        return integer
      }

      let hidden = try integer("embedding_length")
      let heads = try integer("attention.head_count")
      let kvHeads = try integer("attention.head_count_kv")
      let headDimension = try metadataValue("attention.key_length") == nil ? hidden / heads : integer("attention.key_length")
      let scaling = metadataValue("rope.scaling.type")
      guard scaling == nil || scaling as? String == "none" else {
        throw CoreFailure(code: "unavailable_capability", message: "This GGUF RoPE scaling has no reviewed MLX mapping.")
      }
      guard vocabulary > 0, heads.isMultiple(of: kvHeads), headDimension > 0,
        layout != .qwen2 || hidden.isMultiple(of: heads) && headDimension == hidden / heads else {
        throw CoreFailure(code: "invalid_input", message: "The GGUF has incompatible vocabulary or attention dimensions.")
      }
      if layout == .qwen2 {
        let window = metadataValue("attention.sliding_window") as? NSNumber
        let rotation = metadataValue("rope.dimension_count") as? NSNumber
        guard (window == nil || window?.doubleValue == 0), (rotation == nil || rotation?.doubleValue == Double(headDimension)),
          headDimension.isMultiple(of: 2) else {
          throw CoreFailure(code: "unavailable_capability", message: "Qwen2 conversion requires full attention and full-width RoPE.")
        }
      }
      let scope = hybridQwen ? canonical + "_text" : canonical
      let quantization = ["group_size": groupSize, "bits": bits]
      var text: [String: Any] = [
        "model_type": scope, "hidden_size": hidden, "num_hidden_layers": try integer("block_count"),
        "intermediate_size": try integer("feed_forward_length"),
        "num_attention_heads": heads, "num_key_value_heads": kvHeads, "head_dim": headDimension,
        "max_position_embeddings": try integer("context_length"), "vocab_size": vocabulary,
        "tie_word_embeddings": tied, "torch_dtype": "bfloat16",
        "rms_norm_eps": try number("attention.layer_norm_rms_epsilon"), "rope_theta": try number("rope.freq_base"),
      ]
      if layout == .qwen2 || layout == .dense || hybridQwen { text["hidden_act"] = "silu" }
      if layout == .gemma { text["hidden_activation"] = "gelu_pytorch_tanh" }
      if (layout == .glm || hybridQwen), metadataValue("rope.dimension_count") != nil {
        let rotaryDims = try integer("rope.dimension_count")
        guard rotaryDims <= headDimension else {
          throw CoreFailure(code: "invalid_input", message: "The GGUF rope.dimension_count exceeds head_dim.")
        }
        text["partial_rotary_factor"] = Double(rotaryDims) / Double(headDimension)
      }
      if moe {
        let count = try integer("expert_count")
        let top = try integer("expert_used_count")
        guard top <= count else {
          throw CoreFailure(code: "invalid_input", message: "The GGUF expert top-k exceeds its expert count.")
        }
        let countKey = layout == .gptOSS ? "num_local_experts" :
          layout == .latentExperts || ["deepseek", "glm4_moe", "unlimited-ocr"].contains(canonical) ? "n_routed_experts" : "num_experts"
        text[countKey] = count
        text["num_experts_per_tok"] = top
        if layout != .gptOSS { text["moe_intermediate_size"] = try integer("expert_feed_forward_length") }
      } else if layout == .mamba, metadataValue("expert_count") != nil {
        let count = try integer("expert_count")
        let top = try integer("expert_used_count")
        guard top <= count else {
          throw CoreFailure(code: "invalid_input", message: "The GGUF expert top-k exceeds its expert count.")
        }
        text["n_routed_experts"] = count
        text["num_experts_per_tok"] = top
        text["moe_intermediate_size"] = try integer("expert_feed_forward_length")
      }
      if layout == .latentExperts {
        text["kv_lora_rank"] = try integer("attention.kv_lora_rank")
        if metadataValue("attention.q_lora_rank") != nil {
          text["q_lora_rank"] = try integer("attention.q_lora_rank")
        }
      }
      if hybridQwen { text = ["model_type": canonical, "text_config": text] }
      text["architectures"] = [modelClass]
      text["quantization"] = quantization
      text["quantization_config"] = quantization
      return text
    }

    func validatePublication(_ tensors: [(Tensor, String)], configuration: [String: Any]) throws {
      switch layout {
      case .qwen2:
        try validateQwen2Publication(tensors, configuration: configuration)
      case .dense, .gemma, .phi, .glm, .experts:
        try validateStandardPublication(tensors, configuration: configuration)
      case .qwen35, .qwen35MoE:
        throw CoreFailure(code: "unavailable_capability",
          message: "The \(NativeModelTypeAliases.canonical(modelType)) hybrid recurrent/linear-attention layout requires qualified runtime verification before publication.")
      case .mamba:
        throw CoreFailure(code: "unavailable_capability",
          message: "The \(NativeModelTypeAliases.canonical(modelType)) Mamba SSM layout requires qualified runtime verification before publication.")
      case .shortConv:
        throw CoreFailure(code: "unavailable_capability",
          message: "The \(NativeModelTypeAliases.canonical(modelType)) short-convolution layout requires qualified runtime verification before publication.")
      case .latentExperts:
        throw CoreFailure(code: "unavailable_capability",
          message: "The \(NativeModelTypeAliases.canonical(modelType)) latent-expert (MLA) layout requires qualified runtime verification before publication.")
      case .gptOSS:
        throw CoreFailure(code: "unavailable_capability",
          message: "The \(NativeModelTypeAliases.canonical(modelType)) GPT-OSS layout (attention sinks, expert packing) requires qualified runtime verification before publication.")
      }
    }

    private func validateQwen2Publication(_ tensors: [(Tensor, String)], configuration: [String: Any]) throws {
      guard let hidden = configuration["hidden_size"] as? Int, let layers = configuration["num_hidden_layers"] as? Int,
        let width = configuration["head_dim"] as? Int, let kvHeads = configuration["num_key_value_heads"] as? Int,
        let vocab = configuration["vocab_size"] as? Int, let intermediate = configuration["intermediate_size"] as? Int,
        let tied = configuration["tie_word_embeddings"] as? Bool, (1...4096).contains(layers) else {
        throw CoreFailure(code: "invalid_input", message: "The Qwen2 config cannot validate tensor geometry.")
      }
      let kv = width * kvHeads
      var expected = ["model.embed_tokens.weight": [vocab, hidden], "model.norm.weight": [hidden]]
      if !tied { expected["lm_head.weight"] = [vocab, hidden] }
      let block: [String: [Int]] = [
        "input_layernorm.weight": [hidden], "post_attention_layernorm.weight": [hidden],
        "self_attn.q_proj.weight": [hidden, hidden], "self_attn.q_proj.bias": [hidden],
        "self_attn.k_proj.weight": [kv, hidden], "self_attn.k_proj.bias": [kv],
        "self_attn.v_proj.weight": [kv, hidden], "self_attn.v_proj.bias": [kv],
        "self_attn.o_proj.weight": [hidden, hidden],
        "mlp.gate_proj.weight": [intermediate, hidden], "mlp.up_proj.weight": [intermediate, hidden],
        "mlp.down_proj.weight": [hidden, intermediate],
      ]
      for layer in 0..<layers {
        for (name, shape) in block { expected["model.layers.\(layer).\(name)"] = shape }
      }
      for (tensor, name) in tensors {
        guard let shape = expected.removeValue(forKey: name), shape == Array(tensor.dimensions.reversed()),
          try LocalMLXModel.checkedProduct(shape.map(UInt64.init)) == UInt64(exactly: tensor.elements) else {
          throw CoreFailure(code: "invalid_input", message: "Qwen2 tensor \(tensor.name) has an unexpected or duplicate layout.")
        }
      }
      guard expected.isEmpty else {
        throw CoreFailure(code: "invalid_input", message: "The Qwen2 checkpoint is missing required tensors.")
      }
    }

    /// Shape validation for the standard dense, Gemma, Phi, GLM and routed-expert layouts.
    /// Required tensors must appear exactly once with the config-implied shape; optional
    /// norms, biases and shared-expert gates are shape-checked when present.
    private func validateStandardPublication(_ tensors: [(Tensor, String)], configuration: [String: Any]) throws {
      let canonical = NativeModelTypeAliases.canonical(modelType)
      let text = (configuration["text_config"] as? [String: Any]) ?? configuration
      func configInt(_ key: String) -> Int? {
        if let value = text[key] as? Int { return value }
        if let value = text[key] as? NSNumber { return value.intValue }
        return nil
      }
      guard let hidden = configInt("hidden_size"), let layers = configInt("num_hidden_layers"),
        let heads = configInt("num_attention_heads"), let kvHeads = configInt("num_key_value_heads"),
        let width = configInt("head_dim"), let vocab = configInt("vocab_size"),
        let intermediate = configInt("intermediate_size"), let tied = text["tie_word_embeddings"] as? Bool,
        (1...4096).contains(layers), hidden > 0, heads > 0, kvHeads > 0, width > 0, vocab > 0,
        intermediate > 0, heads.isMultiple(of: kvHeads) else {
        throw CoreFailure(code: "invalid_input", message: "The \(canonical) config cannot validate tensor geometry.")
      }
      let q = heads * width
      let kv = kvHeads * width
      var required: [String: [Int]] = [
        "model.embed_tokens.weight": [vocab, hidden], "model.norm.weight": [hidden],
      ]
      if !tied { required["lm_head.weight"] = [vocab, hidden] }
      var optional: [String: [Int]] = [:]
      func attention(_ prefix: String) {
        required[prefix + "self_attn.q_proj.weight"] = [q, hidden]
        required[prefix + "self_attn.k_proj.weight"] = [kv, hidden]
        required[prefix + "self_attn.v_proj.weight"] = [kv, hidden]
        required[prefix + "self_attn.o_proj.weight"] = [hidden, q]
      }
      func denseMLP(_ prefix: String) {
        required[prefix + "mlp.gate_proj.weight"] = [intermediate, hidden]
        required[prefix + "mlp.up_proj.weight"] = [intermediate, hidden]
        required[prefix + "mlp.down_proj.weight"] = [hidden, intermediate]
      }
      for layer in 0..<layers {
        let prefix = "model.layers.\(layer)."
        switch layout {
        case .dense:
          required[prefix + "input_layernorm.weight"] = [hidden]
          required[prefix + "post_attention_layernorm.weight"] = [hidden]
          attention(prefix)
          denseMLP(prefix)
          optional[prefix + "self_attn.q_norm.weight"] = [width]
          optional[prefix + "self_attn.k_norm.weight"] = [width]
        case .gemma:
          required[prefix + "input_layernorm.weight"] = [hidden]
          required[prefix + "pre_feedforward_layernorm.weight"] = [hidden]
          required[prefix + "post_attention_layernorm.weight"] = [hidden]
          required[prefix + "post_feedforward_layernorm.weight"] = [hidden]
          attention(prefix)
          denseMLP(prefix)
          optional[prefix + "self_attn.q_norm.weight"] = [width]
          optional[prefix + "self_attn.k_norm.weight"] = [width]
        case .phi:
          required[prefix + "input_layernorm.weight"] = [hidden]
          required[prefix + "post_attention_layernorm.weight"] = [hidden]
          required[prefix + "self_attn.qkv_proj.weight"] = [(heads + 2 * kvHeads) * width, hidden]
          required[prefix + "self_attn.o_proj.weight"] = [hidden, q]
          required[prefix + "mlp.gate_up_proj.weight"] = [2 * intermediate, hidden]
          required[prefix + "mlp.down_proj.weight"] = [hidden, intermediate]
        case .glm:
          required[prefix + "input_layernorm.weight"] = [hidden]
          required[prefix + "post_attention_layernorm.weight"] = [hidden]
          required[prefix + "post_self_attn_layernorm.weight"] = [hidden]
          required[prefix + "post_mlp_layernorm.weight"] = [hidden]
          attention(prefix)
          required[prefix + "mlp.gate_up_proj.weight"] = [2 * intermediate, hidden]
          required[prefix + "mlp.down_proj.weight"] = [hidden, intermediate]
          optional[prefix + "self_attn.q_proj.bias"] = [q]
          optional[prefix + "self_attn.k_proj.bias"] = [kv]
          optional[prefix + "self_attn.v_proj.bias"] = [kv]
        case .experts:
          guard let expertCount = configInt("num_experts") ?? configInt("n_routed_experts") ?? configInt("num_local_experts"),
            let moeIntermediate = configInt("moe_intermediate_size"), expertCount > 0, moeIntermediate > 0 else {
            throw CoreFailure(code: "invalid_input", message: "The \(canonical) config cannot validate expert geometry.")
          }
          required[prefix + "input_layernorm.weight"] = [hidden]
          required[prefix + "post_attention_layernorm.weight"] = [hidden]
          attention(prefix)
          required[prefix + "mlp.gate.weight"] = [expertCount, hidden]
          required[prefix + "mlp.switch_mlp.gate_proj.weight"] = [expertCount, moeIntermediate, hidden]
          required[prefix + "mlp.switch_mlp.up_proj.weight"] = [expertCount, moeIntermediate, hidden]
          required[prefix + "mlp.switch_mlp.down_proj.weight"] = [expertCount, hidden, moeIntermediate]
          let shared = hybridQwen || modelType == "qwen2_moe" ? "mlp.shared_expert." : "mlp.shared_experts."
          required[prefix + shared + "gate_proj.weight"] = [moeIntermediate, hidden]
          required[prefix + shared + "up_proj.weight"] = [moeIntermediate, hidden]
          required[prefix + shared + "down_proj.weight"] = [hidden, moeIntermediate]
          optional[prefix + "self_attn.q_norm.weight"] = [width]
          optional[prefix + "self_attn.k_norm.weight"] = [width]
          if modelType == "qwen2_moe" {
            optional[prefix + "self_attn.q_proj.bias"] = [q]
            optional[prefix + "self_attn.k_proj.bias"] = [kv]
            optional[prefix + "self_attn.v_proj.bias"] = [kv]
            optional[prefix + "mlp.shared_expert_gate.weight"] = [expertCount]
          } else if modelType == "glm4_moe" {
            optional[prefix + "self_attn.q_proj.bias"] = [q]
            optional[prefix + "self_attn.k_proj.bias"] = [kv]
            optional[prefix + "self_attn.v_proj.bias"] = [kv]
          }
        default:
          break
        }
      }
      for (tensor, name) in tensors {
        guard let shape = required.removeValue(forKey: name) ?? optional.removeValue(forKey: name),
          shape == Array(tensor.dimensions.reversed()),
          try LocalMLXModel.checkedProduct(shape.map(UInt64.init)) == UInt64(exactly: tensor.elements) else {
          throw CoreFailure(code: "invalid_input", message: "\(canonical) tensor \(tensor.name) has an unexpected or duplicate layout.")
        }
      }
      guard required.isEmpty else {
        throw CoreFailure(code: "invalid_input", message: "The \(canonical) checkpoint is missing required tensors.")
      }
    }
  }
}
