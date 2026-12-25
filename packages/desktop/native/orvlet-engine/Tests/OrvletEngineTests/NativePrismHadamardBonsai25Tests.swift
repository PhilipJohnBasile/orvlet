// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM
import Testing
@testable import OrvletEngine

/// Bonsai 2.5 vision and bundled MTP v2 sidecar qualification (row 3341,
/// specs/orvlet-engine-prism-hadamard-qwen35.md & specs/orvlet-engine-bonsai-speculative-decoding.md).
///
/// The first four tests run synthetically without any downloaded model weights. The last two tests
/// are opt-in real-pack GPU tests enabled by `ORVLET_PRISM_HADAMARD_PACK` plus their receipt or
/// enablement flags (`ORVLET_PRISM_BONSAI25_VISION_RECEIPT`, `ORVLET_PRISM_BONSAI25_MTP_RECEIPT`,
/// or `ORVLET_PRISM_BONSAI25_REAL=1`). Run real-pack tests with `MLX_ENABLE_TF32=0`.
@Suite(.serialized) struct NativePrismHadamardBonsai25Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)
  static var environment: [String: String] { ProcessInfo.processInfo.environment }

  static func visionConfig(outHiddenSize: Int) -> [String: Any] {
    [
      "model_type": "qwen3_5",
      "depth": 2,
      "hidden_size": 64,
      "num_heads": 4,
      "in_channels": 3,
      "intermediate_size": 128,
      "num_position_embeddings": 16,
      "out_hidden_size": outHiddenSize,
      "patch_size": 16,
      "spatial_merge_size": 2,
      "temporal_patch_size": 2,
      "deepstack_visual_indexes": [] as [Int],
    ]
  }

  static func bonsai25Config(_ geometry: NativePrismHadamardTests.Geometry = NativePrismHadamardTests.tiny,
    _ change: (inout [String: Any]) -> Void = { _ in }) -> [String: Any] {
    NativePrismHadamardTests.tinyConfig(geometry) { root in
      root["components"] = ["text": true, "vision": true, "mtp": false]
      root["vision_config"] = visionConfig(outHiddenSize: geometry.hidden)
      root["image_token_id"] = 248_056
      root["video_token_id"] = 248_057
      root["vision_start_token_id"] = 248_053
      root["vision_end_token_id"] = 248_054
      change(&root)
    }
  }

  static func syntheticV2Sidecar(geometry: NativePrismHadamardBonsai25VLM.Geometry, seed: UInt64 = 3341)
    -> [String: MLXArray] {
    MLXRandom.seed(seed)
    let hidden = geometry.hidden
    let q = geometry.attentionHeads * geometry.headWidth
    let kv = geometry.kvHeads * geometry.headWidth
    let projections: [(String, Int, Int)] = [
      ("nextn.eh_proj", hidden, 2 * hidden),
      ("attn_q", 2 * q, hidden),
      ("attn_k", kv, hidden),
      ("attn_v", kv, hidden),
      ("attn_output", hidden, q),
      ("ffn_gate", geometry.intermediate, hidden),
      ("ffn_up", geometry.intermediate, hidden),
      ("ffn_down", hidden, geometry.intermediate),
    ]
    let norms: [(String, Int)] = [
      ("nextn.enorm", hidden),
      ("nextn.hnorm", hidden),
      ("nextn.shared_head_norm", hidden),
      ("attn_norm", hidden),
      ("post_attention_norm", hidden),
      ("attn_q_norm", geometry.headWidth),
      ("attn_k_norm", geometry.headWidth),
    ]
    var arrays: [String: MLXArray] = [:]
    for (stem, rows, cols) in projections {
      let dense = (MLXRandom.normal([rows, cols]) * Float(0.02)).asType(.float16)
      let (w, s, b) = MLX.quantized(dense, groupSize: 32, bits: 4, mode: .affine)
      arrays[stem + ".weight"] = w
      arrays[stem + ".scales"] = s
      arrays[stem + ".biases"] = b!
    }
    for (stem, width) in norms {
      arrays[stem + ".weight"] = MLXArray.ones([width], dtype: .float32)
    }
    return arrays
  }

  // MARK: - Pure-CPU / Synthetic Unit Tests

  @Test func visionAdmissionAcceptsValidConfigAndRefusesIncompatibleVariants() throws {
    let valid = NativePrismHadamardTests.data(Self.bonsai25Config())
    let geometry = try NativePrismHadamardBonsai25VLM.admit(configuration: valid)
    #expect(geometry == .init(hidden: 256, intermediate: 512, vocabulary: 384,
      attentionHeads: 2, kvHeads: 1, headWidth: 128))

    let refusals: [(String, (inout [String: Any]) -> Void)] = [
      ("vision false", { $0["components"] = ["text": true, "vision": false, "mtp": false] }),
      ("mtp true", { $0["components"] = ["text": true, "vision": true, "mtp": true] }),
      ("mismatched out_hidden_size", {
        var v = $0["vision_config"] as! [String: Any]
        v["out_hidden_size"] = 128
        $0["vision_config"] = v
      }),
      ("wrong vision model_type", {
        var v = $0["vision_config"] as! [String: Any]
        v["model_type"] = "qwen3_vl"
        $0["vision_config"] = v
      }),
      ("vision hidden not divisible by heads", {
        var v = $0["vision_config"] as! [String: Any]
        v["num_heads"] = 5
        $0["vision_config"] = v
      }),
      ("missing patch_size", {
        var v = $0["vision_config"] as! [String: Any]
        v["patch_size"] = nil
        $0["vision_config"] = v
      }),
      ("tied text embeddings", {
        var t = $0["text_config"] as! [String: Any]
        t["tie_word_embeddings"] = true
        $0["text_config"] = t
      }),
    ]
    for (label, mutate) in refusals {
      #expect(throws: CoreFailure.self, "\(label) must be refused") {
        _ = try NativePrismHadamardBonsai25VLM.admit(
          configuration: NativePrismHadamardTests.data(Self.bonsai25Config(NativePrismHadamardTests.tiny, mutate)))
      }
    }
  }

  @Test func visionRouteAcceptsUnrotatedFloatAndRefusesCollisionsOrQuantizedVision() throws {
    let f16 = MLXArray.zeros([4], dtype: .float16)
    let u32 = MLXArray.zeros([4, 4], dtype: .uint32)
    let routed = try NativePrismHadamardBonsai25VLM.route(weights: [
      "model.visual.pos_embed.weight": f16,
      "vision_tower.patch_embed.proj.bias": f16,
      "language_model.model.norm.weight": f16,
      "language_model.lm_head.weight": u32,
    ])
    #expect(Set(routed.keys) == [
      "vision_tower.pos_embed.weight",
      "vision_tower.patch_embed.proj.bias",
      "language_model.model.norm.weight",
      "language_model.lm_head.weight",
    ])

    let invalid: [(String, [String: MLXArray])] = [
      ("alias collision", [
        "model.visual.pos_embed.weight": f16,
        "vision_tower.pos_embed.weight": f16,
        "language_model.model.norm.weight": f16,
      ]),
      ("quantized vision weight", [
        "vision_tower.blocks.0.attn.qkv.weight": u32,
        "language_model.model.norm.weight": f16,
      ]),
      ("vision scales tensor", [
        "vision_tower.blocks.0.attn.qkv.scales": f16,
        "language_model.model.norm.weight": f16,
      ]),
      ("outside namespace", [
        "vision_tower.pos_embed.weight": f16,
        "language_model.model.norm.weight": f16,
        "mtp.fc.weight": u32,
      ]),
      ("missing vision branch", [
        "language_model.model.norm.weight": f16,
      ]),
      ("missing text branch", [
        "vision_tower.pos_embed.weight": f16,
      ]),
    ]
    for (label, weights) in invalid {
      #expect(throws: CoreFailure.self, "\(label) must be refused") {
        _ = try NativePrismHadamardBonsai25VLM.route(weights: weights)
      }
    }
  }

  @Test func readinessSelectsVisionForBonsai25WithProcessorAndLanguageWithout() async throws {
    let visionData = NativePrismHadamardTests.data(Self.bonsai25Config())
    let textOnlyData = NativePrismHadamardTests.data(NativePrismHadamardTests.tinyConfig())

    let withProcessor = await NativeModelReadiness.assess(visionData, hasProcessor: true)
    #expect(withProcessor.loader == .vision, "\(withProcessor.reason)")

    let withoutProcessor = await NativeModelReadiness.assess(visionData, hasProcessor: false)
    #expect(withoutProcessor.loader == .language, "\(withoutProcessor.reason)")

    let textOnly = await NativeModelReadiness.assess(textOnlyData, hasProcessor: true)
    #expect(textOnly.loader == .language, "\(textOnly.reason)")

    // Fail-closed VLM registration: cannot build outside NativePrismHadamardPreflight.loading.
    await NativePrismHadamardBonsai25VLM.register()
    #expect(await VLMTypeRegistry.shared.contains(NativePrismHadamardQwen35Contract.modelType))
    await #expect(throws: CoreFailure.self) {
      _ = try await VLMTypeRegistry.shared.createModel(
        configuration: visionData, modelType: NativePrismHadamardQwen35Contract.modelType)
    }
  }

  @Test func discoverHeadAndBundledMTPStagingWorkOnSyntheticV2Sidecar() async throws {
    let pack = try NativePrismHadamardTests.syntheticPack(NativePrismHadamardTests.tiny, dense: false)
    defer { try? FileManager.default.removeItem(at: pack.directory) }
    // Minimal tokenizer files required by LocalMLXModel.inspect.
    try Data("{}".utf8).write(to: pack.directory.appendingPathComponent("tokenizer_config.json"))
    try Data("{}".utf8).write(to: pack.directory.appendingPathComponent("tokenizer.json"))

    let geometry = try NativePrismHadamardBonsai25VLM.textGeometry(configuration: pack.configuration)
    #expect(!NativeMTPHeadDraft.isSource(pack.directory))
    #expect(try NativePrismHadamardBonsai25VLM.discoverHead(in: pack.directory, geometry: geometry) == nil)

    // Write valid 31-tensor mtp/mtp-v2-head.safetensors.
    let mtpDir = pack.directory.appendingPathComponent("mtp", isDirectory: true)
    try FileManager.default.createDirectory(at: mtpDir, withIntermediateDirectories: true)
    let sidecarURL = mtpDir.appendingPathComponent("mtp-v2-head.safetensors")
    let arrays = Self.syntheticV2Sidecar(geometry: geometry)
    #expect(arrays.count == 31)
    try MLX.save(arrays: arrays, metadata: ["format": "mlx", "bits": "4", "group_size": "32"], url: sidecarURL)

    #expect(NativeMTPHeadDraft.isSource(pack.directory))
    let binding = try #require(try NativePrismHadamardBonsai25VLM.discoverHead(in: pack.directory, geometry: geometry))
    #expect(binding.tensorNames.count == 31)
    #expect(binding.tensorNames.values.allSatisfy { $0.hasPrefix("mtp.") })
    #expect(binding.quantization == .init(groupSize: 32, bits: 4))
    #expect(binding.normsArePreshifted && binding.sharesTargetEmbeddingAndHead)

    // Refusals: trailing byte, extra tensor, symlinked sidecar.
    let raw = try Data(contentsOf: sidecarURL)
    try (raw + Data([0])).write(to: sidecarURL)
    #expect(throws: CoreFailure.self) {
      _ = try NativePrismHadamardBonsai25VLM.discoverHead(in: pack.directory, geometry: geometry)
    }
    var extra = arrays
    extra["unexpected.weight"] = MLXArray.zeros([4], dtype: .float32)
    try MLX.save(arrays: extra, metadata: ["format": "mlx"], url: sidecarURL)
    #expect(throws: CoreFailure.self) {
      _ = try NativePrismHadamardBonsai25VLM.discoverHead(in: pack.directory, geometry: geometry)
    }
    let linkedTarget = pack.directory.appendingPathComponent("linked-head.safetensors")
    try raw.write(to: linkedTarget)
    try FileManager.default.removeItem(at: sidecarURL)
    try FileManager.default.createSymbolicLink(at: sidecarURL, withDestinationURL: linkedTarget)
    #expect(throws: CoreFailure.self) {
      _ = try NativePrismHadamardBonsai25VLM.discoverHead(in: pack.directory, geometry: geometry)
    }
    try FileManager.default.removeItem(at: sidecarURL)
    try FileManager.default.removeItem(at: linkedTarget)
    try raw.write(to: sidecarURL)

    // Stage and load through NativeMTPHeadDraft.load, then verify lossless greedy parity with
    // NativeMTPChainDrafter on BOTH NativePrismHadamardQwen35Model and MLXVLM.Qwen35.
    let inspected = try await LocalMLXModel.inspect(pack.directory)
    let governor = EngineGovernor(observeSystem: false)
    let headDraft = try await NativeMTPHeadDraft.load(inspected, id: "bonsai25-test", main: inspected,
      proposals: 3, core: governor)
    let isQwen35MTP = await headDraft.container.perform { $0.model is Qwen35MTPDraftModel }
    #expect(isQwen35MTP)

    let textModel = try await NativePrismHadamardTests.load(pack.directory)
    textModel.train(false)
    let prompt = (0..<11).map { ($0 * 7 + 3) % NativePrismHadamardTests.tiny.vocabulary }
    let steps = 16

    // Plain greedy reference on NativePrismHadamardQwen35Model.
    func plainGreedy(_ model: any LanguageModel, prompt: [Int], count: Int) throws -> ([Int], [KVCache]) {
      let cache = try model.newCache(parameters: nil)
      var state: LMOutput.State? = nil
      var out = model(LMInput.Text(tokens: MLXArray(prompt.map(Int32.init))[.newAxis, .ellipsis]), cache: cache, state: state)
      state = out.state
      var tokens: [Int] = []
      for _ in 0..<count {
        let next = Int(argMax(out.logits[0, -1].asType(.float32)).item(Int32.self))
        tokens.append(next)
        if tokens.count < count {
          out = model(LMInput.Text(tokens: MLXArray([Int32(next)])[.newAxis, .ellipsis]), cache: cache, state: state)
          state = out.state
        }
      }
      eval(cache.flatMap(\.state))
      return (tokens, cache)
    }

    let (expectedText, _) = try plainGreedy(textModel, prompt: prompt, count: steps)
    let textBox = NativeUncheckedBox(value: textModel)
    try await headDraft.container.perform { headContext in
      let head = try #require(headContext.model as? any StatefulMTPDrafterModel)
      let model = textBox.value
      for proposals in [1, 3] {
        let cache = try model.newCache(parameters: nil)
        let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: [],
          recurrentReplay: true, finalHidden: true)
        #expect(target.replaysRecurrenceOnly)
        let drafter = NativeMTPChainDrafter(head: head, target: model, proposals: proposals)
        var iterator = try NativeDFlashIterator(prompt: prompt, target: target, drafter: drafter,
          temperature: 0, seed: 1, maxTokens: steps, prefillChunk: 5, maximumProposals: proposals)
        var produced: [Int] = []
        while let tok = iterator.next() { produced.append(tok) }
        #expect(produced == expectedText, "text target proposals \(proposals)")
      }
    }

    // Build synthetic MLXVLM.Qwen35 via NativePrismHadamardBonsai25VLM.makeModel (sharing packed text weights)
    // and verify ropeDeltasKey preservation + GDN recurrent replay + lossless greedy parity.
    let vlmConfigData = NativePrismHadamardTests.data(Self.bonsai25Config())
    let vlmModel = try NativePrismHadamardBonsai25VLM.makeModel(configuration: vlmConfigData)
    try vlmModel.update(parameters: ModuleParameters.unflattened(pack.packed), verify: .noUnusedKeys)
    vlmModel.train(false)
    eval(vlmModel.parameters())

    let (expectedVLM, _) = try plainGreedy(vlmModel, prompt: prompt, count: steps)
    let vlmBox = NativeUncheckedBox(value: vlmModel)
    try await headDraft.container.perform { headContext in
      let head = try #require(headContext.model as? any StatefulMTPDrafterModel)
      let model = vlmBox.value
      for proposals in [1, 3] {
        let cache = try model.newCache(parameters: nil)
        let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: [],
          recurrentReplay: true, finalHidden: true)
        #expect(target.replaysRecurrenceOnly)
        let drafter = NativeMTPChainDrafter(head: head, target: model, proposals: proposals)
        var iterator = try NativeDFlashIterator(prompt: prompt, target: target, drafter: drafter,
          temperature: 0, seed: 1, maxTokens: steps, prefillChunk: 5, maximumProposals: proposals)
        var produced: [Int] = []
        while let tok = iterator.next() { produced.append(tok) }
        #expect(produced == expectedVLM, "vision target proposals \(proposals)")
      }
    }
  }

  // MARK: - Opt-in Real-Pack GPU Qualification

  static func writeJSON(_ object: Any, to path: String?) throws {
    guard let path else { return }
    try FileManager.default.createDirectory(at: URL(fileURLWithPath: path).deletingLastPathComponent(),
      withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
      .write(to: URL(fileURLWithPath: path))
  }

  static func chatWithImage(_ port: UInt16, model: String, dataURL: String, prompt: String, maxTokens: Int = 64)
    async throws -> [String: Any] {
    let body: [String: Any] = [
      "model": model,
      "temperature": 0,
      "max_tokens": maxTokens,
      "messages": [[
        "role": "user",
        "content": [
          ["type": "image_url", "image_url": ["url": dataURL]],
          ["type": "text", "text": prompt],
        ] as [[String: Any]],
      ]],
    ]
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    var result = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
    result["httpStatus"] = reply.status
    return result
  }

  @Test func realPackVisionLoadsAndDistinguishesColors() async throws {
    guard let pack = Self.environment["ORVLET_PRISM_HADAMARD_PACK"],
      Self.environment["ORVLET_PRISM_BONSAI25_VISION_RECEIPT"] != nil
        || Self.environment["ORVLET_PRISM_BONSAI25_REAL"] == "1" else {
      print("skipped: set ORVLET_PRISM_HADAMARD_PACK and ORVLET_PRISM_BONSAI25_VISION_RECEIPT (or ORVLET_PRISM_BONSAI25_REAL=1)")
      return
    }
    var options = EngineOptions()
    options.home = Self.environment["ORVLET_PRISM_HADAMARD_HOME"] ?? "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "prism-pack", path: pack)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let entry = try #require(await host.models().first { entry in
      HubModelFiles.json(entry.location.appendingPathComponent("config.json"))?["model_type"] as? String == "prism_hadamard_qwen35"
    })
    #expect(entry.kind == "chat")
    #expect(entry.capabilities?.contains("vision") == true, "capabilities: \(entry.capabilities ?? [])")

    let redPNG = visionTestImage(width: 256, height: 256, red: 0.92, green: 0.06, blue: 0.06, text: nil)
    let bluePNG = visionTestImage(width: 256, height: 256, red: 0.06, green: 0.12, blue: 0.92, text: nil)
    let question = "What is the dominant solid color of this image? Answer with one word."

    let redReply = try await Self.chatWithImage(port, model: entry.id, dataURL: visionDataURL(redPNG), prompt: question)
    let blueReply = try await Self.chatWithImage(port, model: entry.id, dataURL: visionDataURL(bluePNG), prompt: question)

    let engine = await host.engine
    let selection = try #require(await engine.selection)
    let container = try #require(await engine.container)
    let isVLM = await container.perform { $0.model is MLXVLM.Qwen35 }
    let rotated = await container.perform { NativePrismHadamard.containsRotatedProjections($0.model) }

    func text(_ reply: [String: Any]) -> String {
      (((reply["choices"] as? [[String: Any]])?.first)?["message"] as? [String: Any])?["content"] as? String ?? ""
    }
    let redText = text(redReply)
    let blueText = text(blueReply)

    let receipt: [String: Any] = [
      "mlxEnableTF32": Self.environment["MLX_ENABLE_TF32"] ?? NSNull(),
      "pack": pack,
      "catalog": [
        "id": entry.id, "kind": entry.kind, "readiness": entry.readiness,
        "capabilities": entry.capabilities ?? [], "path": entry.path,
      ] as [String: Any],
      "loaded": [
        "loader": selection.loader.rawValue,
        "isMLXVLMQwen35": isVLM,
        "rotatedProjections": rotated,
        "weightsBytes": selection.weightsBytes,
        "visionWeightsBytes": selection.visionWeightsBytes,
      ] as [String: Any],
      "probes": [
        ["expected": "red", "httpStatus": redReply["httpStatus"] ?? 0, "answer": redText, "reply": redReply],
        ["expected": "blue", "httpStatus": blueReply["httpStatus"] ?? 0, "answer": blueText, "reply": blueReply],
      ] as [[String: Any]],
    ]
    try Self.writeJSON(receipt, to: Self.environment["ORVLET_PRISM_BONSAI25_VISION_RECEIPT"])
    print("[bonsai25-vision] loader=\(selection.loader.rawValue) red='\(redText)' blue='\(blueText)'")

    #expect(selection.loader == .vision)
    #expect(isVLM && rotated)
    #expect(redReply["httpStatus"] as? Int == 200)
    #expect(blueReply["httpStatus"] as? Int == 200)
    #expect(redText.localizedCaseInsensitiveContains("red"), "red reply: \(redReply)")
    #expect(blueText.localizedCaseInsensitiveContains("blue"), "blue reply: \(blueReply)")

    _ = try await host.unload()
    await host.shutdown()
  }

  @Test func realPackBundledMTPv2SidecarPreservesGreedyParityAndMeasuresSpeed() async throws {
    guard let pack = Self.environment["ORVLET_PRISM_HADAMARD_PACK"],
      Self.environment["ORVLET_PRISM_BONSAI25_MTP_RECEIPT"] != nil
        || Self.environment["ORVLET_PRISM_BONSAI25_REAL"] == "1" else {
      print("skipped: set ORVLET_PRISM_HADAMARD_PACK and ORVLET_PRISM_BONSAI25_MTP_RECEIPT (or ORVLET_PRISM_BONSAI25_REAL=1)")
      return
    }
    let modes = (Self.environment["ORVLET_PRISM_BONSAI25_MTP_MODES"] ?? "vision,language")
      .split(separator: ",").map(String.init)
    let depths = (Self.environment["ORVLET_PRISM_BONSAI25_MTP_DEPTHS"] ?? "1,3")
      .split(separator: ",").compactMap { Int($0) }
    let maxTokens = Int(Self.environment["ORVLET_PRISM_BONSAI25_MTP_MAX_TOKENS"] ?? "") ?? 128

    let prompts: [(String, [LocalChatMessage])] = [
      ("code-square", [LocalChatMessage(role: .user,
        content: "Write a clean Python module with a square(x), cube(x), and sum_of_squares(xs) function, including docstrings and type annotations.")]),
      ("ice-floats", [LocalChatMessage(role: .user,
        content: "In three clear sentences, explain why ice floats on liquid water and why that matters for aquatic life in winter.")]),
      ("printing-press", [LocalChatMessage(role: .user,
        content: "Explain the historical impact of Gutenberg's printing press on literacy, science, and book production in Europe in one concise paragraph.")]),
    ]

    var receipt: [String: Any] = [
      "mlxEnableTF32": Self.environment["MLX_ENABLE_TF32"] ?? NSNull(),
      "pack": pack,
      "maxTokens": maxTokens,
      "depths": depths,
      "modes": [] as [[String: Any]],
    ]
    var modeResults: [[String: Any]] = []

    for mode in modes {
      let textOnly = (mode == "language")
      var options = EngineOptions()
      options.home = Self.environment["ORVLET_PRISM_HADAMARD_HOME"] ?? "/nonexistent"
      options.libraryFolders = [EngineLibraryFolder(id: "prism-pack", path: pack)]
      options.promptReuse = false
      let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
      let entry = try #require(await host.models().first { entry in
        HubModelFiles.json(entry.location.appendingPathComponent("config.json"))?["model_type"] as? String == "prism_hadamard_qwen35"
      })

      // 1. Plain baseline (no draftModel).
      var plainProfile = NativeLoadProfile()
      plainProfile.textOnly = textOnly
      _ = try await host.load(entry.id, profile: plainProfile)
      let plainLoader = await host.engine.selection?.loader.rawValue ?? ""

      var plainByPrompt: [String: (ids: [Int], promptIDs: [Int], text: String, decodeTokPerSec: Double, genTokPerSec: Double, outputTokens: Int, durationMs: Double, ttftMs: Double)] = [:]
      // Warmup once before timed runs.
      _ = try await EngineBenchmark.measure(host: host, model: entry.id,
        messages: [LocalChatMessage(role: .user, content: "Say ok.")], maxTokens: 8, thinking: false)
      let plainContainer = try #require(await host.engine.container)
      for (name, messages) in prompts {
        var req = LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none, parallelTools: true,
          maxTokens: maxTokens, temperature: 0)
        req.thinking = false
        let promptIDs = try await PrismHadamardRealPackTests.templateIDs(plainContainer, req)
        let (run, text) = try await EngineBenchmark.measure(host: host, model: entry.id,
          messages: messages, maxTokens: maxTokens, qualificationTokenIDs: true, thinking: false)
        let ids = try #require(run.qualificationTokenIDs)
        plainByPrompt[name] = (ids, promptIDs, text, run.decodeTokensPerSecond ?? 0, run.generationTokensPerSecond ?? 0,
          run.outputTokens, run.durationMs, run.timeToFirstTokenMs)
      }
      _ = try await host.unload()

      var depthRows: [[String: Any]] = []
      for depth in depths {
        var draftProfile = NativeLoadProfile()
        draftProfile.textOnly = textOnly
        draftProfile.draftModel = entry.id
        draftProfile.draftTokens = depth
        let loadedStatus = try await host.load(entry.id, profile: draftProfile)
        let mtpDraft = try #require(await host.engine.mtpHeadDraft, "mode \(mode) depth \(depth): mtpHeadDraft must be loaded")
        let targetContainer = try #require(await host.engine.container)

        // Warmup once through EngineModelHost.
        _ = try await EngineBenchmark.measure(host: host, model: entry.id,
          messages: [LocalChatMessage(role: .user, content: "Say ok.")], maxTokens: 8, thinking: false)

        var caseRows: [[String: Any]] = []
        var allExact = true
        for (name, messages) in prompts {
          let baseline = try #require(plainByPrompt[name])
          // 1. Production EngineModelHost path: end-to-end timing, text identity, and draft telemetry.
          let (run, text) = try await EngineBenchmark.measure(host: host, model: entry.id,
            messages: messages, maxTokens: maxTokens, thinking: false)
          let status = await host.status()

          // 2. Direct NativeDFlashIterator on the same loaded target + MTP v2 head: literal token IDs.
          let headContainer = mtpDraft.container
          let (mtpIDs, iterTokPerSec, accepted, proposed, rounds) = try await targetContainer.perform { targetContext in
            let ownedTarget = NativeUncheckedBox(value: targetContext)
            return try await headContainer.perform { headContext -> ([Int], Double, Int, Int, Int) in
              let head = try #require(headContext.model as? any StatefulMTPDrafterModel)
              let model = ownedTarget.value.model
              let eos = ownedTarget.value.configuration.eosTokenIds
              let cache = try model.newCache(parameters: nil)
              let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: [],
                recurrentReplay: true, finalHidden: true)
              let drafter = NativeMTPChainDrafter(head: head, target: model, proposals: depth)
              let t0 = DispatchTime.now().uptimeNanoseconds
              var iterator = try NativeDFlashIterator(prompt: baseline.promptIDs, target: target, drafter: drafter,
                temperature: 0, seed: 1, maxTokens: maxTokens, maximumProposals: depth)
              var produced: [Int] = []
              var firstTokenTime: UInt64?
              while let token = iterator.next() {
                if eos.contains(token) { break }
                if firstTokenTime == nil { firstTokenTime = DispatchTime.now().uptimeNanoseconds }
                produced.append(token)
              }
              let endTime = DispatchTime.now().uptimeNanoseconds
              let decodeStart = firstTokenTime ?? t0
              let decodeSec = Double(endTime - decodeStart) / 1e9
              let decodeRate = (produced.count > 1 && decodeSec > 0) ? Double(produced.count - 1) / decodeSec : 0
              let tel = iterator.speculativeDecodingTelemetry
              return (produced, decodeRate, tel?.acceptedDraftTokenCount ?? 0, tel?.draftTokenCount ?? 0, tel?.roundCount ?? 0)
            }
          }

          let idsEqual = (mtpIDs == baseline.ids)
          let divergence = zip(mtpIDs, baseline.ids).enumerated().first { $0.element.0 != $0.element.1 }?.offset
            ?? (mtpIDs.count == baseline.ids.count ? nil : min(mtpIDs.count, baseline.ids.count))
          let textEqual = (text == baseline.text)
          if !idsEqual || !textEqual { allExact = false }
          let mtpGen = run.generationTokensPerSecond ?? 0
          let plainWallTokPerSec = baseline.durationMs > 0 ? Double(baseline.outputTokens) * 1000.0 / baseline.durationMs : 0
          let mtpWallTokPerSec = run.durationMs > 0 ? Double(run.outputTokens) * 1000.0 / run.durationMs : 0
          let speedupGen = baseline.genTokPerSec > 0 ? mtpGen / baseline.genTokPerSec : 0
          let speedupDecode = baseline.decodeTokPerSec > 0 ? iterTokPerSec / baseline.decodeTokPerSec : 0
          let speedupWall = plainWallTokPerSec > 0 ? mtpWallTokPerSec / plainWallTokPerSec : 0
          let promptAcceptance = proposed > 0 ? Double(accepted) / Double(proposed) : 0
          caseRows.append([
            "prompt": name,
            "greedyIDsEqual": idsEqual,
            "firstDivergence": divergence ?? NSNull(),
            "textEqual": textEqual,
            "plainTokens": baseline.ids.count,
            "mtpTokens": mtpIDs.count,
            "hostOutputTokens": run.outputTokens,
            "plainDecodeTokPerSec": baseline.decodeTokPerSec,
            "mtpIterDecodeTokPerSec": iterTokPerSec,
            "decodeSpeedup": speedupDecode,
            "plainGenTokPerSec": baseline.genTokPerSec,
            "mtpHostGenTokPerSec": mtpGen,
            "genSpeedup": speedupGen,
            "plainWallTokPerSec": plainWallTokPerSec,
            "mtpWallTokPerSec": mtpWallTokPerSec,
            "wallSpeedup": speedupWall,
            "plainDurationMs": baseline.durationMs,
            "mtpDurationMs": run.durationMs,
            "plainTtftMs": baseline.ttftMs,
            "mtpTtftMs": run.timeToFirstTokenMs,
            "iterAcceptedDraftTokens": accepted,
            "iterProposedDraftTokens": proposed,
            "iterRounds": rounds,
            "iterAcceptanceRate": promptAcceptance,
            "hostCumulativeAcceptance": status.model?.draftAcceptance ?? NSNull(),
            "hostDraftMeanTokens": status.model?.draftMeanTokens ?? NSNull(),
          ] as [String: Any])
          print("[bonsai25-mtp] mode=\(mode) depth=\(depth) \(name): idsEq=\(idsEqual) textEq=\(textEqual) div=\(divergence.map(String.init) ?? "none") plainGen=\(String(format: "%.1f", baseline.genTokPerSec)) mtpGen=\(String(format: "%.1f", mtpGen)) tok/s (x\(String(format: "%.2f", speedupGen))) plainDec=\(String(format: "%.1f", baseline.decodeTokPerSec)) mtpIterDec=\(String(format: "%.1f", iterTokPerSec)) tok/s (x\(String(format: "%.2f", speedupDecode))) acc=\(accepted)/\(proposed) (\(String(format: "%.1f%%", promptAcceptance * 100)))")
          #expect(idsEqual, "mode \(mode) depth \(depth) \(name) token IDs diverged at \(divergence.map(String.init) ?? "?")")
          #expect(textEqual, "mode \(mode) depth \(depth) \(name) host text differed")
        }
        let endStatus = await host.status()
        depthRows.append([
          "draftTokens": depth,
          "draftModel": loadedStatus.model?.draftModel ?? "",
          "allGreedyIDsEqual": allExact,
          "cumulativeAcceptance": endStatus.model?.draftAcceptance ?? NSNull(),
          "cases": caseRows,
        ] as [String: Any])
        _ = try await host.unload()
      }

      modeResults.append([
        "mode": mode,
        "textOnly": textOnly,
        "plainLoader": plainLoader,
        "depths": depthRows,
      ] as [String: Any])
      receipt["modes"] = modeResults
      try Self.writeJSON(receipt, to: Self.environment["ORVLET_PRISM_BONSAI25_MTP_RECEIPT"])
      await host.shutdown()
    }
  }
}
