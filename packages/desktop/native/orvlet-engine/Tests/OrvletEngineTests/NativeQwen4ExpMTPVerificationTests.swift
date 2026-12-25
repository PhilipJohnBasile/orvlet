// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rows 2013 & 2616 (specs/qwen4-exp-architecture.md, specs/mtp-head-admission-rows-2010-2013.md):
// CPU/synthetic verification of the Qwen3.8-Flash-Next (`qwen4_exp`) built-in MTP head,
// exact-draft speculative verification, hybrid GDN + 4-slot PLE + QSA cache rollback,
// mixed-precision embedded checkpoint loading, vision-loader coexistence, and usage/status counters.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private final class Qwen4MTPPLEFixture: NativeQwen4ExpPLESource, @unchecked Sendable {
  let rowCount: Int64
  let rowDimensions: Int
  init(rows: Int64, width: Int) {
    rowCount = rows
    rowDimensions = width
  }
  func gather(_ rows: [Int64]) throws -> [Float] {
    rows.flatMap { row in
      (0..<rowDimensions).map { Float(sin(Double(row) * 0.41 + Double($0) * 0.13)) * 0.25 }
    }
  }
}

private final class Qwen4MTPTestTokenizer: Tokenizer, @unchecked Sendable {
  let vocabularySize: Int
  let eosTokenId: Int? = 7
  let bosTokenId: Int? = nil
  let unknownTokenId: Int? = 0
  let eosToken: String? = "<|endoftext|>"
  let bosToken: String? = nil
  let unknownToken: String? = "<unk>"

  init(vocabularySize: Int = 64) {
    self.vocabularySize = vocabularySize
  }

  func encode(text: String, addSpecialTokens: Bool) -> [Int] {
    let bytes = Array(text.utf8)
    let raw = bytes.isEmpty ? [3, 11, 19, 25] : bytes.map { 1 + (Int($0) % (vocabularySize - 2)) }
    return raw.map { $0 == 7 ? 8 : $0 }
  }

  func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String {
    tokenIds.filter { !skipSpecialTokens || $0 != eosTokenId }.map { "t\($0) " }.joined()
  }

  func convertTokenToId(_ token: String) -> Int? {
    if token == eosToken { return eosTokenId }
    if token.hasPrefix("t"), let id = Int(token.dropFirst()), (0..<vocabularySize).contains(id) {
      return id
    }
    return nil
  }

  func convertIdToToken(_ id: Int) -> String? {
    if id == eosTokenId { return eosToken }
    return (0..<vocabularySize).contains(id) ? "t\(id)" : nil
  }

  func applyChatTemplate(
    messages: [[String: any Sendable]], tools: [[String: any Sendable]]?,
    additionalContext: [String: any Sendable]?
  ) throws -> [Int] {
    [3, 11, 19, 25, 9, 40, 12, 14]
  }
}

/// Proposes the ordinary decode's continuation, corrupted at chosen absolute positions so every
/// accepted-prefix length (0 ... depth) is exercised on the verifier.
private final class Qwen4MTPScriptedHead: Module, MTPDrafterModel {
  let reference: [Int]
  let promptLength: Int
  let vocabulary: Int
  let corrupt: @Sendable (Int) -> Bool

  init(reference: [Int], promptLength: Int, vocabulary: Int, corrupt: @escaping @Sendable (Int) -> Bool) {
    self.reference = reference
    self.promptLength = promptLength
    self.vocabulary = vocabulary
    self.corrupt = corrupt
    super.init()
  }

  var requiresSharedTargetKV: Bool { false }

  func draftBlock(
    target: any LanguageModel, lastToken: MLXArray, lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)], positionDeltas: MLXArray?, queryOffset: Int,
    blockSize: Int, sampler: any LogitSampler
  ) -> MLXArray {
    let proposals = (1..<blockSize).map { step -> Int32 in
      let position = queryOffset + step
      let index = position - promptLength
      let truth = index < reference.count ? reference[index] : 0
      return Int32(corrupt(position) ? (truth + 1) % vocabulary : truth)
    }
    return MLXArray(proposals, [1, blockSize - 1])
  }
}

private enum Qwen4MTPFixture {
  // Includes EOS (7) mid-prompt to exercise PLE EOS segmentation too.
  static let promptTokens: [Int32] = [3, 11, 7, 25, 9, 40, 12, 14, 51, 2, 31, 8]

