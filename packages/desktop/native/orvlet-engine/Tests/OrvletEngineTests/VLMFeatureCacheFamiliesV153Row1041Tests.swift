// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The tiny model configurations are adapted from mlx-swift-lm's MLXLMTests
// (Copyright © 2026 Apple Inc., MIT); see THIRD-PARTY-NOTICES.md.

import Foundation
import MLX
import MLXLMCommon
import MLXVLM
import Testing
@testable import OrvletEngine

/// Each patched MLXVLM family routes its real `prepare` media path through the engine-owned
/// feature cache (specs/orvlet-engine-vlm-feature-cache-v153-row-1041.md). Tiny random-weight
/// models built through the VLM registry; no download.
@Suite(.serialized) struct VLMFeatureCacheFamiliesV153Row1041Tests {
  init() { MetalLibraryAnchor.register }

  struct Case: Sendable {
    let family: String
    let json: String
    let tokens: [Int32]
    let image: @Sendable (Float) -> LMInput.ProcessedImage
  }

  /// One Qwen image: grid (1, 4, 4) of 16 x 16 patches, two temporal frames, merge 2 -> 4 tokens.
  static func qwenImage(_ seed: Float) -> LMInput.ProcessedImage {
    let width = 3 * 2 * 16 * 16
    return .init(pixels: MLXArray((0..<(16 * width)).map { sin(Float($0) * 0.37 + seed) }, [16, width]),
      frames: [THW(1, 4, 4)])
  }

  static let qwenTokens: [Int32] = [1, 2, 3, 4, 5, 502, 500, 500, 500, 500, 503, 6, 7, 8]

  static let qwen3Vision = """
    "vision_config": {
      "model_type": "qwen3_vl", "depth": 2, "hidden_size": 32, "intermediate_size": 64,
      "out_hidden_size": 64, "num_heads": 2, "patch_size": 16, "spatial_merge_size": 2,
      "temporal_patch_size": 2, "num_position_embeddings": 64, "deepstack_visual_indexes": [0, 1]
    }
    """

