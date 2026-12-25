// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 603: EAGLE-3 draft-head speculation on a Qwen3 target. A tiny randomly initialised Qwen3
/// target and EAGLE-3 head run through the pinned MTP verifier; the output must equal ordinary
/// decoding token for token, greedy and seeded-sampled, at depths 1–3.
private enum Row603Fixture {
  static let prompt: [Int32] = [5, 11, 23, 2, 40, 7]
  static let vocabulary = 96
  static let draftVocabulary = 48

  static func target(seed: UInt64 = 603) throws -> Qwen3Model {
    let json = """
      {"hidden_size":64,"num_hidden_layers":8,"intermediate_size":128,"num_attention_heads":2,
       "num_key_value_heads":1,"head_dim":32,"rms_norm_eps":1e-6,"vocab_size":96,"rope_theta":1000000,
       "tie_word_embeddings":false,"max_position_embeddings":4096}
      """
    MLXRandom.seed(seed)
    let model = Qwen3Model(try JSONDecoder().decode(Qwen3Configuration.self, from: Data(json.utf8)))
    eval(model.parameters())
    return model
  }

  static var headConfiguration: NativeEagle3Configuration {
    NativeEagle3Configuration(hiddenSize: 64, intermediateSize: 128, attentionHeads: 2, kvHeads: 1, headDimension: 32,
      rmsNormEps: 1e-6, ropeTheta: 1_000_000, targetVocabularySize: vocabulary, draftVocabularySize: draftVocabulary,
      targetHiddenSize: 64, normBeforeResidual: true, auxiliaryLayers: [2, 4, 5])
  }

  static func head(seed: UInt64 = 1603) throws -> NativeEagle3Drafter {
    MLXRandom.seed(seed)
    let head = NativeEagle3Drafter(headConfiguration)
    eval(head.parameters())
    // Draft id d maps to target id 2d: the draft vocabulary covers the even target ids.
    try head.setDraftToTarget(MLXArray((0 ..< Int32(draftVocabulary)).map { $0 }))
    return head
  }

  static func ordinary(_ model: Qwen3Model, _ parameters: GenerateParameters) throws -> [Int] {
    var iterator = try TokenIterator(input: LMInput(tokens: MLXArray(prompt)), model: model,
      cache: model.newCache(parameters: parameters), parameters: parameters)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return tokens
  }

  static func speculative(_ model: Qwen3Model, _ head: NativeEagle3Drafter, depth: Int,
    _ parameters: GenerateParameters) throws -> (tokens: [Int], iterator: MTPSpeculativeTokenIterator) {
    var iterator = try MTPSpeculativeTokenIterator(input: LMInput(tokens: MLXArray(prompt)), mainModel: model,
      drafter: head, mainCache: model.newCache(parameters: parameters), parameters: parameters, blockSize: depth + 1)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return (tokens, iterator)
  }
}

@Suite(.serialized)
struct NativeEagle3Row603Tests {
  @Test func qwen3TargetEmitsTheHeadFeatureLayersOnlyWhenTheVerifierOptsIn() throws {
    MetalLibraryAnchor.register
    let model = try Row603Fixture.target()
    let tokens = LMInput.Text(tokens: MLXArray(Row603Fixture.prompt)[.newAxis, 0...])
    var optIn = LMOutput.State()
    optIn[mtpEmitFlagKey] = true

    #expect(model(tokens, cache: nil, state: optIn).state == nil, "no head attached: nothing is emitted")
    model.orvletAuxiliaryHiddenLayers = [2, 4, 5]
    let plain = model(tokens, cache: nil, state: nil)
    let emitted = model(tokens, cache: nil, state: optIn)
    let features = try #require(emitted.state?[mtpLastHiddenStatesKey])
    #expect(features.shape == [1, Row603Fixture.prompt.count, 3 * 64])
    #expect(plain.state == nil)
    eval(plain.logits, emitted.logits)
    #expect(abs(plain.logits - emitted.logits).max().item(Float.self) == 0, "emitting features leaves logits unchanged")
    model.orvletAuxiliaryHiddenLayers = nil
  }