  static func rootJSON(
    layerTypes: [String] = ["linear_attention", "linear_attention", "full_attention"],
    pleLayerIDs: [Int] = [2],
    dtype: String = "bfloat16",
    mtpLayers: Int = 1,
    hcLowRank: Int = 8,
    vision: Bool = false,
    quantization: [String: Any]? = nil
  ) -> [String: Any] {
    var text: [String: Any] = [
      "model_type": "qwen4_exp_text", "dtype": dtype, "mamba_ssm_dtype": "float32",
      "hidden_size": 64, "num_hidden_layers": layerTypes.count, "num_attention_heads": 4,
      "num_key_value_heads": 2, "head_dim": 16, "linear_num_key_heads": 2,
      "linear_num_value_heads": 4, "linear_key_head_dim": 32, "linear_value_head_dim": 16,
      "linear_conv_kernel_dim": 4, "num_experts": 8, "num_experts_per_tok": 2,
      "moe_intermediate_size": 32, "shared_expert_intermediate_size": 32,
      "rms_norm_eps": 1e-6, "vocab_size": 64, "max_position_embeddings": 4096,
      "hc_count": 4, "hc_lowrank": hcLowRank, "layer_types": layerTypes,
      "indexer_n_heads": 2, "indexer_kv_heads": 1, "indexer_head_dim": 16,
      "indexer_budget": 8, "indexer_compress_ratio": 4, "output_gate_type": "sigmoid",
      "eos_token_id": 7, "mtp_num_hidden_layers": mtpLayers,
      "mtp_use_dedicated_embeddings": false,
      "ple_layer_ids": pleLayerIDs,
      "rope_parameters": [
        "rope_type": "default", "rope_theta": 10_000, "partial_rotary_factor": 0.5,
        "mrope_section": [2, 1, 1], "mrope_interleaved": true,
      ],
    ]
    if mtpLayers > 0 {
      text["mtp"] = [
        "hybrid": true,
        "layer_types": Array(repeating: "full_attention", count: mtpLayers),
        "mtp_use_hidden_state_from_layer": NSNull(),
        "num_hidden_layers": mtpLayers,
        "rope_theta": 10_000,
      ]
    }
    if !pleLayerIDs.isEmpty {
      text["ple_embed_dim"] = 64
      text["ple_conv_kernel_size"] = 3
      text["ngram_size"] = 3
      text["heads_per_ngram"] = 2
      text["ngram_vocab_size_base"] = 101
      text["make_ngram_vocab_size_divisible_by"] = 128
      text["split_ngram_parts"] = 2
      text["seed"] = 1234
    }
    var root: [String: Any] = [
      "model_type": "qwen4_exp",
      "architectures": ["Qwen4ExpForConditionalGeneration"],
      "tie_word_embeddings": false,
      "text_config": text,
    ]
    if vision {
      root["image_token_id"] = 60
      root["video_token_id"] = 61
      root["vision_start_token_id"] = 58
      root["vision_end_token_id"] = 59
      root["vision_config"] = [
        "depth": 1, "hidden_size": 32, "intermediate_size": 64, "num_heads": 4,
        "out_hidden_size": 64, "patch_size": 4, "spatial_merge_size": 2,
        "temporal_patch_size": 2, "num_position_embeddings": 16, "hidden_act": "gelu_pytorch_tanh",
      ]
    }
    if let quantization {
      root["quantization"] = quantization
      root["quantization_config"] = quantization
    }
    return root
  }

  static func tables(_ c: NativeQwen4ExpContract) -> [Int: any NativeQwen4ExpPLESource] {
    guard let ple = c.ple else { return [:] }
    return Dictionary(uniqueKeysWithValues: ple.decoderLayers.enumerated().map { slot, layer in
      let layout = NativeQwen4ExpPLELayout(ple, vocabulary: c.vocabularySize, pleIndex: slot)
      return (layer, Qwen4MTPPLEFixture(rows: layout.paddedRows, width: ple.rowDimensions))
    })
  }

  static func model(
    layerTypes: [String] = ["linear_attention", "linear_attention", "full_attention"],
    pleLayerIDs: [Int] = [2],
    dtype: String = "bfloat16",
    seed: UInt64 = 2013
  ) throws -> (model: NativeQwen4ExpModel, contract: NativeQwen4ExpContract) {
    MLXRandom.seed(seed)
    let json = rootJSON(layerTypes: layerTypes, pleLayerIDs: pleLayerIDs, dtype: dtype, mtpLayers: 1)
    let contract = try NativeQwen4ExpContract(data: try JSONSerialization.data(withJSONObject: json))
    let model = try NativeQwen4ExpModel(contract, tables: tables(contract))
    let targetDType: DType = dtype == "bfloat16" ? .bfloat16 : .float32
    model.update(parameters: model.parameters().mapValues { $0.asType(targetDType) })
    try model.prepare()
    eval(model.parameters())
    return (model, contract)
  }

