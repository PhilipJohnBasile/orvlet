// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 1692 (specs/orvlet-engine-deepinfer-rows-1691-1694.md): the `deepseek_v41` contract and
/// refusal matrix, Engram hashing and memory-mapped tables with prefetch, YOCO truncation and the
/// synthetic small V4.1 model. No checkpoint and no reference implementation are used.
@Suite(.serialized) struct NativeDeepseekV41Row1692Tests {
  init() { MetalLibraryAnchor.register }

  static func config(_ edit: (inout [String: Any]) -> Void = { _ in }) -> Data {
    var text: [String: Any] = [
      "num_hidden_layers": 6, "hidden_size": 64, "vocab_size": 1000, "sliding_window": 128,
      "compress_ratios": [0, 1, 2, 1, 0, 2, 0], "num_nextn_predict_layers": 1,
      "kv_source_layer_ids": [0, 1, 1, 3, 3, 5], "index_source_layer_ids": [0, 1, 1, 3, 3, 5],
      "candidate_source_layer_id": 3, "candidate_topk_blocks": 8, "candidate_block_size": 64,
      "n_prefill_layer": 4, "yoco_swa_share_hidden": true,
      "engram_layer_ids": [1, 3], "engram_num_embeddings": 4096, "engram_max_ngram_size": 3, "engram_n_heads": 4,
      "engram_head_dim": 16, "engram_vocab_size": 1000, "engram_compressed_vocab_size": 600, "engram_pad_token_id": 0,
      "dspark_block_size": 6, "dspark_noise_token_id": 5, "dspark_target_layer_ids": [1, 3, 5], "dspark_markov_rank": 8,
    ]
    edit(&text)
    return try! JSONSerialization.data(withJSONObject: ["model_type": "deepseek_v41", "text_config": text])
  }

  @Test func contractDecodesAndPricesOnlyKVHoldingLayers() throws {
    let contract = try NativeDeepseekV41Contract.decode(Self.config())
    #expect(contract.consumerLayers == [4, 5])
    #expect(contract.kvHoldingLayers == [0, 1, 3], "layers 2 and 4 reuse earlier KV; 4 and 5 are YOCO consumers")
    #expect(contract.kvBytesPerToken(bytesPerLayerToken: 100) == 400, "three source layers plus one shared consumer KV")
    #expect(contract.engram?.layerIDs == [1, 3])
    #expect(contract.dspark?.blockSize == 6)
  }