  static let cases: [Case] = [
    Case(family: "qwen2_vl", json: """
      {
        "model_type": "qwen2_vl", "hidden_size": 64, "num_hidden_layers": 2, "intermediate_size": 128,
        "num_attention_heads": 4, "num_key_value_heads": 2, "rms_norm_eps": 1e-6, "vocab_size": 512,
        "max_position_embeddings": 4096, "rope_theta": 1000000.0, "rope_traditional": false,
        "tie_word_embeddings": false, "image_token_id": 500, "video_token_id": 501,
        "rope_scaling": { "type": "mrope", "mrope_section": [2, 3, 3] },
        "vision_config": {
          "depth": 2, "embed_dim": 32, "hidden_size": 64, "num_heads": 2, "patch_size": 16,
          "mlp_ratio": 2.0, "spatial_patch_size": 16, "spatial_merge_size": 2,
          "temporal_patch_size": 2, "in_channels": 3
        }
      }
      """, tokens: qwenTokens, image: qwenImage),
    Case(family: "qwen2_5_vl", json: """
      {
        "model_type": "qwen2_5_vl", "hidden_size": 64, "num_hidden_layers": 2, "intermediate_size": 128,
        "num_attention_heads": 4, "num_key_value_heads": 2, "rms_norm_eps": 1e-6, "vocab_size": 512,
        "max_position_embeddings": 4096, "rope_theta": 1000000.0, "rope_traditional": false,
        "tie_word_embeddings": false, "sliding_window": 32768, "use_sliding_window": false,
        "max_window_layers": 2, "image_token_id": 500, "video_token_id": 501,
        "vision_start_token_id": 502, "vision_end_token_id": 503, "vision_token_id": 504,
        "rope_scaling": { "type": "mrope", "mrope_section": [2, 3, 3] },
        "vision_config": {
          "depth": 2, "hidden_size": 32, "intermediate_size": 64, "out_hidden_size": 64,
          "num_heads": 2, "patch_size": 16, "spatial_patch_size": 16, "spatial_merge_size": 2,
          "temporal_patch_size": 2, "window_size": 64, "fullatt_block_indexes": [1],
          "tokens_per_second": 2, "in_chans": 3
        }
      }
      """, tokens: qwenTokens, image: qwenImage),
    Case(family: "qwen3_vl", json: """
      {
        "model_type": "qwen3_vl", "image_token_id": 500, "video_token_id": 501,
        "vision_start_token_id": 502, "vision_end_token_id": 503, "vocab_size": 512,
        "text_config": {
          "model_type": "qwen3_vl", "hidden_size": 64, "num_hidden_layers": 4, "intermediate_size": 128,
          "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 16, "vocab_size": 512,
          "max_position_embeddings": 4096, "rms_norm_eps": 1e-6, "rope_theta": 100000.0,
          "rope_scaling": { "type": "default", "mrope_section": [4, 2, 2] }
        },
      \(qwen3Vision)
      }
      """, tokens: qwenTokens, image: qwenImage),
    Case(family: "qwen3_vl_moe", json: """
      {
        "model_type": "qwen3_vl_moe", "image_token_id": 500, "video_token_id": 501,
        "vision_start_token_id": 502, "vision_end_token_id": 503, "vocab_size": 512,
        "text_config": {
          "model_type": "qwen3_vl_moe", "hidden_size": 64, "num_hidden_layers": 2, "intermediate_size": 128,
          "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 16, "vocab_size": 512,
          "num_experts": 2, "num_experts_per_tok": 1, "decoder_sparse_step": 1, "mlp_only_layers": [],
          "moe_intermediate_size": 32, "rms_norm_eps": 1e-6, "rope_theta": 100000.0,
          "max_position_embeddings": 4096, "tie_word_embeddings": false,
          "rope_scaling": { "rope_type": "default", "mrope_section": [4, 2, 2] }
        },
      \(qwen3Vision)
      }
      """, tokens: qwenTokens, image: qwenImage),
    Case(family: "qwen3_5", json: """
      {
        "model_type": "qwen3_5", "image_token_id": 500, "video_token_id": 501,
        "vision_start_token_id": 502, "vision_end_token_id": 503, "vocab_size": 512,
        "text_config": {
          "model_type": "qwen3_5", "hidden_size": 64, "num_hidden_layers": 4, "intermediate_size": 128,
          "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 32, "vocab_size": 512,
          "full_attention_interval": 2, "linear_num_value_heads": 4, "linear_num_key_heads": 2,
          "linear_key_head_dim": 32, "linear_value_head_dim": 32, "linear_conv_kernel_dim": 4,
          "max_position_embeddings": 4096,
          "rope_parameters": {
            "type": "default", "mrope_section": [8, 4, 4], "rope_theta": 100000.0, "partial_rotary_factor": 1.0
          }
        },
        "vision_config": {
          "model_type": "qwen3_vl", "depth": 2, "hidden_size": 32, "intermediate_size": 64,
          "out_hidden_size": 64, "num_heads": 2, "patch_size": 16, "spatial_merge_size": 2,
          "temporal_patch_size": 2, "num_position_embeddings": 64
        }
      }
      """, tokens: qwenTokens, image: qwenImage),
    Case(family: "gemma3", json: """
      {
        "model_type": "gemma3", "mm_tokens_per_image": 4,
        "text_config": {
          "model_type": "gemma3_text", "hidden_size": 32, "num_hidden_layers": 6, "intermediate_size": 64,
          "sliding_window": 16, "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 16,
          "query_pre_attn_scalar": 16
        },
        "vision_config": {
          "model_type": "siglip_vision_model", "num_hidden_layers": 1, "hidden_size": 16,
          "intermediate_size": 32, "num_attention_heads": 2, "patch_size": 4, "image_size": 16
        }
      }
      """, tokens: [2, 5, 262144, 262144, 262144, 262144, 7],
      image: { seed in .init(pixels: MLXArray((0..<(3 * 16 * 16)).map { sin(Float($0) * 0.11 + seed) }, [1, 3, 16, 16])) }),
    Case(family: "gemma4", json: """
      {
        "model_type": "gemma4", "image_token_id": 100,
        "text_config": {
          "hidden_size": 32, "num_hidden_layers": 2, "intermediate_size": 64,
          "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 16,
          "global_head_dim": 32, "vocab_size": 200, "vocab_size_per_layer_input": 200,
          "num_kv_shared_layers": 0, "hidden_size_per_layer_input": 8,
          "sliding_window": 16, "sliding_window_pattern": 2, "max_position_embeddings": 512
        },
        "vision_config": {
          "num_hidden_layers": 1, "hidden_size": 16, "intermediate_size": 32,
          "num_attention_heads": 2, "head_dim": 8, "patch_size": 4,
          "default_output_length": 4, "pooling_kernel_size": 1, "position_embedding_size": 8
        }
      }
      """, tokens: [5, 6, 100, 100, 100, 100, 7, 8],
      image: { seed in .init(pixels: MLXArray((0..<192).map { sin(Float($0) * 0.21 + seed) }, [1, 3, 8, 8])) }),
  ]

