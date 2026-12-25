// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 504: MTP depth 1–3 on the pinned Qwen3.5 hybrid target. A tiny randomly initialised
/// Qwen3.5 text model (GatedDeltaNet layers plus full attention) runs ordinary decoding and the MTP
/// verifier side by side. Every rejected candidate makes the verifier rewind attention entries and
/// restore a GatedDeltaNet checkpoint in place; any error in that rollback changes the recurrent
/// state and therefore the following tokens, which these tests compare with ordinary decoding.
private enum Row504Fixture {
  static let promptTokens: [Int32] = [3, 17, 42, 8, 29]

  static func configuration(mtpLayers: Int = 0) throws -> Qwen35TextConfiguration {
    let json = """
      {"model_type":"qwen3_5_text","hidden_size":64,"num_hidden_layers":8,"intermediate_size":128,
       "num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"linear_num_value_heads":2,
       "linear_num_key_heads":2,"linear_key_head_dim":32,"linear_value_head_dim":32,
       "linear_conv_kernel_dim":4,"rms_norm_eps":1e-6,"vocab_size":96,"rope_theta":10000,
       "partial_rotary_factor":0.25,"max_position_embeddings":4096,"tie_word_embeddings":false,
       "full_attention_interval":4,"mtp_num_hidden_layers":\(mtpLayers)}
      """
    return try JSONDecoder().decode(Qwen35TextConfiguration.self, from: Data(json.utf8))
  }

  static func model(seed: UInt64 = 504) throws -> Qwen35TextModel {
    MLXRandom.seed(seed)
    let model = Qwen35TextModel(try configuration())
    // Shipped checkpoints run bfloat16; the dense small-M probe
    // (MLXDenseSmallMProbeRow504Tests) shows bfloat16 matmul rows are bit-identical
    // for M = 1...4 at these shapes while the float32 route is not, so the exactness
    // contract is exercised in the shipped dtype.
    model.update(parameters: model.parameters().mapValues { $0.asType(.bfloat16) })
    eval(model.parameters())
    return model
  }

  static func ordinaryTokens(_ model: Qwen35TextModel, parameters: GenerateParameters) throws -> [Int] {
    var iterator = try TokenIterator(
      input: LMInput(tokens: MLXArray(promptTokens)), model: model,
      cache: model.newCache(parameters: parameters), parameters: parameters)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return tokens
  }

  static func mtpTokens(_ model: Qwen35TextModel, drafter: any MTPDrafterModel, depth: Int,
    parameters: GenerateParameters) throws -> (tokens: [Int], iterator: MTPSpeculativeTokenIterator) {
    var iterator = try MTPSpeculativeTokenIterator(
      input: LMInput(tokens: MLXArray(promptTokens)), mainModel: model, drafter: drafter,
      mainCache: model.newCache(parameters: parameters), parameters: parameters, blockSize: depth + 1)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return (tokens, iterator)
  }
}

/// Proposes the ordinary decode's own continuation, corrupted at chosen absolute positions, so a
/// round can accept every candidate, some prefix of them, or none.
private final class Row504ScriptedHead: Module, MTPDrafterModel {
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

  func draftBlock(target: any LanguageModel, lastToken: MLXArray, lastHidden: MLXArray,
    sharedKV: [String: (MLXArray, MLXArray)], positionDeltas: MLXArray?, queryOffset: Int,
    blockSize: Int, sampler: any LogitSampler) -> MLXArray {
    // The bonus token sits at absolute position `queryOffset`; candidate j predicts position
    // `queryOffset + j`, which is generated index `queryOffset + j - promptLength`.
    let proposals = (1 ..< blockSize).map { step -> Int32 in
      let position = queryOffset + step
      let index = position - promptLength
      let truth = index < reference.count ? reference[index] : 0
      return Int32(corrupt(position) ? (truth + 1) % vocabulary : truth)
    }
    return MLXArray(proposals, [1, blockSize - 1])
  }
}

/// Row 2311 fixture: proposes the ordinary continuation from its own emitted-token count,
/// corrupted where `corrupt` says, and counts what the verifier accepted.
private final class Row504CopySource: NativeSpeculativeCandidateSource, @unchecked Sendable {
  let identifier = "row504PromptCopy"
  private let reference: [Int]
  private let corrupt: @Sendable (Int) -> Bool
  private let lock = NSLock()
  private var position = 0
  private var proposed = 0
  private var accepted = 0