  static func drafter(
    contract: NativeQwen4ExpContract, dtype: DType = .bfloat16, seed: UInt64 = 2616
  ) throws -> NativeQwen4ExpMTPDraftModel {
    MLXRandom.seed(seed)
    let head = NativeQwen4ExpMTPDraftModel(contract)
    head.update(parameters: head.parameters().mapValues { $0.asType(dtype) })
    try head.prepare()
    eval(head.parameters())
    return head
  }

  static func ordinaryTokens(
    _ model: any LanguageModel, prompt: [Int32] = promptTokens, parameters: GenerateParameters
  ) throws -> [Int] {
    var iterator = try TokenIterator(
      input: LMInput(tokens: MLXArray(prompt)), model: model,
      cache: try model.newCache(parameters: parameters), parameters: parameters)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return tokens
  }

  static func mtpTokens(
    _ model: any LanguageModel, drafter: any MTPDrafterModel, depth: Int,
    prompt: [Int32] = promptTokens, parameters: GenerateParameters
  ) throws -> (tokens: [Int], iterator: MTPSpeculativeTokenIterator) {
    var iterator = try MTPSpeculativeTokenIterator(
      input: LMInput(tokens: MLXArray(prompt)), mainModel: model, drafter: drafter,
      mainCache: try model.newCache(parameters: parameters), parameters: parameters,
      blockSize: depth + 1)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return (tokens, iterator)
  }
}

@Suite(.serialized)
struct NativeQwen4ExpMTPVerificationTests {
  init() { MetalLibraryAnchor.register }

  @Test func targetAdvertisesThreeTokenNativeRewindAndPLECacheRejectsArbitraryTrim() throws {
    let (model, _) = try Qwen4MTPFixture.model()
    #expect(model.maximumNativeTargetCacheRewind == 3)
    #expect(model.orvletMTPEmbeddingAndHead() != nil)

    let boundary = NativePromptBoundary(model, enabled: true, emitHidden: true, keepEmitting: true)
    #expect(boundary.maximumNativeTargetCacheRewind == 3)
    #expect(boundary.orvletMTPEmbeddingAndHead() != nil)

    let cache = try model.newCache(parameters: nil)
    #expect(cache.count == 3)
    #expect(cache[0] is MambaCache)
    #expect(cache[1] is NativeQwen4ExpPLECache)
    #expect(cache[2] is NativeQwen4ExpQSACache)
    #expect(!canTrimPromptCache(cache))

    // Even on a degenerate 2-layer [PLE, QSA] cache with no MambaCache, short prefill padding is disabled.
    let (pleOnly, _) = try Qwen4MTPFixture.model(
      layerTypes: ["linear_attention", "full_attention"], pleLayerIDs: [1])
    let pleOnlyCache = try pleOnly.newCache(parameters: nil)
    #expect(NativeShortPrefillPad.padding(for: 5, cache: pleOnlyCache) == 0)
    let pleLayer = try #require(pleOnlyCache[0] as? NativeQwen4ExpPLECache)
    #expect(pleLayer.trim(1) == 0)
  }