  private func lastLogits(_ model: any LanguageModel, _ tokens: [Int32], _ image: LMInput.ProcessedImage) throws -> MLXArray {
    let input = LMInput(text: .init(tokens: MLXArray(tokens).reshaped(1, -1)), image: image)
    guard case .logits(let output) = try model.prepare(
      input, cache: try model.newCache(parameters: nil), state: nil, prefill: .init(stepSize: 1024))
    else { throw CoreFailure(code: "test", message: "expected logits") }
    let last = output.logits[0..., -1, 0...].asType(.float32)
    eval(last)
    return last
  }

  private func maxDifference(_ a: MLXArray, _ b: MLXArray) -> Float { abs(a - b).max().item(Float.self) }

  @Test(arguments: cases.map(\.family))
  func patchedFamilyReusesProjectedFeatures(family: String) async throws {
    let item = try #require(Self.cases.first { $0.family == family })
    let created = try await VLMTypeRegistry.shared.createModel(
      configuration: Data(item.json.utf8), modelType: family)
    let model = try #require(created as? any LanguageModel & VLMImageFeatureStoreAttaching,
      "\(family) does not adopt the feature-store contract")

    let uncached = try lastLogits(model, item.tokens, item.image(0.5))
    let cache = NativeVLMFeatureCache()
    model.imageFeatureStore = cache
    let cold = try lastLogits(model, item.tokens, item.image(0.5))
    // A separately built image with the same pixels.
    let warm = try lastLogits(model, item.tokens, item.image(0.5))
    let afterWarm = cache.statistics
    #expect(afterWarm.encoderRuns == 1 && afterWarm.hits == 1 && afterWarm.entries == 1, "\(family): \(afterWarm)")
    #expect(maxDifference(warm, cold) == 0, "\(family): cached logits differ")
    #expect(maxDifference(cold, uncached) < 1e-4, "\(family): cache-path logits differ from the store-free path")

    let changed = try lastLogits(model, item.tokens, item.image(2.0))
    #expect(cache.statistics.encoderRuns == 2 && cache.statistics.entries == 2)
    #expect(maxDifference(changed, cold) > 0, "\(family): changed pixels did not change the logits")

    model.imageFeatureStore = nil
    _ = try lastLogits(model, item.tokens, item.image(0.5))
    #expect(cache.statistics.encoderRuns == 2 && cache.statistics.hits == 1)
    print("vlm feature cache family:", family, "bytes:", cache.statistics.bytes,
      "cold-vs-uncached:", maxDifference(cold, uncached))
  }

  /// Qwen3-VL stores its DeepStack layers with the hidden states: the entry holds three arrays.
  @Test func deepStackLayersAreStoredWithTheHiddenStates() async throws {
    let item = try #require(Self.cases.first { $0.family == "qwen3_vl" })
    let created = try await VLMTypeRegistry.shared.createModel(
      configuration: Data(item.json.utf8), modelType: "qwen3_vl")
    let model = try #require(created as? any LanguageModel & VLMImageFeatureStoreAttaching)
    final class Recorder: VLMImageFeatureStore, @unchecked Sendable {
      var counts: [Int] = []
      func featureArrays(
        pixels: MLXArray, context: String, featureDType: DType, compute: () throws -> [MLXArray]
      ) rethrows -> [MLXArray] {
        let arrays = try compute()
        counts.append(arrays.count)
        #expect(context == "qwen3_vl:1x4x4")
        return arrays
      }
    }
    let recorder = Recorder()
    model.imageFeatureStore = recorder
    _ = try lastLogits(model, item.tokens, item.image(0.5))
    #expect(recorder.counts == [3])
  }
}
