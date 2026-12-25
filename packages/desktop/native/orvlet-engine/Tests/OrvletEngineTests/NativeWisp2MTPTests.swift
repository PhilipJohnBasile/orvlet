// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Miniature synthetic Wisp-2 checkpoint builder (`specs/orvlet-engine-wisp2-mtp.md`).
/// Creates a tiny text-only hybrid `qwen3_5` checkpoint (3 GDN + 1 full-attention layer,
/// `hidden_size = 64`, `vocab_size = 128`) with a genuine `mtp.safetensors`, `d2t.npy`,
/// `mtp_config.json`, `meta.json`, and minimal tokenizer so every test runs locally in milliseconds.
private enum Wisp2SyntheticFixture {
  static let hiddenSize = 64
  static let intermediateSize = 128
  static let vocabSize = 128
  static let draftVocabSize = 64
  static let attentionHeads = 2
  static let kvHeads = 1
  static let headDim = 32

  /// 64 unique target vocab IDs spanning `0..<128`, intentionally including IDs `>= 64`
  /// (and FIM special tokens) so tests prove `d2t` mapping is non-identity.
  static let d2tTokens: [Int32] = {
    var ids: [Int32] = []
    for i in 0 ..< 32 { ids.append(Int32(i * 2)) }       // even IDs 0, 2, ..., 62
    for i in 0 ..< 32 { ids.append(Int32(65 + i * 2)) }  // odd IDs 65, 67, ..., 127
    return ids
  }()

  static func encodeNPY(
    values: [Int32],
    descr: String = "<i4",
    fortranOrder: Bool = false,
    shapeTuple: String? = nil,
    version: (UInt8, UInt8) = (1, 0)
  ) -> Data {
    let shape = shapeTuple ?? "(\(values.count),)"
    let headerDict = "{'descr': '\(descr)', 'fortran_order': \(fortranOrder ? "True" : "False"), 'shape': \(shape), }"
    let prefixLen = version.0 == 1 ? 10 : 12
    var headerBytes = Data(headerDict.utf8)
    // Pad with spaces and trailing newline so (prefixLen + headerLen) is 64-byte aligned.
    let remainder = (prefixLen + headerBytes.count + 1) % 64
    let pad = remainder == 0 ? 0 : (64 - remainder)
    if pad > 0 { headerBytes.append(contentsOf: repeatElement(UInt8(0x20), count: pad)) }
    headerBytes.append(UInt8(0x0A))

    var out = Data([0x93, 0x4E, 0x55, 0x4D, 0x50, 0x59, version.0, version.1])
    if version.0 == 1 {
      var len = UInt16(headerBytes.count).littleEndian
      out.append(Data(bytes: &len, count: 2))
    } else {
      var len = UInt32(headerBytes.count).littleEndian
      out.append(Data(bytes: &len, count: 4))
    }
    out.append(headerBytes)
    for value in values {
      var le = UInt32(bitPattern: value).littleEndian
      out.append(Data(bytes: &le, count: 4))
    }
    return out
  }

  static func sha256Hex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  static func configDictionary(quantized: Bool, enableD15Fusion: Bool = false) -> [String: Any] {
    var textConfig: [String: Any] = [
      "model_type": "qwen3_5_text",
      "attention_bias": false,
      "attention_dropout": 0.0,
      "attn_output_gate": true,
      "dtype": "bfloat16",
      "eos_token_id": 122,
      "full_attention_interval": 4,
      "head_dim": headDim,
      "hidden_act": "silu",
      "hidden_size": hiddenSize,
      "intermediate_size": intermediateSize,
      "layer_types": ["linear_attention", "linear_attention", "linear_attention", "full_attention"],
      "linear_conv_kernel_dim": 4,
      "linear_key_head_dim": 32,
      "linear_num_key_heads": 2,
      "linear_num_value_heads": 2,
      "linear_value_head_dim": 32,
      "max_position_embeddings": 4096,
      "mlp_only_layers": [] as [Int],
      "mtp_num_hidden_layers": 1,
      "mtp_use_dedicated_embeddings": false,
      "num_attention_heads": attentionHeads,
      "num_hidden_layers": 4,
      "num_key_value_heads": kvHeads,
      "rms_norm_eps": 1e-6,
      "tie_word_embeddings": true,
      "use_cache": true,
      "vocab_size": vocabSize,
      "mamba_ssm_dtype": "float32",
      "rope_parameters": [
        "rope_type": "default",
        "rope_theta": 10_000_000,
        "partial_rotary_factor": 0.25,
      ] as [String: Any],
      "enable_d15_fusion": enableD15Fusion,
    ]
    if quantized {
      textConfig["dtype"] = "float32"
    }
    var root: [String: Any] = [
      "model_type": "qwen3_5",
      "architectures": ["Qwen3_5ForCausalLM"],
      "tie_word_embeddings": true,
      "text_config": textConfig,
    ]
    if quantized {
      root["quantization"] = [
        "group_size": 64,
        "bits": 8,
        "wisp_quant_policy": "all8",
      ] as [String: Any]
    }
    return root
  }

  static func makeTextConfiguration(quantized: Bool = false) throws -> Qwen35TextConfiguration {
    let root = configDictionary(quantized: quantized)
    let textData = try JSONSerialization.data(withJSONObject: root["text_config"]!)
    return try JSONDecoder().decode(Qwen35TextConfiguration.self, from: textData)
  }

  static func makeWisp2TextConfiguration(quantized: Bool = false) throws -> NativeWisp2MTPTextConfiguration {
    let data = try JSONSerialization.data(withJSONObject: configDictionary(quantized: quantized))
    return try JSONDecoder().decode(NativeWisp2MTPTextConfiguration.self, from: data)
  }

  static func makeContract(
    d2t: [Int32] = d2tTokens,
    recommendedDepth: Int = 3,
    normsShifted: Bool? = true
  ) -> NativeWisp2MTPContract {
    NativeWisp2MTPContract(
      schemaVersion: NativeWisp2MTPContract.supportedSchemaVersion,
      modelName: "Wisp-2-Mini-Synthetic",
      variant: "mlx-8bit",
      sidecarFile: "mtp.safetensors",
      d2tFile: "d2t.npy",
      draftVocabSize: d2t.count,
      fullVocabSize: vocabSize,
      recommendedDraftDepth: recommendedDepth,
      numMTPLayers: 1,
      enableD15Fusion: false,
      normsShifted: normsShifted,
      d2tSHA256: nil,
      d2tTokens: d2t
    )
  }