  @Test func exactGreedyParityAtDepthsOneToThreeAcrossAllRejectionPatternsWithPLEAndSparseQSA() throws {
    let (model, _) = try Qwen4MTPFixture.model()
    // 12 prompt tokens + 32 generated tokens = 44 total, well past sparse QSA threshold (8 tokens).
    let parameters = GenerateParameters(maxTokens: 32, temperature: 0)
    let reference = try Qwen4MTPFixture.ordinaryTokens(model, parameters: parameters)
    #expect(reference.count == 32)

    let patterns: [(String, @Sendable (Int) -> Bool)] = [
      ("all accepted", { _ in false }),
      ("all rejected", { _ in true }),
      ("every third", { $0 % 3 == 0 }),
      ("every second", { $0 % 2 == 1 }),
      ("sparse", { ($0 * 7) % 11 < 3 }),
    ]
    for depth in 1...3 {
      var sawRejections = false
      for (name, corrupt) in patterns {
        let head = Qwen4MTPScriptedHead(
          reference: reference, promptLength: Qwen4MTPFixture.promptTokens.count,
          vocabulary: 64, corrupt: corrupt)
        let run = try Qwen4MTPFixture.mtpTokens(model, drafter: head, depth: depth, parameters: parameters)
        #expect(run.iterator.blockSize == depth + 1, "depth \(depth) must not be clamped")
        #expect(run.iterator.passthroughReason == nil, "depth \(depth), \(name)")
        #expect(run.tokens == reference, "depth \(depth), pattern \(name)")
        let telemetry = try #require(run.iterator.speculativeDecodingTelemetry)
        #expect(telemetry.acceptedDraftTokenCount + telemetry.rejectedDraftTokenCount == telemetry.draftTokenCount)
        #expect(telemetry.emittedTokenCount == reference.count)
        if name == "all accepted" { #expect(telemetry.rejectedDraftTokenCount == 0) }
        if name == "all rejected" { #expect(telemetry.acceptedDraftTokenCount == 0) }
        if telemetry.rejectedDraftTokenCount > 0 { sawRejections = true }
      }
      #expect(sawRejections, "depth \(depth) must exercise hybrid + PLE rollback")
    }
  }

  @Test func exactGreedyAndSeededParityWithRealMTPDrafterDirectAndThroughPromptBoundary() throws {
    let (model, contract) = try Qwen4MTPFixture.model()
    let head = try Qwen4MTPFixture.drafter(contract: contract)
    #expect(head.maximumBlockSize == 4)
    #expect(!head.requiresGreedySampling)
    #expect(NativeMTPModel.supportedDepths(maximumBlockSize: head.maximumBlockSize) == [1, 2, 3])

    // Direct greedy at depths 1..3
    let greedy = GenerateParameters(maxTokens: 28, temperature: 0)
    let reference = try Qwen4MTPFixture.ordinaryTokens(model, parameters: greedy)
    for depth in 1...3 {
      let run = try Qwen4MTPFixture.mtpTokens(model, drafter: head, depth: depth, parameters: greedy)
      let telemetry = try #require(run.iterator.speculativeDecodingTelemetry)
      #expect(run.tokens == reference, "direct greedy depth \(depth)")
      #expect(run.iterator.passthroughReason == nil)
      #expect(telemetry.draftTokenCount > 0)
      #expect(telemetry.acceptedDraftTokenCount + telemetry.rejectedDraftTokenCount == telemetry.draftTokenCount)
    }

    // Through NativePromptBoundary (the exact wrapper NativeMTPGeneration uses!)
    for depth in 1...3 {
      let schedule = NativePromptSchedule.forModel(model, tokens: Qwen4MTPFixture.promptTokens.count)
      let boundary = NativePromptBoundary(
        model, enabled: true, schedule: schedule, emitHidden: true, keepEmitting: true)
      let run = try Qwen4MTPFixture.mtpTokens(boundary, drafter: head, depth: depth, parameters: greedy)
      #expect(run.tokens == reference, "boundary greedy depth \(depth)")
      #expect(run.iterator.passthroughReason == nil)
      let captured = try #require(boundary.capturedHidden)
      #expect(captured.shape == [1, Qwen4MTPFixture.promptTokens.count, contract.hyperWidth])
    }

    // Seeded sampling (temperature > 0, topP < 1, seed != nil) at depths 1..3
    for seed in [UInt64(1), 7, 42] {
      let sampled = GenerateParameters(maxTokens: 24, temperature: 0.9, topP: 0.95, seed: seed)
      let sampledRef = try Qwen4MTPFixture.ordinaryTokens(model, parameters: sampled)
      for depth in 1...3 {
        let run = try Qwen4MTPFixture.mtpTokens(model, drafter: head, depth: depth, parameters: sampled)
        #expect(run.iterator.passthroughReason == nil, "seeded sampled must stay on verifier")
        #expect(run.tokens == sampledRef, "seed \(seed), depth \(depth)")
      }
    }
  }

  @Test func outputBudgetsAndEarlyFinishRewindHybridAndPLELookaheadExactly() throws {
    let (model, _) = try Qwen4MTPFixture.model()
    let full = try Qwen4MTPFixture.ordinaryTokens(
      model, parameters: GenerateParameters(maxTokens: 18, temperature: 0))
    for depth in 1...3 {
      for budget in 1...11 {
        let params = GenerateParameters(maxTokens: budget, temperature: 0)
        let head = Qwen4MTPScriptedHead(
          reference: full, promptLength: Qwen4MTPFixture.promptTokens.count,
          vocabulary: 64, corrupt: { $0 % 4 == 2 })
        let run = try Qwen4MTPFixture.mtpTokens(model, drafter: head, depth: depth, parameters: params)
        #expect(run.tokens == Array(full.prefix(budget)), "depth \(depth), budget \(budget)")
      }
    }
  }

  @Test func explicitFourSlotPLEAndGDNAndSparseQSACacheRollbackIsBitIdenticalToUnforwardedState() throws {
    let (model, _) = try Qwen4MTPFixture.model(dtype: "bfloat16", seed: 4013)
    let prompt: [Int32] = [3, 11, 7, 25, 9, 40, 12, 14, 51, 2, 31, 8, 19, 5]
    let fullParams = GenerateParameters(maxTokens: 12, temperature: 0)
    let reference = try Qwen4MTPFixture.ordinaryTokens(model, prompt: prompt, parameters: fullParams)

    for accepted in 0...2 {
      // One full depth-3 verify round accepts `accepted` candidates and rejects `3 - accepted`.
      // Give maxTokens enough room for the full depth-3 round, then pull exactly
      // `budget = 1 (prefill bonus) + accepted + 1 (correction) = accepted + 2` tokens so round 1
      // finishes and rewinds without starting round 2.
      let budget = accepted + 2
      let roundParams = GenerateParameters(maxTokens: 12, temperature: 0)
      let rejectAtPosition = prompt.count + 1 + accepted
      let head = Qwen4MTPScriptedHead(
        reference: reference, promptLength: prompt.count, vocabulary: 64,
        corrupt: { $0 >= rejectAtPosition })
      let specCache = try model.newCache(parameters: roundParams)
      var specIter = try MTPSpeculativeTokenIterator(
        input: LMInput(tokens: MLXArray(prompt)), mainModel: model, drafter: head,
        mainCache: specCache, parameters: roundParams, blockSize: 4)
      var specTokens: [Int] = []
      for _ in 0..<budget {
        if let tok = specIter.next() { specTokens.append(tok) }
      }
      #expect(specTokens == Array(reference.prefix(budget)), "accepted=\(accepted) token parity")
      let telemetry = try #require(specIter.speculativeDecodingTelemetry)
      #expect(telemetry.roundCount == 1)
      #expect(telemetry.acceptedDraftTokenCount == accepted)
      #expect(telemetry.rejectedDraftTokenCount == 3 - accepted)

      // Control forwards the exact same committed prefix (`prompt` + prefill bonus + `accepted`
      // accepted drafts = `prompt.count + accepted + 1` tokens) without ever seeing rejected drafts
      // or TokenIterator's extra 1-token pipeline lookahead on the correction token.
      let controlCache = try model.newCache(parameters: roundParams)
      let controlPrefill = model(MLXArray(prompt).reshaped(1, prompt.count), cache: controlCache)
      eval(controlPrefill)
      for idx in 0...accepted {
        let stepOut = model(MLXArray([Int32(reference[idx])]).reshaped(1, 1), cache: controlCache)
        eval(stepOut)
      }

      // 1. MambaCache slots [0, 1] match bit-for-bit after rollback.
      let cMamba = try #require(controlCache[0] as? MambaCache)
      let sMamba = try #require(specCache[0] as? MambaCache)
      for slot in 0..<2 {
        let a = try #require(cMamba[slot]).asType(.float32).asArray(Float.self)
        let b = try #require(sMamba[slot]).asType(.float32).asArray(Float.self)
        #expect(a == b, "accepted=\(accepted) MambaCache slot \(slot) mismatch after rollback")
      }

      // 2. NativeQwen4ExpPLECache ALL 4 slots + offset match bit-for-bit after rollback.
      let cPLE = try #require(controlCache[1] as? NativeQwen4ExpPLECache)
      let sPLE = try #require(specCache[1] as? NativeQwen4ExpPLECache)
      #expect(sPLE.offset == cPLE.offset && sPLE.offset == prompt.count + accepted + 1)
      for slot in 0..<4 {
        let a = try #require(cPLE[slot]).asType(.float32).asArray(Float.self)
        let b = try #require(sPLE[slot]).asType(.float32).asArray(Float.self)
        #expect(a == b, "accepted=\(accepted) PLECache slot \(slot) mismatch after rollback")
      }

      // 3. NativeQwen4ExpQSACache KV + indexer lanes + offset match bit-for-bit after rollback.
      let cQSA = try #require(controlCache[2] as? NativeQwen4ExpQSACache)
      let sQSA = try #require(specCache[2] as? NativeQwen4ExpQSACache)
      #expect(sQSA.offset == cQSA.offset && sQSA.indexCount == cQSA.indexCount)
      for idx in 0..<3 {
        let a = cQSA.state[idx].asType(.float32).asArray(Float.self)
        let b = sQSA.state[idx].asType(.float32).asArray(Float.self)
        #expect(a == b, "accepted=\(accepted) QSACache lane \(idx) mismatch after rollback")
      }

      // 4. Subsequent decoding after rollback is bit-identical on both caches!
      let followUp = MLXArray([Int32(15), 29]).reshaped(1, 2)
      let cNext = model(followUp, cache: controlCache)
      let sNext = model(followUp, cache: specCache)
      eval(cNext, sNext)
      #expect(
        sNext.asType(.float32).asArray(Float.self) == cNext.asType(.float32).asArray(Float.self),
        "accepted=\(accepted) continuation logits diverged after rollback")
      // After a non-checkpointed forward, uncheckpointed trim on PLE cache fails closed.
      #expect(sPLE.trim(1) == 0)
    }
  }

  @Test func degenerateTwoLayerPLEOnlyModelVerifiesExactlyWithoutMambaCache() throws {
    let (model, contract) = try Qwen4MTPFixture.model(
      layerTypes: ["linear_attention", "full_attention"], pleLayerIDs: [1], seed: 3013)
    let head = try Qwen4MTPFixture.drafter(contract: contract, seed: 3616)
    let params = GenerateParameters(maxTokens: 20, temperature: 0)
    let reference = try Qwen4MTPFixture.ordinaryTokens(model, parameters: params)
    for depth in 1...3 {
      let run = try Qwen4MTPFixture.mtpTokens(model, drafter: head, depth: depth, parameters: params)
      #expect(run.tokens == reference, "PLE-only 2-layer depth \(depth)")
      #expect(run.iterator.passthroughReason == nil)
    }
  }

  @Test func embeddedQuantizedMTPCheckpointLoadsWithVisionPreservedAndReportsAccurateCounters() async throws {
    let rootDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-qwen4-mtp-synth-" + UUID().uuidString, isDirectory: true)
    let withMTPDir = rootDir.appendingPathComponent("with-mtp", isDirectory: true)
    let withoutMTPDir = rootDir.appendingPathComponent("without-mtp", isDirectory: true)
    try FileManager.default.createDirectory(at: withMTPDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: withoutMTPDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: rootDir) }

    // 1. Build a synthetic mixed-precision 4-bit default + 8-bit mtp.* checkpoint with vision_config.
    let quantMap: [String: Any] = [
      "bits": 4, "group_size": 32, "mode": "affine",
      "mtp.fc_embedding": ["bits": 8, "group_size": 32, "mode": "affine"],
      "mtp.fc_hidden": ["bits": 8, "group_size": 32, "mode": "affine"],
      "mtp.hyper_connection_mixer.input_mix_weight_down": ["bits": 8, "group_size": 32, "mode": "affine"],
      "mtp.hyper_connection_mixer.input_mix_weight_up": ["bits": 8, "group_size": 32, "mode": "affine"],
    ]
    let configObj = Qwen4MTPFixture.rootJSON(
      layerTypes: ["linear_attention", "full_attention"], pleLayerIDs: [],
      dtype: "bfloat16", mtpLayers: 1, hcLowRank: 32, vision: true, quantization: quantMap)
    let configData = try JSONSerialization.data(withJSONObject: configObj, options: [.sortedKeys])
    let contract = try NativeQwen4ExpContract(data: configData)

    // Build and quantize a synthetic target trunk + synthetic MTP drafter on CPU/GPU.
    MLXRandom.seed(42013)
    let targetModel = try NativeQwen4ExpModel(contract)
    targetModel.update(parameters: targetModel.parameters().mapValues { $0.asType(.bfloat16) })
    try targetModel.prepare()
    eval(targetModel.parameters())

    MLXRandom.seed(42616)
    let draftModel = NativeQwen4ExpMTPDraftModel(contract)
    draftModel.update(parameters: draftModel.parameters().mapValues { $0.asType(.bfloat16) })
    let baseConfig = try JSONDecoder().decode(BaseConfiguration.self, from: configData)
    quantize(model: draftModel) { path, module in
      guard module is Linear || module is SwitchLinear else { return nil }
      if path == "mtp.layers.0.mlp.gate" { return nil }
      return baseConfig.perLayerQuantization?.quantization(layer: path)?.asTuple
    }
    eval(draftModel.parameters())

    // Save trunk + embedded quantized mtp.* tensors into one shard with an index.
    var allArrays: [String: MLXArray] = [:]
    var weightMap: [String: String] = [:]
    let shardName = "model-00001-of-00001.safetensors"
    for (k, v) in targetModel.parameters().flattened() {
      allArrays[k] = v
      weightMap[k] = shardName
    }
    for (k, v) in draftModel.parameters().flattened() {
      allArrays[k] = v
      weightMap[k] = shardName
    }
    try configData.write(to: withMTPDir.appendingPathComponent("config.json"))
    try Data("{\"processor_class\":\"Qwen3VLProcessor\"}".utf8)
      .write(to: withMTPDir.appendingPathComponent("preprocessor_config.json"))
    try Data("{}".utf8).write(to: withMTPDir.appendingPathComponent("tokenizer.json"))
    try Data("{}".utf8).write(to: withMTPDir.appendingPathComponent("tokenizer_config.json"))
    try MLX.save(arrays: allArrays, metadata: ["format": "mlx"],
      url: withMTPDir.appendingPathComponent(shardName))
    try JSONSerialization.data(withJSONObject: ["weight_map": weightMap], options: [.sortedKeys])
      .write(to: withMTPDir.appendingPathComponent("model.safetensors.index.json"))

    // 2. Verify admission, embedded detection, and vision loader preservation!
    #expect(NativeMTPModel.hasEmbeddedHead(withMTPDir))
    let plan = try #require(try NativeMTPHeadAdmission.plan(directory: withMTPDir, configuration: configObj))
    #expect(plan.complete && plan.tensors.count == 32 && plan.residentBytes > 0)

    var selected = try await LocalMLXModel.inspect(withMTPDir)
    selected.contextTokens = 1024
    #expect(selected.loader == .vision)
    let effective = try await EngineVisionLoader.effectiveLoader(selected, precision: .float16)
    #expect(effective == .vision, "qwen4_exp with embedded mtp.* must keep its vision loader")

    // 3. Load NativeMTPModel from the embedded mixed-precision checkpoint!
    let governor = EngineGovernor(observeSystem: false)
    let loadedMTP = try await NativeMTPModel.load(selected, depth: 2, core: governor)
    #expect(loadedMTP.configuredDepth == 2)
    #expect(loadedMTP.depth == 2)
    #expect(loadedMTP.supportedDepths == [1, 2, 3])
    #expect(!loadedMTP.requiresGreedySampling)

    // 4. Run full NativeMTPGeneration.generate and verify counters + status projection + exact greedy parity!
    let tokenizer = Qwen4MTPTestTokenizer(vocabularySize: 64)
    let modelConfig = ModelConfiguration(directory: withMTPDir, defaultPrompt: "")
    let context = ModelContext(
      configuration: modelConfig, model: targetModel,
      processor: StandInUserInputProcessor(), tokenizer: tokenizer)
    let mainContainer = ModelContainer(context: context)

    let request = LocalInferenceRequest(
      messages: [.init(role: .user, content: "hello world")],
      tools: [], toolChoice: .none, parallelTools: false,
      maxTokens: 20, temperature: 0)
    let completion = try await NativeMTPGeneration.generate(
      main: mainContainer, targetIdentity: selected.identity, mtp: loadedMTP,
      request: request, contextLimit: 1024, depth: 2, adaptsDepth: true,
      onSnapshot: { _ in })

    let promptIds = try tokenizer.applyChatTemplate(messages: [], tools: nil, additionalContext: nil)
    let expectedTokens = try Qwen4MTPFixture.ordinaryTokens(
      targetModel, prompt: promptIds.map(Int32.init),
      parameters: GenerateParameters(maxTokens: 20, temperature: 0))
    let expectedText = tokenizer.decode(tokenIds: expectedTokens, skipSpecialTokens: true)

    #expect(completion.outputTokens == expectedTokens.count)
    #expect(completion.text == expectedText, "NativeMTPGeneration output must match plain greedy decode")
    let verification = try #require(loadedMTP.latestVerification)
    #expect(verification.roundCount > 0)
    #expect(verification.draftTokenCount > 0)
    #expect(verification.acceptedDraftTokenCount + verification.rejectedDraftTokenCount == verification.draftTokenCount)
    #expect(verification.emittedTokenCount == expectedTokens.count)
    let draftUsage = try #require(completion.draftUsage)
    #expect(draftUsage.modelID == "mtp")
    #expect(draftUsage.acceptedTokens == verification.acceptedDraftTokenCount)
    #expect(draftUsage.rejectedTokens == verification.rejectedDraftTokenCount)
    #expect(!draftUsage.draftWidths.isEmpty)
    let acceptance = try #require(loadedMTP.acceptance)
    #expect(acceptance >= 0 && acceptance <= 1)
    let expectedAcceptance = Double(verification.acceptedDraftTokenCount) / Double(verification.draftTokenCount)
    #expect(abs(acceptance - expectedAcceptance) < 1e-9)
    #expect(EngineModelStatusProjection.speculativeVerification(
      engineModelIdentity: selected.identity, residentModelIdentity: selected.identity,
      summary: loadedMTP.latestVerification) == verification)
    let loadedSnapshot = EngineStatus.LoadedModel(
      id: selected.identity, name: "qwen4_exp", format: "mlx", contextTokens: 1024,
      trainedContextTokens: 1024, weightsBytes: 1024, loadedAt: 1, loadSeconds: 0.1,
      supportsTools: true, mtpDepth: loadedMTP.depth, mtpAcceptance: loadedMTP.acceptance,
      speculativeVerification: verification)
    let snapshotData = try JSONEncoder().encode(loadedSnapshot)
    let decodedSnapshot = try JSONDecoder().decode(EngineStatus.LoadedModel.self, from: snapshotData)
    #expect(decodedSnapshot.mtpDepth == loadedMTP.depth)
    #expect(decodedSnapshot.mtpAcceptance == loadedMTP.acceptance)
    #expect(decodedSnapshot.speculativeVerification == verification)

    // 5. Verify a repack declaring mtp_num_hidden_layers: 1 with 0 mtp.* tensors (like OptiQ-2bit)
    //    plans to nil and loads its trunk cleanly without missing-weight errors!
    let trunkOnlyConfigObj = Qwen4MTPFixture.rootJSON(
      layerTypes: ["linear_attention", "full_attention"], pleLayerIDs: [],
      dtype: "bfloat16", mtpLayers: 1, hcLowRank: 32, vision: false, quantization: nil)
    let trunkOnlyData = try JSONSerialization.data(withJSONObject: trunkOnlyConfigObj, options: [.sortedKeys])
    try trunkOnlyData.write(to: withoutMTPDir.appendingPathComponent("config.json"))
    var trunkArrays: [String: MLXArray] = [:]
    var trunkMap: [String: String] = [:]
    for (k, v) in targetModel.parameters().flattened() {
      trunkArrays[k] = v
      trunkMap[k] = shardName
    }
    try MLX.save(arrays: trunkArrays, metadata: ["format": "mlx"],
      url: withoutMTPDir.appendingPathComponent(shardName))
    try JSONSerialization.data(withJSONObject: ["weight_map": trunkMap], options: [.sortedKeys])
      .write(to: withoutMTPDir.appendingPathComponent("model.safetensors.index.json"))

    #expect(!NativeMTPModel.hasEmbeddedHead(withoutMTPDir))
    #expect(try NativeMTPHeadAdmission.plan(directory: withoutMTPDir, configuration: trunkOnlyConfigObj) == nil)
    let trunkModel = try NativeQwen4ExpModel(try NativeQwen4ExpContract(data: trunkOnlyData))
    try await loadWeights(modelDirectory: withoutMTPDir, model: trunkModel)
    let trunkOut = trunkModel(MLXArray([Int32(3), 11]).reshaped(1, 2), cache: nil)
    eval(trunkOut)
    #expect(trunkOut.shape == [1, 2, 64])
  }
}

/// Minimal text-only UserInputProcessor for synthetic NativeMTPGeneration tests.
private struct StandInUserInputProcessor: UserInputProcessor {
  func prepare(input: UserInput) async throws -> LMInput {
    LMInput(tokens: MLXArray([Int32(3), 11, 19, 25, 9, 40, 12, 14]))
  }
}
