// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// The preallocated full-history cache must return exactly what plain
/// concatenation returns, across step boundaries, trims, copies and restores.
@Suite(.serialized)
struct NativeNaiveN05CacheTests {
  init() { MetalLibraryAnchor.register }

  private func rows(_ count: Int, seed: Int, depth: Int, heads: Int, dtype: DType) -> MLXArray {
    MLXArray((0..<(heads * count * depth)).map { Float(($0 * 7 + seed * 131) % 997) / 997 })
      .reshaped(1, heads, count, depth).asType(dtype)
  }

  @Test func fullCacheMatchesConcatenationAcrossSteps() throws {
    try Device.withDefaultDevice(.cpu) {
      let cache = NativeNaiveN05Cache(window: nil, requiresIndexer: true)
      var k: MLXArray?, v: MLXArray?, x: MLXArray?
      // Prefill-sized chunk, then single-token steps across the 256 and 512 boundaries.
      let lengths = [300] + Array(repeating: 1, count: 230) + [17]
      for (i, n) in lengths.enumerated() {
        let nk = rows(n, seed: i, depth: 192, heads: 4, dtype: .bfloat16)
        let nv = rows(n, seed: i + 1000, depth: 128, heads: 4, dtype: .bfloat16)
        let nx = rows(n, seed: i + 2000, depth: 128, heads: 1, dtype: .float32)
        k = k.map { concatenated([$0, nk], axis: 2) } ?? nk
        v = v.map { concatenated([$0, nv], axis: 2) } ?? nv
        x = x.map { concatenated([$0, nx], axis: 2) } ?? nx
        let got = try cache.append(keys: nk, values: nv, indexer: nx)
        eval(got.0, got.1, got.2!)
        #expect(got.0.shape == k!.shape && got.1.shape == v!.shape && got.2!.shape == x!.shape)
        #expect(arrayEqual(got.0, k!).item(Bool.self))
        #expect(arrayEqual(got.1, v!).item(Bool.self))
        #expect(arrayEqual(got.2!, x!).item(Bool.self))
      }
      let total = lengths.reduce(0, +)
      #expect(cache.offset == total && cache.keyOffset == 0)
      #expect(cache.state.allSatisfy { $0.dim(2) == total })

      // Trim then append overwrites the trimmed rows.
      #expect(cache.trim(5) == 5)
      let nk = rows(2, seed: 9, depth: 192, heads: 4, dtype: .bfloat16)
      let nv = rows(2, seed: 10, depth: 128, heads: 4, dtype: .bfloat16)
      let nx = rows(2, seed: 11, depth: 128, heads: 1, dtype: .float32)
      let trimmed = try cache.append(keys: nk, values: nv, indexer: nx)
      let expectedK = concatenated([k![0..., 0..., ..<(total - 5), 0...], nk], axis: 2)
      #expect(arrayEqual(trimmed.0, expectedK).item(Bool.self))

      // Copies and restored state are independent of later writes.
      let copy = cache.copy() as! NativeNaiveN05Cache
      let restored = NativeNaiveN05Cache(window: nil, requiresIndexer: true)
      restored.metaState = cache.metaState
      restored.state = cache.state
      _ = try cache.append(keys: nk, values: nv, indexer: nx)
      for other in [copy, restored] {
        #expect(other.offset == total - 3)
        #expect(arrayEqual(other.state[0], expectedK).item(Bool.self))
        let next = try other.append(keys: nk, values: nv, indexer: nx)
        #expect(arrayEqual(next.0, concatenated([expectedK, nk], axis: 2)).item(Bool.self))
      }
    }
  }

  @Test func slidingCacheKeepsWindowRows() throws {
    try Device.withDefaultDevice(.cpu) {
      let cache = NativeNaiveN05Cache(window: 8, requiresIndexer: false)
      var k: MLXArray?
      for (i, n) in [5, 1, 1, 4, 1].enumerated() {
        let nk = rows(n, seed: i, depth: 192, heads: 2, dtype: .float32)
        let nv = rows(n, seed: i + 50, depth: 128, heads: 2, dtype: .float32)
        let full = k.map { concatenated([$0, nk], axis: 2) } ?? nk
        let got = try cache.append(keys: nk, values: nv, indexer: nil)
        #expect(arrayEqual(got.0, full).item(Bool.self))
        k = full[0..., 0..., max(0, full.dim(2) - 7)..., 0...]
        #expect(arrayEqual(cache.state[0], k!).item(Bool.self))
        #expect(cache.keyOffset == cache.offset - k!.dim(2))
      }
    }
  }

  /// The iterator entry (all-true padding: direct positions, no causal/window
  /// mask on single-token steps) equals the general padded entry bit for bit.
  @Test func decodeEntryMatchesPaddedEntry() throws {
    try Device.withDefaultDevice(.cpu) {
      let config: [String: Any] = [
        "model_type": "naive_n05_flash",
        "num_hidden_layers": 3, "hidden_size": 128, "intermediate_size": 64,
        "moe_intermediate_size": 64, "n_routed_experts": 4, "num_experts_per_tok": 2,
        "vocab_size": 64, "max_position_embeddings": 4096, "sliding_window": 6,
        "num_attention_heads": 4, "num_key_value_heads": 1, "head_dim": 192, "v_head_dim": 128,
        "swa_num_attention_heads": 4, "swa_num_key_value_heads": 2, "swa_head_dim": 192,
        "swa_v_head_dim": 128, "swa_rope_theta": 10000,
        "partial_rotary_factor": 0.334, "attention_value_scale": 0.707,
        "hybrid_layer_pattern": [0, 1, 1], "moe_layer_freq": [0, 1, 1],
        "index_n_heads": 2, "index_head_dim": 128, "index_top_k": 5,
      ]
      let contract = try NativeNaiveN05Contract(data: JSONSerialization.data(withJSONObject: config))
      let model = try NativeNaiveN05FlashModel(contract)
      var key = MLXRandom.key(7)
      let randomized = model.parameters().flattened().map { name, value -> (String, MLXArray) in
        let (a, b) = MLXRandom.split(key: key)
        key = a
        return (name, (MLXRandom.normal(value.shape, key: b) * 0.2).asType(value.dtype))
      }
      model.update(parameters: ModuleParameters.unflattened(randomized))
      eval(model)
      let fast = try model.newCache(parameters: nil)
      let general = try model.newCache(parameters: nil).map { $0 as! NativeNaiveN05Cache }
      let prompt = MLXArray((0..<9).map { Int32(($0 * 13) % 64) }).reshaped(1, 9)
      var steps: [MLXArray] = [prompt]
      steps += (0..<8).map { MLXArray([Int32(($0 * 29 + 3) % 64)]).reshaped(1, 1) }
      for tokens in steps {
        let past = general[0].offset
        let a = model(tokens, cache: fast)
        let b = try model(
          tokens, padding: MLXArray.ones([1, past + tokens.dim(1)], dtype: .bool),
          positions: nil, cache: general)
        eval(a, b)
        #expect(a.shape == b.shape)
        #expect(arrayEqual(a, b).item(Bool.self), "offset \(past)")
      }
    }
  }
}