  init(reference: [Int], corrupt: @escaping @Sendable (Int) -> Bool) {
    self.reference = reference
    self.corrupt = corrupt
  }

  var proposedCount: Int { lock.withLock { proposed } }
  var acceptedCount: Int { lock.withLock { accepted } }
  var isActive: Bool { true }

  func propose(limit: Int) -> [Int] {
    lock.withLock {
      let end = Swift.min(reference.count, position + Swift.max(0, limit))
      guard position < end else { return [] }
      let tokens = (position..<end).map { index -> Int in
        let truth = reference[index]
        return corrupt(index) ? (truth + 1) % 96 : truth
      }
      proposed += tokens.count
      return tokens
    }
  }

  func record(proposed count: Int, accepted hits: Int, emitted: [Int]) {
    lock.withLock {
      accepted += hits
      position += emitted.count
    }
  }

  func iteratorSource() -> MTPDraftCandidateSource {
    MTPDraftCandidateSource(
      propose: { [self] limit in propose(limit: limit) },
      record: { [self] proposed, accepted, emitted in
        record(proposed: proposed, accepted: accepted, emitted: emitted)
      },
      isActive: { [self] in isActive })
  }
}

@Suite(.serialized)
struct NativeMTPHybridRewindRow504Tests {
  @Test func pinnedQwen35HybridTargetAdvertisesThreeTokenNativeRewind() throws {
    MetalLibraryAnchor.register
    let model = try Row504Fixture.model()
    #expect(model.maximumNativeTargetCacheRewind == 3)
    let cache = try model.newCache(parameters: nil)
    #expect(cache.contains { $0 is MambaCache })
    #expect(cache.contains { $0.isTrimmable })
  }