  /// Writes a complete synthetic Wisp-2 bundle to a fresh temporary directory.
  static func createCheckpointDirectory(
    quantized: Bool = false,
    seed: UInt64 = 2026,
    d2t: [Int32] = d2tTokens,
    recommendedDepth: Int = 3
  ) throws -> URL {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-wisp2-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)

    // 1. config.json
    let configDict = configDictionary(quantized: quantized)
    let configData = try JSONSerialization.data(withJSONObject: configDict, options: [.sortedKeys])
    try configData.write(to: directory.appendingPathComponent("config.json"))

    // 2. model.safetensors (genuine Qwen35TextModel weights with `model.*` keys)
    MLXRandom.seed(seed)
    let textConfig = try makeTextConfiguration(quantized: quantized)
    let trunk = Qwen35TextModel(textConfig)
    // Use bfloat16 on unquantized fixtures for exact M=1..4 row parity (row 504), or 8-bit group 64
    // quantized weights matching Wisp-2's D-14 policy.
    if quantized {
      trunk.update(parameters: trunk.parameters().mapValues { $0.asType(.bfloat16) })
      let neverQuant = ["conv1d", "in_proj_a", "in_proj_b", "norm", "layernorm", "A_log", "dt_bias"]
      MLXNN.quantize(model: trunk, groupSize: 64, bits: 8, mode: .affine) { path, module in
        guard (module is Linear || module is Embedding),
          !neverQuant.contains(where: { path.contains($0) })
        else { return false }
        if let linear = module as? Linear {
          return linear.weight.dim(-1) % 64 == 0
        }
        if let embedding = module as? Embedding {
          return embedding.weight.dim(-1) % 64 == 0
        }
        return false
      }
    } else {
      trunk.update(parameters: trunk.parameters().mapValues { $0.asType(.bfloat16) })
    }
    eval(trunk.parameters())
    let trunkArrays = Dictionary(uniqueKeysWithValues: trunk.parameters().flattened())
    try MLX.save(arrays: trunkArrays, metadata: ["format": "mlx"], url: directory.appendingPathComponent("model.safetensors"))

    // 3. mtp.safetensors (genuine NativeWisp2MTPDraftModel weights with final shifted +1 norms)
    MLXRandom.seed(seed + 17)
    let mtpConfig = try makeWisp2TextConfiguration(quantized: quantized)
    let contract = makeContract(d2t: d2t, recommendedDepth: recommendedDepth)
    let drafter = NativeWisp2MTPDraftModel(mtpConfig, contract: contract, preconvertedNorms: true)
    // Populate realistic shifted (+1) norm means so `sidecarNormConvention` classifies `.final`.
    let normParams: [(String, MLXArray)] = drafter.parameters().flattened().map { key, value in
      if key.hasSuffix("q_norm.weight") || key.hasSuffix("k_norm.weight") {
        return (key, MLXArray.full(value.shape, values: MLXArray(Float(1.8)), dtype: .float32))
      }
      if key.hasSuffix("layernorm.weight") || key.hasSuffix("pre_fc_norm_embedding.weight")
        || key.hasSuffix("pre_fc_norm_hidden.weight") || key == "mtp.norm.weight"
      {
        return (key, MLXArray.full(value.shape, values: MLXArray(Float(1.25)), dtype: .float32))
      }
      return (key, value.asType(.bfloat16))
    }
    drafter.update(parameters: ModuleParameters.unflattened(normParams))
    if quantized {
      MLXNN.quantize(model: drafter, groupSize: 64, bits: 8, mode: .affine) { _, module in
        if let linear = module as? Linear { return linear.weight.dim(-1) % 64 == 0 }
        return false
      }
    }
    eval(drafter.parameters())
    let mtpArrays = Dictionary(uniqueKeysWithValues: drafter.parameters().flattened())
    try MLX.save(arrays: mtpArrays, metadata: ["format": "mlx"], url: directory.appendingPathComponent("mtp.safetensors"))

    // 4. d2t.npy
    let d2tData = encodeNPY(values: d2t)
    try d2tData.write(to: directory.appendingPathComponent("d2t.npy"))

    // 5. mtp_config.json
    let mtpConfigJSON: [String: Any] = [
      "schema_version": NativeWisp2MTPContract.supportedSchemaVersion,
      "model_name": "Wisp-2-Mini-Synthetic",
      "variant": quantized ? "mlx-8bit" : "mlx-bf16",
      "sidecar_file": "mtp.safetensors",
      "d2t_file": "d2t.npy",
      "draft_vocab_size": d2t.count,
      "full_vocab_size": vocabSize,
      "recommended_draft_depth": recommendedDepth,
      "num_mtp_layers": 1,
      "enable_d15_fusion": false,
    ]
    try JSONSerialization.data(withJSONObject: mtpConfigJSON, options: [.sortedKeys])
      .write(to: directory.appendingPathComponent("mtp_config.json"))

    // 6. meta.json with exact d2t SHA-256
    let metaJSON: [String: Any] = [
      "schema_version": "wisp_v2_release_v2",
      "quant_mode": quantized ? "all8" : "bf16",
      "norms_shifted": true,
      "enable_d15_fusion": false,
      "d2t_dtype": "int32",
      "d2t_sha256": sha256Hex(d2tData),
      "draft_vocab_size": d2t.count,
      "draft_head_kind": quantized ? "d2t_8bit" : "d2t_bf16",
    ]
    try JSONSerialization.data(withJSONObject: metaJSON, options: [.sortedKeys])
      .write(to: directory.appendingPathComponent("meta.json"))

