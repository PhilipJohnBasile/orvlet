// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 3358 pure-CPU tests (`specs/qwen-execution-hardening.md` §17):
// 1. Real on-disk read-only metadata verification for
//    `netprojects--Qwen3.8-27B-think-pi-adapted-LayerFit-MLX-4bit` (4-bit base trunk with 498
//    3/4/5/6-bit `language_model.*` overrides + 333 unquantized BF16 `vision_tower.*` tensors +
//    31 embedded 8-bit `mtp.*` tensors in `model-mtp.safetensors` with top-level
//    `mtplx_mtp_quantization`) and `RadixArk--DaisyRose-27B-GGUF` (header-only GGUF + mmproj).
// 2. Pure-CPU (`Device.withDefaultDevice(.cpu)`) synthetic end-to-end LayerFit VLM + text trunk +
//    embedded 8-bit MTP staging, loading, quantization-width verification, and forward parity.
// 3. Mixed edit+terminal RLVR efficiency-reward contract (`Qwen38ServingGuards`).

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct LayerFitMixedPrecisionRow3358Tests {
  private static func localModelPath(_ relative: String) -> String? {
    guard let root = ProcessInfo.processInfo.environment["ORVLET_LOCAL_MODELS_DIR"],
      !root.isEmpty
    else {
      return nil
    }
    return URL(fileURLWithPath: root, isDirectory: true)
      .appendingPathComponent(relative).path
  }

  private static var realLayerFitPath: String? {
    localModelPath("netprojects--Qwen3.8-27B-think-pi-adapted-LayerFit-MLX-4bit")
  }
  private static var realDaisyRoseGGUFPath: String? {
    localModelPath("RadixArk--DaisyRose-27B-GGUF/DaisyRose-27B-Q4_K_M.gguf")
  }

  private func temporaryDirectory(_ label: String) throws -> URL {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row3358-\(label)-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
    return url
  }

  // MARK: - 1. Real On-Disk LayerFit & DaisyRose Read-Only Metadata Verification (0% GPU)

  @Test func realLayerFitCheckpointMetadataStagingAndVisionLayoutAdmitCleanly() async throws {
    guard let path = Self.realLayerFitPath else {
      print("skipped: ORVLET_LOCAL_MODELS_DIR is not set")
      return
    }
    let dir = URL(fileURLWithPath: path, isDirectory: true)
    let configURL = dir.appendingPathComponent("config.json")
    guard FileManager.default.fileExists(atPath: configURL.path) else {
      print("skipped: \(configURL.path) is not mounted")
      return
    }
    let configData = try Data(contentsOf: configURL)
    let configRoot = try #require(try JSONSerialization.jsonObject(with: configData) as? [String: Any])

    // 1. Qwen38ServingGuards accepts real LayerFit config.json (implicit BF16 vision_tower +
    //    top-level mtplx_mtp_quantization + 498 mixed 3/4/5/6-bit language_model.* overrides).
    let verdict = Qwen38ServingGuards.inspectLayerFitMixedPrecisionConfig(configData)
    guard case .valid(let summary) = verdict else {
      Issue.record("Expected real LayerFit config.json to be valid, got \(verdict)")
      return
    }
    #expect(summary.trunkBits == 4)
    #expect(summary.trunkGroupSize == 64)
    #expect(summary.visionTowerFormat == "bf16")
    #expect(summary.mtpBits == 8)
    #expect(summary.mtpGroupSize == 64)
    #expect(summary.mtpOverrideKeys == ["mtplx_mtp_quantization"])
    #expect(summary.trunkPerLayerBitHistogram == [3: 17, 4: 442, 5: 38, 6: 1])

    // 2. BaseConfiguration decodes exact per-layer mixed-precision widths from real config.json.
    let base = try JSONDecoder().decode(BaseConfiguration.self, from: configData)
    let perLayer = try #require(base.perLayerQuantization)
    #expect(perLayer.quantization?.bits == 4)
    #expect(perLayer.quantization?.groupSize == 64)
    #expect(perLayer.quantization(layer: "language_model.model.embed_tokens")?.bits == 3)
    #expect(perLayer.quantization(layer: "language_model.model.layers.0.linear_attn.out_proj")?.bits == 5)
    #expect(perLayer.quantization(layer: "language_model.model.layers.1.linear_attn.out_proj")?.bits == 4)
    #expect(perLayer.quantization(layer: "language_model.model.layers.63.mlp.down_proj")?.bits == 6)
    #expect(perLayer.quantization(layer: "language_model.lm_head")?.bits == 5)

    // 3. No uniform-quantization false refusal from DenseMLP or oQ preflights.
    try NativeDenseMLPFormatPreflight.validate(configuration: configRoot)
    let oqSummary = try #require(try NativeOQFormatPreflight.validate(configuration: configRoot, directory: dir))
    #expect(oqSummary.base == .init(bits: 4, groupSize: 64, mode: "affine"))
    #expect(oqSummary.mixed)
    #expect(oqSummary.mtpTensorCount == 31)

    // 4. NativeMTPModel detects embedded head, resolves 8-bit staging quantization despite omitted
    //    `prequantized`, and classifies model-mtp.safetensors norms as `.final` -> `qwen3_5_mtp`.
    #expect(NativeMTPModel.hasEmbeddedHead(dir))
    let resolvedQuant = try #require(
      NativeMTPModel.resolvedStagingQuantization(configRoot: configRoot, hasPrequantizedTensors: true))
    #expect(resolvedQuant.usedMTPLXOverride)
    #expect(resolvedQuant.quantization["bits"] as? Int == 8)
    #expect(resolvedQuant.quantization["group_size"] as? Int == 64)
    #expect(resolvedQuant.quantization["mode"] as? String == "affine")
    #expect(resolvedQuant.quantization["language_model.model.embed_tokens"] == nil)

    let mtpShard = dir.appendingPathComponent("model-mtp.safetensors")
    let mtpSize = UInt64(try #require(mtpShard.resourceValues(forKeys: [.fileSizeKey]).fileSize))
    try NativeMTPModel.validateSidecarHeader(at: mtpShard, size: mtpSize)
    #expect(NativeMTPModel.sidecarHasQuantizedScales(at: mtpShard, size: mtpSize))
    let convention = try NativeMTPModel.sidecarNormConvention(at: mtpShard, size: mtpSize)
    #expect(convention == .final)
    #expect(try NativeMTPModel.drafterModelType(rootModelType: "qwen3_5", convention: convention) == "qwen3_5_mtp")

    // 5. EngineVisionLoader header-only layout check + readiness preserves `.vision` residency.
    let layout = try EngineVisionLoader.inspectLayerFitMixedPrecisionLayout(directory: dir)
    #expect(layout.visionTensorCount == 333)
    #expect(layout.embeddedMTPTensorCount == 31)
    #expect(layout.embeddedMTPQuantizedModules == 8)
    #expect(layout.stagedMTPBits == 8)
    #expect(layout.stagedMTPGroupSize == 64)
    #expect(layout.trunkQuantizedModules > 450)

    let readiness = await NativeModelReadiness.inspect(dir)
    #expect(readiness.loader == .vision)
    #expect(readiness.canLoad)
    #expect(EngineVisionLoader.hasDedicatedEmbeddedMTPShards(directory: dir))
    #expect(EngineVisionLoader.visionLoaderSkipsEmbeddedMTP(family: "qwen3_5", directory: dir))
    let vlmStaging = try EngineVisionLoader.VLMStagingExcludingEmbeddedMTP(directory: dir)
    defer { vlmStaging.cleanup() }
    #expect(vlmStaging.excludedShards == ["model-mtp.safetensors"])
    #expect(vlmStaging.excludedTensorCount == 31)
    #expect(!FileManager.default.fileExists(atPath: vlmStaging.directory.appendingPathComponent("model-mtp.safetensors").path))
  }

  @Test func realDaisyRose27BGGUFMetadataAndVisionProjectorDiscoverCleanly() throws {
    guard let path = Self.realDaisyRoseGGUFPath else {
      print("skipped: ORVLET_LOCAL_MODELS_DIR is not set")
      return
    }
    let ggufURL = URL(fileURLWithPath: path)
    guard FileManager.default.fileExists(atPath: ggufURL.path) else {
      print("skipped: \(ggufURL.path) is not mounted")
      return
    }
    let meta = try GGUFModelMetadata.inspect(ggufURL)
    #expect(meta.architecture == "qwen35")
    // DaisyRose-27B GGUF ships 64 trunk blocks (16 attention + 48 recurrent) plus 1 embedded MTP block (`qwen35.nextn_predict_layers = 1`).
    #expect(meta.blockCount == 65)
    #expect(meta.attentionLayers == 16)
    #expect(meta.recurrentLayers == 48)
    #expect(meta.contextTokens == 262_144)

    let projector = GGUFVisionSupport.discoverProjector(for: ggufURL)
    #expect(projector?.lastPathComponent == "mmproj-DaisyRose-27B-BF16.gguf")
  }

  // MARK: - 2. Synthetic Pure-CPU LayerFit VLM + Language + Embedded 8-bit MTP End-to-End Load

  private static func tinyLayerFitConfig() -> [String: Any] {
    [
      "architectures": ["Qwen3_5ForConditionalGeneration"],
      "dtype": "bfloat16",
      "image_token_id": 120,
      "video_token_id": 121,
      "vision_start_token_id": 118,
      "vision_end_token_id": 119,
      "language_model_only": false,
      "model_type": "qwen3_5",
      "tie_word_embeddings": false,
      "text_config": [
        "attention_bias": false,
        "attention_dropout": 0.0,
        "attn_output_gate": true,
        "dtype": "bfloat16",
        "full_attention_interval": 4,
        "head_dim": 16,
        "hidden_act": "silu",
        "hidden_size": 64,
        "intermediate_size": 128,
        "layer_types": ["linear_attention", "linear_attention", "linear_attention", "full_attention"],
        "linear_conv_kernel_dim": 4,
        "linear_key_head_dim": 16,
        "linear_num_key_heads": 4,
        "linear_num_value_heads": 4,
        "linear_value_head_dim": 16,
        "max_position_embeddings": 1024,
        "model_type": "qwen3_5_text",
        "mtp_num_hidden_layers": 1,
        "mtp_use_dedicated_embeddings": false,
        "num_attention_heads": 4,
        "num_hidden_layers": 4,
        "num_key_value_heads": 2,
        "output_gate_type": "swish",
        "partial_rotary_factor": 0.5,
        "rms_norm_eps": 1e-6,
        "rope_parameters": [
          "mrope_interleaved": true,
          "mrope_section": [2, 1, 1],
          "partial_rotary_factor": 0.5,
          "rope_theta": 10000,
          "rope_type": "default",
        ] as [String: Any],
        "tie_word_embeddings": false,
        "use_cache": true,
        "vocab_size": 128,
      ] as [String: Any],
      "vision_config": [
        "deepstack_visual_indexes": [] as [Int],
        "depth": 1,
        "hidden_act": "gelu_pytorch_tanh",
        "hidden_size": 32,
        "in_channels": 3,
        "intermediate_size": 64,
        "model_type": "qwen3_5",
        "num_heads": 2,
        "num_position_embeddings": 16,
        "out_hidden_size": 64,
        "patch_size": 16,
        "spatial_merge_size": 2,
        "temporal_patch_size": 2,
      ] as [String: Any],
    ]
  }

  @Test func syntheticLayerFitVLMTextAndEmbedded8BitMTPLoadAndForwardOnPureCPU() async throws {
    let dir = try temporaryDirectory("synthetic-e2e")
    defer { try? FileManager.default.removeItem(at: dir) }

    await Qwen35TextMTPRegistration.register()
    await Qwen35VLMMTPRegistration.register()

    var configRoot = Self.tinyLayerFitConfig()
    let baseConfigData = try JSONSerialization.data(withJSONObject: configRoot, options: [.sortedKeys])

    // Build and quantize everything strictly on CPU (0% GPU).
    let (vlmArrays, mtpArrays, quantizationMap, expectedTextLogits, probeTokens) = try Device.withDefaultDevice(.cpu) {
      () throws -> ([String: MLXArray], [String: MLXArray], [String: Any], MLXArray, MLXArray) in
      MLXRandom.seed(3358)
      let vlmConfig = try JSONDecoder.json5().decode(MLXVLM.Qwen35Configuration.self, from: baseConfigData)
      let vlm = MLXVLM.Qwen35(vlmConfig)

      // Cast vision tower to BF16 and leave it completely unquantized.
      let vlmLeaves = Dictionary(vlm.leafModules().flattened(), uniquingKeysWith: { first, _ in first })
      var qMap: [String: Any] = ["bits": 4, "group_size": 64]
      var replacements: [(String, Module)] = []

      // Apply LayerFit-style mixed precision across language_model.*:
      // 3-bit embed_tokens, 5-bit L0 linear_attn.out_proj, 3-bit L1 gate_proj vs 4-bit L1 up_proj,
      // 6-bit L3 mlp.down_proj, 5-bit lm_head, 4-bit everywhere else in language_model.*.
      for (path, module) in vlmLeaves.sorted(by: { $0.key < $1.key }) {
        guard path.hasPrefix("language_model.") else { continue }
        let bits: Int
        if path == "language_model.model.embed_tokens" || path == "language_model.model.layers.1.mlp.gate_proj" {
          bits = 3
        } else if path == "language_model.model.layers.0.linear_attn.out_proj" || path == "language_model.lm_head" {
          bits = 5
        } else if path == "language_model.model.layers.3.mlp.down_proj" {
          bits = 6
        } else {
          bits = 4
        }
        if let embed = module as? Embedding {
          let quantized = try #require(quantizeSingle(layer: embed, groupSize: 64, bits: bits, mode: .affine))
          replacements.append((path, quantized))
          qMap[path] = ["bits": bits, "group_size": 64, "mode": "affine"]
        } else if let linear = module as? Linear {
          let quantized = try #require(quantizeSingle(layer: linear, groupSize: 64, bits: bits, mode: .affine))
          replacements.append((path, quantized))
          qMap[path] = ["bits": bits, "group_size": 64, "mode": "affine"]
        }
      }
      try EngineOQQuantizer.replaceModules(in: vlm, replacements)

      // Convert all floating-point arrays to BF16 (matching real LayerFit shards).
      let rawVLM = Dictionary(uniqueKeysWithValues: vlm.parameters().flattened().map { key, value in
        (key, value.dtype.isFloatingPoint ? value.asType(.bfloat16) : value)
      })
      try vlm.update(parameters: ModuleParameters.unflattened(rawVLM), verify: [.all])
      eval(vlm)

      // Reference text forward logits from the mixed-precision VLM on CPU.
      let tokens = MLXArray([Int32(1), 7, 19, 42])[.newAxis, .ellipsis]
      let refOut = vlm(LMInput.Text(tokens: tokens), cache: nil, state: nil).logits.asType(.float32)
      eval(refOut)

      // Build synthetic 8-bit embedded MTP head matching real `model-mtp.safetensors` schema:
      // 8-bit group-64 quantized linears + `.final` norm weights (q/k >= 1.75, low norms >= 0.85).
      let llmConfig = try JSONDecoder.json5().decode(MLXLLM.Qwen35Configuration.self, from: baseConfigData)
      let mtpModel = Qwen35MTPDraftModel(llmConfig, preconvertedNorms: true)
      let mtpLeaves = Dictionary(mtpModel.leafModules().flattened(), uniquingKeysWith: { first, _ in first })
      var mtpReplacements: [(String, Module)] = []
      for (path, module) in mtpLeaves.sorted(by: { $0.key < $1.key }) {
        if let linear = module as? Linear {
          let quantized = try #require(quantizeSingle(layer: linear, groupSize: 64, bits: 8, mode: .affine))
          mtpReplacements.append((path, quantized))
        }
      }
      try EngineOQQuantizer.replaceModules(in: mtpModel, mtpReplacements)
      var rawMTP = Dictionary(uniqueKeysWithValues: mtpModel.parameters().flattened().map { key, value in
        (key, value.dtype.isFloatingPoint ? value.asType(.bfloat16) : value)
      })
      // Populate `.final` norm convention weights matching real LayerFit `model-mtp.safetensors`.
      for key in rawMTP.keys where key.hasSuffix(".q_norm.weight") || key.hasSuffix(".k_norm.weight") {
        rawMTP[key] = MLXArray.full(rawMTP[key]!.shape, values: MLXArray(Float(1.8))).asType(.bfloat16)
      }
      for key in rawMTP.keys where key.hasSuffix("input_layernorm.weight")
        || key.hasSuffix("post_attention_layernorm.weight")
        || key.hasSuffix("pre_fc_norm_embedding.weight")
        || key.hasSuffix("pre_fc_norm_hidden.weight")
      {
        rawMTP[key] = MLXArray.full(rawMTP[key]!.shape, values: MLXArray(Float(0.95))).asType(.bfloat16)
      }
      eval(Array(rawMTP.values))

      return (rawVLM, rawMTP, qMap, refOut, tokens)
    }

    // Write LayerFit config.json (with top-level `mtplx_mtp_quantization` omitting `prequantized`!),
    // shards (`model-00001-of-00001.safetensors` + `model-mtp.safetensors`), index, and stubs.
    configRoot["quantization"] = quantizationMap
    configRoot["mtplx_mtp_quantization"] = [
      "bits": 8,
      "group_size": 64,
      "mode": "affine",
    ] as [String: Any]
    let fullConfigData = try JSONSerialization.data(withJSONObject: configRoot, options: [.sortedKeys])
    try fullConfigData.write(to: dir.appendingPathComponent("config.json"))
    try Data(#"{"processor_class":"Qwen3VLProcessor"}"#.utf8)
      .write(to: dir.appendingPathComponent("preprocessor_config.json"))
    try Data("{}".utf8).write(to: dir.appendingPathComponent("tokenizer.json"))
    try Data("{}".utf8).write(to: dir.appendingPathComponent("tokenizer_config.json"))

    let mainShard = "model-00001-of-00001.safetensors"
    let mtpShard = "model-mtp.safetensors"
    try Device.withDefaultDevice(.cpu) {
      try MLX.save(arrays: vlmArrays, metadata: ["format": "mlx"], url: dir.appendingPathComponent(mainShard))
      try MLX.save(arrays: mtpArrays, metadata: ["format": "mlx"], url: dir.appendingPathComponent(mtpShard))
    }

    var weightMap: [String: String] = [:]
    for key in vlmArrays.keys { weightMap[key] = mainShard }
    for key in mtpArrays.keys { weightMap[key] = mtpShard }
    try JSONSerialization.data(withJSONObject: ["weight_map": weightMap], options: [.sortedKeys])
      .write(to: dir.appendingPathComponent("model.safetensors.index.json"))

    // Verify full preflight + inspection + loader selection.
    let layout = try EngineVisionLoader.inspectLayerFitMixedPrecisionLayout(directory: dir)
    #expect(layout.stagedMTPBits == 8)
    #expect(layout.stagedMTPGroupSize == 64)
    #expect(layout.visionTensorCount > 0)
    #expect(layout.embeddedMTPQuantizedModules == 8)

    let selection = try await LocalMLXModel.inspect(dir)
    #expect(selection.loader == .vision)
    #expect(selection.visionWeightsBytes > 0)
    #expect(try await EngineVisionLoader.effectiveLoader(selection, precision: .float16) == .vision)
    #expect(try await EngineVisionLoader.effectiveLoader(selection, precision: .float16, textOnly: true) == .language)
    #expect(try await EngineVisionLoader.effectiveLoader(selection, precision: .int8) == .language)

    // Verify negative safety case: if embedded `mtp.*` tensors are co-mingled in a shared trunk
    // shard instead of a dedicated `model-mtp.safetensors` shard, `hasDedicatedEmbeddedMTPShards`
    // returns false and `effectiveLoader` honestly falls back to `.language` (never crashing in VLM).
    let sharedDir = try temporaryDirectory("shared-shard-mtp")
    defer { try? FileManager.default.removeItem(at: sharedDir) }
    try fullConfigData.write(to: sharedDir.appendingPathComponent("config.json"))
    try Data(#"{"processor_class":"Qwen3VLProcessor"}"#.utf8)
      .write(to: sharedDir.appendingPathComponent("preprocessor_config.json"))
    try Data("{}".utf8).write(to: sharedDir.appendingPathComponent("tokenizer.json"))
    try Data("{}".utf8).write(to: sharedDir.appendingPathComponent("tokenizer_config.json"))
    var combinedArrays = vlmArrays
    for (k, v) in mtpArrays { combinedArrays[k] = v }
    try Device.withDefaultDevice(.cpu) {
      try MLX.save(arrays: combinedArrays, metadata: ["format": "mlx"], url: sharedDir.appendingPathComponent(mainShard))
    }
    var sharedMap: [String: String] = [:]
    for k in combinedArrays.keys { sharedMap[k] = mainShard }
    try JSONSerialization.data(withJSONObject: ["weight_map": sharedMap], options: [.sortedKeys])
      .write(to: sharedDir.appendingPathComponent("model.safetensors.index.json"))
    #expect(!EngineVisionLoader.hasDedicatedEmbeddedMTPShards(directory: sharedDir))
    #expect(!EngineVisionLoader.visionLoaderSkipsEmbeddedMTP(family: "qwen3_5", directory: sharedDir))
    let sharedSelection = try await LocalMLXModel.inspect(sharedDir)
    #expect(try await EngineVisionLoader.effectiveLoader(sharedSelection, precision: .float16) == .language)

    // Verify VLM load (skipping embedded mtp.* via OrvletSkippedWeights) + language trunk load
    // (skipping vision_tower.* & mtp.*) + embedded 8-bit MTP staging & load — ALL strictly on CPU!
    let base = try JSONDecoder().decode(BaseConfiguration.self, from: fullConfigData)
    let perLayer = try #require(base.perLayerQuantization)

    // (a) Vision loader path (BF16 vision_tower + 3/4/5/6-bit language_model, excluding dedicated
    //     model-mtp.safetensors shard via VLMStagingExcludingEmbeddedMTP).
    let loadedVLM = try await VLMTypeRegistry.shared.createModel(configuration: fullConfigData, modelType: "qwen3_5")
    let vlmStaging = try EngineVisionLoader.VLMStagingExcludingEmbeddedMTP(directory: dir)
    defer { vlmStaging.cleanup() }
    #expect(vlmStaging.excludedShards == [mtpShard])
    #expect(vlmStaging.excludedTensorCount == mtpArrays.count)

    try Device.withDefaultDevice(.cpu) {
      try loadWeights(modelDirectory: vlmStaging.directory, model: loadedVLM, perLayerQuantization: perLayer)
      let modules = Dictionary(loadedVLM.leafModules().flattened(), uniquingKeysWith: { first, _ in first })
      // Vision tower must remain unquantized Linear (BF16), NEVER QuantizedLinear.
      let visionLinears = modules.filter { $0.key.hasPrefix("vision_tower.") && ($0.value is Linear || $0.value is QuantizedLinear) }
      #expect(!visionLinears.isEmpty)
      #expect(visionLinears.values.allSatisfy { !($0 is QuantizedLinear) })
      // Language model preserves exact per-layer 3/4/5/6-bit LayerFit widths.
      #expect((modules["language_model.model.embed_tokens"] as? QuantizedEmbedding)?.bits == 3)
      #expect((modules["language_model.model.layers.0.linear_attn.out_proj"] as? QuantizedLinear)?.bits == 5)
      #expect((modules["language_model.model.layers.1.mlp.gate_proj"] as? QuantizedLinear)?.bits == 3)
      #expect((modules["language_model.model.layers.1.mlp.up_proj"] as? QuantizedLinear)?.bits == 4)
      #expect((modules["language_model.model.layers.3.mlp.down_proj"] as? QuantizedLinear)?.bits == 6)
      #expect((modules["language_model.lm_head"] as? QuantizedLinear)?.bits == 5)

      let vlmLogits = loadedVLM(LMInput.Text(tokens: probeTokens), cache: nil, state: nil).logits.asType(.float32)
      eval(vlmLogits)
      let vlmDiff = abs(vlmLogits - expectedTextLogits).max().item(Float.self)
      #expect(vlmDiff < 1e-4, "Loaded LayerFit VLM logits must match original (max diff \(vlmDiff))")
    }

    // (b) Text-only language loader path (skips vision_tower.* and drops mtp.*, exact same logits).
    let loadedLLM = try await LLMTypeRegistry.shared.createModel(configuration: fullConfigData, modelType: "qwen3_5")
    let llmRef = try await LLMTypeRegistry.shared.createModel(configuration: fullConfigData, modelType: "qwen3_5")
    OrvletSkippedWeights.register(directory: dir) { name in
      NativeSafetensorsIndex.isVisionTensor(name)
    }
    try Device.withDefaultDevice(.cpu) {
      try loadWeights(modelDirectory: dir, model: loadedLLM, perLayerQuantization: perLayer)
      let llmModules = Dictionary(loadedLLM.leafModules().flattened(), uniquingKeysWith: { first, _ in first })
      #expect((llmModules["language_model.model.embed_tokens"] as? QuantizedEmbedding)?.bits == 3)
      #expect((llmModules["language_model.model.layers.1.mlp.gate_proj"] as? QuantizedLinear)?.bits == 3)
      #expect((llmModules["language_model.model.layers.1.mlp.up_proj"] as? QuantizedLinear)?.bits == 4)
      #expect((llmModules["language_model.model.layers.3.mlp.down_proj"] as? QuantizedLinear)?.bits == 6)
      #expect((llmModules["language_model.lm_head"] as? QuantizedLinear)?.bits == 5)

      let llmLogits = loadedLLM(probeTokens, cache: nil).asType(.float32)
      eval(llmLogits)
      // MLXLLM Qwen35 accumulates conv1d in FP32 while MLXVLM Qwen35 runs BF16 conv1d, so
      // cross-loader BF16 logits agree within BF16 rounding tolerance and produce identical argmax.
      let llmCrossDiff = abs(llmLogits - expectedTextLogits).max().item(Float.self)
      #expect(llmCrossDiff < 0.15, "Loaded LayerFit text-trunk logits must closely match VLM logits (max diff \(llmCrossDiff))")
      #expect(
        llmLogits.argMax(axis: -1).asArray(Int32.self)
          == expectedTextLogits.argMax(axis: -1).asArray(Int32.self),
        "Loaded LayerFit text-trunk greedy tokens must match VLM greedy tokens")

      // Verify exact (< 1e-4) parity against a clean in-memory MLXLLM Qwen35Model loaded directly
      // from the sanitized trunk weights (zero loader drift).
      let refSanitized = llmRef.sanitize(weights: vlmArrays, metadata: ["format": "mlx"])
      quantize(model: llmRef) { path, _ in
        refSanitized["\(path).scales"] != nil ? perLayer.quantization(layer: path)?.asTuple : nil
      }
      try llmRef.update(parameters: ModuleParameters.unflattened(refSanitized), verify: [.all])
      try llmRef.prepare()
      eval(llmRef)
      let llmRefLogits = llmRef(probeTokens, cache: nil).asType(.float32)
      eval(llmRefLogits)
      let llmExactDiff = abs(llmLogits - llmRefLogits).max().item(Float.self)
      #expect(llmExactDiff < 1e-4, "Loaded LayerFit text-trunk logits must exactly match in-memory LLM reference (max diff \(llmExactDiff))")
    }
    OrvletSkippedWeights.unregister(directory: dir)

    // (c) Embedded 8-bit MTP staging & pure-CPU load for BOTH textOnly=true (Qwen35MTPDraftModel)
    //     and textOnly=false (Qwen35VLMNextNDraftModel).
    let embedded = try Device.withDefaultDevice(.cpu) {
      try #require(try NativeMTPModel.embeddedMTP(selection))
    }
    #expect(embedded.arrays.count == mtpArrays.count)

    for textOnly in [true, false] {
      let staging = try Device.withDefaultDevice(.cpu) {
        try NativeMTPStaging(
          selection: selection,
          sidecar: .embedded(embedded.arrays),
          drafterModelType: "qwen3_5_mtp",
          textOnly: textOnly)
      }
      let stagedConfigURL = staging.directory.appendingPathComponent("config.json")
      let stagedConfigData = try Data(contentsOf: stagedConfigURL)
      let stagedConfig = try #require(
        try JSONSerialization.jsonObject(with: stagedConfigData) as? [String: Any])
      let stagedQuant = try #require(stagedConfig["quantization"] as? [String: Any])
      #expect(stagedQuant["bits"] as? Int == 8, "LayerFit MTP head must stage at 8-bit, not 4-bit trunk")
      #expect(stagedQuant["group_size"] as? Int == 64)
      #expect(stagedQuant["language_model.model.embed_tokens"] == nil)
      if textOnly {
        #expect(stagedConfig["vision_config"] == nil)
      } else {
        #expect(stagedConfig["vision_config"] != nil)
      }

      let stagedBase = try JSONDecoder().decode(BaseConfiguration.self, from: stagedConfigData)
      let drafter = try await MTPDrafterTypeRegistry.shared.createModel(
        configuration: stagedConfigData, modelType: stagedBase.modelType)
      if textOnly {
        #expect(drafter is Qwen35MTPDraftModel)
      } else {
        #expect(drafter is Qwen35VLMNextNDraftModel)
      }
      try Device.withDefaultDevice(.cpu) {
        try loadWeights(
          modelDirectory: staging.directory,
          model: drafter,
          perLayerQuantization: stagedBase.perLayerQuantization,
          weightFileSelection: .allFilesPresent)
        let drafterLeaves = Dictionary(drafter.leafModules().flattened(), uniquingKeysWith: { first, _ in first })
        let qLinears = drafterLeaves.values.compactMap { $0 as? QuantizedLinear }
        #expect(qLinears.count == 8, "All 8 MTP linear projections must load as 8-bit QuantizedLinear")
        #expect(qLinears.allSatisfy { $0.bits == 8 && $0.groupSize == 64 })

        // Run a real 1-round pure-CPU speculative draft step on the text drafter against loadedLLM.
        if let textDrafter = drafter as? Qwen35MTPDraftModel {
          var state = textDrafter.makeState(parameters: nil)
          let hidden = MLXArray.ones([1, 4, 64], dtype: .bfloat16) * Float(0.1)
          let bonus = MLXArray([Int32(5)])[.newAxis, .ellipsis]
          textDrafter.prepareDrafterState(
            target: loadedLLM,
            promptTokens: probeTokens,
            targetHidden: hidden,
            firstBonus: bonus,
            positionDeltas: nil,
            state: &state,
            sampler: ArgMaxSampler())
          let drafted = textDrafter.draftBlock(
            target: loadedLLM,
            lastToken: bonus,
            lastHidden: hidden[0..., (-1)..., 0...],
            sharedKV: [:],
            positionDeltas: nil,
            queryOffset: 4,
            blockSize: 3,
            state: &state,
            sampler: ArgMaxSampler())
          eval(drafted)
          #expect(drafted.shape == [1, 2])
        }
      }
    }
  }

  @Test func mtplxPrequantizedFalseDoesNotOverrideTrunkQuantization() {
    let root: [String: Any] = [
      "model_type": "qwen3_5",
      "quantization": ["bits": 4, "group_size": 64, "mode": "affine"] as [String: Any],
      "mtplx_mtp_quantization": ["bits": 8, "group_size": 64, "mode": "affine", "prequantized": false] as [String: Any],
    ]
    let resolved = NativeMTPModel.resolvedStagingQuantization(configRoot: root, hasPrequantizedTensors: true)
    #expect(resolved?.usedMTPLXOverride == false)
    #expect(resolved?.quantization["bits"] as? Int == 4)

    // LayerFit inspector refuses explicit prequantized=false on mtplx_mtp_quantization.
    var invalidRoot = Self.tinyLayerFitConfig()
    invalidRoot["quantization"] = ["bits": 4, "group_size": 64] as [String: Any]
    invalidRoot["mtplx_mtp_quantization"] = ["bits": 8, "group_size": 64, "prequantized": false] as [String: Any]
    if case .invalid(let code, _) = Qwen38ServingGuards.inspectLayerFitMixedPrecisionConfig(invalidRoot) {
      #expect(code == "invalid_layerfit_mtp_quantization")
    } else {
      Issue.record("Expected prequantized=false mtplx_mtp_quantization to be rejected")
    }
  }

  // MARK: - 3. Mixed Edit+Terminal RLVR Efficiency-Reward Guidance (#3358)

  @Test func mixedEditTerminalRLVRContractEnforcesShellShareAndNonRegression() {
    // Balanced mix (60% edit-tool + 40% raw-shell), bounded efficiency reward gated on pass,
    // no terminal regression -> PASS.
    let balanced = Qwen38ServingGuards.evaluateMixedEditTerminalRLVRContract(
      editTrajectoryCount: 600,
      rawShellTrajectoryCount: 400,
      efficiencyRewardWeight: 0.15,
      efficiencyRewardRequiresPass: true,
      baselineTerminalPassRatePct: 60.9,
      candidateTerminalPassRatePct: 61.4,
      baselineEditPassRatePct: 74.5,
      candidateEditPassRatePct: 76.5
    )
    #expect(balanced.passed)
    #expect(abs(balanced.editTrajectoryShare - 0.60) < 1e-9)
    #expect(abs(balanced.rawShellTrajectoryShare - 0.40) < 1e-9)
    #expect(balanced.terminalRegressionPct == 0)
    #expect(balanced.flags.isEmpty)
    #expect(balanced.warning == nil)

    // Think-Pi edit-loop-overfitted case: 95% Pi edit-tool / 5% raw-shell + Terminal-Bench 2.1
    // regression 60.9% -> 57.5% (-3.4 pt) -> REFUSED with both flags.
    let thinkPiOverfit = Qwen38ServingGuards.evaluateMixedEditTerminalRLVRContract(
      editTrajectoryCount: 950,
      rawShellTrajectoryCount: 50,
      efficiencyRewardWeight: 0.20,
      efficiencyRewardRequiresPass: true,
      baselineTerminalPassRatePct: 60.9,
      candidateTerminalPassRatePct: 57.5,
      baselineEditPassRatePct: 74.5,
      candidateEditPassRatePct: 76.5
    )
    #expect(!thinkPiOverfit.passed)
    #expect(thinkPiOverfit.flags.contains("missing_raw_shell_trajectory_share"))
    #expect(thinkPiOverfit.flags.contains("terminal_holdout_regression_exceeds_gate"))
    #expect(abs(thinkPiOverfit.terminalRegressionPct - 3.4) < 1e-9)

    // Unbounded efficiency reward not gated on verified pass -> REFUSED.
    let ungatedEfficiency = Qwen38ServingGuards.evaluateMixedEditTerminalRLVRContract(
      editTrajectoryCount: 50,
      rawShellTrajectoryCount: 50,
      efficiencyRewardWeight: 0.40,
      efficiencyRewardRequiresPass: false,
      baselineTerminalPassRatePct: 60.0,
      candidateTerminalPassRatePct: 60.0
    )
    #expect(!ungatedEfficiency.passed)
    #expect(ungatedEfficiency.flags.contains("unbounded_efficiency_reward_weight"))
    #expect(ungatedEfficiency.flags.contains("efficiency_reward_not_gated_on_pass"))
  }
}
