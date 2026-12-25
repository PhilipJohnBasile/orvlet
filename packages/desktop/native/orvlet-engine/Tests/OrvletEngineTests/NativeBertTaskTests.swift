// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

private actor BertTaskFake: LocalQwenRerankResponding, LocalBertPredicting {
  let value: NativeBertTaskResult
  private(set) var calls = 0
  init(_ value: NativeBertTaskResult) { self.value = value }
  func rerank(model: String, query: String, documents: [String], instruction: String?) async throws -> NativeQwenRerankResult {
    throw CoreFailure(code: "unavailable_capability", message: "Wrong task.")
  }
  func predictBert(_ request: NativeBertTaskRequest) async throws -> NativeBertTaskResult { calls += 1; return value }
}
private actor BertTaskTurns: EngineSpeechModelTurns {
  private(set) var began = 0
  private(set) var ended: [Bool] = []
  func beginSpeechModelTurn() async throws { began += 1 }
  func endSpeechModelTurn(counted: Bool) async { ended.append(counted) }
}

@Suite struct NativeBertTaskTests {
  func config() -> [String: Any] {
    ["model_type": "bert", "architectures": ["BertForMaskedLM"], "hidden_act": "gelu",
      "hidden_size": 8, "num_attention_heads": 2, "num_hidden_layers": 1, "intermediate_size": 16,
      "max_position_embeddings": 16, "vocab_size": 200, "type_vocab_size": 2, "pad_token_id": 0, "layer_norm_eps": 1e-12]
  }
  func request() -> NativeBertTaskRequest { .init(model: "bert-task:/tmp/checkpoint", task: .fillMask, text: "The [MASK].", textPair: nil, topK: 2) }
  func result() -> NativeBertTaskResult {
    .init(task: .fillMask, ids: [101, 11, 103, 12, 102], segments: [0, 0, 0, 0, 0], masks: [
      .init(position: 2, candidates: [
        .init(tokenID: 31, token: "city", logit: 8, probability: 0.7, text: "the city."),
        .init(tokenID: 32, token: "town", logit: 7, probability: 0.2, text: "the town.")])], relationships: [])
  }
  @Test func taskMetadataDoesNotTreatEmbeddingsOrClassifiersAsMaskedLanguageHeads() throws {
    let geometry = try NativeBertTaskSelection.metadata(config())
    #expect(geometry.dimensions == 8 && geometry.positions == 16)
    for patch: [String: Any] in [["architectures": ["BertModel"]], ["architectures": ["BertForSequenceClassification"]],
      ["hidden_act": "silu"], ["auto_map": ["AutoModel": "custom.Model"]], ["position_embedding_type": "relative_key"],
      ["tie_word_embeddings": "true"], ["tie_word_embeddings": 1], ["num_hidden_layers": true],
      ["quantization_config": ["bits": 4]], ["is_decoder": true]] {
      #expect(throws: (any Error).self) { try NativeBertTaskSelection.metadata(config().merging(patch) { _, next in next }) }
    }
  }
  @Test func classifiesCompleteOptionalHeadsAndRequiresAnUntiedDecoder() throws {
    let geometry = try NativeBertTaskSelection.metadata(config())
    let plain = try NativeBertTaskSelection.expectedTensors(geometry, header: [:], tied: true)
    #expect(!plain.relationship && plain.tensors["cls.predictions.bias"] == [200])
    #expect(plain.tensors["classifier.weight"] == nil && plain.tensors["bert.pooler.dense.weight"] == nil)
    let untied = try NativeBertTaskSelection.expectedTensors(geometry, header: [:], tied: false)
    #expect(untied.tensors["cls.predictions.decoder.weight"] == [200, 8])
    let head: [String: Any] = ["bert.pooler.dense.weight": 1, "bert.pooler.dense.bias": 1,
      "cls.seq_relationship.weight": 1, "cls.seq_relationship.bias": 1]
    let complete = try NativeBertTaskSelection.expectedTensors(geometry, header: head, tied: true)
    #expect(complete.relationship && complete.tensors["cls.seq_relationship.weight"] == [2, 8])
    for key in head.keys {
      var incomplete = head; incomplete.removeValue(forKey: key)
      #expect(throws: (any Error).self) { try NativeBertTaskSelection.expectedTensors(geometry, header: incomplete, tied: true) }
    }
  }
  @Test func normalizesLegacyLayerNormNamesWithoutDiscardingConflictingAliases() throws {
    let values = try NativeBertTaskSelection.normalized(["bert.embeddings.LayerNorm.gamma": 1,
      "cls.predictions.transform.LayerNorm.beta": 2, "cls.seq_relationship.bias": 3])
    #expect(values["bert.embeddings.LayerNorm.weight"] == 1)
    #expect(values["cls.predictions.transform.LayerNorm.bias"] == 2)
    #expect(values["cls.seq_relationship.bias"] == 3)
    #expect(throws: (any Error).self) { try NativeBertTaskSelection.normalized(["x.LayerNorm.gamma": 1, "x.LayerNorm.weight": 2]) }
  }
  @Test func recognizesThePublishedLegacyTokenizerWithoutRewritingItsDataOrAcceptingConflicts() throws {
    let vocab = ["[UNK]": 0, "[MASK]": 1, "[CLS]": 2, "[SEP]": 3]
    var data: [String: Any] = ["model": ["vocab": vocab, "unk_token": "[UNK]", "continuing_subword_prefix": "##", "max_input_chars_per_word": 100],
      "decoder": ["type": "WordPiece", "prefix": "##", "cleanup": true],
      "normalizer": ["type": "BertNormalizer", "lowercase": true], "pre_tokenizer": ["type": "BertPreTokenizer"],
      "post_processor": ["type": "TemplateProcessing"]]
    let config: [String: Any] = ["do_lower_case": true]
    let fixed = try NativeBertTaskSelection.tokenizerConfiguration(config, data: data, vocabulary: 4)
    #expect(fixed["tokenizer_class"] as? String == "BertTokenizer" && config["tokenizer_class"] == nil)
    #expect((data["model"] as? [String: Any])?["type"] == nil)
    #expect(throws: (any Error).self) { try NativeBertTaskSelection.tokenizerConfiguration(["do_lower_case": false], data: data, vocabulary: 4) }
    data["decoder"] = ["type": "WordPiece", "prefix": "invalid"]
    #expect(throws: (any Error).self) { try NativeBertTaskSelection.tokenizerConfiguration(config, data: data, vocabulary: 4) }
  }
  @Test func completeWordHeadPayloadIsRequired() throws {
    let geometry = try NativeBertTaskSelection.metadata(config())
    let tensors = try NativeBertTaskSelection.expectedTensors(geometry, header: [:], tied: true).tensors
    var header: [String: Any] = [:], offset: UInt64 = 0
    for (name, shape) in tensors.sorted(by: { $0.key < $1.key }) {
      let end = offset + UInt64(shape.reduce(4, *))
      header[name] = ["dtype": "F32", "shape": shape, "data_offsets": [offset, end]]
      offset = end
    }
    try NativeEncoderRerankerSelection.validateShard(header, bytes: offset, expected: tensors)
    header.removeValue(forKey: "cls.predictions.bias")
    #expect(throws: (any Error).self) { try NativeEncoderRerankerSelection.validateShard(header, bytes: offset, expected: tensors) }
  }
  @Test func masksUseActualTokenIDsAndCompleteWindowWithoutTruncation() throws {
    #expect(try NativeBertTasks.maskPositions([101, 103, 20, 103, 102], mask: 103, maximum: 5, vocabulary: 200) == [1, 3])
    for ids in [[101, 20, 102], Array(repeating: 103, count: 9), [101, 103, -1, 102], [101, 103, 200, 102]] {
      #expect(throws: (any Error).self) { try NativeBertTasks.maskPositions(ids, mask: 103, maximum: 8, vocabulary: 200) }
    }
    #expect(throws: (any Error).self) { try NativeBertTasks.maskPositions([101, 103, 20, 102], mask: 103, maximum: 3, vocabulary: 200) }
  }
  @Test func vocabularyRankingHasStableTiesAndRefusesInvalidProbabilitySemantics() throws {
    #expect(try NativeBertTasks.ranked(logits: [2, 2, 1], probabilities: [0.4, 0.4, 0.2], count: 3) == [0, 1, 2])
    #expect(throws: (any Error).self) { try NativeBertTasks.ranked(logits: [2, 1], probabilities: [0.4, 0.2], count: 2) }
    #expect(throws: (any Error).self) { try NativeBertTasks.ranked(logits: [.nan, 1], probabilities: [0.8, 0.2], count: 2) }
    #expect(throws: (any Error).self) { try NativeBertTasks.ranked(logits: [2, 1], probabilities: [1, -0.1], count: 2) }
  }
  @Test func classifiersRequireExactLabelsAndPreserveIndependentProbabilitySemantics() throws {
    let config: [String: Any] = ["architectures": ["BertForSequenceClassification"],
      "id2label": ["0": "good", "1": "bad"], "label2id": ["good": 0, "bad": 1]]
    let single = try NativeBertClassification.inspect(config)
    #expect(single.mode == .singleLabel && single.labels == ["good", "bad"])
    let multi = try NativeBertClassification.inspect(config.merging(["problem_type": "multi_label_classification"]) { _, value in value })
    #expect(multi.mode == .multiLabel)
    #expect(try NativeBertTasks.ranked(logits: [1, 1], probabilities: [0.8, 0.8], count: 2, normalized: false) == [0, 1])
    for patch: [String: Any] in [["problem_type": "regression"], ["problem_type": true],
      ["id2label": ["1": "good", "2": "bad"]], ["id2label": ["0": "same", "1": "same"]],
      ["id2label": ["0": " ", "1": "bad"]], ["label2id": ["good": 1, "bad": 0]],
      ["label2id": ["good": false, "bad": true]], ["num_labels": 3], ["_num_labels": true],
      ["architectures": ["BertModel"]]] {
      #expect(throws: (any Error).self) { try NativeBertClassification.inspect(config.merging(patch) { _, value in value }) }
    }
    let tensors = single.tensors(try NativeBertTaskSelection.metadata(self.config()))
    #expect(tensors["classifier.weight"] == [2, 8] && tensors["bert.pooler.dense.weight"] == [8, 8])
    #expect(tensors["cls.predictions.bias"] == nil)
  }
  @Test func multilingualTokenizerReadUsesAnExplicitBoundWithoutChangingOtherMetadataLimits() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let value = ["vocabularyFixture": String(repeating: "a", count: 1 << 20)]
    try JSONSerialization.data(withJSONObject: value).write(to: directory.appendingPathComponent("tokenizer.json"))
    await #expect(throws: (any Error).self) { try await NativeDecoderEmbeddingSelection.json(directory, "tokenizer.json") }
    let read = try await NativeDecoderEmbeddingSelection.json(directory, "tokenizer.json", maximumBytes: 32 << 20) as? [String: String]
    #expect(read == value)
    await #expect(throws: (any Error).self) { try await NativeDecoderEmbeddingSelection.json(directory, "tokenizer.json", maximumBytes: 33 << 20) }
  }
  @Test func classificationResponseChecksEveryLabelAndDoesNotNormalizeIndependentScores() throws {
    let request = NativeBertTaskRequest(model: "bert-task:/tmp/checkpoint", task: .classify, text: "Test.", textPair: nil, topK: 5)
    try request.validate()
    var result = NativeBertTaskResult(task: .classify, ids: [101, 20, 102], segments: [0, 0, 0], masks: [], relationships: [],
      classifications: [.init(index: 0, label: "a", logit: 1, probability: 0.8), .init(index: 1, label: "b", logit: 1, probability: 0.8)],
      classificationMode: .multiLabel)
    #expect(try EngineUtilityAPI.bertResponse(result, request: request)["classification_mode"] as? String == "multi-label")
    result.classificationMode = .singleLabel
    #expect(throws: (any Error).self) { try EngineUtilityAPI.bertResponse(result, request: request) }
    result.classificationMode = .multiLabel
    result.classifications[1] = .init(index: 0, label: "b", logit: 1, probability: 0.8)
    #expect(throws: (any Error).self) { try EngineUtilityAPI.bertResponse(result, request: request) }
    #expect(throws: (any Error).self) { try NativeBertTaskRequest(model: request.model, task: .classify, text: "Test", textPair: "   ", topK: 5).validate() }
  }
  private func response(_ api: EngineUtilityAPI, _ patch: [String: Any] = [:]) async throws -> (Int, [String: Any]) {
    var sockets: [Int32] = [-1, -1]
    #expect(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
    defer { close(sockets[0]); close(sockets[1]) }
    let object: [String: Any] = ["model": "bert-task:/tmp/checkpoint", "task": "fill-mask", "text": "The [MASK].", "top_k": 2]
    let body = try JSONSerialization.data(withJSONObject: object.merging(patch) { _, next in next })
    let outcome = await api.serve(sockets[0], method: "POST", route: "/v1/encoder/predict", body: body)
    shutdown(sockets[0], SHUT_WR)
    var bytes = [UInt8](repeating: 0, count: 65536)
    let count = read(sockets[1], &bytes, bytes.count)
    let wire = Data(bytes.prefix(max(0, count)))
    let marker = try #require(wire.range(of: Data("\r\n\r\n".utf8)))
    return (outcome.status, try JSONSerialization.jsonObject(with: wire.suffix(from: marker.upperBound)) as? [String: Any] ?? [:])
  }
  @Test func routePreservesHeadProbabilitiesCompleteTokensAndOwnerOnlyAdmission() async throws {
    let fake = BertTaskFake(result()), api = EngineUtilityAPI(tokens: nil, embeddings: nil, reranker: fake)
    let (status, body) = try await response(api)
    #expect(status == 200 && body["task"] as? String == "fill-mask")
    #expect(body["input_ids"] as? [Int] == result().ids)
    let masks = try #require(body["predictions"] as? [[String: Any]])
    #expect(masks.first?["position"] as? Int == 2)
    let denied = try await EngineCallerScope.$current.withValue("key:test") { try await response(api) }
    #expect(denied.0 != 200)
    #expect(await fake.calls == 1)
  }
  @Test func routeRefusesIgnoredOptionsInvalidIntegersAndWrongTasksBeforeDispatch() async throws {
    let fake = BertTaskFake(result()), api = EngineUtilityAPI(tokens: nil, embeddings: nil, reranker: fake)
    for patch: [String: Any] in [["top_k": true], ["top_k": 1.5], ["top_k": 0], ["task": "chat"],
      ["text_pair": "other"], ["temperature": 0.5], ["model": "bert-task:relative"]] {
      #expect(try await response(api, patch).0 == 400)
    }
    #expect(await fake.calls == 0)
  }
  @Test func terminalCancellationWinsEvenWhenPredictionReturnsAValidLateResult() async throws {
    let registry = EngineCancellationRegistry()
    let callback: @Sendable () -> Void = {}
    let handle = try #require(registry.register("chatcmpl-task", cancel: callback))
    #expect(registry.cancel(handle.id).cancelled)
    let (status, _) = try await response(.init(tokens: nil, embeddings: nil, reranker: BertTaskFake(result()), cancellation: handle))
    #expect(status == 499)
    registry.unregister(handle)
    #expect(registry.activeCount == 0)
    #expect(EngineUtilityAPI.cancellableTextTaskRoutes.contains("/v1/encoder/predict"))
  }
  @Test func malformedHeadOutputIsRefusedWithoutReturningPredictions() throws {
    let original = result()
    let wrong = NativeBertTaskResult(task: .fillMask, ids: original.ids, segments: original.segments,
      masks: [original.masks[0], original.masks[0]], relationships: [])
    #expect(throws: (any Error).self) { try EngineUtilityAPI.bertResponse(wrong, request: request()) }
  }
  @Test func failedBertTaskReleasesTheExistingModelTurnAndMemory() async throws {
    let turns = BertTaskTurns(), governor = EngineGovernor(observeSystem: false)
    let owner = NativeQwenReranker(governor: governor, turns: turns)
    do {
      _ = try await owner.predictBert(.init(model: "bert-task:/tmp/missing-\(UUID().uuidString)", task: .fillMask,
        text: "The [MASK].", textPair: nil, topK: 2))
      Issue.record("An incomplete task checkpoint loaded.")
    } catch { }
    #expect(await turns.began == 1)
    #expect(await turns.ended == [false])
    #expect(governor.reservedBytes == 0)
  }
}
