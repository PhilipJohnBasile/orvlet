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

/// Deterministic in-memory PLE rows for the synthetic qwen4_exp forward.
private final class CompressedCachePLETable: NativeQwen4ExpPLESource, @unchecked Sendable {
  let rowCount: Int64
  let rowDimensions: Int
  init(rows: Int64, width: Int) { rowCount = rows; rowDimensions = width }
  func gather(_ rows: [Int64]) throws -> [Float] {
    rows.flatMap { row in (0..<rowDimensions).map { Float(sin(Double(row) * 0.37 + Double($0) * 0.11)) * 0.5 } }
  }
}

/// Model-owned caches of the four new families persist through the automatic prompt-cache store
/// (plaintext or sealed, uncompressed or 8-bit affine) and continue decoding as the uninterrupted
/// cache does (specs/orvlet-engine-cache-and-reasoning.md, "Model-owned caches in cold snapshots").
@Suite(.serialized) struct NativeCompressedCachePersistenceTests {
  init() { MetalLibraryAnchor.register }

  struct Family {
    let name: String
    let vocabulary: Int
    let newCache: () throws -> [KVCache]
    let forward: ([Int32], [KVCache]) -> MLXArray
  }

  private static let prefix: [Int32] = [3, 11, 7, 25, 9, 40, 12, 14, 63, 2, 31, 8, 19]
  private static let tail: [Int32] = [5, 44, 27, 50]

  // MARK: - Families

  private func seeded(_ model: Module) -> [String: MLXArray] {
    var weights: [String: MLXArray] = [:]
    for (index, (key, tensor)) in model.parameters().flattened().enumerated() {
      if tensor.dtype == .uint32 {
        let words = (0..<tensor.size).map { UInt32(truncatingIfNeeded: ($0 &* 2_654_435_761) ^ (index &* 40_503)) }
        weights[key] = MLXArray(words, tensor.shape)
        continue
      }
      var array = MLXArray((0..<tensor.size).map { Float(sin(Double(index * 7 + $0) * 0.13)) * 0.08 }, tensor.shape)
      if key.hasSuffix("tq2_scales") { array = abs(array) + 0.02 }
      if key.hasSuffix("norm.weight") || key.hasSuffix("layernorm.weight") { array = array + 1 }
      weights[key] = tensor.dtype == array.dtype ? array : array.asType(tensor.dtype)
    }
    return weights
  }

