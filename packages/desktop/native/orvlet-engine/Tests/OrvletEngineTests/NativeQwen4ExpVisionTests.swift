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

/// Maps the three Qwen vision markers to fixed ids; other text encodes to nothing.
private struct VisionMarkerTokenizer: Tokenizer {
  static let start = 50, pad = 51, end = 52
  var bosToken: String? { nil }
  var eosToken: String? { nil }
  var unknownToken: String? { nil }
  func encode(text: String, addSpecialTokens: Bool) -> [Int] {
    var ids: [Int] = [], rest = Substring(text)
    let markers = [("<|vision_start|>", Self.start), ("<|image_pad|>", Self.pad), ("<|vision_end|>", Self.end)]
    while !rest.isEmpty {
      if let (marker, id) = markers.first(where: { rest.hasPrefix($0.0) }) {
        ids.append(id); rest = rest.dropFirst(marker.count)
      } else {
        rest = rest.dropFirst()
      }
    }
    return ids
  }
  func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String { "" }
  func convertTokenToId(_ token: String) -> Int? { encode(text: token, addSpecialTokens: false).first }
  func convertIdToToken(_ id: Int) -> String? { nil }
  func applyChatTemplate(
    messages: [[String: any Sendable]], tools: [[String: any Sendable]]?,
    additionalContext: [String: any Sendable]?
  ) throws -> [Int] { [1, Self.start, Self.pad, Self.end, 2] }
}

@Suite(.serialized)
struct NativeQwen4ExpVisionTests {
  init() { MetalLibraryAnchor.register }

  static let imageToken = 60, videoToken = 61

  /// Miniature with 32-wide attention heads (groupable at 32) and a tiny
  /// Qwen3-VL tower; no PLE so the tests need no table.
  private func root(text changes: [String: Any] = [:], vision visionChanges: [String: Any] = [:],
    root rootChanges: [String: Any] = [:]) -> [String: Any]
  {
    var text: [String: Any] = [
      "model_type": "qwen4_exp_text", "dtype": "float32", "mamba_ssm_dtype": "float32",
      "hidden_size": 64, "num_hidden_layers": 2, "num_attention_heads": 4,
      "num_key_value_heads": 2, "head_dim": 32, "linear_num_key_heads": 2,
      "linear_num_value_heads": 4, "linear_key_head_dim": 32, "linear_value_head_dim": 16,
      "linear_conv_kernel_dim": 4, "num_experts": 8, "num_experts_per_tok": 2,
      "moe_intermediate_size": 32, "shared_expert_intermediate_size": 32,
      "rms_norm_eps": 1e-6, "vocab_size": 64, "max_position_embeddings": 4096,
      "hc_count": 4, "hc_lowrank": 8, "layer_types": ["linear_attention", "full_attention"],
      "ple_layer_ids": [Int](), "indexer_n_heads": 2, "indexer_kv_heads": 1, "indexer_head_dim": 16,
      "indexer_budget": 8, "indexer_compress_ratio": 4, "output_gate_type": "sigmoid",
      "eos_token_id": 7,
      "rope_parameters": [
        "rope_type": "default", "rope_theta": 10_000, "partial_rotary_factor": 0.5,
        "mrope_section": [3, 3, 2], "mrope_interleaved": true,
      ],
    ]
    text.merge(changes) { _, new in new }
    var vision: [String: Any] = [
      "model_type": "qwen4_exp", "depth": 2, "hidden_size": 32, "intermediate_size": 64,
      "out_hidden_size": 64, "num_heads": 2, "patch_size": 2, "spatial_merge_size": 2,
      "temporal_patch_size": 2, "num_position_embeddings": 16, "in_channels": 3,
      "hidden_act": "gelu_pytorch_tanh", "deepstack_visual_indexes": [Int](),
    ]
    vision.merge(visionChanges) { _, new in new }
    var config: [String: Any] = [
      "model_type": "qwen4_exp", "architectures": ["Qwen4ExpForConditionalGeneration"],
      "tie_word_embeddings": false, "text_config": text, "vision_config": vision,
      "image_token_id": Self.imageToken, "video_token_id": Self.videoToken,
      "vision_start_token_id": 50, "vision_end_token_id": 52,
    ]
    config.merge(rootChanges) { _, new in new }
    return config
  }