    // 7. Minimal 128-token BPE tokenizer with FIM special tokens
    try writeMinimalTokenizer(to: directory)
    return directory
  }

  private static func writeMinimalTokenizer(to directory: URL) throws {
    // All 95 printable ASCII characters (32...126) + whitespace controls + filler tokens (0..<122)
    // + 6 dedicated FIM/EOS special tokens (122..<128) = 128 tokens total.
    var vocab: [String: Int] = [:]
    var nextID = 0
    for code in 32 ... 126 {
      vocab[String(UnicodeScalar(code)!)] = nextID
      nextID += 1
    }
    for extra in ["\n", "\t", "\r"] {
      vocab[extra] = nextID
      nextID += 1
    }
    while nextID < 122 {
      vocab["tok\(nextID)"] = nextID
      nextID += 1
    }
    let specials: [(Int, String)] = [
      (122, "<|endoftext|>"),
      (123, "<|repo_name|>"),
      (124, "<|file_sep|>"),
      (125, "<|fim_prefix|>"),
      (126, "<|fim_suffix|>"),
      (127, "<|fim_middle|>"),
    ]
    var addedTokens: [[String: Any]] = []
    var addedDecoder: [String: Any] = [:]
    for (id, content) in specials {
      vocab[content] = id
      addedTokens.append([
        "id": id,
        "content": content,
        "single_word": false,
        "lstrip": false,
        "rstrip": false,
        "normalized": false,
        "special": true,
      ])
      addedDecoder[String(id)] = [
        "content": content,
        "lstrip": false,
        "normalized": false,
        "rstrip": false,
        "single_word": false,
        "special": true,
      ]
    }
    let tokenizerJSON: [String: Any] = [
      "version": "1.0",
      "truncation": NSNull(),
      "padding": NSNull(),
      "added_tokens": addedTokens,
      "normalizer": NSNull(),
      "pre_tokenizer": ["type": "WhitespaceSplit"],
      "post_processor": NSNull(),
      "decoder": NSNull(),
      "model": [
        "type": "BPE",
        "unk_token": "<|endoftext|>",
        "vocab": vocab,
        "merges": [] as [String],
      ] as [String: Any],
    ]
    try JSONSerialization.data(withJSONObject: tokenizerJSON, options: [.sortedKeys])
      .write(to: directory.appendingPathComponent("tokenizer.json"))

    let tokenizerConfig: [String: Any] = [
      "tokenizer_class": "Qwen2Tokenizer",
      "eos_token": "<|endoftext|>",
      "pad_token": "<|endoftext|>",
      "add_bos_token": false,
      "added_tokens_decoder": addedDecoder,
    ]
    try JSONSerialization.data(withJSONObject: tokenizerConfig, options: [.sortedKeys])
      .write(to: directory.appendingPathComponent("tokenizer_config.json"))
  }

  /// Minimal `Tokenizer` double for unit-testing `NativeHybridFIMPrefixCache` pin detection directly.
  struct StubTokenizer: Tokenizer {
    let mapping: [String: Int]
    func tokenize(text: String) -> [String] { text.split(separator: " ").map(String.init) }
    func encode(text: String) -> [Int] { tokenize(text: text).compactMap { mapping[$0] } }
    func encode(text: String, addSpecialTokens: Bool) -> [Int] { encode(text: text) }
    func callAsFunction(_ text: String, addSpecialTokens: Bool) -> [Int] { encode(text: text) }
    func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String { tokenIds.map(String.init).joined(separator: " ") }
    func convertTokenToId(_ token: String) -> Int? { mapping[token] }
    func convertIdToToken(_ id: Int) -> String? { mapping.first(where: { $0.value == id })?.key }
    var bosToken: String? { nil }
    var bosTokenId: Int? { nil }
    var eosToken: String? { "<|endoftext|>" }
    var eosTokenId: Int? { 122 }
    var unknownToken: String? { "<|endoftext|>" }
    var unknownTokenId: Int? { 122 }
    var hasChatTemplate: Bool { false }
    func applyChatTemplate(messages: [[String: any Sendable]]) throws -> [Int] { [] }
    func applyChatTemplate(messages: [[String: any Sendable]], tools: [[String: any Sendable]]?) throws -> [Int] { [] }
    func applyChatTemplate(messages: [[String: any Sendable]], tools: [[String: any Sendable]]?, additionalContext: [String: any Sendable]?) throws -> [Int] { [] }
    func applyChatTemplate(messages: [[String: any Sendable]], chatTemplate: String) throws -> [Int] { [] }
    func applyChatTemplate(messages: [[String: any Sendable]], chatTemplate: String, addGenerationPrompt: Bool, truncation: Bool, maxLength: Int?, tools: [[String: any Sendable]]?) throws -> [Int] { [] }
    func applyChatTemplate(messages: [[String: any Sendable]], chatTemplate: String?, addGenerationPrompt: Bool, truncation: Bool, maxLength: Int?, tools: [[String: any Sendable]]?, additionalContext: [String: any Sendable]?) throws -> [Int] { [] }
  }
}

@Suite(.serialized)
struct NativeWisp2MTPTests {
  init() { MetalLibraryAnchor.register }

  // MARK: 1. Admission & NPY Parsing

