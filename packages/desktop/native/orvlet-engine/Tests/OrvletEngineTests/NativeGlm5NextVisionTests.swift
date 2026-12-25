// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreImage
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct NativeGlm5NextVisionTests {
  init() { MetalLibraryAnchor.register }

  // MARK: - Fixtures

  private static let imageToken = 11, videoToken = 13

  /// A tiny reviewed glm5_next with a declared tower (patch 2, merge 2, T 2).
  private func root(vision changes: [String: Any] = [:], imageToken: Bool = true) -> [String: Any] {
    let linear: [String: Any] = [
      "num_heads": 2, "head_dim": 32, "short_conv_kernel_size": 4, "gate_lower_bound": -5.0,
    ]
    let text: [String: Any] = [
      "model_type": "glm5_next_text", "hidden_size": 64, "num_hidden_layers": 2,
      "intermediate_size": 64, "vocab_size": 64, "max_position_embeddings": 4096,
      "rms_norm_eps": 1e-5, "num_attention_heads": 2, "q_lora_rank": 32, "kv_lora_rank": 32,
      "qk_nope_head_dim": 16, "qk_rope_head_dim": 0, "mla_use_nope": true, "v_head_dim": 16,
      "index_n_heads": 2, "index_head_dim": 16, "index_topk": 8, "index_kpool": 4,
      "index_kpool_compress": true, "index_kpool_always_select_tail": true,
      "n_routed_experts": 4, "num_experts_per_tok": 2, "moe_intermediate_size": 32,
      "n_shared_experts": 1, "routed_scaling_factor": 2.5, "norm_topk_prob": true,
      "scoring_func": "sigmoid", "topk_method": "noaux_tc", "mhc": true, "hc_mult": 2,
      "hc_sinkhorn_iters": 3, "hc_eps": 1e-6, "swiglu_limit": 10.0,
      "layer_types": ["linear_attention", "deepseek_sparse_attention"],
      "mlp_layer_types": ["dense", "sparse"], "linear_attn_config": linear,
    ]
    var vision: [String: Any] = [
      "model_type": "glm5_next_vision", "depth": 2, "hidden_size": 32, "intermediate_size": 48,
      "out_hidden_size": 64, "num_heads": 2, "in_channels": 3, "patch_size": 2,
      "spatial_merge_size": 2, "temporal_patch_size": 2, "rms_norm_eps": 1e-5,
      "projection_intermediate_size": 80, "swiglu_limit": 10.0, "hidden_act": "silu",
      "attention_bias": true,
    ]
    for (key, value) in changes { vision[key] = value }
    var object: [String: Any] = [
      "model_type": "glm5_next", "architectures": ["Glm5NextForConditionalGeneration"],
      "text_config": text, "vision_config": vision, "video_token_id": Self.videoToken,
    ]
    if imageToken { object["image_token_id"] = Self.imageToken }
    return object
  }

  private func data(_ object: [String: Any]) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  }

  private func visionModel() throws -> NativeGlm5NextModel {
    let model = try NativeGlm5NextModel.make(configuration: data(root()), prepared: nil, vision: true)
    // Seeded small weights so the forward is well conditioned and deterministic.
    var index = 0
    let seeded = model.parameters().flattened().map { key, value -> (String, MLXArray) in
      index += 1
      let count = value.size
      let ramp = MLXArray((0..<count).map { Float(sin(Double($0 * 7 + index * 13))) * 0.05 })
      return (key, key.hasSuffix("norm.weight") || key.hasSuffix("norm1.weight") || key.hasSuffix("norm2.weight")
        || key.hasSuffix("layernorm.weight") ? MLXArray.ones(value.shape) : ramp.reshaped(value.shape))
    }
    try model.update(parameters: ModuleParameters.unflattened(seeded), verify: [.noUnusedKeys])
    return model
  }

  // MARK: - Contract and tower

  @Test func visionContractAdmitsOnlyTheReviewedTower() throws {
    let text = 64
    let c = try #require(try NativeGlm5NextVisionContract.declared(in: data(root()), textHiddenSize: text))
    #expect(c.headDim == 16 && c.imageTokenId == 11 && c.videoTokenId == 13 && c.projectionIntermediateSize == 80)
    #expect(try NativeGlm5NextVisionContract.declared(in: data(root(imageToken: false)), textHiddenSize: text) == nil)
    for bad: [String: Any] in [
      ["out_hidden_size": 32], ["hidden_act": "gelu"], ["model_type": "glm4v"], ["num_heads": 3],
      ["attention_bias": false], ["depth": 0],
    ] {
      #expect(throws: CoreFailure.self) {
        _ = try NativeGlm5NextVisionContract.declared(in: data(root(vision: bad)), textHiddenSize: text)
      }
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeGlm5NextModel.make(configuration: data(root(imageToken: false)), prepared: nil, vision: true)
    }
  }

  @Test func towerExposesCheckpointPathsAndTextBuildDoesNot() throws {
    let model = try visionModel()
    let shapes = Dictionary(uniqueKeysWithValues: model.parameters().flattened().map { ($0.0, $0.1.shape) })
    #expect(shapes["visual.patch_embed.proj.weight"] == [32, 2, 2, 2, 3])
    #expect(shapes["visual.downsample.weight"] == [64, 2, 2, 32])
    #expect(shapes["visual.blocks.1.attn.q_norm.weight"] == [16])
    #expect(shapes["visual.merger.post_projection_norm.bias"] == [64])
    #expect(shapes["visual.merger.gate_proj.weight"] == [80, 64])
    #expect(shapes["visual.blocks.0.mlp.gate_proj.bias"] == [48])
    let text = try NativeGlm5NextModel.make(configuration: data(root()), prepared: nil)
    #expect(!text.parameters().flattened().contains { $0.0.hasPrefix("visual.") })
  }

  @Test func sanitizeMapsTowerSpellingsAndTorchConvLayouts() throws {
    let model = try visionModel()
    let out = model.sanitize(weights: [
      "visual.patch_embed.proj.weight": MLXArray.zeros([32, 3, 2, 2, 2]),
      "model.visual.downsample.weight": MLXArray.zeros([64, 32, 2, 2]),
      "vision_tower.blocks.0.norm1.weight": MLXArray.zeros([32]),
      "vision_model.post_layernorm.weight": MLXArray.zeros([32]),
      "model.language_model.layers.0.attn_hc.hc_fn": MLXArray.zeros([8, 128]),
    ])
    #expect(out["visual.patch_embed.proj.weight"]?.shape == [32, 2, 2, 2, 3])
    #expect(out["visual.downsample.weight"]?.shape == [64, 2, 2, 32])
    #expect(out["visual.blocks.0.norm1.weight"] != nil && out["visual.post_layernorm.weight"] != nil
      && out["model.layers.0.attn_hc.fn"] != nil)
    // Already channels-last: unchanged.
    let converted = model.sanitize(weights: ["visual.downsample.weight": MLXArray.zeros([64, 2, 2, 32])])
    #expect(converted["visual.downsample.weight"]?.shape == [64, 2, 2, 32])
    // The text build still drops tower tensors.
    let text = try NativeGlm5NextModel.make(configuration: data(root()), prepared: nil)
    #expect(text.sanitize(weights: ["visual.merger.proj.weight": MLXArray.zeros([4])]).isEmpty)
  }

  @Test func rotaryPositionsAreBlockMajor() {
    let ids = NativeGlm5NextVisionRotary.positionIds(grid: THW(1, 4, 4), mergeSize: 2).asArray(Int32.self)
    #expect(Array(ids.prefix(16)) == [0, 0, 0, 1, 1, 0, 1, 1, 0, 2, 0, 3, 1, 2, 1, 3])
    let (c, s) = NativeGlm5NextVisionRotary(dimensions: 8)(MLXArray([Int32(0), 0, 3, 2]).reshaped(2, 2))
    #expect(c.shape == [2, 16] && s.shape == [2, 16])
    // Row (3, 2): first frequency is 1, so the h angle is 3 and the w angle 2.
    #expect(abs(s[1, 0].item(Float.self) - Float(sin(3.0))) < 1e-5)
    #expect(abs(s[1, 4].item(Float.self) - Float(sin(2.0))) < 1e-5)
    #expect(abs(c[1, 8].item(Float.self) - Float(cos(3.0))) < 1e-5)
  }

  @Test func tinyVisionForwardSplicesAndPrefills() throws {
    let model = try visionModel()
    let tower = try #require(model.visual)
    let grid = THW(1, 4, 4)
    let patches = MLXArray((0..<(16 * 24)).map { Float(cos(Double($0) * 0.37)) }).reshaped(16, 24)
    let features = try tower(patches, grid: grid)
    #expect(features.shape == [4, 64])
    #expect(features.asArray(Float.self).allSatisfy { $0.isFinite })
    // Merge rows are consecutive block-major neighbourhoods: permuting rows
    // inside one 2x2 block changes only that block's merged row.
    let swapped = concatenated([patches[1..<2], patches[0..<1], patches[2...]])
    let other = try tower(swapped, grid: grid)
    #expect(abs(other - features).max().item(Float.self) > 0)
    #expect(throws: CoreFailure.self) { _ = try tower(patches[0..<12], grid: grid) }

    let ids: [Int32] = [1, 10, 11, 11, 11, 11, 12, 5, 6]
    let embeddings = model.text.embedding(MLXArray(ids).reshaped(1, -1))
    let spliced = try NativeGlm5NextModel.splice(
      ids: ids.map(Int.init), embeddings: embeddings, image: (11, features), video: (13, nil))
    #expect(abs(spliced[0, 2..<6] - features).max().item(Float.self) < 1e-6)
    #expect(abs(spliced[0, 1] - embeddings[0, 1]).max().item(Float.self) == 0)
    #expect(throws: CoreFailure.self) {
      _ = try NativeGlm5NextModel.splice(
        ids: ids.map(Int.init), embeddings: embeddings, image: (11, features[0..<3]), video: (13, nil))
    }

    let input = LMInput(text: .init(tokens: MLXArray(ids)), image: .init(pixels: patches, frames: [grid]))
    func logits(step: Int) throws -> MLXArray {
      let result = try model.prepare(
        input, cache: try model.newCache(parameters: nil), state: nil, prefill: .init(stepSize: step))
      guard case .logits(let output) = result else { throw CoreFailure(code: "test", message: "expected logits") }
      return output.logits
    }
    let whole = try logits(step: 512), chunked = try logits(step: 3)
    #expect(whole.shape == [1, 1, 64])
    #expect(abs(whole - chunked).max().item(Float.self) < 2e-3)
    // Text-only build still refuses media.
    let text = try NativeGlm5NextModel.make(configuration: data(root()), prepared: nil)
    #expect(throws: CoreFailure.self) {
      _ = try text.prepare(input, cache: try text.newCache(parameters: nil), state: nil, prefill: .init())
    }
  }

  // MARK: - Processor math (Hugging Face smart_resize, Python rounding)

  @Test func imageAndVideoResizeMatchTheReference() throws {
    let factor = 28, minPixels = 16 * 784, maxPixels = 8000 * 784
    func size(_ h: Int, _ w: Int) throws -> [Int] {
      let r = try NativeGlm5NextImageProcessing.targetSize(
        height: h, width: w, factor: factor, minPixels: minPixels, maxPixels: maxPixels)
      return [r.height, r.width]
    }
    #expect(try size(1022, 700) == [1008, 700])  // 36.5 rounds half to even
    #expect(try size(4000, 3000) == [2884, 2156])
    #expect(try size(30, 40) == [112, 140])
    #expect(throws: CoreFailure.self) { _ = try size(20, 400) }
    func canvas(_ frames: Int, _ maxTokens: Int) -> [Int] {
      let r = NativeGlm5NextImageProcessing.videoCanvas(
        frameCount: frames, height: 480, width: 640, temporalFactor: 2, factor: 28, minTokens: 16, maxTokens: maxTokens)
      return [r.height, r.width]
    }
    #expect(canvas(4, 100) == [168, 224])
    #expect(canvas(5, 100) == [168, 224])
    #expect(canvas(6, 100) == [140, 168])
    #expect(canvas(20, 240_000) == [504, 644])
    #expect(NativeGlm5NextImageProcessing.timestampMarkup(2.5) == "2.5 seconds")
    #expect(try NativeGlm5NextProcessor.expand([1, 7, 2, 7], token: 7, with: [[7, 7], [7]]) == [1, 7, 7, 2, 7])
    #expect(throws: CoreFailure.self) { _ = try NativeGlm5NextProcessor.expand([1, 7], token: 7, with: []) }
  }

  @Test func patchifyMatchesTheReferenceLayout() throws {
    let f = 3, c = 3, height = 8, width = 12, p = 2, m = 2, tp = 2
    let values = (0..<(f * c * height * width)).map(Float.init)
    let (rows, grid) = try NativeGlm5NextImageProcessing.patchify(
      MLXArray(values).reshaped(f, c, height, width), patchSize: p, mergeSize: m, temporalPatchSize: tp)
    #expect(grid.t == 2 && grid.h == 4 && grid.w == 6)
    #expect(rows.shape == [48, c * tp * p * p])
    let out = rows.asArray(Float.self), width2 = c * tp * p * p
    func pixel(_ frame: Int, _ ch: Int, _ y: Int, _ x: Int) -> Float {
      values[((min(frame, f - 1) * c + ch) * height + y) * width + x]  // last frame repeats
    }
    var mismatches = 0
    for t in 0..<grid.t { for bh in 0..<(grid.h / m) { for bw in 0..<(grid.w / m) {
      for ih in 0..<m { for iw in 0..<m {
        let row = ((t * (grid.h / m) + bh) * (grid.w / m) + bw) * m * m + ih * m + iw
        for ch in 0..<c { for tt in 0..<tp { for py in 0..<p { for px in 0..<p {
          let column = ((ch * tp + tt) * p + py) * p + px
          let expected = pixel(t * tp + tt, ch, (bh * m + ih) * p + py, (bw * m + iw) * p + px)
          if out[row * width2 + column] != expected { mismatches += 1 }
        } } } }
      } }
    } } }
    #expect(mismatches == 0)
  }

  // MARK: - Processor end to end and readiness

  private struct StubTokenizer: MLXLMCommon.Tokenizer {
    let ids = ["<|begin_of_image|>": 10, "<|image|>": 11, "<|end_of_image|>": 12, "<|video|>": 13]
    func encode(text: String, addSpecialTokens: Bool) -> [Int] { [40] }
    func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String { "" }
    func convertTokenToId(_ token: String) -> Int? { ids[token] }
    func convertIdToToken(_ id: Int) -> String? { nil }
    var bosToken: String? { nil }
    var eosToken: String? { nil }
    var unknownToken: String? { nil }
    func applyChatTemplate(
      messages: [[String: any Sendable]], tools: [[String: any Sendable]]?, additionalContext: [String: any Sendable]?
    ) throws -> [Int] {
      var out = [1]
      for message in messages {
        for item in message["content"] as? [[String: any Sendable]] ?? [] {
          switch item["type"] as? String {
          case "image": out += [10, 11, 12]
          case "video": out += [20, 13, 21]
          default: out += [5]
          }
        }
      }
      return out + [2]
    }
  }

  private let processorConfig: [String: Any] = [
    "processor_class": "Glm5NextProcessor",
    "image_processor": [
      "image_mean": [0.5, 0.5, 0.5], "image_std": [0.5, 0.5, 0.5], "patch_size": 2, "merge_size": 2,
      "temporal_patch_size": 2, "min_image_tokens": 1, "max_image_tokens": 64,
    ],
    "video_processor": [
      "image_mean": [0.5, 0.5, 0.5], "image_std": [0.5, 0.5, 0.5], "patch_size": 2, "merge_size": 2,
      "temporal_patch_size": 2, "min_image_tokens": 1, "max_image_tokens": 640, "fps": 2,
    ],
  ]

  @Test func processorPreparesAnImageTheModelConsumes() async throws {
    let processor = try NativeGlm5NextProcessor(configuration: data(processorConfig), tokenizer: StubTokenizer())
    #expect(processor.video.maxImageTokens == 640 && processor.fps == 2)
    let image = CIImage(color: CIColor(red: 0.2, green: 0.6, blue: 0.9)).cropped(to: CGRect(x: 0, y: 0, width: 16, height: 12))
    var chat = UserInput(chat: [.user("Describe", images: [.ciImage(image)])])
    chat.processing = .init()
    let prepared = try await processor.prepare(input: chat)
    // 12x16 at factor 4 is a (1, 6, 8) grid: 48 rows, 12 placeholders.
    #expect(prepared.image?.frames?.first.map { [$0.t, $0.h, $0.w] } == [1, 6, 8])
    #expect(prepared.image?.pixels.shape == [48, 24])
    let tokens = prepared.text.tokens.asArray(Int32.self)
    #expect(tokens == [1, 5, 10] + Array(repeating: 11, count: 12) + [12, 2])
    let model = try visionModel()
    let result = try model.prepare(prepared, cache: try model.newCache(parameters: nil), state: nil, prefill: .init())
    guard case .logits(let output) = result else { Issue.record("expected logits"); return }
    #expect(output.logits.asArray(Float.self).allSatisfy { $0.isFinite })
    #expect(throws: CoreFailure.self) {
      _ = try NativeGlm5NextProcessor(configuration: data(["image_processor": ["patch_size": 2]]), tokenizer: StubTokenizer())
    }
  }

  @Test func readinessSelectsVisionOnlyWithProcessorFiles() async throws {
    let config = try data(root())
    #expect(await NativeModelReadiness.assess(config, hasProcessor: true).loader == .vision)
    #expect(await NativeModelReadiness.assess(config, hasProcessor: false).loader == .language)
    #expect(await NativeModelReadiness.assess(try data(root(imageToken: false)), hasProcessor: true).loader == .language)
    #expect(await NativeModelReadiness.assess(try data(root(vision: ["num_heads": 3])), hasProcessor: true).loader == .language)
    #expect(await VLMTypeRegistry.shared.contains("glm5_next"))
    let created = try await VLMTypeRegistry.shared.createModel(configuration: config, modelType: "glm5_next")
    #expect((created as? NativeGlm5NextModel)?.visual != nil)
    await NativeGlm5NextArchitectureRegistration.register()
    let text = try await LLMTypeRegistry.shared.createModel(configuration: config, modelType: "glm5_next")
    #expect((text as? NativeGlm5NextModel)?.visual == nil)
    let processor = try await VLMProcessorTypeRegistry.shared.createModel(
      configuration: data(processorConfig), processorType: "Glm5NextProcessor", tokenizer: StubTokenizer())
    #expect(processor is NativeGlm5NextProcessor)
  }

  // MARK: - Projected-feature cache (specs/orvlet-engine-vlm-feature-cache-v153-row-1041.md)

  @Test func attachedFeatureCacheSkipsTheTowerPerGrid() throws {
    let model = try visionModel()
    let grid = THW(1, 4, 4)
    let patches = MLXArray((0..<(16 * 24)).map { Float(cos(Double($0) * 0.37)) }).reshaped(16, 24)
    let ids: [Int32] = [1, 10, 11, 11, 11, 11, 12, 5, 6]
    func logits(_ pixels: MLXArray) throws -> MLXArray {
      let input = LMInput(text: .init(tokens: MLXArray(ids)), image: .init(pixels: pixels, frames: [grid]))
      guard case .logits(let output) = try model.prepare(
        input, cache: try model.newCache(parameters: nil), state: nil, prefill: .init(stepSize: 512))
      else { throw CoreFailure(code: "test", message: "expected logits") }
      eval(output.logits)
      return output.logits
    }
    let uncached = try logits(patches)
    let cache = NativeVLMFeatureCache()
    model.imageFeatureStore = cache
    let cold = try logits(patches)
    let warm = try logits(MLXArray((0..<(16 * 24)).map { Float(cos(Double($0) * 0.37)) }).reshaped(16, 24))
    #expect(cache.statistics.encoderRuns == 1 && cache.statistics.hits == 1 && cache.statistics.entries == 1)
    #expect(abs(warm - cold).max().item(Float.self) == 0)
    #expect(abs(cold - uncached).max().item(Float.self) < 1e-5)
    // One edited patch value is a different image.
    var edited = patches
    edited[0, 0] = MLXArray(Float(0.5))
    let changed = try logits(edited)
    #expect(cache.statistics.encoderRuns == 2)
    #expect(abs(changed - cold).max().item(Float.self) > 0)
    // A tower failure still surfaces and admits nothing.
    #expect(throws: CoreFailure.self) {
      _ = try model.prepare(
        LMInput(text: .init(tokens: MLXArray(ids)), image: .init(pixels: patches[0..<12], frames: [THW(1, 3, 4)])),
        cache: try model.newCache(parameters: nil), state: nil, prefill: .init())
    }
    #expect(cache.statistics.entries == 2)
    model.imageFeatureStore = nil
    _ = try logits(patches)
    #expect(cache.statistics.encoderRuns == 2 && cache.statistics.hits == 1)
  }
}
