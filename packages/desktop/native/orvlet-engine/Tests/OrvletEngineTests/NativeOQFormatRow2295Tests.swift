// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// oMLX oQ mixed-precision admission and loading (row 2295,
/// specs/orvlet-engine-oq-formats.md). A synthetic checkpoint proves the layout is admitted and
/// loads to the same greedy logits; no released oQ checkpoint exists on this Mac, so matching
/// oMLX's own output remains the recorded missing run.
@Suite(.serialized) struct NativeOQFormatRow2295Tests {
  init() { MetalLibraryAnchor.register }

  private static let tinyQwen3 = Data(#"""
    {"model_type":"qwen3","hidden_size":32,"num_hidden_layers":2,"intermediate_size":64,
     "num_attention_heads":4,"num_key_value_heads":2,"head_dim":8,"rms_norm_eps":1e-6,"vocab_size":64,
     "rope_theta":10000,"tie_word_embeddings":false,"max_position_embeddings":512}
    """#.utf8)

  private static func writeIndex(_ names: [String], to directory: URL) throws {
    let map = Dictionary(uniqueKeysWithValues: names.map { ($0, "model.safetensors") })
    try JSONSerialization.data(withJSONObject: ["weight_map": map], options: [.sortedKeys])
      .write(to: directory.appendingPathComponent("model.safetensors.index.json"))
  }

  private static func temporaryDirectory(_ label: String) throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(
      "orvlet-oq-\(label)-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
    return url
  }

  private static func mixedConfiguration() -> [String: Any] {
    let section: [String: Any] = [
      "bits": 6, "group_size": 64, "mode": "affine",
      "model.layers.0.self_attn.q_proj": ["bits": 8, "group_size": 32, "mode": "mxfp8"],
      "model.layers.0.self_attn.k_proj": ["bits": 2, "group_size": 32, "mode": "affine"],
      "model.layers.1.self_attn.o_proj": ["bits": 4, "group_size": 32, "mode": "affine"],
    ]
    return ["model_type": "qwen3", "quantization": section, "quantization_config": section]
  }

  private static func mixedIndex() -> [String] {
    [
      "model.embed_tokens.weight",
      "model.layers.0.self_attn.q_proj.weight", "model.layers.0.self_attn.q_proj.scales",
      "model.layers.0.self_attn.k_proj.weight", "model.layers.0.self_attn.k_proj.scales",
      "model.layers.0.self_attn.k_proj.biases",
      "model.layers.1.self_attn.o_proj.weight", "model.layers.1.self_attn.o_proj.scales",
      "model.layers.1.self_attn.o_proj.biases",
    ]
  }

  @Test func mixedOQMetadataIsAdmittedAndDescribed() throws {
    let directory = try Self.temporaryDirectory("metadata")
    defer { try? FileManager.default.removeItem(at: directory) }
    try Self.writeIndex(Self.mixedIndex(), to: directory)
    let summary = try #require(try NativeOQFormatPreflight.validate(
      configuration: Self.mixedConfiguration(), directory: directory))
    #expect(summary.base == .init(bits: 6, groupSize: 64, mode: "affine"))
    #expect(summary.overrides["model.layers.0.self_attn.q_proj"] == .init(bits: 8, groupSize: 32, mode: "mxfp8"))
    #expect(summary.quantizedModules == 3)
    #expect(summary.mxfp8Modules == 1)
    #expect(summary.mixed)
    #expect(summary.mtpTensorCount == 0)
  }

  /// A JANGH2 pack writes codebook banks in `quantization` (mode `jangt`, `kbits`) and the same
  /// banks as MLX widths in `quantization_config` (mode `jangtq2`, `bits`). Those are not oQ copies;
  /// NativeJANGHFormatContract owns admission, so the oQ preflight must not refuse the pack.
  @Test func aJANGH2PackIsNotAnOQCheckpoint() throws {
    let directory = try Self.temporaryDirectory("jangh")
    defer { try? FileManager.default.removeItem(at: directory) }
    let configuration: [String: Any] = [
      "model_type": "naive_n05_flash",
      "jangtq": ["version": 2, "packing": "lsb-bitstream", "scale_dtype": "float16",
                 "rotation": "hadamard32", "codebook_family": "odd-cubic", "codebooks": [:]],
      "quantization": ["mode": "jangt", "kbits": 2,
                       "model.layers.7.mlp.switch_mlp.up_proj": ["mode": "jangt", "kbits": 2.5]],
      "quantization_config": ["mode": "jangtq2", "bits": 2, "rotation": "hadamard32",
                              "model.layers.7.mlp.switch_mlp.up_proj": ["mode": "jangtq2", "bits": 3, "rotation": "hadamard32"]],
    ]
    #expect(try NativeOQFormatPreflight.validate(configuration: configuration, directory: directory) == nil)
  }

  @Test func contradictoryOrPartialOQLayoutsAreRefused() throws {
    let directory = try Self.temporaryDirectory("refusals")
    defer { try? FileManager.default.removeItem(at: directory) }

    // An mxfp8 module cannot also store affine biases.
    try Self.writeIndex(Self.mixedIndex() + ["model.layers.0.self_attn.q_proj.biases"], to: directory)
    #expect(throws: CoreFailure.self) {
      try NativeOQFormatPreflight.validate(configuration: Self.mixedConfiguration(), directory: directory)
    }

    // An affine module must have biases.
    try Self.writeIndex(Self.mixedIndex().filter { $0 != "model.layers.0.self_attn.k_proj.biases" },
      to: directory)
    #expect(throws: CoreFailure.self) {
      try NativeOQFormatPreflight.validate(configuration: Self.mixedConfiguration(), directory: directory)
    }

    // The two declared copies must agree.
    try Self.writeIndex(Self.mixedIndex(), to: directory)
    var disagreeing = Self.mixedConfiguration()
    var copy = disagreeing["quantization_config"] as! [String: Any]
    copy["bits"] = 4
    disagreeing["quantization_config"] = copy
    #expect(throws: CoreFailure.self) {
      try NativeOQFormatPreflight.validate(configuration: disagreeing, directory: directory)
    }

    // 7-bit has no MLX pack, and an unknown mode is not an oQ layout.
    var seven = Self.mixedConfiguration()
    var sevenSection = seven["quantization"] as! [String: Any]
    sevenSection["bits"] = 7
    seven["quantization"] = sevenSection
    seven["quantization_config"] = sevenSection
    #expect(throws: CoreFailure.self) {
      try NativeOQFormatPreflight.validate(configuration: seven, directory: directory)
    }
    var unknown = Self.mixedConfiguration()
    var unknownSection = unknown["quantization"] as! [String: Any]
    unknownSection["model.layers.0.self_attn.k_proj"] = ["bits": 2, "group_size": 32, "mode": "ternary"]
    unknown["quantization"] = unknownSection
    unknown["quantization_config"] = unknownSection
    #expect(throws: CoreFailure.self) {
      try NativeOQFormatPreflight.validate(configuration: unknown, directory: directory)
    }

    // oMLX writes both keys; a checkpoint with only quantization_config is not loadable by the
    // pinned MLX loader and must not be admitted as if it were.
    #expect(throws: CoreFailure.self) {
      try NativeOQFormatPreflight.validate(configuration: ["model_type": "qwen3",
        "quantization_config": Self.mixedConfiguration()["quantization"] as! [String: Any]],
        directory: directory)
    }

    // A skip is a skip, not a quantized module with tensors.
    var skip = Self.mixedConfiguration()
    var skipSection = skip["quantization"] as! [String: Any]
    skipSection["model.layers.0.self_attn.k_proj"] = false
    skip["quantization"] = skipSection
    skip["quantization_config"] = skipSection
    #expect(throws: CoreFailure.self) {
      try NativeOQFormatPreflight.validate(configuration: skip, directory: directory)
    }
  }

  @Test func wispQuantPolicyScalarMetadataIsAdmitted() throws {
    let directory = try Self.temporaryDirectory("wisp-policy")
    defer { try? FileManager.default.removeItem(at: directory) }
    let wispConfig: [String: Any] = [
      "model_type": "qwen3_5",
      "quantization": [
        "group_size": 64,
        "bits": 8,
        "wisp_quant_policy": "all8",
      ],
    ]
    let wispSummary = try #require(try NativeOQFormatPreflight.validate(configuration: wispConfig, directory: directory))
    #expect(wispSummary.base == NativeOQFormatPreflight.Format(bits: 8, groupSize: 64, mode: "affine"))
    #expect(wispSummary.overrides.isEmpty)
    let jsonData = try JSONSerialization.data(withJSONObject: wispConfig)
    let decoded = try JSONDecoder().decode(BaseConfiguration.self, from: jsonData)
    let perLayer = try #require(decoded.perLayerQuantization)
    #expect(perLayer.quantization?.bits == 8)
    #expect(perLayer.quantization?.groupSize == 64)
    #expect(perLayer.perLayerQuantization.isEmpty)
  }

  @Test func aMixedOQCheckpointLoadsAndReproducesItsLogits() async throws {
    let directory = try Self.temporaryDirectory("load")
    defer { try? FileManager.default.removeItem(at: directory) }

    // Build one model, quantize four modules to different oQ formats, and save it as a checkpoint.
    let original = try await LLMTypeRegistry.shared.createModel(configuration: Self.tinyQwen3, modelType: "qwen3")
    let leaves = Dictionary(original.leafModules().flattened(), uniquingKeysWith: { first, _ in first })
    func quantized(_ path: String, _ bits: Int, _ group: Int, _ mode: QuantizationMode) throws -> Module {
      let layer = try #require(leaves[path] as? Linear, "\(path) is not a Linear")
      return try #require(quantizeSingle(layer: layer, groupSize: group, bits: bits, mode: mode))
    }
    try EngineOQQuantizer.replaceModules(in: original, [
      ("model.layers.0.self_attn.q_proj", try quantized("model.layers.0.self_attn.q_proj", 8, 32, .mxfp8)),
      ("model.layers.0.self_attn.k_proj", try quantized("model.layers.0.self_attn.k_proj", 2, 32, .affine)),
      ("model.layers.1.self_attn.o_proj", try quantized("model.layers.1.self_attn.o_proj", 4, 32, .affine)),
    ])
    let arrays = Dictionary(uniqueKeysWithValues: original.parameters().flattened())
    eval(Array(arrays.values))
    try MLX.save(arrays: arrays, metadata: ["format": "mlx"],
      url: directory.appendingPathComponent("model.safetensors"))

    var configuration = Self.mixedConfiguration()
    configuration.removeValue(forKey: "model_type")
    var full = try JSONSerialization.jsonObject(with: Self.tinyQwen3) as! [String: Any]
    for (key, value) in configuration { full[key] = value }
    let configData = try JSONSerialization.data(withJSONObject: full, options: [.sortedKeys])
    try configData.write(to: directory.appendingPathComponent("config.json"))
    try Self.writeIndex(arrays.keys.sorted(), to: directory)

    let summary = try #require(try NativeOQFormatPreflight.validate(configuration: full, directory: directory))
    #expect(summary.mxfp8Modules == 1 && summary.mixed)

    // A fresh model with the same config loads the mixed packed weights through the pinned loader.
    let loaded = try await LLMTypeRegistry.shared.createModel(configuration: configData, modelType: "qwen3")
    let base = try JSONDecoder().decode(BaseConfiguration.self, from: configData)
    try await loadWeights(modelDirectory: directory, model: loaded, perLayerQuantization: base.perLayerQuantization)

    let modules = Dictionary(loaded.leafModules().flattened(), uniquingKeysWith: { first, _ in first })
    let q = try #require(modules["model.layers.0.self_attn.q_proj"] as? QuantizedLinear)
    let k = try #require(modules["model.layers.0.self_attn.k_proj"] as? QuantizedLinear)
    let o = try #require(modules["model.layers.1.self_attn.o_proj"] as? QuantizedLinear)
    #expect(q.bits == 8 && q.groupSize == 32 && q.mode == .mxfp8 && q.biases == nil)
    #expect(k.bits == 2 && k.groupSize == 32 && k.mode == .affine && k.biases != nil)
    #expect(o.bits == 4 && o.groupSize == 32 && o.mode == .affine && o.biases != nil)

    let probe = MLXArray([Int32(1), 5, 9, 17])[.newAxis, .ellipsis]
    let before = original(probe, cache: nil)[0, -1].asType(.float32)
    let after = loaded(probe, cache: nil)[0, -1].asType(.float32)
    eval(before, after)
    #expect(abs(before - after).max().item(Float.self) < 1e-6)
  }

  @Test func anEmbeddedOQHeadStagesAsASidecarAndKeepsItsOwnWidths() throws {
    let directory = try Self.temporaryDirectory("mtp")
    defer { try? FileManager.default.removeItem(at: directory) }
    let config: [String: Any] = [
      "model_type": "qwen3_5_moe",
      "text_config": ["model_type": "qwen3_5_moe_text", "hidden_size": 32, "num_attention_heads": 4,
        "num_key_value_heads": 2, "head_dim": 8, "mtp_num_hidden_layers": 1],
      "quantization": [
        "bits": 6, "group_size": 64, "mode": "affine",
        "language_model.mtp.layers.0.self_attn.q_proj": ["bits": 8, "group_size": 64, "mode": "affine"],
      ],
    ]
    try JSONSerialization.data(withJSONObject: config, options: [.sortedKeys])
      .write(to: directory.appendingPathComponent("config.json"))
    let shard = directory.appendingPathComponent("model.safetensors")
    let head: [String: MLXArray] = [
      "language_model.mtp.layers.0.input_layernorm.weight": MLXArray.ones([32]),
      "language_model.mtp.layers.0.self_attn.q_proj.weight": MLXArray.ones([32, 16]),
      "language_model.mtp.layers.0.self_attn.q_proj.scales": MLXArray.ones([32, 1]),
      "language_model.mtp.layers.0.self_attn.q_proj.biases": MLXArray.zeros([32, 1]),
      "model.embed_tokens.weight": MLXArray.ones([64, 32]),
    ]
    eval(Array(head.values))
    try MLX.save(arrays: head, metadata: ["format": "mlx"], url: shard)
    try Self.writeIndex(head.keys.sorted(), to: directory)
    let files = try [directory.appendingPathComponent("config.json"), shard,
      directory.appendingPathComponent("model.safetensors.index.json")].map(LocalMLXModel.fileIdentity)
    let selection = LocalMLXModel(directory: directory, identity: "oq-fixture", label: "oq-fixture",
      contextTokens: 512, weightsBytes: 1024, kvBytesPerToken: 8, files: files, loader: .language,
      loadConfiguration: NativeModelLoadConfiguration(directory: directory, label: "oq-fixture", family: "qwen3_5_moe"))

    let embedded = try #require(try NativeMTPModel.embeddedMTP(selection))
    #expect(Set(embedded.arrays.keys) == [
      "mtp.layers.0.input_layernorm.weight", "mtp.layers.0.self_attn.q_proj.weight",
      "mtp.layers.0.self_attn.q_proj.scales", "mtp.layers.0.self_attn.q_proj.biases",
    ])
    let staging = try NativeMTPStaging(selection: selection, sidecar: .embedded(embedded.arrays),
      drafterModelType: "qwen3_5_mtp")
    let visible = try FileManager.default.contentsOfDirectory(at: staging.directory, includingPropertiesForKeys: nil)
      .map(\.lastPathComponent).sorted()
    #expect(visible == ["config.json", "mtp.safetensors"])
    let stagedConfig = try JSONSerialization.jsonObject(
      with: Data(contentsOf: staging.directory.appendingPathComponent("config.json"))) as! [String: Any]
    let quantization = try #require(stagedConfig["quantization"] as? [String: Any])
    #expect((quantization["model.layers.0.self_attn.q_proj"] as? [String: Any])?["bits"] as? Int == nil)
    #expect((quantization["mtp.layers.0.self_attn.q_proj"] as? [String: Any])?["bits"] as? Int == 8)
    #expect(stagedConfig["model_type"] as? String == "qwen3_5_mtp")
  }
}

// MARK: - Opt-in local evidence (no downloads)

extension NativeOQFormatRow2295Tests {
  /// `ORVLET_ENGINE_TEST_QWEN3_0_6B_4BIT_FOLDER` names a complete standard affine MLX checkpoint.
  /// The oQ preflight must not refuse an ordinary uniform pack.
  @Test func aStandardAffineCheckpointStillInspectsAndLoads() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN3_0_6B_4BIT_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_QWEN3_0_6B_4BIT_FOLDER")
      return
    }
    let model = try await LocalMLXModel.inspect(URL(fileURLWithPath: folder, isDirectory: true))
    #expect(model.loader == .language)
    #expect(model.weightsBytes > 0)
  }

  /// `ORVLET_ENGINE_TEST_OQ_CACHE` names a Hugging Face hub cache whose oQ repositories hold
  /// metadata only. Their config and index are admitted, and the missing blobs are named by the
  /// caller's receipt. Nothing is downloaded or loaded.
  @Test func realOQMetadataOnThisMacIsAdmitted() throws {
    guard let root = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_OQ_CACHE"] else {
      print("skipped: set ORVLET_ENGINE_TEST_OQ_CACHE")
      return
    }
    let base = URL(fileURLWithPath: root, isDirectory: true)
    let repositories = [
      "models--Jundot--DeepSeek-V4-Flash-0731-oQ2e-mtp",
      "models--mlx-community--Laguna-S-2.1-oQ4e",
      "models--pyros-vault--Ornith-1.5-35B-A3B-oQ6e-fixed-mtp",
      "models--a-gordo--DeepSeek-V4-Flash-0731-oQ8e-mtp",
      "models--dakecrazy--DeepSeek-V4-Flash-0731-oQ4-mtp",
    ]
    var checked = 0
    for repository in repositories {
      let snapshots = base.appendingPathComponent(repository).appendingPathComponent("snapshots")
      let snapshot = (try? FileManager.default.contentsOfDirectory(at: snapshots, includingPropertiesForKeys: nil))?
        .sorted { $0.lastPathComponent < $1.lastPathComponent }.first { snapshot in
          FileManager.default.fileExists(atPath: snapshot.appendingPathComponent("config.json").path)
        }
      guard let snapshot else {
        print("ROW2295 \(repository): no snapshot config (metadata incomplete)")
        continue
      }
      let data = try Data(contentsOf: snapshot.appendingPathComponent("config.json"))
      let configuration = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
      let summary = try #require(try NativeOQFormatPreflight.validate(configuration: configuration,
        directory: snapshot))
      checked += 1
      print("ROW2295 \(repository): base=\(summary.base) overrides=\(summary.overrides.count) "
        + "quantized=\(summary.quantizedModules) mxfp8=\(summary.mxfp8Modules) mtp=\(summary.mtpTensorCount)")
      #expect(summary.quantizedModules > 0)
    }
    #expect(checked > 0, "none of the named oQ caches held a config and index")
  }
}

extension NativeOQFormatRow2295Tests {
  /// Opt-in real oQ load: `ORVLET_ENGINE_TEST_OQ_FOLDER` names one downloaded oQ checkpoint folder.
  /// With `ORVLET_ENGINE_TEST_OQ_EXPECTED_TEXT` naming a file written from oMLX's greedy reply, the
  /// texts must match byte for byte. Nothing is downloaded or written outside the temp profile.
  @Test func aRealOQCheckpointLoadsAndGenerates() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_OQ_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_OQ_FOLDER to a downloaded oQ checkpoint")
      return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "oq-fixture", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    do {
      let target = try #require(await host.models().first { $0.libraryFolderId == "oq-fixture" })
      var profile = NativeLoadProfile()
      if ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_OQ_MTP"] != nil { profile.mtpDepth = 1 }
      _ = try await host.load(target.id, profile: profile)
      var request = LocalInferenceRequest(messages: [.init(role: .user,
        content: "Write one sentence about a stable sort.")], tools: [], toolChoice: .none,
        parallelTools: false, maxTokens: 32, temperature: 0)
      request.thinking = false
      let reply = try await host.complete(model: target.id, request: request)
      let status = await host.status()
      print("ROW2295 real oQ load: output=\(reply.outputTokens) text=\(reply.text.debugDescription) "
        + "mtp=\(status.model?.mtpDepth.map(String.init) ?? "-")")
      #expect(reply.outputTokens > 0)
      if let expectedPath = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_OQ_EXPECTED_TEXT"] {
        let expected = try String(contentsOf: URL(fileURLWithPath: expectedPath), encoding: .utf8)
        #expect(reply.text == expected, "Orvlet and oMLX greedy outputs differ")
      }
      _ = try await host.unload()
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
  }

  @Test func aJANGHStreamingPackIsNotJudgedAsAnOQCheckpoint() throws {
    // A JANGH MoE pack carries per-expert `jangtq2` modes that the streaming store owns; the oQ
    // contract must leave the pack to that store instead of refusing the load (row 2658).
    let section: [String: Any] = [
      "bits": 8, "group_size": 64, "mode": "affine",
      "model.layers.1.mlp.switch_mlp.gate_proj": ["bits": 2, "group_size": 64, "mode": "jangtq2"],
    ]
    let configuration: [String: Any] = [
      "model_type": "naive_n05_flash", "quantization": section, "quantization_config": section,
    ]
    let directory = try Self.temporaryDirectory("jangh")
    defer { try? FileManager.default.removeItem(at: directory) }
    try JSONSerialization.data(withJSONObject: configuration, options: [.sortedKeys])
      .write(to: directory.appendingPathComponent("config.json"))
    #expect(try NativeOQFormatPreflight.validate(configuration: configuration, directory: directory) == nil)
    // The 2-bit expert banks would otherwise enter the low-bit affine admission and be refused.
    #expect(try NativeLowBitCheckpoint.validate(directory: directory) == nil)
  }

  @Test func entriesThatRepeatTheBaseSettingDoNotMakeTheTwoCopiesDisagree() throws {
    let repeated: [String: Any] = ["group_size": 64, "bits": 4]
    let kept: [String: Any] = ["group_size": 64, "bits": 8]
    let long: [String: Any] = ["group_size": 64, "bits": 4, "layers.3.mlp.switch_mlp.down_proj": repeated, "layers.3.indexer.wk": kept]
    let short: [String: Any] = ["group_size": 64, "bits": 4, "layers.3.indexer.wk": kept]
    #expect(NSDictionary(dictionary: NativeOQFormatPreflight.withoutBaseRepeats(long)) == NSDictionary(dictionary: NativeOQFormatPreflight.withoutBaseRepeats(short)))
    // A differing non-default entry still disagrees, and a base that differs does too.
    var other = short
    other["layers.3.indexer.wk"] = ["group_size": 64, "bits": 6]
    #expect(NSDictionary(dictionary: NativeOQFormatPreflight.withoutBaseRepeats(short)) != NSDictionary(dictionary: NativeOQFormatPreflight.withoutBaseRepeats(other)))
    var rebased = short
    rebased["bits"] = 3
    #expect(NSDictionary(dictionary: NativeOQFormatPreflight.withoutBaseRepeats(long)) != NSDictionary(dictionary: NativeOQFormatPreflight.withoutBaseRepeats(rebased)))
  }

  /// Row 2153/2249: a JANGH2 streamed pack declares `jangtq2` expert banks; the oQ preflight must
  /// leave it to NativeJANGHFormatContract instead of refusing the checkpoint as a bad oQ layout.
  @Test func janghPacksAreNotJudgedByTheOQContract() throws {
    let directory = try Self.temporaryDirectory("jangh")
    defer { try? FileManager.default.removeItem(at: directory) }
    let header: [String: Any] = ["version": 2, "packing": "lsb-bitstream", "scale_dtype": "float16",
      "codebook_family": "odd-cubic", "rotation": "hadamard32",
      "codebooks": ["2": ["alpha": 1.0, "beta": 0.0, "levels": [-1.5, -0.5, 0.5, 1.5]]]]
    let expert: [String: Any] = ["mode": "jangtq2", "bits": 2, "rotation": "hadamard32"]
    let quantization: [String: Any] = [
      "model.layers.0.mlp.switch_mlp.gate_proj": expert,
      "model.layers.0.mlp.switch_mlp.up_proj": expert,
      "model.layers.0.mlp.switch_mlp.down_proj": expert,
    ]
    let configuration: [String: Any] = ["model_type": "naive_n05_flash", "jangtq": header, "quantization": quantization]
    let sidecar: [String: Any] = ["format": "jangtq2", "format_version": 2, "jangtq": header]
    try JSONSerialization.data(withJSONObject: sidecar, options: [.sortedKeys])
      .write(to: directory.appendingPathComponent("jang_config.json"))
    #expect(try NativeOQFormatPreflight.validate(configuration: configuration, directory: directory) == nil)
    // The 1/2-bit affine admission (row 1971) reads the same `bits` and must also leave the pack to
    // its codebook contract; without it a jangtq2 expert bank looks like a bad 2-bit affine layer.
    #expect(try NativeLowBitCheckpoint.validate(directory: directory) == nil)
    // A pack that declares jangtq2 but fails the JANGH contract is still judged here, not skipped.
    var brokenHeader = header
    brokenHeader["codebooks"] = ["2": ["alpha": 1.0, "beta": 0.0, "levels": [-2.0, -1.0, 0.0, 1.0]]]
    var brokenConfig = configuration
    brokenConfig["jangtq"] = brokenHeader
    let brokenSidecar: [String: Any] = ["format": "jangtq2", "format_version": 2, "jangtq": brokenHeader]
    try JSONSerialization.data(withJSONObject: brokenSidecar, options: [.sortedKeys])
      .write(to: directory.appendingPathComponent("jang_config.json"))
    #expect(throws: CoreFailure.self) {
      try NativeOQFormatPreflight.validate(configuration: brokenConfig, directory: directory)
    }
    // The skip is JANGH-only: an ordinary oQ pack with an unknown mode is still refused.
    try FileManager.default.removeItem(at: directory.appendingPathComponent("jang_config.json"))
    let oq: [String: Any] = ["model_type": "qwen3", "quantization": [
      "bits": 4, "group_size": 64, "mode": "affine",
      "model.layers.0.self_attn.q_proj": ["mode": "ternary", "bits": 2, "group_size": 32]]]
    #expect(throws: CoreFailure.self) {
      try NativeOQFormatPreflight.validate(configuration: oq, directory: directory)
    }
  }

  @Test func modelOptAndCompressedTensorsQuantizationConfigBypassOQPreflight() throws {
    let directory = try Self.temporaryDirectory("modelopt")
    defer { try? FileManager.default.removeItem(at: directory) }

    let inklingOfficial: [String: Any] = [
      "model_type": "inkling2_loop",
      "quantization_config": ["quant_method": "modelopt", "quant_algo": "NVFP4"],
    ]
    #expect(try NativeOQFormatPreflight.validate(configuration: inklingOfficial, directory: directory) == nil)

    let nemotronSuperVL: [String: Any] = [
      "model_type": "nemotron_h_omni",
      "quantization_config": [
        "quant_method": "modelopt_mixed",
        "quant_algo": "MIXED_PRECISION",
        "config_groups": ["group_0": ["weights": ["num_bits": 8]]],
      ],
    ]
    #expect(try NativeOQFormatPreflight.validate(configuration: nemotronSuperVL, directory: directory) == nil)

    let compressedTensors: [String: Any] = [
      "model_type": "qwen3",
      "quantization_config": ["quant_method": "compressed-tensors"],
    ]
    #expect(try NativeOQFormatPreflight.validate(configuration: compressedTensors, directory: directory) == nil)
  }
}