  @Test func validWisp2BundleAdmitsContractD2TAndRecommendedDepth() throws {
    let dir = try Wisp2SyntheticFixture.createCheckpointDirectory(quantized: true, recommendedDepth: 3)
    defer { try? FileManager.default.removeItem(at: dir) }

    let contract = try #require(try NativeWisp2MTPContract.inspect(directory: dir))
    #expect(contract.schemaVersion == "wisp_mtp_config_v2")
    #expect(contract.draftVocabSize == Wisp2SyntheticFixture.draftVocabSize)
    #expect(contract.fullVocabSize == Wisp2SyntheticFixture.vocabSize)
    #expect(contract.recommendedDraftDepth == 3)
    #expect(contract.numMTPLayers == 1)
    #expect(contract.enableD15Fusion == false)
    #expect(contract.normsShifted == true)
    #expect(contract.d2tTokens == Wisp2SyntheticFixture.d2tTokens)

    // Auto-depth enabled by default, disabled cleanly by ORVLET_WISP2_MTP=0.
    #expect(try NativeWisp2MTPContract.recommendedAutoDepth(directory: dir, environment: [:]) == 3)
    #expect(try NativeWisp2MTPContract.recommendedAutoDepth(
      directory: dir, environment: ["ORVLET_WISP2_MTP": "0"]) == nil)

    // NumPy v2.0 header format also parses identically.
    let v2 = Wisp2SyntheticFixture.encodeNPY(values: Wisp2SyntheticFixture.d2tTokens, version: (2, 0))
    let parsedV2 = try NativeWisp2NPYReader.parseInt32Vector(
      data: v2, expectedCount: Wisp2SyntheticFixture.draftVocabSize, fullVocabSize: Wisp2SyntheticFixture.vocabSize)
    #expect(parsedV2 == Wisp2SyntheticFixture.d2tTokens)
  }

  // MARK: 2. Fail-Closed Rejection on Corrupt d2t.npy / mtp_config.json / meta.json

  @Test func corruptD2TAndContractPayloadsFailClosed() throws {
    let validTokens = Wisp2SyntheticFixture.d2tTokens
    let count = Wisp2SyntheticFixture.draftVocabSize
    let vocab = Wisp2SyntheticFixture.vocabSize

    // Bad magic bytes
    var badMagic = Wisp2SyntheticFixture.encodeNPY(values: validTokens)
    badMagic[0] = 0x00
    #expect(throws: CoreFailure.self) {
      _ = try NativeWisp2NPYReader.parseInt32Vector(data: badMagic, expectedCount: count, fullVocabSize: vocab)
    }

    // Truncated header & truncated payload
    let validBytes = Wisp2SyntheticFixture.encodeNPY(values: validTokens)
    #expect(throws: CoreFailure.self) {
      _ = try NativeWisp2NPYReader.parseInt32Vector(data: validBytes.prefix(16), expectedCount: count, fullVocabSize: vocab)
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeWisp2NPYReader.parseInt32Vector(data: validBytes.dropLast(4), expectedCount: count, fullVocabSize: vocab)
    }
    // Trailing garbage bytes
    var trailing = validBytes
    trailing.append(contentsOf: [0xDE, 0xAD, 0xBE, 0xEF])
    #expect(throws: CoreFailure.self) {
      _ = try NativeWisp2NPYReader.parseInt32Vector(data: trailing, expectedCount: count, fullVocabSize: vocab)
    }

    // Wrong dtype (<i8, <f4, >i4) & Fortran order
    for badDescr in ["<i8", "<f4", ">i4", "|u1"] {
      let data = Wisp2SyntheticFixture.encodeNPY(values: validTokens, descr: badDescr)
      #expect(throws: CoreFailure.self, "dtype \(badDescr) must fail closed") {
        _ = try NativeWisp2NPYReader.parseInt32Vector(data: data, expectedCount: count, fullVocabSize: vocab)
      }
    }
    let fortran = Wisp2SyntheticFixture.encodeNPY(values: validTokens, fortranOrder: true)
    #expect(throws: CoreFailure.self) {
      _ = try NativeWisp2NPYReader.parseInt32Vector(data: fortran, expectedCount: count, fullVocabSize: vocab)
    }

    // Wrong shapes: 2-D, wrong length, scalar
    for badShape in ["(\(count), 1)", "(\(count / 2),)", "()"] {
      let data = Wisp2SyntheticFixture.encodeNPY(values: validTokens, shapeTuple: badShape)
      #expect(throws: CoreFailure.self, "shape \(badShape) must fail closed") {
        _ = try NativeWisp2NPYReader.parseInt32Vector(data: data, expectedCount: count, fullVocabSize: vocab)
      }
    }

    // Out-of-bounds token IDs (-1 and vocabSize)
    var negative = validTokens
    negative[0] = -1
    #expect(throws: CoreFailure.self) {
      _ = try NativeWisp2NPYReader.parseInt32Vector(
        data: Wisp2SyntheticFixture.encodeNPY(values: negative), expectedCount: count, fullVocabSize: vocab)
    }
    var tooLarge = validTokens
    tooLarge[count - 1] = Int32(vocab)
    #expect(throws: CoreFailure.self) {
      _ = try NativeWisp2NPYReader.parseInt32Vector(
        data: Wisp2SyntheticFixture.encodeNPY(values: tooLarge), expectedCount: count, fullVocabSize: vocab)
    }

    // Duplicate target token ID
    var duplicate = validTokens
    duplicate[1] = duplicate[0]
    #expect(throws: CoreFailure.self) {
      _ = try NativeWisp2NPYReader.parseInt32Vector(
        data: Wisp2SyntheticFixture.encodeNPY(values: duplicate), expectedCount: count, fullVocabSize: vocab)
    }

    // Bundle-level fail-closed checks: SHA-256 mismatch, path traversal, bad schema, D-15 fusion
    let dir = try Wisp2SyntheticFixture.createCheckpointDirectory(quantized: false)
    defer { try? FileManager.default.removeItem(at: dir) }

    // Mutate d2t.npy with valid shape/bounds but wrong SHA-256 vs meta.json
    var reordered = validTokens
    reordered.swapAt(0, 1)
    try Wisp2SyntheticFixture.encodeNPY(values: reordered)
      .write(to: dir.appendingPathComponent("d2t.npy"))
    #expect(throws: CoreFailure.self, "SHA-256 mismatch against meta.json must fail closed") {
      _ = try NativeWisp2MTPContract.inspect(directory: dir)
    }

    // Restore valid d2t, then test bad schema_version, path traversal, enable_d15_fusion
    try Wisp2SyntheticFixture.encodeNPY(values: validTokens)
      .write(to: dir.appendingPathComponent("d2t.npy"))
    let mtpConfigURL = dir.appendingPathComponent("mtp_config.json")
    let originalConfig = try Data(contentsOf: mtpConfigURL)

    let badConfigs: [[String: Any]] = [
      [
        "schema_version": "wisp_mtp_config_v99",
        "sidecar_file": "mtp.safetensors", "d2t_file": "d2t.npy",
        "draft_vocab_size": count, "full_vocab_size": vocab, "recommended_draft_depth": 3, "num_mtp_layers": 1,
      ],
      [
        "schema_version": "wisp_mtp_config_v2",
        "sidecar_file": "../mtp.safetensors", "d2t_file": "d2t.npy",
        "draft_vocab_size": count, "full_vocab_size": vocab, "recommended_draft_depth": 3, "num_mtp_layers": 1,
      ],
      [
        "schema_version": "wisp_mtp_config_v2",
        "sidecar_file": "mtp.safetensors", "d2t_file": "../d2t.npy",
        "draft_vocab_size": count, "full_vocab_size": vocab, "recommended_draft_depth": 3, "num_mtp_layers": 1,
      ],
      [
        "schema_version": "wisp_mtp_config_v2",
        "sidecar_file": "mtp.safetensors", "d2t_file": "d2t.npy",
        "draft_vocab_size": count, "full_vocab_size": vocab, "recommended_draft_depth": 3, "num_mtp_layers": 1,
        "enable_d15_fusion": true,
      ],
      [
        "schema_version": "wisp_mtp_config_v2",
        "sidecar_file": "mtp.safetensors", "d2t_file": "d2t.npy",
        "draft_vocab_size": count, "full_vocab_size": vocab, "recommended_draft_depth": 4, "num_mtp_layers": 1,
      ],
      [
        "schema_version": "wisp_mtp_config_v2",
        "sidecar_file": "mtp.safetensors", "d2t_file": "d2t.npy",
        "draft_vocab_size": count, "full_vocab_size": vocab + 1, "recommended_draft_depth": 3, "num_mtp_layers": 1,
      ],
    ]
    for bad in badConfigs {
      try JSONSerialization.data(withJSONObject: bad).write(to: mtpConfigURL)
      #expect(throws: CoreFailure.self) {
        _ = try NativeWisp2MTPContract.inspect(directory: dir)
      }
    }
    try originalConfig.write(to: mtpConfigURL)
    #expect(try NativeWisp2MTPContract.inspect(directory: dir) != nil)
  }

  // MARK: 3. Quantize-Then-Slice d2t Head Exactness & Target ID Mapping

  @Test func quantizeThenSliceD2THeadMatchesFullQuantizedHeadAndMapsTargetIDs() throws {
    MLXRandom.seed(7001)
    let textConfig = try Wisp2SyntheticFixture.makeTextConfiguration(quantized: true)
    let model = Qwen35TextModel(textConfig)
    model.update(parameters: model.parameters().mapValues { $0.asType(.bfloat16) })
    MLXNN.quantize(model: model, groupSize: 64, bits: 8, mode: .affine) { path, module in
      (module is Embedding || module is Linear) && !path.contains("conv1d") && !path.contains("in_proj_a")
        && !path.contains("in_proj_b")
    }
    eval(model.parameters())
    let (embedTokens, _) = try #require(model.orvletMTPEmbeddingAndHead())
    #expect(embedTokens is QuantizedEmbedding)

    let contract = Wisp2SyntheticFixture.makeContract()
    let drafter = NativeWisp2MTPDraftModel(try Wisp2SyntheticFixture.makeWisp2TextConfiguration(quantized: true),
      contract: contract, preconvertedNorms: true)
    eval(drafter.parameters())

    let hidden = MLXRandom.normal([1, 3, Wisp2SyntheticFixture.hiddenSize]).asType(.bfloat16)
    let slicedLogits = drafter.draftLogits(hidden: hidden, target: model)
    let fullLogits = embedTokens.asLinear(hidden)
    let gatheredFull = fullLogits[0..., 0..., drafter.d2tArray]
    eval(slicedLogits, gatheredFull)

    #expect(slicedLogits.shape == [1, 3, Wisp2SyntheticFixture.draftVocabSize])
    let maxDiff = abs(slicedLogits.asType(.float32) - gatheredFull.asType(.float32)).max().item(Float.self)
    #expect(maxDiff <= 1e-5, "quantize-then-slice d2t logits must match full quantized head gathered by d2t (diff=\(maxDiff))")

    // Verify drafted token IDs come from the real target vocabulary map `d2tTokens`, not raw 0..<64 indices.
    let allowedSet = Set(Wisp2SyntheticFixture.d2tTokens.map(Int.init))
    let prompt = MLXArray([Int32(125), 0, 2, 4, 6, 127])
    let out = model(LMInput.Text(tokens: prompt[.newAxis, 0...]), cache: try model.newCache(parameters: nil),
      state: { var s = LMOutput.State(); s[mtpEmitFlagKey] = true; return s }())
    let targetHidden = try #require(out.state?[mtpLastHiddenStatesKey])
    let bonus = argMax(out.logits[0..., -1, 0...], axis: -1).asType(.int32)
    var state = drafter.makeState(parameters: nil)
    drafter.prepareDrafterState(
      target: model, promptTokens: prompt, targetHidden: targetHidden, firstBonus: bonus,
      positionDeltas: nil, state: &state, sampler: ArgMaxSampler())
    let drafted = drafter.draftBlock(
      target: model, lastToken: bonus, lastHidden: targetHidden[0..., (-1)..., 0...],
      sharedKV: [:], positionDeltas: nil, queryOffset: prompt.dim(0), blockSize: 4,
      state: &state, sampler: ArgMaxSampler())
    eval(drafted)
    #expect(drafted.shape == [1, 3])
    let draftedIDs = drafted.flattened().asArray(Int32.self).map(Int.init)
    #expect(draftedIDs.allSatisfy { allowedSet.contains($0) }, "every drafted token ID must belong to d2t target vocab")
  }

  // MARK: 4. 100% Greedy Token Identity: Wisp-2 MTP (Depths 1–3) vs Plain AR

  @Test func loadedWisp2MTPMatchesPlainGreedyDecodeAtDepthsOneToThree() async throws {
    let dir = try Wisp2SyntheticFixture.createCheckpointDirectory(quantized: false, seed: 3001)
    defer { try? FileManager.default.removeItem(at: dir) }

    let selection = try await LocalMLXModel.inspect(dir)
    let governor = EngineGovernor(observeSystem: false)
    let targetContainer = try await EngineVisionLoader.load(selection, loader: .language)
    let mtpModel = try await NativeMTPModel.load(selection, depth: 3, core: governor)
    #expect(mtpModel.isWisp2)
    #expect(mtpModel.wisp2Contract?.recommendedDraftDepth == 3)
    #expect(mtpModel.supportedDepths == [1, 2, 3])

    let promptTokens: [Int32] = [123, 1, 2, 3, 124, 4, 5, 126, 6, 7, 125, 8, 9, 10, 127]
    let parameters = GenerateParameters(maxTokens: 28, temperature: 0)

    let plainTokens: [Int] = try await targetContainer.perform { context in
      var iterator = try TokenIterator(
        input: LMInput(tokens: MLXArray(promptTokens)), model: context.model,
        cache: try context.model.newCache(parameters: parameters), parameters: parameters)
      var tokens: [Int] = []
      while let token = iterator.next() { tokens.append(token) }
      return tokens
    }
    #expect(plainTokens.count == 28)

    let drafterBox = await mtpModel.container.perform { NativeUncheckedBox(value: $0.model) }
    #expect(drafterBox.value is NativeWisp2MTPDraftModel)

    for depth in 1 ... 3 {
      let run: (tokens: [Int], passthrough: String?, draftCount: Int, accepted: Int, rejected: Int) =
        try await targetContainer.perform { context in
          var iterator = try MTPSpeculativeTokenIterator(
            input: LMInput(tokens: MLXArray(promptTokens)),
            mainModel: context.model,
            drafter: drafterBox.value,
            mainCache: try context.model.newCache(parameters: parameters),
            parameters: parameters,
            blockSize: depth + 1)
          var tokens: [Int] = []
          while let token = iterator.next() { tokens.append(token) }
          let telemetry = try #require(iterator.speculativeDecodingTelemetry)
          return (
            tokens,
            iterator.passthroughReason,
            telemetry.draftTokenCount,
            telemetry.acceptedDraftTokenCount,
            telemetry.rejectedDraftTokenCount
          )
        }
      #expect(run.passthrough == nil, "depth \(depth) must stay speculative")
      #expect(run.draftCount > 0, "depth \(depth) must propose draft tokens")
      #expect(run.accepted + run.rejected == run.draftCount)
      #expect(run.tokens == plainTokens, "depth \(depth) greedy tokens must be 100% identical to plain AR")
    }
  }

  // MARK: 5. Auto-Depth Activation, Raw FIM Routing & Fail-Closed Engine Load

  @Test func engineAutoEnablesRecommendedDepth3ServesRawFIMAndFailsClosedOnCorruptD2T() async throws {
    for quantized in [false, true] {
      let dir = try Wisp2SyntheticFixture.createCheckpointDirectory(
        quantized: quantized, seed: quantized ? 4101 : 4001, recommendedDepth: 3)
      defer { try? FileManager.default.removeItem(at: dir) }

      let selection = try await LocalMLXModel.inspect(dir)
      let governor = EngineGovernor(observeSystem: false)
      let engine = NativeMLXEngine(core: governor)

      // Default load profile (`mtpDepth == nil`) must auto-enable Wisp-2's `recommended_draft_depth: 3`.
      try await engine.load(selection, profile: NativeLoadProfile())
      #expect(await engine.status().mtpDepth == 3, "quantized=\(quantized) must auto-enable depth 3")

      // Run raw FIM prompt with MTP enabled vs disabled (`speculationRequest: .off`): greedy output matches 100%!
      var rawFIM = LocalInferenceRequest(messages: [], tools: [], toolChoice: .none, parallelTools: false,
        maxTokens: 20, temperature: 0)
      rawFIM.rawPrompt = "<|repo_name|> a b c <|file_sep|> d e <|fim_suffix|> f g <|fim_prefix|> h i j <|fim_middle|>"
      rawFIM.oneShot = true

      var plainFIM = rawFIM
      plainFIM.speculationRequest = .off

      let mtpCompletion = try await engine.respondToAPI(rawFIM, expectedModelID: selection.identity, onSnapshot: { _ in })
      let plainCompletion = try await engine.respondToAPI(plainFIM, expectedModelID: selection.identity, onSnapshot: { _ in })
      #expect(mtpCompletion.draftUsage != nil, "quantized=\(quantized): raw FIM turn must execute through native Wisp-2 MTP")
      #expect(plainCompletion.draftUsage == nil, "quantized=\(quantized): speculationRequest=.off must run plain AR")
      #expect(mtpCompletion.text == plainCompletion.text, "quantized=\(quantized): raw FIM greedy text with MTP ON must equal MTP OFF")
      #expect(mtpCompletion.outputTokens == plainCompletion.outputTokens)

      // Explicit depth override is honored.
      try await engine.load(selection, profile: NativeLoadProfile(mtpDepth: 1))
      #expect(await engine.status().mtpDepth == 1)

      try await engine.unload()

      if !quantized {
        // Corrupt `d2t.npy` must fail closed on default load (never silently fall back).
        try Data("not-a-valid-npy".utf8).write(to: dir.appendingPathComponent("d2t.npy"))
        let corruptSelection = try await LocalMLXModel.inspect(dir)
        var failedClosed = false
        do {
          try await engine.load(corruptSelection, profile: NativeLoadProfile())
        } catch is CoreFailure {
          failedClosed = true
        }
        #expect(failedClosed, "corrupt d2t.npy must fail closed on engine load")
      }
    }
  }

  // MARK: 6. Multi-Anchor Hybrid GDN + FA FIM Prefix Cache Reuse & Chat Cache Isolation

  @Test func multiAnchorHybridFIMPrefixCacheReusesAppendAndEditKeystrokesBitIdenticallyWithoutEvictingChat() throws {
    let textConfig = try Wisp2SyntheticFixture.makeTextConfiguration(quantized: false)
    MLXRandom.seed(5001)
    let model = Qwen35TextModel(textConfig)
    model.update(parameters: model.parameters().mapValues { $0.asType(.bfloat16) })
    eval(model.parameters())

    let drafter = NativeWisp2MTPDraftModel(
      try Wisp2SyntheticFixture.makeWisp2TextConfiguration(quantized: false),
      contract: Wisp2SyntheticFixture.makeContract(),
      preconvertedNorms: true
    )
    drafter.update(parameters: drafter.parameters().mapValues { $0.asType(.bfloat16) })
    eval(drafter.parameters())

    let tokenizer = Wisp2SyntheticFixture.StubTokenizer(mapping: [
      "<|repo_name|>": 123, "<|file_sep|>": 124, "<|fim_prefix|>": 125,
      "<|fim_suffix|>": 126, "<|fim_middle|>": 127,
    ])
    let fimCache = NativeHybridFIMPrefixCache(maxAnchors: 4, anchorStride: 64)
    let chatReuse = NativePromptReuse()
    let governor = EngineGovernor(observeSystem: false)

    // Seed an unrelated chat partition entry in `NativePromptReuse` to prove FIM never evicts it.
    let chatKV = KVCacheSimple()
    _ = chatKV.update(
      keys: MLXArray.zeros([1, 1, 8, 32], type: Float16.self),
      values: MLXArray.zeros([1, 1, 8, 32], type: Float16.self))
    let chatAdmission = chatReuse.begin(partition: .default)
    let chatRow = try #require(NativePromptBoundaryRow(MLXArray.zeros([1, 1, 128], type: Float16.self)))
    #expect(chatReuse.stage(admission: chatAdmission, key: "chat-key", partition: .default,
      prompt: Array(1 ... 8), cache: [chatKV], boundary: chatRow))
    #expect(chatReuse.commit { _, _ in
      try governor.reserveModelMemory(NativeMemoryEstimate(cacheBytes: 4096), job: UUID().uuidString)
    })
    #expect(chatReuse.retained(.default) != nil)

    // Helper to execute one Wisp-2 MTP FIM turn through `NativeHybridFIMPrefixCache` + `NativeHybridFIMPrefillBoundary`.
    func runFIMTurn(
      prompt: [Int],
      useCache: Bool,
      maxTokens: Int = 18
    ) throws -> (tokens: [Int], reused: Int, forwarded: Int) {
      let parameters = GenerateParameters(maxTokens: maxTokens, temperature: 0)
      let key = "wisp2-fim-test"
      let admission = useCache ? fimCache.begin() : nil
      let taken = admission.flatMap {
        fimCache.take(admission: $0, key: key, promptTokens: prompt, requireHidden: true)
      }
      let cache = try taken?.cache ?? model.newCache(parameters: parameters)
      let layers = try #require(taken?.recurrentLayers ?? NativeRecurrentCheckpoints.recurrentLayers(cache))
      let reused = taken?.reusedTokens ?? 0
      let pinned = NativeHybridFIMPrefixCache.detectPinnedBoundary(promptTokens: prompt, tokenizer: tokenizer)
      let boundary = NativeHybridFIMPrefillBoundary(
        model,
        promptTokens: prompt,
        recurrentLayers: layers,
        reusedPositions: reused,
        anchorStride: fimCache.anchorStride,
        maxAnchors: fimCache.maxAnchors,
        pinnedPosition: pinned,
        inheritedAnchors: taken?.inheritedAnchors ?? [],
        emitHidden: true,
        keepEmitting: true,
        requiresSharedKV: false,
        retainedHidden: taken?.retainedHidden
      )
      let iteratorCache = NativeRowExactAttentionCache.wrapping(cache, active: false)
      let iteratorModel = NativeMTPGeneration.iteratorMainModel(
        boundary: boundary, fallback: model, cache: cache, reusedTokens: reused)
      var iterator = try MTPSpeculativeTokenIterator(
        input: LMInput(tokens: MLXArray(prompt.map(Int32.init))),
        mainModel: iteratorModel,
        drafter: drafter,
        mainCache: iteratorCache,
        parameters: parameters,
        blockSize: 4
      )
      for layer in iteratorCache { (layer as? NativeRowExactAttentionCache)?.active = true }
      var tokens: [Int] = []
      while let token = iterator.next() { tokens.append(token) }
      #expect(iterator.passthroughReason == nil)

      if let admission, let endAnchor = boundary.endAnchor {
        #expect(boundary.capturedAnchors.count <= fimCache.maxAnchors)
        for anchor in boundary.capturedAnchors {
          let sharesStorage = prompt.withUnsafeBufferPointer { promptBuffer in
            anchor.tokenIDs.withUnsafeBufferPointer { $0.baseAddress == promptBuffer.baseAddress }
          }
          #expect(sharesStorage)
        }
        #expect(fimCache.stage(
          admission: admission,
          key: key,
          promptTokens: prompt,
          cache: cache,
          recurrentLayers: layers,
          anchors: boundary.capturedAnchors,
          endAnchor: endAnchor,
          retainedHidden: boundary.capturedHidden
        ))
        #expect(fimCache.commit { count, overhead in
          try governor.reserveModelMemory(NativeMemoryEstimate(cacheBytes: count == 0 ? 0 : 65_536, overheadBytes: overhead), job: UUID().uuidString)
        })
      }
      return (tokens, reused, boundary.promptForwardedTokens)
    }

    // Build a 160-token FIM prompt with a pinned `<|fim_prefix|>` boundary at index 49 (position 50).
    var keystroke1 = (0 ..< 160).map { ($0 * 13 + 5) % 120 }
    keystroke1[49] = 125 // <|fim_prefix|> -> pinned anchor at position 50
    keystroke1[159] = 127 // <|fim_middle|>

    let run1 = try runFIMTurn(prompt: keystroke1, useCache: true)
    #expect(run1.reused == 0)
    #expect(run1.forwarded == 160)
    // Recorded anchors: pinned(50), 64, 128, end(160).
    #expect(fimCache.stats.anchorCount == 4)

    // Keystroke 2: SPM append (165 tokens sharing all 160 prefix tokens!) -> reuses anchor at 160!
    let keystroke2 = keystroke1 + [11, 22, 33, 44, 127]
    let run2Warm = try runFIMTurn(prompt: keystroke2, useCache: true)
    let run2Cold = try runFIMTurn(prompt: keystroke2, useCache: false)
    #expect(run2Warm.reused == 160)
    #expect(run2Warm.forwarded == 5)
    #expect(run2Warm.tokens == run2Cold.tokens, "warm append keystroke must match cold greedy output bit-for-bit")

    // Keystroke 3: mid-prefix cursor edit diverging at token 135 -> reuses anchor at 128,
    // trims FA KV to 128, restores GDN recurrent+conv state at 128, invalidates descendant 160/165 anchors!
    var keystroke3 = Array(keystroke2.prefix(135)) + (0 ..< 30).map { ($0 * 7 + 3) % 120 }
    keystroke3[keystroke3.count - 1] = 127
    let run3Warm = try runFIMTurn(prompt: keystroke3, useCache: true)
    let run3Cold = try runFIMTurn(prompt: keystroke3, useCache: false)
    #expect(run3Warm.reused == 128)
    #expect(run3Warm.forwarded == keystroke3.count - 128)
    #expect(run3Warm.tokens == run3Cold.tokens, "warm mid-prefix edit must match cold greedy output bit-for-bit")

    // Keystroke 4: edit right after pinned boundary (diverging at token 55) -> reuses pinned anchor at 50!
    var keystroke4 = Array(keystroke3.prefix(55)) + (0 ..< 45).map { ($0 * 5 + 9) % 120 }
    keystroke4[keystroke4.count - 1] = 127
    let run4Warm = try runFIMTurn(prompt: keystroke4, useCache: true)
    let run4Cold = try runFIMTurn(prompt: keystroke4, useCache: false)
    #expect(run4Warm.reused == 50)
    #expect(run4Warm.forwarded == keystroke4.count - 50)
    #expect(run4Warm.tokens == run4Cold.tokens, "pinned structural boundary reuse must match cold output bit-for-bit")

    // Stale-branch protection: edit token 10 (before earliest anchor 50) -> misses cleanly!
    var keystroke5 = keystroke4
    keystroke5[10] = (keystroke5[10] + 1) % 120
    let run5 = try runFIMTurn(prompt: keystroke5, useCache: true)
    let run5Cold = try runFIMTurn(prompt: keystroke5, useCache: false)
    #expect(run5.reused == 0)
    #expect(run5.forwarded == keystroke5.count)
    #expect(run5.tokens == run5Cold.tokens)

    // Chat cache partition was NEVER evicted or touched by FIM keystrokes!
    #expect(chatReuse.retained(.default) != nil, "chat NativePromptReuse entry must remain untouched by FIM cache")

    // Memory pressure: warning trims unpinned interior anchors; critical evicts the entire FIM cache.
    _ = try runFIMTurn(prompt: keystroke5 + Array(repeating: 8, count: 512), useCache: true)
    let beforeWarning = governor.reservedBytes
    let warn = fimCache.releaseForMemoryPressure(level: .warning)
    #expect(warn.cleared == 0)
    #expect(warn.bytes > 0 && beforeWarning - governor.reservedBytes == warn.bytes)
    #expect(fimCache.releaseForMemoryPressure(level: .warning).bytes == 0)
    #expect(fimCache.stats.retainedTokens == keystroke5.count + 512)
    let crit = fimCache.releaseForMemoryPressure(level: .critical)
    #expect(crit.cleared == 1)
    #expect(fimCache.stats.retainedTokens == 0)
    #expect(fimCache.stats.anchorCount == 0)
  }

  // MARK: 7. End-to-End NativeMLXEngine Consecutive Keystroke FIM Cache Reuse + Cleanup

  @Test func engineConsecutiveRawFIMKeystrokesReuseHybridPrefixAndPreserveChatCache() async throws {
    let dir = try Wisp2SyntheticFixture.createCheckpointDirectory(quantized: false, seed: 6001, recommendedDepth: 3)
    defer { try? FileManager.default.removeItem(at: dir) }

    let selection = try await LocalMLXModel.inspect(dir)
    let governor = EngineGovernor(observeSystem: false)
    let engine = NativeMLXEngine(core: governor)
    try await engine.load(selection, profile: NativeLoadProfile())
    #expect(await engine.status().mtpDepth == 3)

    // Seed a chat partition in `reuse` so we prove consecutive FIM keystrokes never evict chat caches.
    let chatKV = KVCacheSimple()
    _ = chatKV.update(
      keys: MLXArray.zeros([1, 1, 8, 32], type: Float16.self),
      values: MLXArray.zeros([1, 1, 8, 32], type: Float16.self))
    let chatReuse = await engine.promptReuseForTesting
    let chatAdmission = chatReuse.begin(partition: .default)
    let chatRow = try #require(NativePromptBoundaryRow(MLXArray.zeros([1, 1, 128], type: Float16.self)))
    #expect(chatReuse.stage(admission: chatAdmission, key: "chat-preserve", partition: .default,
      prompt: Array(1 ... 8), cache: [chatKV], boundary: chatRow))
    #expect(chatReuse.commit { _, _ in
      try governor.reserveModelMemory(NativeMemoryEstimate(cacheBytes: 4096), job: UUID().uuidString)
    })

    // Build a >128-token raw FIM prompt (each space-separated token maps to 1 token in our synthetic tokenizer).
    let repoBlock = (0 ..< 50).map { "a" + String(repeating: "", count: $0 % 1) }.joined(separator: " ")
    let bodyBlock = (0 ..< 90).map { ["b", "c", "d", "e"][$0 % 4] }.joined(separator: " ")
    let prompt1 = "<|repo_name|> \(repoBlock) <|fim_prefix|> \(bodyBlock) <|fim_suffix|> } <|fim_middle|>"
    let prompt2 = "<|repo_name|> \(repoBlock) <|fim_prefix|> \(bodyBlock) x y z <|fim_suffix|> } <|fim_middle|>"
    func editorRequest(_ prompt: String, explicitHealing: Bool = false) throws -> LocalInferenceRequest {
      var body: [String: Any] = [
        "model": selection.identity, "prompt": prompt, "max_tokens": 64, "temperature": 0.2, "stream": false,
        "stop": ["<|endoftext|>", "<|fim_prefix|>", "<|fim_suffix|>", "<|fim_middle|>", "<|file_sep|>", "<|im_end|>", "\n\n\n"],
      ]
      if explicitHealing { body["token_healing"] = true }
      return try CompletionsAPI.inferenceRequest(body).0.inference
    }
    let req1 = try editorRequest(prompt1)
    let res1 = try await engine.respondToAPI(req1, expectedModelID: selection.identity, onSnapshot: { _ in })
    #expect(res1.cachedPromptTokens == 0)
    #expect(res1.draftUsage != nil)
    let fimStats1 = await engine.fimPrefixCacheForTesting.stats
    #expect(fimStats1.retainedTokens == res1.promptTokens)
    #expect(fimStats1.anchorCount >= 3)

    // Keystroke 2 shares the prefix through prompt1 (diverges right before `<|fim_middle|>` -> hits 128 anchor).
    let req2Warm = try editorRequest(prompt2, explicitHealing: true)
    let res2Warm = try await engine.respondToAPI(req2Warm, expectedModelID: selection.identity, onSnapshot: { _ in })
    #expect(res2Warm.cachedPromptTokens >= 128, "second keystroke must reuse hybrid FIM anchor (got \(res2Warm.cachedPromptTokens))")
    let usage = try #require(res2Warm.draftUsage)
    #expect(usage.acceptedTokens + usage.rejectedTokens > 0)

    // Exercise the same reused state with greedy sampling for a deterministic cold comparison.
    var greedy = req2Warm
    greedy.temperature = 0
    let warmGreedy = try await engine.respondToAPI(greedy, expectedModelID: selection.identity, onSnapshot: { _ in })
    greedy.oneShot = true
    let coldGreedy = try await engine.respondToAPI(greedy, expectedModelID: selection.identity, onSnapshot: { _ in })
    #expect(warmGreedy.text == coldGreedy.text)
    #expect(warmGreedy.outputTokens == coldGreedy.outputTokens)

    // Chat cache must still be intact!
    #expect(chatReuse.retained(.default) != nil, "chat cache must not be evicted by FIM keystrokes")

    // Clearing all caches clears FIM cache as well.
    let cleared = try await engine.clearPromptCache(nil)
    #expect(cleared.cleared >= 2)
    #expect(await engine.fimPrefixCacheForTesting.stats.retainedTokens == 0)
    try await engine.unload()
  }
}