  private func data(_ object: [String: Any]) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  }

  private func seeded(_ model: Module, salt: Int = 0) throws {
    var weights: [String: MLXArray] = [:]
    for (index, (key, tensor)) in model.parameters().flattened().enumerated() {
      let values = (0..<tensor.size).map { Float(sin(Double((index + salt) * 7 + $0) * 0.13)) * 0.08 }
      weights[key] = MLXArray(values, tensor.shape).asType(tensor.dtype)
    }
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
  }

  private func worst(_ got: MLXArray, _ want: MLXArray) -> Float {
    let a = got.asType(.float32).asArray(Float.self), b = want.asType(.float32).asArray(Float.self)
    precondition(a.count == b.count)
    return zip(a, b).reduce(0) { max($0, abs($1.0 - $1.1) / max(1, abs($1.1))) }
  }

  private func model(vision: Bool = true, _ config: [String: Any]? = nil) throws -> NativeQwen4ExpModel {
    let model = try NativeQwen4ExpModel.make(configuration: data(config ?? root()), prepared: nil, vision: vision)
    try seeded(model)
    return model
  }

  // MARK: - Quantized QSA cache

  @Test func int8CacheContinuationTracksFloat16() throws {
    let model = try model(vision: false)
    let ids: [Int32] = [3, 11, 7, 25, 9, 40, 12, 14, 63, 2, 31, 8, 7, 19, 5, 44, 27, 7, 50, 1, 6, 33, 21, 9]
    func run(_ parameters: GenerateParameters?) throws -> (MLXArray, [KVCache]) {
      let cache = try model.newCache(parameters: parameters)
      var outputs: [MLXArray] = []
      var start = 0
      for length in [13, 7, 1, 1, 1, 1] {
        outputs.append(model(MLXArray(Array(ids[start..<(start + length)])).reshaped(1, length), cache: cache))
        start += length
      }
      let logits = concatenated(outputs, axis: 1)
      eval(logits)
      return (logits, cache)
    }
    let (reference, _) = try run(nil)
    let (quantized, cache) = try run(GenerateParameters(kvBits: 8, kvGroupSize: 32))
    let qsa = try #require(cache[1] as? NativeQwen4ExpQSACache)
    // Stored quantized: packed keys, scales, biases (twice) plus the 16-bit indexer lane.
    #expect(qsa.quantization == .init(bits: 8, groupSize: 32))
    #expect(qsa.state.count == 7 && qsa.state[0].dtype == .uint32 && qsa.state[6].dtype == .float32)
    #expect(qsa.offset == 24 && qsa.indexCount == 24)
    let error = worst(quantized, reference)
    #expect(error <= 1e-2, "int8 vs fp16 worst relative error \(error)")
    #expect(error > 0, "the int8 cache must actually be quantized")

    // Copy and state round trips continue identically; trimming keeps the lanes paired.
    let next = MLXArray([Int32(17)]).reshaped(1, 1)
    let copied = cache.map { $0.copy() }
    let restored = try model.newCache(parameters: GenerateParameters(kvBits: 8, kvGroupSize: 32))
    for (layer, source) in zip(restored, cache) {
      var target = layer
      target.state = source.state
      if target is NativeQwen4ExpQSACache { target.metaState = source.metaState }
    }
    let a = model(next, cache: cache), b = model(next, cache: copied), c = model(next, cache: restored)
    eval(a, b, c)
    #expect(worst(b, a) == 0 && worst(c, a) == 0)
    #expect(qsa.trim(5) == 5 && qsa.offset == 20 && qsa.indexCount == 20)

    // int4 is honoured too, less exactly.
    let (int4, int4Cache) = try run(GenerateParameters(kvBits: 4, kvGroupSize: 32))
    #expect((int4Cache[1] as? NativeQwen4ExpQSACache)?.quantization?.bits == 4)
    #expect(worst(int4, reference) < 0.1)
  }

  @Test func unhonourablePrecisionsAreRefused() throws {
    let model = try model(vision: false)
    for parameters in [
      GenerateParameters(kvBits: 8, kvGroupSize: 64),  // 64 does not divide the 32-wide heads
      GenerateParameters(kvBits: 3, kvGroupSize: 32),
      GenerateParameters(kvBits: 8, kvGroupSize: 32, quantizedKVStart: 16),
    ] {
      #expect(throws: CoreFailure.self) { _ = try model.newCache(parameters: parameters) }
    }
    #expect((try model.newCache(parameters: GenerateParameters())[1] as? NativeQwen4ExpQSACache)?.quantization == nil)
    // The engine's quantized adapter cannot reach this cache, so the engine
    // refuses int8/int4 before load instead of pricing what it cannot store.
    let geometry = try KVCacheGeometry(config: root())
    #expect(geometry.supports(.float16))
    #expect(!geometry.supports(.int8) && !geometry.supports(.int4))
    #expect(geometry.smallerPrecision(than: .float16) == nil)
    var other = root()
    other["model_type"] = "qwen3_5"
    #expect(try KVCacheGeometry(config: other).supports(.int8))
  }

  // MARK: - Contract and readiness

  @Test func visionContractDecodesAndRefusesUnreviewedVariants() throws {
    let text = try NativeQwen4ExpContract(data: data(root()))
    let c = try NativeQwen4ExpVisionContract(data: data(root()), text: text)
    #expect(c.headDimensions == 16 && c.gridPerSide == 4 && c.mropeSections == [3, 3, 2])
    #expect(c.imageToken == Self.imageToken && c.videoToken == Self.videoToken)
    for bad in [
      root(vision: ["deepstack_visual_indexes": [1]]),
      root(vision: ["out_hidden_size": 32]),
      root(vision: ["num_position_embeddings": 15]),
      root(vision: ["hidden_act": "relu"]),
      root(root: ["image_token_id": NSNull()]),
      root(text: ["rope_parameters": [
        "rope_type": "default", "rope_theta": 10_000, "partial_rotary_factor": 0.5,
        "mrope_section": [3, 3, 2], "mrope_interleaved": false,
      ]]),
      root(root: ["quantization": ["bits": 4, "group_size": 64, "vision_tower.blocks.0.attn.qkv": ["bits": 8]]]),
    ] {
      #expect(throws: CoreFailure.self) { _ = try NativeQwen4ExpVisionContract(data: data(bad), text: text) }
    }
  }

  @Test func readinessSelectsTheVisionLoaderOnlyWithProcessorFiles() async throws {
    await NativeQwen4ExpArchitectureRegistration.register()
    #expect(await VLMTypeRegistry.shared.contains("qwen4_exp"))
    let config = try data(root())
    #expect(await NativeModelReadiness.assess(config, hasProcessor: true).loader == .vision)
    #expect(await NativeModelReadiness.assess(config, hasProcessor: false).loader == .language)
    var textOnly = root()
    textOnly.removeValue(forKey: "vision_config")
    #expect(await NativeModelReadiness.assess(try data(textOnly), hasProcessor: true).loader == .language)
    // Each registry builds its own variant: the vision loader keeps the tower.
    let vlm = try await VLMTypeRegistry.shared.createModel(configuration: config, modelType: "qwen4_exp")
    let llm = try await LLMTypeRegistry.shared.createModel(configuration: config, modelType: "qwen4_exp")
    #expect((vlm as? NativeQwen4ExpModel)?.visual != nil)
    #expect((llm as? NativeQwen4ExpModel)?.visual == nil)
  }

  @Test func sanitizeKeepsVisionTensorsOnlyForTheVisionModel() throws {
    let vlm = try model()
    let llm = try model(vision: false)
    let weights: [String: MLXArray] = [
      "model.visual.blocks.0.attn.qkv.weight": MLXArray.zeros([96, 32]),
      "visual.patch_embed.proj.weight": MLXArray.zeros([32, 3, 2, 2, 2]),
      "vision_tower.merger.linear_fc2.bias": MLXArray.zeros([64]),
      "visual.rotary_pos_emb.position_ids": MLXArray.zeros([4]),
      "model.language_model.embed_tokens.weight": MLXArray.zeros([64, 64]),
    ]
    let kept = vlm.sanitize(weights: weights)
    #expect(kept["visual.blocks.0.attn.qkv.weight"] != nil)
    #expect(kept["visual.patch_embed.proj.weight"]?.shape == [32, 2, 2, 2, 3])
    #expect(kept["visual.merger.linear_fc2.bias"] != nil)
    #expect(kept.count == 4)
    let dropped = llm.sanitize(weights: weights)
    #expect(dropped.count == 1 && dropped["language_model.embed_tokens.weight"] != nil)
    // Every tower parameter has a checkpoint destination under visual.*.
    let towerKeys = Set(vlm.parameters().flattened().map(\.0).filter { $0.hasPrefix("visual.") })
    #expect(towerKeys.contains("visual.pos_embed.weight") && towerKeys.contains("visual.merger.norm.weight"))
  }

  // MARK: - Tower

  private func pixels(_ grid: THW, seed: Float) -> MLXArray {
    let rows = grid.product, width = 3 * 2 * 2 * 2
    return MLXArray((0..<(rows * width)).map { sin(Float($0) * 0.07 + seed) }, [rows, width])
  }

  @Test func towerForwardShapeIsDeterministicAndBlockDiagonal() throws {
    let model = try model()
    let tower = try #require(model.visual)
    let a = THW(1, 4, 6), b = THW(2, 4, 4)
    let pa = pixels(a, seed: 0), pb = pixels(b, seed: 1)
    let joint = tower(concatenated([pa, pb], axis: 0), grids: [a, b])
    let again = tower(concatenated([pa, pb], axis: 0), grids: [a, b])
    let alone = concatenated([tower(pa, grids: [a]), tower(pb, grids: [b])], axis: 0)
    eval(joint, again, alone)
    #expect(joint.shape == [(24 + 32) / 4, 64])
    #expect(worst(again, joint) == 0)
    #expect(worst(alone, joint) < 1e-5)
    let finite = joint.asArray(Float.self).allSatisfy { $0.isFinite }
    #expect(finite)
  }

  // MARK: - M-RoPE

  @Test func mropePositionsFollowTheQwenVLIndex() throws {
    let i = Self.imageToken, v = Self.videoToken
    // text, text, start, image (1×4×6 → 1×2×3 merged), end, text, video (2×4×4 → 2×2×2), text
    let tokens = [1, 2, 50] + Array(repeating: i, count: 6) + [52, 3] + Array(repeating: v, count: 8) + [4]
    let (p, delta) = try NativeQwen4ExpMRoPE.positions(
      tokens: tokens, images: [THW(1, 4, 6)], videos: [THW(2, 4, 4)], merge: 2, imageToken: i, videoToken: v)
    #expect(p[0] == [0, 1, 2, 3, 3, 3, 3, 3, 3, 6, 7, 8, 8, 8, 8, 9, 9, 9, 9, 10])
    #expect(p[1] == [0, 1, 2, 3, 3, 3, 4, 4, 4, 6, 7, 8, 8, 9, 9, 8, 8, 9, 9, 10])
    #expect(p[2] == [0, 1, 2, 3, 4, 5, 3, 4, 5, 6, 7, 8, 9, 8, 9, 8, 9, 8, 9, 10])
    #expect(delta == 11 - tokens.count)
    #expect(throws: CoreFailure.self) {
      _ = try NativeQwen4ExpMRoPE.positions(
        tokens: [1] + Array(repeating: i, count: 5), images: [THW(1, 4, 6)], videos: [], merge: 2,
        imageToken: i, videoToken: v)
    }
  }

  @Test func equalMRoPEChannelsReduceToTheTextRotary() throws {
    let model = try model()
    let ids = MLXArray((0..<12).map { Int32(($0 * 5 + 3) % 64) }).reshaped(1, 12)
    let row = MLXArray((0..<12).map(Int32.init))
    let positions = stacked([row, row, row]).reshaped(3, 1, 12)
    let rotary = NativeQwen4ExpMRoPE.rotary(
      positions: positions, rotaryDimensions: model.contract.rotaryDimensions,
      theta: model.contract.ropeTheta, sections: model.vision!.mropeSections)
    let plain = model(ids, cache: nil)
    let explicit = model.forward(ids, rotary: rotary, cache: nil)
    eval(plain, explicit)
    #expect(worst(explicit, plain) < 1e-4)
  }

  // MARK: - Media prefill

  private func imagePrompt() -> (LMInput, [Int]) {
    let grid = THW(1, 4, 6)
    let tokens = [1, 2, 50] + Array(repeating: Self.imageToken, count: 6) + [52, 3, 9]
    let input = LMInput(
      text: .init(tokens: MLXArray(tokens.map(Int32.init)).reshaped(1, tokens.count)),
      image: .init(pixels: pixels(grid, seed: 0.5), frames: [grid]))
    return (input, tokens)
  }

  @Test func imagePrefillUsesTheTowerAndContinuesDecode() throws {
    let model = try model()
    let (input, tokens) = imagePrompt()
    func prefill(_ parameters: PrefillParameters) throws -> (MLXArray, [KVCache]) {
      let cache = try model.newCache(parameters: nil)
      guard case .logits(let output) = try model.prepare(input, cache: cache, state: nil, prefill: parameters) else {
        Issue.record("media prefill must return logits")
        return (MLXArray(0), cache)
      }
      eval(output.logits)
      return (output.logits, cache)
    }
    let (whole, cache) = try prefill(.init(chunking: .unchunked))
    let (chunked, _) = try prefill(.init(stepSize: 4))
    #expect(whole.shape == [1, tokens.count, 64])
    #expect(worst(chunked[0..., (chunked.dim(1) - 1)..., 0...], whole[0..., (tokens.count - 1)..., 0...]) < 1e-4)
    let qsa = try #require(cache[1] as? NativeQwen4ExpQSACache)
    #expect(qsa.ropeDelta == 9 - tokens.count && qsa.offset == tokens.count)

    // The pixels reach the logits.
    let other = LMInput(
      text: input.text, image: .init(pixels: pixels(THW(1, 4, 6), seed: 2), frames: [THW(1, 4, 6)]))
    guard case .logits(let changed) = try model.prepare(
      other, cache: try model.newCache(parameters: nil), state: nil, prefill: .init(chunking: .unchunked))
    else { Issue.record("media prefill must return logits"); return }
    #expect(worst(changed.logits, whole) > 1e-4)

    // Decode after media continues at offset + delta: equal to an explicit
    // M-RoPE position for the next token.
    let next = MLXArray([Int32(5)]).reshaped(1, 1)
    let copied = cache.map { $0.copy() }
    let decoded = model(next, cache: cache)
    let position = Int32(tokens.count + qsa.ropeDelta)
    let rotary = NativeQwen4ExpMRoPE.rotary(
      positions: MLXArray([position, position, position]).reshaped(3, 1, 1),
      rotaryDimensions: model.contract.rotaryDimensions, theta: model.contract.ropeTheta,
      sections: model.vision!.mropeSections)
    let explicit = model.forward(next, rotary: rotary, cache: copied)
    eval(decoded, explicit)
    #expect(worst(decoded, explicit) < 1e-4)

    // A text-only build refuses the same media.
    let text = try self.model(vision: false)
    #expect(throws: CoreFailure.self) {
      _ = try text.prepare(input, cache: try text.newCache(parameters: nil), state: nil, prefill: .init())
    }
    // Placeholders that do not match the media are refused, not misassigned.
    let short = LMInput(
      text: .init(tokens: MLXArray(tokens.dropLast(4).map(Int32.init)).reshaped(1, tokens.count - 4)),
      image: input.image)
    #expect(throws: CoreFailure.self) {
      _ = try model.prepare(short, cache: try model.newCache(parameters: nil), state: nil, prefill: .init())
    }
  }

  // MARK: - Processor

  /// The checkpoint's processor (`Qwen3VLProcessor`, official preprocessor
  /// config) patchifies exactly as the Qwen2-VL image processor reference:
  /// (gt, tp, C, gh/m, m, p, gw/m, m, p) → (0, 3, 6, 4, 7, 2, 1, 5, 8).
  @Test func processorPatchesMatchTheReferenceLayout() async throws {
    let preprocessor: [String: Any] = [
      "size": ["longest_edge": 16_777_216, "shortest_edge": 65_536], "patch_size": 16,
      "temporal_patch_size": 2, "merge_size": 2, "image_mean": [0.5, 0.5, 0.5],
      "image_std": [0.5, 0.5, 0.5], "processor_class": "Qwen3VLProcessor",
      "image_processor_type": "Qwen2VLImageProcessorFast",
    ]
    let processor = try await VLMProcessorTypeRegistry.shared.createModel(
      configuration: data(preprocessor), processorType: "Qwen3VLProcessor", tokenizer: VisionMarkerTokenizer())
    let (width, height) = (320, 256)  // multiples of 32 inside the pixel budget: no resize
    var bytes = [UInt8](repeating: 255, count: width * height * 4)
    for y in 0..<height {
      for x in 0..<width {
        let o = (y * width + x) * 4
        bytes[o] = UInt8((x * 3 + y) % 256); bytes[o + 1] = UInt8((y * 5) % 256); bytes[o + 2] = UInt8((x ^ y) % 256)
      }
    }
    let image = CIImage(
      bitmapData: Data(bytes), bytesPerRow: width * 4, size: CGSize(width: width, height: height),
      format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB))
    let prepared = try await processor.prepare(input: UserInput(prompt: "x", images: [.ciImage(image)]))
    let processed = try #require(prepared.image)
    let grid = try #require(processed.frames?.first)
    #expect(grid.t == 1 && grid.h == 16 && grid.w == 20)
    #expect(processed.pixels.shape == [320, 3 * 2 * 16 * 16])
    let tokens = prepared.text.tokens.asArray(Int.self)
    #expect(tokens == [1, 50] + Array(repeating: 51, count: 80) + [52, 2])

    // Reference: the same normalized image, repeated to the temporal patch.
    let normalized = MediaProcessing.asMLXArray(
      MediaProcessing.normalize(
        MediaProcessing.resampleBicubic(
          MediaProcessing.inSRGBToneCurveSpace(MediaProcessing.apply(image, processing: nil)),
          to: CGSize(width: width, height: height)),
        mean: (0.5, 0.5, 0.5), std: (0.5, 0.5, 0.5)))
    #expect(normalized.shape == [1, 3, height, width])
    let source = normalized.asType(.float32).asArray(Float.self)
    let (p, m, tp) = (16, 2, 2)
    var reference = [Float]()
    reference.reserveCapacity(source.count * tp)
    for bh in 0..<(16 / m) {
      for bw in 0..<(20 / m) {
        for ih in 0..<m {
          for iw in 0..<m {
            for c in 0..<3 {
              for _ in 0..<tp {
                for py in 0..<p {
                  for px in 0..<p {
                    let y = (bh * m + ih) * p + py, x = (bw * m + iw) * p + px
                    reference.append(source[(c * height + y) * width + x])
                  }
                }
              }
            }
          }
        }
      }
    }
    let got = processed.pixels.asType(.float32).asArray(Float.self)
    #expect(got.count == reference.count)
    #expect(zip(got, reference).allSatisfy { abs($0 - $1) <= 1e-5 })
  }

  // MARK: - Projected-feature cache (specs/orvlet-engine-vlm-feature-cache-v153-row-1041.md)

  @Test func attachedFeatureCacheSkipsTheTowerForTheSameMedia() throws {
    let model = try model()
    let (input, _) = imagePrompt()
    func logits(_ input: LMInput) throws -> MLXArray {
      guard case .logits(let output) = try model.prepare(
        input, cache: try model.newCache(parameters: nil), state: nil, prefill: .init(chunking: .unchunked))
      else { throw CoreFailure(code: "test", message: "expected logits") }
      eval(output.logits)
      return output.logits
    }
    let uncached = try logits(input)
    let cache = NativeVLMFeatureCache()
    model.imageFeatureStore = cache
    let cold = try logits(input)
    let (again, _) = imagePrompt()
    let warm = try logits(again)
    #expect(cache.statistics.encoderRuns == 1 && cache.statistics.hits == 1 && cache.statistics.entries == 1)
    #expect(worst(warm, cold) == 0)
    #expect(worst(cold, uncached) < 1e-5)
    let other = LMInput(
      text: input.text, image: .init(pixels: pixels(THW(1, 4, 6), seed: 2), frames: [THW(1, 4, 6)]))
    let changed = try logits(other)
    #expect(cache.statistics.encoderRuns == 2 && cache.statistics.entries == 2)
    #expect(worst(changed, cold) > 1e-4)
    model.imageFeatureStore = nil
    _ = try logits(input)
    #expect(cache.statistics.encoderRuns == 2 && cache.statistics.hits == 1)
  }
}