  @Test func everyAcceptedPrefixAtDepthsOneToThreeRewindsTheHybridCacheExactly() throws {
    MetalLibraryAnchor.register
    let model = try Row504Fixture.model()
    let parameters = GenerateParameters(maxTokens: 48, temperature: 0)
    let reference = try Row504Fixture.ordinaryTokens(model, parameters: parameters)
    #expect(reference.count == 48)

    let patterns: [(String, @Sendable (Int) -> Bool)] = [
      ("all accepted", { _ in false }),
      ("all rejected", { _ in true }),
      ("every third", { $0 % 3 == 0 }),
      ("every second", { $0 % 2 == 1 }),
      ("sparse", { ($0 * 7) % 11 < 3 }),
    ]
    for depth in 1 ... 3 {
      var rejectedByCount = [Int: Int]()
      for (name, corrupt) in patterns {
        let head = Row504ScriptedHead(reference: reference, promptLength: Row504Fixture.promptTokens.count,
          vocabulary: 96, corrupt: corrupt)
        let run = try Row504Fixture.mtpTokens(model, drafter: head, depth: depth, parameters: parameters)
        #expect(run.iterator.blockSize == depth + 1, "depth \(depth) must not be clamped")
        #expect(run.tokens == reference, "depth \(depth), pattern \(name)")
        let telemetry = try #require(run.iterator.speculativeDecodingTelemetry)
        #expect(telemetry.acceptedDraftTokenCount + telemetry.rejectedDraftTokenCount == telemetry.draftTokenCount)
        #expect(telemetry.emittedTokenCount == reference.count)
        if name == "all accepted" { #expect(telemetry.rejectedDraftTokenCount == 0) }
        if name == "all rejected" { #expect(telemetry.acceptedDraftTokenCount == 0) }
        rejectedByCount[telemetry.rejectedDraftTokenCount, default: 0] += 1
      }
      #expect(rejectedByCount.keys.contains { $0 > 0 }, "depth \(depth) must exercise rollback")
    }
  }

  @Test func outputBudgetsAndEarlyFinishRewindCommittedLookaheadExactly() throws {
    MetalLibraryAnchor.register
    let model = try Row504Fixture.model()
    let full = try Row504Fixture.ordinaryTokens(model, parameters: GenerateParameters(maxTokens: 20, temperature: 0))
    for depth in 1 ... 3 {
      for budget in 1 ... 13 {
        let parameters = GenerateParameters(maxTokens: budget, temperature: 0)
        let head = Row504ScriptedHead(reference: full, promptLength: Row504Fixture.promptTokens.count,
          vocabulary: 96, corrupt: { $0 % 4 == 2 })
        let run = try Row504Fixture.mtpTokens(model, drafter: head, depth: depth, parameters: parameters)
        #expect(run.tokens == Array(full.prefix(budget)), "depth \(depth), budget \(budget)")
      }
    }
  }

  /// Row 2311: a prompt-copy source fills rounds with host token ids instead of head drafts.
  /// The target verifies them exactly as it verifies head candidates, so every accepted-prefix
  /// pattern must still reproduce ordinary decoding, including a source that stops proposing.
  @Test func externalPromptCopyCandidatesVerifyExactlyAtDepthsOneToThree() throws {
    MetalLibraryAnchor.register
    let model = try Row504Fixture.model()
    let parameters = GenerateParameters(maxTokens: 40, temperature: 0)
    let reference = try Row504Fixture.ordinaryTokens(model, parameters: parameters)
    let patterns: [(String, @Sendable (Int) -> Bool)] = [
      ("all accepted", { _ in false }),
      ("all rejected", { _ in true }),
      ("every second", { $0 % 2 == 1 }),
    ]
    for depth in 1 ... 3 {
      for (name, corrupt) in patterns {
        let head = Row504ScriptedHead(reference: reference, promptLength: Row504Fixture.promptTokens.count,
          vocabulary: 96, corrupt: { _ in true })
        let source = Row504CopySource(reference: reference, corrupt: corrupt)
        var iterator = try MTPSpeculativeTokenIterator(
          input: LMInput(tokens: MLXArray(Row504Fixture.promptTokens)), mainModel: model,
          drafter: head, mainCache: model.newCache(parameters: parameters), parameters: parameters,
          blockSize: depth + 1, candidateSource: source.iteratorSource())
        var tokens: [Int] = []
        while let token = iterator.next() { tokens.append(token) }
        #expect(tokens == reference, "depth \(depth), pattern \(name)")
        #expect(source.proposedCount > 0, "depth \(depth), pattern \(name): the source must be asked")
        let telemetry = try #require(iterator.speculativeDecodingTelemetry)
        #expect(telemetry.draftTokenCount >= source.proposedCount)
        #expect(telemetry.acceptedDraftTokenCount >= source.acceptedCount)
      }
    }
  }

  @Test func pinnedQwen35MTPHeadChainsUpToThreeCandidatesAndStaysExact() throws {
    MetalLibraryAnchor.register
    let model = try Row504Fixture.model()
    MLXRandom.seed(1504)
    let head = Qwen35MTPDraftModel(try Row504Fixture.configuration(mtpLayers: 1))
    head.update(parameters: head.parameters().mapValues { $0.asType(.bfloat16) })
    eval(head.parameters())
    #expect(head.maximumBlockSize == 4)
    #expect(!head.requiresGreedySampling)
    #expect(NativeMTPModel.supportedDepths(maximumBlockSize: head.maximumBlockSize) == [1, 2, 3])

    let parameters = GenerateParameters(maxTokens: 40, temperature: 0)
    let reference = try Row504Fixture.ordinaryTokens(model, parameters: parameters)
    for depth in 1 ... 3 {
      let run = try Row504Fixture.mtpTokens(model, drafter: head, depth: depth, parameters: parameters)
      let telemetry = try #require(run.iterator.speculativeDecodingTelemetry)
      #expect(run.tokens == reference, "depth \(depth)")
      #expect(run.iterator.passthroughReason == nil)
      #expect(telemetry.draftTokenCount > 0)
      #expect(telemetry.acceptedDraftTokenCount + telemetry.rejectedDraftTokenCount == telemetry.draftTokenCount)
      // Every round proposes the full depth except the budget-limited last ones.
      #expect(telemetry.draftTokenCount <= depth * telemetry.roundCount)
      #expect(telemetry.draftTokenCount > (depth - 1) * telemetry.roundCount)
    }
  }

  @Test func seededSampledRequestsDrawTheTargetSamplerOncePerEmittedToken() throws {
    MetalLibraryAnchor.register
    let model = try Row504Fixture.model()
    MLXRandom.seed(2504)
    let head = Qwen35MTPDraftModel(try Row504Fixture.configuration(mtpLayers: 1))
    head.update(parameters: head.parameters().mapValues { $0.asType(.bfloat16) })
    eval(head.parameters())
    for seed in [UInt64(1), 7, 42] {
      let parameters = GenerateParameters(maxTokens: 32, temperature: 0.9, topP: 0.95, seed: seed)
      let reference = try Row504Fixture.ordinaryTokens(model, parameters: parameters)
      for depth in 1 ... 3 {
        let run = try Row504Fixture.mtpTokens(model, drafter: head, depth: depth, parameters: parameters)
        #expect(run.iterator.passthroughReason == nil, "sampled requests stay on the verifier")
        #expect(run.tokens == reference, "seed \(seed), depth \(depth)")
      }
    }
  }

  @Test func depthsAboveTheHeadCapacityAreRefusedBeforeGeneration() throws {
    #expect(NativeMTPModel.supportedDepths(maximumBlockSize: 4) == [1, 2, 3])
    #expect(try NativeMTPModel.blockSize(depth: 3, maximumBlockSize: 4) == 4)
    #expect(throws: CoreFailure.self) { try NativeMTPModel.blockSize(depth: 3, maximumBlockSize: 3) }
  }

  @Test func sidecarNormConventionSelectsTheMatchingPinnedRegistration() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-mtp-norms-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }
    func sidecar(_ name: String, queryKey: Float, low: Float) throws -> URL {
      let url = root.appendingPathComponent(name)
      let tensors: [(String, Float)] = [
        ("mtp.layers.0.self_attn.q_norm.weight", queryKey), ("mtp.layers.0.self_attn.k_norm.weight", queryKey),
        ("mtp.layers.0.input_layernorm.weight", low), ("mtp.pre_fc_norm_hidden.weight", low),
      ]
      var header: [String: Any] = [:]
      var payload = Data()
      for (tensor, value) in tensors {
        let start = payload.count
        for _ in 0 ..< 8 {
          // BF16 is the upper half of the float's bit pattern.
          var little = UInt16(truncatingIfNeeded: value.bitPattern >> 16).littleEndian
          payload.append(Data(bytes: &little, count: 2))
        }
        header[tensor] = ["dtype": "BF16", "shape": [8], "data_offsets": [start, payload.count]]
      }
      let headerData = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
      var length = UInt64(headerData.count).littleEndian
      var bytes = Data(bytes: &length, count: 8)
      bytes.append(headerData)
      bytes.append(payload)
      try bytes.write(to: url)
      return url
    }
    func size(_ url: URL) throws -> UInt64 { UInt64(try #require(try url.resourceValues(forKeys: [.fileSizeKey]).fileSize)) }

    let final = try sidecar("final.safetensors", queryKey: 1.75, low: 1.3)
    let raw = try sidecar("raw.safetensors", queryKey: 0.74, low: 0.3)
    #expect(try NativeMTPModel.sidecarNormConvention(at: final, size: size(final)) == .final)
    #expect(try NativeMTPModel.sidecarNormConvention(at: raw, size: size(raw)) == .zeroCentred)

    #expect(try NativeMTPModel.drafterModelType(rootModelType: "qwen3_5", convention: .final) == "qwen3_5_mtp")
    #expect(try NativeMTPModel.drafterModelType(rootModelType: "qwen3_5_moe", convention: .final) == "qwen3_5_mtp")
    #expect(try NativeMTPModel.drafterModelType(rootModelType: "qwen3_5", convention: .zeroCentred) == "qwen3_5")
    #expect(try NativeMTPModel.drafterModelType(rootModelType: "qwen3_5", convention: .unknown) == "qwen3_5")
    #expect(throws: CoreFailure.self) {
      try NativeMTPModel.drafterModelType(rootModelType: "qwen3_5_mtp", convention: .zeroCentred)
    }
  }
}