  @Test func engramAcceptsPerLayerEmbeddingCountsAndRejectsInvalidArrays() throws {
    // Row 2293: the published two-table geometry decodes, validates and prices the mapped bytes.
    let contract = try NativeDeepseekV41Contract.decode(Self.config {
      $0["engram_num_embeddings"] = [384_006_168, 384_016_682]
    })
    let engram = try #require(contract.engram)
    #expect(engram.numEmbeddings == [384_006_168, 384_016_682])
    #expect(engram.mappedBytes == UInt64(384_006_168 + 384_016_682) * 4 * 16 * 4)
    // A single-element list still broadcasts to every Engram layer (the legacy scalar behavior).
    let broadcast = try NativeDeepseekV41Contract.decode(Self.config { $0["engram_num_embeddings"] = [4096] })
    #expect(broadcast.engram?.numEmbeddings == [4096, 4096])
    // Invalid arrays are refused cleanly: empty, non-positive and mismatched.
    for (name, edit) in [
      ("empty", { (c: inout [String: Any]) in c["engram_num_embeddings"] = [Int]() }),
      ("zero", { (c: inout [String: Any]) in c["engram_num_embeddings"] = [0] }),
      ("negative", { (c: inout [String: Any]) in c["engram_num_embeddings"] = [-1] }),
      ("mismatched", { (c: inout [String: Any]) in c["engram_num_embeddings"] = [1, 2, 3] }),
    ] as [(String, (inout [String: Any]) -> Void)] {
      #expect(throws: CoreFailure.self, "\(name) engram_num_embeddings is refused") {
        try NativeDeepseekV41Contract.decode(Self.config(edit))
      }
    }
  }

  @Test func invalidDeclarationsAreRefusedBeforeAllocation() {
    let cases: [(String, (inout [String: Any]) -> Void)] = [
      ("ratio 4", { $0["compress_ratios"] = [0, 4, 2, 1, 0, 2, 0] }),
      ("short ratios", { $0["compress_ratios"] = [0, 1, 2, 1, 0, 2] }),
      ("forward KV source", { $0["kv_source_layer_ids"] = [0, 2, 2, 3, 3, 5] }),
      ("chained KV source", { $0["kv_source_layer_ids"] = [0, 0, 1, 3, 3, 5] }),
      ("prefill layer 0", { $0["n_prefill_layer"] = 0 }),
      ("candidate layer", { $0["candidate_source_layer_id"] = 9 }),
      ("engram layer", { $0["engram_layer_ids"] = [1, 7] }),
      ("engram vocabulary", { $0["engram_vocab_size"] = 0 }),
      ("engram pad", { $0["engram_pad_token_id"] = 1000 }),
      ("negative Engram heads", { $0["engram_n_heads"] = -1 }),
      ("negative layers", { $0["num_hidden_layers"] = -1 }),
      ("oversized next-n layers", { $0["num_nextn_predict_layers"] = Int.max }),
      ("dspark block", { $0["dspark_block_size"] = 1 }),
      ("dspark noise", { $0["dspark_noise_token_id"] = 5000 }),
    ]
    for (name, edit) in cases {
      #expect(throws: CoreFailure.self, "\(name) is refused") { try NativeDeepseekV41Contract.decode(Self.config(edit)) }
    }
    let v4 = try! JSONSerialization.data(withJSONObject: ["model_type": "deepseek_v4"])
    #expect(throws: CoreFailure.self) { try NativeDeepseekV41Contract.decode(v4) }
  }

  @Test func engramHashesDependOnTokensOnlyAndUseTheCompressedVocabulary() {
    let compressed = (0..<50).map { Int32($0 % 10) }
    let hasher = NativeEngramHasher(compressed: compressed, numEmbeddings: 997, maxNgramSize: 3, heads: 2, padTokenID: 0)
    let tokens = [3, 17, 25, 8, 13]
    let all = hasher.rows(tokens: tokens, positions: 0..<5)
    #expect(all.count == 5 && all[0].count == 2 && all[0][0].count == 2)
    #expect(hasher.rows(tokens: tokens, positions: 2..<5) == Array(all[2...]), "a chunk's rows equal the whole prompt's")
    // 17 and 27 share compressed id 7: identical n-gram histories give identical rows.
    #expect(hasher.rows(tokens: [3, 27, 25, 8, 13], positions: 0..<5) == all)
    #expect(hasher.rows(tokens: [3, 18, 25, 8, 13], positions: 1..<2) != Array(all[1..<2]))
    #expect(all.flatMap { $0.flatMap { $0 } }.allSatisfy { (0..<997).contains($0) })
  }

  static func tableDirectory() -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("row1692-\(UUID().uuidString)")
  }

  @Test func yocoPlanKeepsWindowPlusBacktracking() throws {
    #expect(throws: CoreFailure.self) { try NativeYOCOPlan(requested: 100, slidingWindow: 128, backtracking: 6) }
    let plan = try NativeYOCOPlan(slidingWindow: 128, backtracking: 6)
    #expect(plan.keep == 140)
    #expect(plan.queryRange(promptTokens: 500) == 360..<500)
    #expect(plan.queryRange(promptTokens: 50) == 0..<50)
  }

  @Test func syntheticModelPrefillDecodeYOCOAndEngramPrefetchAgree() throws {
    let directory = Self.tableDirectory()
    defer { try? FileManager.default.removeItem(at: directory) }
    let model = try NativeDeepseekV41Mini(config: .init(), tableDirectory: directory)
    let prompt = (0..<40).map { ($0 * 7 + 3) % 64 }
    let plain = NativeEngramPrefetcher(enabled: false)
    let prefetching = NativeEngramPrefetcher(enabled: true)
    let yoco = try NativeYOCOPlan(requested: 10, slidingWindow: model.config.window, backtracking: 2)
    func prefill(yoco: NativeYOCOPlan?, prefetcher: NativeEngramPrefetcher) -> (MLXArray, NativeDeepseekV41Mini.Cache) {
      let cache = model.newCache()
      let logits = model.forward(prompt, cache: cache, yoco: yoco, prefetcher: prefetcher)
      eval(logits)
      return (logits, cache)
    }
    func delta(_ a: MLXArray, _ b: MLXArray) -> Float { MLX.abs(a - b).max().item(Float.self) }
    let (full, fullCache) = prefill(yoco: nil, prefetcher: plain)
    let (truncated, _) = prefill(yoco: yoco, prefetcher: plain)
    let (prefetched, _) = prefill(yoco: nil, prefetcher: prefetching)
    #expect(delta(full, truncated) < 1e-5, "YOCO truncation keeps the prompt's next-token logits")
    #expect(delta(full, prefetched) == 0, "Engram prefetch on and off give identical outputs")
    #expect(prefetching.telemetry.prefetchHits + prefetching.telemetry.stalls > 0)
    let single = NativeEngramPrefetcher(enabled: false)
    _ = prefill(yoco: nil, prefetcher: single)
    #expect(prefetching.telemetry.rowsFetched == single.telemetry.rowsFetched)
    #expect(single.telemetry.bytesRead == single.telemetry.rowsFetched * model.config.engramHeadDim * 4)
    // Consumer layers hold no KV of their own: two self layers plus one shared KV.
    #expect(fullCache.heldKVArrays == 2 * model.config.selfLayers + 2)
    // Cached decode: prefill a prefix, then one token at a time, equals the full prefill. Candidate
    // selection is a discrete top-k, so float rounding between chunk shapes can flip a near tie; this
    // check therefore keeps every block (the restricted selection is compared below).
    var dense = NativeDeepseekV41Mini.Config()
    dense.candidateTopkBlocks = 64
    let denseModel = try NativeDeepseekV41Mini(config: dense, tableDirectory: directory.appendingPathComponent("dense"))
    let denseFull = denseModel.forward(prompt, cache: denseModel.newCache(), yoco: nil, prefetcher: plain)
    let cache = denseModel.newCache()
    _ = denseModel.forward(Array(prompt.prefix(30)), cache: cache, yoco: nil, prefetcher: plain)
    var last: MLXArray?
    for token in prompt.dropFirst(30) { last = denseModel.forward([token], cache: cache, yoco: nil, prefetcher: plain) }
    eval(denseFull, last!)
    for (label, edit) in [("no-engram", { (c: inout NativeDeepseekV41Mini.Config) in c.engramLayers = [] }),
      ("wide-window", { (c: inout NativeDeepseekV41Mini.Config) in c.window = 1000 }),
      ("no-consumers", { (c: inout NativeDeepseekV41Mini.Config) in c.consumerLayers = 0 })] as [(String, (inout NativeDeepseekV41Mini.Config) -> Void)] {
      var variant = dense
      edit(&variant)
      let m = try NativeDeepseekV41Mini(config: variant, tableDirectory: directory.appendingPathComponent(label))
      let f = m.forward(prompt, cache: m.newCache(), yoco: nil, prefetcher: plain)
      let c = m.newCache()
      _ = m.forward(Array(prompt.prefix(30)), cache: c, yoco: nil, prefetcher: plain)
      var l: MLXArray?
      for token in prompt.dropFirst(30) { l = m.forward([token], cache: c, yoco: nil, prefetcher: plain) }
      eval(f, l!)
      print("[row1692-diagnostic] \(label) decodeDelta=\(delta(f, l!))")
    }
    // Float32 tolerance relative to the logit scale (prefill and decode use different matmul shapes).
    let scale = MLX.abs(denseFull).max().item(Float.self)
    print("[row1692-mini] logitScale=\(scale) relativeDecodeDelta=\(delta(denseFull, last!) / scale)")
    #expect(delta(denseFull, last!) / scale < 1e-5, "cached decode equals the full prefill within float32 tolerance")
    #expect(delta(full, denseFull) > 1e-4, "candidate-block selection changes the output (it restricts keys)")
    // Controls that must diverge: an unhashed Engram (row 0 for every position).
    model.hashed = false
    let (unhashed, _) = prefill(yoco: nil, prefetcher: plain)
    model.hashed = true
    #expect(delta(full, unhashed) > 1e-3, "the Engram hash changes the output (control)")
    print("[row1692-mini] yocoDelta=\(delta(full, truncated)) decodeDelta=\(delta(denseFull, last!)) candidateDelta=\(delta(full, denseFull)) unhashedDelta=\(delta(full, unhashed)) telemetry=\(prefetching.telemetry)")
  }

  @Test func registryRefusesUnsupportedFeaturesInsteadOfUsingTheV4Graph() async throws {
    await NativeDeepseekV4ArchitectureRegistration.register()
    do {
      _ = try await LLMTypeRegistry.shared.createModel(configuration: Self.config(), modelType: "deepseek_v41")
      Issue.record("The registry accepted a V4.1 graph it cannot execute.")
    } catch let failure as CoreFailure {
      #expect(failure.code == "unavailable_capability")
      for feature in ["Engram", "cross-layer KV/indexer sharing", "YOCO", "DSpark", "candidate-block"] {
        #expect(failure.message.contains(feature))
      }
    }
  }

  @Test func publishedEngramAndCompactSourceListsDecode() throws {
    var ratios = [0, 0]
    ratios.append(contentsOf: Array(repeating: 2, count: 18))
    ratios.append(contentsOf: Array(repeating: 1, count: 19))
    ratios.append(contentsOf: [0, 0, 0, 0])
    let contract = try NativeDeepseekV41Contract.decode(Self.config {
      $0["num_hidden_layers"] = 40
      $0["vocab_size"] = 129_280
      $0["compress_ratios"] = ratios
      $0["num_nextn_predict_layers"] = 3
      $0["kv_source_layer_ids"] = [2, 8, 14, 20]
      $0["index_source_layer_ids"] = [2, 8, 14, 20, 24, 28, 32, 36]
      $0["engram_num_embeddings"] = [384_006_168, 384_016_682]
      $0["engram_vocab_size"] = 16_000_000
      $0["engram_compressed_vocab_size"] = 99_092
    })
    #expect(contract.kvSourceLayerIDs[38] == 20)
    #expect(contract.indexSourceLayerIDs[38] == 36)
    #expect(contract.kvSourceLayerIDs[39] == 39)
    #expect(contract.engram?.numEmbeddings == [384_006_168, 384_016_682])
  }

  @Test func registeredPlainTextGraphLoadsOnDiskWeightsAndRunsCachedDecode() async throws {
    let text: [String: Any] = [
      "num_hidden_layers": 2, "hidden_size": 32, "vocab_size": 32, "sliding_window": 8,
      "compress_ratios": [0, 0], "num_attention_heads": 2, "head_dim": 16,
      "qk_rope_head_dim": 8, "q_lora_rank": 16, "o_groups": 2, "o_lora_rank": 8,
      "n_routed_experts": 4, "num_experts_per_tok": 2, "moe_intermediate_size": 16,
      "hc_mult": 2, "hc_sinkhorn_iters": 2, "index_head_dim": 16, "index_topk": 8,
    ]
    let data = try JSONSerialization.data(withJSONObject: ["model_type": "deepseek_v41", "text_config": text])
    let directory = Self.tableDirectory()
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: directory) }
    try data.write(to: directory.appendingPathComponent("config.json"))
    let tokenizer = """
    {"version":"1.0","added_tokens":[],"pre_tokenizer":{"type":"WhitespaceSplit"},
     "model":{"type":"BPE","unk_token":"a","vocab":{"a":0,"b":1},"merges":[]}}
    """
    try Data(tokenizer.utf8).write(to: directory.appendingPathComponent("tokenizer.json"))
    try Data(#"{"tokenizer_class":"Qwen2Tokenizer","unk_token":"a","eos_token":"b"}"#.utf8)
      .write(to: directory.appendingPathComponent("tokenizer_config.json"))
    let resolved = ResolvedModelConfiguration(modelDirectory: directory, tokenizerDirectory: directory,
      name: "DeepSeek V4.1 test", defaultPrompt: "", extraEOSTokens: [], eosTokenIds: [], toolCallFormat: nil)

    await NativeDeepseekV4ArchitectureRegistration.register()
    let fixture = try await LLMTypeRegistry.shared.createModel(configuration: data, modelType: "deepseek_v41")
    let tensors = fixture.parameters().flattened().sorted { $0.0 < $1.0 }.enumerated().map { index, entry in
      let (key, tensor) = entry
      if key.hasSuffix("norm.weight") {
        return (key, MLXArray.ones(tensor.shape, dtype: tensor.dtype))
      }
      let values = (0..<tensor.size).map { Float(sin(Double(index * 7 + $0) * 0.13)) * 0.08 }
      return (key, MLXArray(values).reshaped(tensor.shape).asType(tensor.dtype))
    }
    let split = tensors.count / 2
    let firstShard = directory.appendingPathComponent("model-00001-of-00002.safetensors")
    let lastShard = directory.appendingPathComponent("model-00002-of-00002.safetensors")
    try MLX.save(arrays: Dictionary(uniqueKeysWithValues: tensors.prefix(split)), url: firstShard)
    var lastWeights = Dictionary(uniqueKeysWithValues: tensors.dropFirst(split))
    try MLX.save(arrays: lastWeights, url: lastShard)

    let loaded = try await LLMModelFactory.shared._load(configuration: resolved, tokenizerLoader: NativeMLXTokenizerLoader())
    let model = try #require(loaded.model as? NativeDeepseekV4Model)
    let tokens = MLXArray([Int32(3), 7, 11]).reshaped(1, 3)
    let prefill = try model(tokens, cache: model.newCache(parameters: nil))
    #expect(prefill.shape == [1, 3, 32])
    let cache = try model.newCache(parameters: nil)
    _ = model(tokens[0..., 0..<2], cache: cache)
    let last = model(tokens[0..., 2..<3], cache: cache)
    eval(prefill, last)
    // Strict 2e-4 full-FP32 bar when MLX_ENABLE_TF32=0 (EngineMain / run-orvlet-engine-swift.mjs);
    // bare `swift test` defaults MLX_ENABLE_TF32=1 on M5 Max NAX (TF32 GEMM for M>1 vs FP32 GEMV for M=1).
    let tolerance: Float = ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] == "0" ? 2e-4 : 5e-3
    #expect(MLX.abs(last - prefill[0..., 2..<3, 0...]).max().item(Float.self) < tolerance)
    #expect(MLX.abs(prefill).max().item(Float.self) > 0)

    lastWeights["mtp.unexpected.weight"] = MLXArray.ones([2, 2])
    try MLX.save(arrays: lastWeights, url: lastShard)
    await #expect(throws: (any Error).self) {
      try await LLMModelFactory.shared._load(configuration: resolved, tokenizerLoader: NativeMLXTokenizerLoader())
    }
  }
}