  private func json(_ object: [String: Any]) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  }

  private func input(_ ids: [Int32]) -> MLXArray { MLXArray(ids).reshaped(1, ids.count) }

  private func deepseekV4() throws -> Family {
    let config: [String: Any] = [
      "model_type": "deepseek_v4", "vocab_size": 64, "hidden_size": 64, "num_hidden_layers": 2,
      "num_attention_heads": 2, "num_key_value_heads": 1, "head_dim": 32, "qk_rope_head_dim": 8,
      "q_lora_rank": 16, "o_groups": 2, "o_lora_rank": 8, "n_routed_experts": 4, "n_shared_experts": 1,
      "num_experts_per_tok": 2, "moe_intermediate_size": 16, "num_hash_layers": 1, "hc_mult": 2,
      "hc_sinkhorn_iters": 2, "sliding_window": 8, "compress_ratios": [0, 4], "index_n_heads": 2,
      "index_head_dim": 16, "index_topk": 4, "max_position_embeddings": 128,
    ]
    let model = try NativeDeepseekV4Model(try NativeDeepseekV4Contract(data: json(config)))
    try model.update(parameters: ModuleParameters.unflattened(seeded(model)), verify: .all)
    return Family(name: "deepseek_v4", vocabulary: 64, newCache: { try model.newCache(parameters: nil) },
      forward: { model(self.input($0), cache: $1) })
  }

  private func naiveN05() throws -> Family {
    let config: [String: Any] = [
      "model_type": "naive_n05_flash", "num_hidden_layers": 2, "hidden_size": 128, "intermediate_size": 64,
      "moe_intermediate_size": 64, "n_routed_experts": 4, "num_experts_per_tok": 2, "vocab_size": 256,
      "max_position_embeddings": 4096, "sliding_window": 8, "num_attention_heads": 2,
      "num_key_value_heads": 1, "head_dim": 64, "v_head_dim": 32, "swa_num_attention_heads": 2,
      "swa_num_key_value_heads": 2, "swa_head_dim": 64, "swa_v_head_dim": 32, "swa_rope_theta": 10000,
      "partial_rotary_factor": 0.5, "attention_value_scale": 0.707, "hybrid_layer_pattern": [0, 1],
      "moe_layer_freq": [0, 1], "index_n_heads": 2, "index_head_dim": 32, "index_top_k": 8,
    ]
    let model = try NativeNaiveN05FlashModel(try NativeNaiveN05Contract(data: json(config)))
    try model.update(parameters: ModuleParameters.unflattened(seeded(model)), verify: .all)
    return Family(name: "naive_n05_flash", vocabulary: 256, newCache: { try model.newCache(parameters: nil) },
      forward: { model(self.input($0), cache: $1) })
  }

  private func glm5Next() throws -> Family {
    let linear: [String: Any] = [
      "num_heads": 2, "head_dim": 32, "short_conv_kernel_size": 4, "gate_lower_bound": -5.0,
      "kda_layers": [0, 2], "full_attn_layers": [1],
    ]
    let text: [String: Any] = [
      "model_type": "glm5_next_text", "hidden_size": 64, "num_hidden_layers": 3, "intermediate_size": 64,
      "vocab_size": 64, "max_position_embeddings": 4096, "rms_norm_eps": 1e-5, "num_attention_heads": 2,
      "num_key_value_heads": 2, "q_lora_rank": 32, "kv_lora_rank": 32, "qk_nope_head_dim": 16,
      "qk_rope_head_dim": 0, "mla_use_nope": true, "v_head_dim": 16, "index_n_heads": 2, "index_head_dim": 16,
      "index_topk": 8, "index_kpool": 4, "index_kpool_compress": true, "index_kpool_always_select_tail": true,
      "n_routed_experts": 8, "num_experts_per_tok": 2, "moe_intermediate_size": 32, "n_shared_experts": 1,
      "routed_scaling_factor": 2.5, "norm_topk_prob": true, "scoring_func": "sigmoid", "topk_method": "noaux_tc",
      "n_group": 1, "topk_group": 1, "mhc": true, "hc_mult": 2, "hc_sinkhorn_iters": 3, "hc_eps": 1e-6,
      "swiglu_limit": 10.0, "first_k_dense_replace": 1, "num_nextn_predict_layers": 1,
      "tie_word_embeddings": false,
      "layer_types": ["linear_attention", "deepseek_sparse_attention", "linear_attention"],
      "mlp_layer_types": ["dense", "sparse", "sparse"], "linear_attn_config": linear,
    ]
    let root: [String: Any] = [
      "model_type": "glm5_next", "architectures": ["Glm5NextForConditionalGeneration"], "text_config": text,
      "vision_config": ["depth": 2, "hidden_size": 32], "tie_word_embeddings": false,
    ]
    let model = try NativeGlm5NextModel(try NativeGlm5NextContract(data: json(root)))
    try model.update(parameters: ModuleParameters.unflattened(seeded(model)), verify: .all)
    return Family(name: "glm5_next", vocabulary: 64, newCache: { try model.newCache(parameters: nil) },
      forward: { model(self.input($0), cache: $1) })
  }

  private func qwen4Exp() throws -> Family {
    let text: [String: Any] = [
      "model_type": "qwen4_exp_text", "dtype": "float32", "mamba_ssm_dtype": "float32", "hidden_size": 64,
      "num_hidden_layers": 2, "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 16,
      "linear_num_key_heads": 2, "linear_num_value_heads": 4, "linear_key_head_dim": 32,
      "linear_value_head_dim": 16, "linear_conv_kernel_dim": 4, "num_experts": 8, "num_experts_per_tok": 2,
      "moe_intermediate_size": 32, "shared_expert_intermediate_size": 32, "rms_norm_eps": 1e-6,
      "vocab_size": 64, "max_position_embeddings": 4096, "hc_count": 4, "hc_lowrank": 8,
      "layer_types": ["linear_attention", "full_attention"], "ple_layer_ids": [1], "ple_embed_dim": 64,
      "ple_conv_kernel_size": 3, "ngram_size": 3, "heads_per_ngram": 2, "ngram_vocab_size_base": 101,
      "make_ngram_vocab_size_divisible_by": 128, "split_ngram_parts": 2, "seed": 1234, "indexer_n_heads": 2,
      "indexer_kv_heads": 1, "indexer_head_dim": 16, "indexer_budget": 8, "indexer_compress_ratio": 4,
      "output_gate_type": "sigmoid", "eos_token_id": 7, "mtp_num_hidden_layers": 1,
      "rope_parameters": [
        "rope_type": "default", "rope_theta": 10_000, "partial_rotary_factor": 0.5,
        "mrope_section": [2, 1, 1], "mrope_interleaved": true,
      ],
    ]
    let root: [String: Any] = [
      "model_type": "qwen4_exp", "architectures": ["Qwen4ExpForConditionalGeneration"],
      "tie_word_embeddings": false, "text_config": text,
      "vision_config": ["model_type": "qwen4_exp", "depth": 2, "hidden_size": 32],
    ]
    let c = try NativeQwen4ExpContract(data: json(root))
    var tables: [Int: any NativeQwen4ExpPLESource] = [:]
    if let ple = c.ple {
      for (slot, layer) in ple.decoderLayers.enumerated() {
        let layout = NativeQwen4ExpPLELayout(ple, vocabulary: c.vocabularySize, pleIndex: slot)
        tables[layer] = CompressedCachePLETable(rows: layout.paddedRows, width: ple.rowDimensions)
      }
    }
    let model = try NativeQwen4ExpModel(c, tables: tables)
    try model.update(parameters: ModuleParameters.unflattened(seeded(model)), verify: .all)
    return Family(name: "qwen4_exp", vocabulary: 64, newCache: { try model.newCache(parameters: nil) },
      forward: { model(self.input($0), cache: $1) })
  }

  // MARK: - Store plumbing

  private func makeStore() throws -> (AutomaticPromptCacheStore, URL) {
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-compressed-cache-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    return (AutomaticPromptCacheStore(stateDirectory: state, readAvailableCapacity: { _ in Int64(1) << 42 }), state)
  }

  private func context(_ store: AutomaticPromptCacheStore, _ governor: EngineGovernor, _ family: Family,
    compression: NativeCachePersistenceCodec.Compression, sealing: PromptCacheSealingKey? = nil,
    layout: [String]? = nil) -> NativeAutomaticPromptCache.Context {
    .init(store: store, core: governor, cacheKey: "\(family.name)/upstream/compressed", modelIdentity: family.name,
      cacheMode: "upstream", cost: KVCacheCost(bytesPerToken: 1 << 16), contextTokens: 4096,
      vocabularySize: family.vocabulary, sealing: sealing, coldCompression: compression, cacheLayout: layout)
  }

  private var tokens: [Int] { Self.prefix.map(Int.init) }

  /// Prefills a fresh cache and saves it through the hot store's committed entry into the cold tier.
  private func persist(_ family: Family, _ context: NativeAutomaticPromptCache.Context,
    partition: PromptCachePartition, governor: EngineGovernor) async throws -> URL {
    let cache = try family.newCache()
    let logits = family.forward(Self.prefix, cache)
    eval(logits)
    let row = logits[0..., (Self.prefix.count - 1)..., 0...]
    let boundary = try #require(NativePromptBoundaryRow(row, schedule: .standard(tokens: tokens.count)))
    let reuse = NativePromptReuse()
    let admission = reuse.begin(partition: partition)
    _ = reuse.take(admission: admission, key: context.cacheKey, partition: partition, prompt: tokens)
    #expect(reuse.stage(admission: admission, key: context.cacheKey, partition: partition, prompt: tokens,
      cache: cache, boundary: boundary))
    #expect(reuse.commit(reserve: CacheAndReasoningTests.reserve(governor)))
    let saved = await NativeAutomaticPromptCache.persist(context: context, partition: partition,
      admission: admission, entry: reuse.retained(partition), reuse: reuse)
    #expect(saved, "\(family.name) snapshot was saved")
    return try #require(try context.store.existing(context.identity(partition: partition, role: .main)))
  }

  /// The restore path's own reader: authenticate, inspect, load and decode.
  private func load(_ context: NativeAutomaticPromptCache.Context, partition: PromptCachePartition) throws -> [KVCache] {
    let identity = context.identity(partition: partition, role: .main)
    let url = try #require(try context.store.existing(identity))
    let schedule = try #require(NativePromptSchedule.standard(tokens: tokens.count))
    let box = try NativeAutomaticPromptCache.loadSnapshot(context: context, identity: identity, role: .main,
      partition: partition, url: url, prompt: tokens, currentScheduleEncoded: schedule.encoded,
      currentScheduleTokens: tokens.count)
    return try #require(box).value.cache
  }

  private func decode(_ family: Family, _ cache: [KVCache]) -> [MLXArray] {
    Self.tail.map { token in
      let out = family.forward([token], cache)
      eval(out)
      return out
    }
  }

  private func worst(_ got: [MLXArray], _ want: [MLXArray]) -> Float {
    var worst: Float = 0
    for (g, w) in zip(got, want) {
      #expect(g.shape == w.shape)
      for (x, y) in zip(g.asType(.float32).asArray(Float.self), w.asType(.float32).asArray(Float.self)) {
        guard x.isFinite else { return .infinity }
        worst = max(worst, abs(x - y) / max(1, abs(y)))
      }
    }
    return worst
  }

  // MARK: - Round trip

  /// `tolerance` bounds the 8-bit restore; exact restores are always compared at zero.
  private func roundTrip(_ family: Family, tolerance: Float = 1e-2) async throws {
    let (store, state) = try makeStore()
    defer { try? FileManager.default.removeItem(at: state) }
    let governor = EngineGovernor(observeSystem: false)

    let reference = try family.newCache()
    eval(family.forward(Self.prefix, reference))
    let layout = try NativeCachePersistenceCodec.layout(reference)
    let want = decode(family, reference)

    var sizes: [NativeCachePersistenceCodec.Compression: UInt64] = [:]
    for compression in [NativeCachePersistenceCodec.Compression.none, .affine8] {
      let partition = PromptCachePartition(key: "\(family.name)-\(compression.rawValue)", salt: nil)
      let ctx = context(store, governor, family, compression: compression, layout: layout)
      let url = try await persist(family, ctx, partition: partition, governor: governor)
      sizes[compression] = try #require(try FileManager.default.attributesOfItem(atPath: url.path)[.size] as? UInt64)
      let quantizedArrays = PromptCacheSlots.readMetadata(url).filter {
        $0.key.hasPrefix(NativeCachePersistenceCodec.layerKeyPrefix) && $0.value.contains(#""e":"q8""#)
      }.count
      #expect((quantizedArrays > 0) == (compression == .affine8), "\(family.name) q8 layers: \(quantizedArrays)")
      let restored = try load(ctx, partition: partition)
      #expect(try NativeCachePersistenceCodec.layout(restored) == layout)
      #expect(restored.allSatisfy { $0.offset == Self.prefix.count })
      let error = worst(decode(family, restored), want)
      if compression == .none {
        #expect(error == 0, "\(family.name) uncompressed restore is exact (worst \(error))")
      } else {
        let scale = want.map { abs($0).max().item(Float.self) }.max() ?? 0
        #expect(error <= tolerance, "\(family.name) 8-bit restore stays within \(tolerance) (worst \(error), max |logit| \(scale))")
      }

      // A different compression setting or cache layout refuses the snapshot instead of using it.
      let other: NativeCachePersistenceCodec.Compression = compression == .none ? .affine8 : .none
      #expect(throws: (any Error).self) {
        _ = try load(context(store, governor, family, compression: other, layout: layout), partition: partition)
      }
      var foreign = layout
      foreign[foreign.count - 1] = "KVCacheSimple"
      #expect(throws: (any Error).self) {
        _ = try load(context(store, governor, family, compression: compression, layout: foreign), partition: partition)
      }
    }
    let plain = try #require(sizes[.none]), compressed = try #require(sizes[.affine8])
    #expect(compressed < plain, "\(family.name) compressed \(compressed) < uncompressed \(plain) bytes")
  }

  @Test func deepseekV4RoundTripsThroughTheColdTier() async throws { try await roundTrip(deepseekV4()) }
  /// Measured, not tuned away: this synthetic model's value rows reach |v| ~ 7.4 while its logits
  /// stay below 1, so the 8-bit step (~0.058 per group) shows up as ~3e-2 absolute logit error.
  /// The spec records this family's 8-bit bound separately (4e-2) rather than claiming 1e-2.
  @Test func naiveN05RoundTripsThroughTheColdTier() async throws { try await roundTrip(naiveN05(), tolerance: 4e-2) }
  @Test func glm5NextRoundTripsThroughTheColdTier() async throws { try await roundTrip(glm5Next()) }
  @Test func qwen4ExpRoundTripsThroughTheColdTier() async throws { try await roundTrip(qwen4Exp()) }

  // MARK: - Refusals

  /// Rewrites one byte run of the plaintext snapshot header in place (same length).
  private func tamper(_ url: URL, replacing old: String, with new: String) throws {
    var bytes = try Data(contentsOf: url)
    let range = try #require(bytes.range(of: Data(old.utf8)))
    bytes.replaceSubrange(range, with: Data(new.utf8))
    try bytes.write(to: url)
  }

  @Test func tamperedDescriptorsAndGeometryAreRefused() async throws {
    let family = try deepseekV4()
    let (store, state) = try makeStore()
    defer { try? FileManager.default.removeItem(at: state) }
    let governor = EngineGovernor(observeSystem: false)
    // Each edit keeps the file well formed and the same length; each must refuse, not corrupt.
    let edits: [(String, String)] = [
      // The identity tag no longer matches the geometry.
      ("cr=4:sw=8", "cr=4:sw=9"),
      // The descriptor's compress ratio changed (the descriptor is escaped JSON inside the header).
      (#"\"dsv4_cache_v1\",\"4\""#, #"\"dsv4_cache_v1\",\"2\""#),
      // An unknown layer kind.
      (#"\"kind\":\"dsv4\""#, #"\"kind\":\"mamb\""#),
      // An offset that disagrees with the arrays and the token count.
      (#"\"offset\":13"#, #"\"offset\":12"#),
    ]
    for (index, edit) in edits.enumerated() {
      let partition = PromptCachePartition(key: "tamper-\(index)", salt: nil)
      let ctx = context(store, governor, family, compression: .none)
      let url = try await persist(family, ctx, partition: partition, governor: governor)
      try tamper(url, replacing: edit.0, with: edit.1)
      #expect(throws: (any Error).self, "edit \(edit.0)") { _ = try load(ctx, partition: partition) }
      // The full restore path treats it as a miss and removes the file.
      let reuse = NativePromptReuse()
      let restored = await NativeAutomaticPromptCache.restore(context: ctx, role: .main, partition: partition,
        admission: reuse.begin(partition: partition), prompt: tokens,
        schedule: .standard(tokens: tokens.count), reuse: reuse)
      #expect(!restored)
      #expect(try store.existing(ctx.identity(partition: partition, role: .main)) == nil)
    }
  }

  @Test func sealedCompressedSnapshotRoundTripsAndRefusesAChangedByte() async throws {
    let family = try glm5Next()
    let (store, state) = try makeStore()
    defer { try? FileManager.default.removeItem(at: state) }
    let governor = EngineGovernor(observeSystem: false)
    let key = try #require(PromptCacheSealingKey(keyId: "a1b2c3d4e5f60718",
      key: SymmetricKey(data: Data(repeating: 0x5a, count: 32))))
    let reference = try family.newCache()
    eval(family.forward(Self.prefix, reference))
    let want = decode(family, reference)
    let partition = PromptCachePartition(key: "sealed-compressed", salt: nil)
    let ctx = context(store, governor, family, compression: .affine8, sealing: key)
    let url = try await persist(family, ctx, partition: partition, governor: governor)
    #expect(url.pathExtension == "sealed")
    #expect(try Data(contentsOf: url).range(of: Data("orvlet.cache.".utf8)) == nil, "no plaintext descriptor on disk")
    #expect(worst(decode(family, try load(ctx, partition: partition)), want) <= 1e-2)

    var bytes = try Data(contentsOf: url)
    bytes[bytes.count - 40] ^= 0x01
    try bytes.write(to: url)
    #expect(throws: (any Error).self) { _ = try load(ctx, partition: partition) }
  }

  @Test func unsupportedCacheTypesAreRefusedAtEncode() {
    // A live-quantized upstream cache has no reviewed carrier layout; it is never re-quantized.
    #expect(throws: (any Error).self) {
      _ = try NativeCachePersistenceCodec.encode([QuantizedKVCache()], compression: .none)
    }
  }
}