  @Test func eagle3SpeculationAtDepthsOneToThreeMatchesOrdinaryDecoding() throws {
    MetalLibraryAnchor.register
    let model = try Row603Fixture.target()
    let head = try Row603Fixture.head()
    #expect(head.maximumBlockSize == 4)
    #expect(!head.requiresGreedySampling)
    model.orvletAuxiliaryHiddenLayers = head.configuration.auxiliaryLayers
    defer { model.orvletAuxiliaryHiddenLayers = nil }

    let greedy = GenerateParameters(maxTokens: 40, temperature: 0)
    let reference = try Row603Fixture.ordinary(model, greedy)
    for depth in 1 ... 3 {
      let run = try Row603Fixture.speculative(model, head, depth: depth, greedy)
      let telemetry = try #require(run.iterator.speculativeDecodingTelemetry)
      #expect(run.iterator.passthroughReason == nil)
      #expect(run.tokens == reference, "greedy, depth \(depth)")
      #expect(telemetry.draftTokenCount > 0)
      #expect(telemetry.acceptedDraftTokenCount + telemetry.rejectedDraftTokenCount == telemetry.draftTokenCount)
      // Candidates map through d2t, so every proposal is an even target id.
      #expect(run.iterator.blockSize == depth + 1)
    }
    for seed in [UInt64(3), 9] {
      let sampled = GenerateParameters(maxTokens: 24, temperature: 0.9, topP: 0.95, seed: seed)
      let reference = try Row603Fixture.ordinary(model, sampled)
      for depth in 1 ... 3 {
        #expect(try Row603Fixture.speculative(model, head, depth: depth, sampled).tokens == reference,
          "seed \(seed), depth \(depth)")
      }
    }
  }

  @Test func draftToTargetMapsMustStayInsideTheTargetVocabulary() throws {
    MetalLibraryAnchor.register
    let head = NativeEagle3Drafter(Row603Fixture.headConfiguration)
    #expect(throws: CoreFailure.self) { try head.setDraftToTarget(MLXArray([Int32](repeating: 0, count: 3))) }
    #expect(throws: CoreFailure.self) {
      try head.setDraftToTarget(MLXArray([Int32](repeating: 90, count: Row603Fixture.draftVocabulary)))
    }
    try head.setDraftToTarget(MLXArray([Int32](repeating: 0, count: Row603Fixture.draftVocabulary)))
  }

  @Test func headAdmissionMatchesArchitectureDimensionsAndVocabulary() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-eagle3-" + UUID().uuidString)
    let target = root.appendingPathComponent("target"), head = root.appendingPathComponent("head")
    try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: head, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    func write(_ object: [String: Any], _ url: URL) throws {
      try JSONSerialization.data(withJSONObject: object).write(to: url)
    }
    try write(["model_type": "qwen3", "hidden_size": 64, "num_hidden_layers": 8, "vocab_size": 96],
      target.appendingPathComponent("config.json"))
    try Data([1, 2, 3, 4]).write(to: target.appendingPathComponent("model.safetensors"))
    var headConfig: [String: Any] = [
      "speculators_model_type": "eagle3", "draft_vocab_size": 48, "norm_before_residual": true,
      "speculators_config": ["verifier": ["architectures": ["Qwen3ForCausalLM"]]],
      "transformer_layer_config": ["hidden_size": 64, "intermediate_size": 128, "num_attention_heads": 2,
        "num_key_value_heads": 1, "head_dim": 32, "num_hidden_layers": 1, "vocab_size": 96, "rope_theta": 1_000_000,
        "rms_norm_eps": 1e-6],
    ]
    try write(headConfig, head.appendingPathComponent("config.json"))
    try Data(repeating: 0, count: 64).write(to: head.appendingPathComponent("model.safetensors"))
    let files = try ["config.json", "model.safetensors"].map { try LocalMLXModel.fileIdentity(target.appendingPathComponent($0)) }
    let selection = LocalMLXModel(directory: target, identity: String(repeating: "c", count: 64), label: "fixture",
      contextTokens: 512, weightsBytes: 4, kvBytesPerToken: 8, files: files, loader: .language,
      loadConfiguration: NativeModelLoadConfiguration(directory: target, label: "fixture", family: "qwen3"))

    #expect(NativeEagle3Head.declaresEagle3(head))
    // The head ships no tokenizer (it reads its target's tokens) yet is a complete catalog folder.
    #expect(HubModelFiles.complete(head))
    let prepared = try NativeEagle3Head.prepare(directory: head, target: selection)
    #expect(prepared.configuration.auxiliaryLayers == [2, 4, 5])
    #expect(prepared.configuration == Row603Fixture.headConfiguration)
    // A models folder may hold links to the snapshot files.
    let linked = root.appendingPathComponent("linked-head")
    try FileManager.default.createDirectory(at: linked, withIntermediateDirectories: true)
    for name in ["config.json", "model.safetensors"] {
      try FileManager.default.createSymbolicLink(at: linked.appendingPathComponent(name),
        withDestinationURL: head.appendingPathComponent(name))
    }
    #expect(NativeEagle3Head.declaresEagle3(linked))
    #expect(try NativeEagle3Head.prepare(directory: linked, target: selection).configuration == prepared.configuration)

    headConfig["transformer_layer_config"] = ["hidden_size": 64, "intermediate_size": 128, "num_attention_heads": 2,
      "num_key_value_heads": 1, "head_dim": 32, "num_hidden_layers": 1, "vocab_size": 100]
    try write(headConfig, head.appendingPathComponent("config.json"))
    #expect(throws: CoreFailure.self) { try NativeEagle3Head.prepare(directory: head, target: selection) }

    headConfig["speculators_config"] = ["verifier": ["architectures": ["LlamaForCausalLM"]]]
    try write(headConfig, head.appendingPathComponent("config.json"))
    #expect(throws: CoreFailure.self) { try NativeEagle3Head.prepare(directory: head, target: selection) }
  }
}
