// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private actor QwenRerankFake: LocalQwenRerankResponding {
  let scores: [Double]
  private(set) var calls = 0
  private(set) var instruction: String?
  init(scores: [Double] = [0.9, 0.1, 0.9]) { self.scores = scores }
  func rerank(model: String, query: String, documents: [String], instruction: String?) async throws -> NativeQwenRerankResult {
    calls += 1; self.instruction = instruction
    return .init(scores: scores, promptTokens: 45)
  }
}

private actor QwenRerankLatch {
  private var continuation: CheckedContinuation<Void, Never>?
  private var opened = false
  private(set) var entered = false
  func wait() async {
    entered = true
    if opened { return }
    await withCheckedContinuation { continuation = $0 }
  }
  func open() { opened = true; continuation?.resume(); continuation = nil }
}

private actor QwenRerankTurns: EngineSpeechModelTurns {
  private(set) var began = 0
  private(set) var ended: [Bool] = []
  func beginSpeechModelTurn() async throws { began += 1 }
  func endSpeechModelTurn(counted: Bool) async { ended.append(counted) }
}

private final class QwenDecisionLogitProbe: Module, LanguageModel, KVCacheDimensionProvider {
  var kvHeads: [Int] { [1] }
  var offsets: [Int] = []
  var lengths: [Int] = []
  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters) throws -> PrepareResult { .tokens(input.text) }
  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let tokens = inputs.asArray(Int.self)
    offsets.append(cache?.first?.offset ?? -1); lengths.append(tokens.count)
    if let first = cache?.first {
      let zeros = MLXArray.zeros([1, 1, tokens.count, 1])
      _ = first.update(keys: zeros, values: zeros)
    }
    // Unrelated tokens deliberately dominate the vocabulary; only yes/no may
    // enter the scoring denominator, and only the last position is a decision.
    var logits = [Float](repeating: 1000, count: tokens.count * 151669)
    for (row, token) in tokens.enumerated() {
      logits[row * 151669 + 9693] = Float(token)
      logits[row * 151669 + 2152] = 0
    }
    return MLXArray(logits, [1, tokens.count, 151669])
  }
}

@Suite(.serialized) struct NativeQwenRerankerTests {
  private func metadata(_ geometry: NativeDecoderEmbeddingSelection.Geometry = .small) -> (config: [String: Any], task: [String: Any], modules: [[String: Any]], score: [String: Any]) {
    let config: [String: Any] = ["model_type": "qwen3", "architectures": ["Qwen3ForCausalLM"],
      "hidden_size": geometry.dimensions, "num_hidden_layers": geometry.layers, "num_attention_heads": geometry.attentionHeads,
      "intermediate_size": geometry.intermediate, "tie_word_embeddings": geometry.tiedEmbeddings,
      "num_key_value_heads": 8, "head_dim": 128, "vocab_size": 151669, "max_position_embeddings": 40960,
      "hidden_act": "silu", "rms_norm_eps": 0.000001, "rope_theta": 1_000_000.0,
      "attention_bias": false, "use_sliding_window": false, "torch_dtype": "bfloat16", "rope_scaling": NSNull()]
    return (config, ["model_type": "CrossEncoder", "default_prompt_name": "query",
      "activation_fn": "torch.nn.modules.linear.Identity", "prompts": ["query": NativeQwenReranker.defaultInstruction]],
      [["idx": 0, "path": "", "type": "sentence_transformers.base.modules.transformer.Transformer"],
       ["idx": 1, "path": "1_LogitScore", "type": "sentence_transformers.cross_encoder.modules.logit_score.LogitScore"]],
      ["true_token_id": 9693, "false_token_id": 2152])
  }

  @Test func acceptsAllOfficialRerankerSizesAndTheirActualLMHeads() throws {
    for geometry in NativeDecoderEmbeddingSelection.Geometry.allCases {
      let m = metadata(geometry)
      #expect(try NativeQwenRerankerSelection.validateMetadata(config: m.config, task: m.task, modules: m.modules, score: m.score) == geometry)
      let tensors = NativeQwenRerankerSelection.expectedTensors(geometry)
      #expect(tensors["model.embed_tokens.weight"] == [151669, geometry.dimensions])
      #expect((tensors["lm_head.weight"] != nil) == (geometry == .large))
    }
  }

  @Test func rejectsEmbeddingGuardWrongDecisionHeadAndForeignQuantization() {
    let m = metadata()
    for patch: [String: Any] in [["architectures": ["Qwen3ForGuardModel"]], ["vocab_size": 151665],
      ["max_position_embeddings": 32768], ["quantization": ["bits": 4]], ["auto_map": ["AutoModel": "custom.Model"]]] {
      #expect(throws: (any Error).self) {
        try NativeQwenRerankerSelection.validateMetadata(config: m.config.merging(patch) { _, new in new }, task: m.task, modules: m.modules, score: m.score)
      }
    }
    #expect(throws: (any Error).self) {
      try NativeQwenRerankerSelection.validateMetadata(config: m.config, task: ["model_type": "SentenceTransformer"], modules: m.modules, score: m.score)
    }
    #expect(throws: (any Error).self) {
      try NativeQwenRerankerSelection.validateMetadata(config: m.config, task: m.task, modules: m.modules, score: ["true_token_id": 2152, "false_token_id": 9693])
    }
  }

  @Test func validatesActualCausalTensorNamespaceAndRejectsMissingLMHead() throws {
    let expected = NativeQwenRerankerSelection.expectedTensors(.large)
    let shape = try #require(expected["lm_head.weight"])
    let bytes = UInt64(151669 * 4096 * 2)
    let header: [String: Any] = ["lm_head.weight": ["dtype": "BF16", "shape": shape, "data_offsets": [UInt64(0), bytes]]]
    try NativeQwenRerankerSelection.validateShard(header, bytes: bytes, expected: ["lm_head.weight": shape])
    #expect(throws: (any Error).self) { try NativeQwenRerankerSelection.validateShard([:], bytes: bytes, expected: ["lm_head.weight": shape]) }
    #expect(throws: (any Error).self) { try NativeQwenRerankerSelection.validateShard(header, bytes: bytes + 1, expected: ["lm_head.weight": shape]) }
    #expect(throws: (any Error).self) { try NativeQwenRerankerSelection.validateShard(header, bytes: bytes, expected: ["model.embed_tokens.weight": shape]) }
  }

  @Test func promptBoundariesArePreservedAndNeverSilentlyTruncated() throws {
    #expect(try NativeQwenReranker.joinedTokens(prefix: [151644, 1], content: [2, 3], suffix: [151645, 4]) == [151644, 1, 2, 3, 151645, 4])
    for payload in [[151644], [151645], [151643], [-1], [151669], Array(repeating: 1, count: 8192)] {
      #expect(throws: (any Error).self) { try NativeQwenReranker.joinedTokens(prefix: [1], content: payload, suffix: [2]) }
    }
    #expect(NativeQwenReranker.content(query: "q", document: "d", instruction: "find") == "<Instruct>: find\n<Query>: q\n<Document>: d")
    #expect(NativeQwenReranker.promptSuffix.hasSuffix("<think>\n\n</think>\n\n"))
  }

  @Test func localSelectorAndInputLimitsRefuseAmbiguousOrOversizedRequests() throws {
    #expect(try NativeQwenReranker.directory(model: "qwen3-reranker:/tmp/a/../checkpoint").path == "/tmp/checkpoint")
    for value in ["Qwen/Qwen3-Reranker-0.6B", "qwen3-reranker:https://example.test/model", "qwen3-reranker:relative", "qwen3-reranker:/tmp/a\n"] {
      #expect(throws: (any Error).self) { try NativeQwenReranker.directory(model: value) }
    }
    try NativeQwenReranker.validateInputs(query: "q", documents: ["d"], instruction: nil)
    #expect(throws: (any Error).self) { try NativeQwenReranker.validateInputs(query: " ", documents: ["d"], instruction: nil) }
    #expect(throws: (any Error).self) { try NativeQwenReranker.validateInputs(query: "q", documents: Array(repeating: "d", count: 65), instruction: nil) }
    #expect(throws: (any Error).self) { try NativeQwenReranker.validateInputs(query: "q", documents: [String(repeating: "a", count: 65537)], instruction: nil) }
    #expect(throws: (any Error).self) { try NativeQwenReranker.validateInputs(query: "q", documents: ["d"], instruction: "") }
  }

  @Test func twoLogitSoftmaxIsStableAtExtremeInputs() throws {
    #expect(try NativeQwenReranker.probability(yes: 2, no: 2) == 0.5)
    #expect(try NativeQwenReranker.probability(yes: 10000, no: -10000) == 1)
    #expect(try NativeQwenReranker.probability(yes: -10000, no: 10000) == 0)
    #expect(abs(try NativeQwenReranker.probability(yes: 2, no: 0) - 0.8807970779778823) < 1e-14)
    #expect(throws: (any Error).self) { try NativeQwenReranker.probability(yes: .nan, no: 0) }
    #expect(throws: (any Error).self) { try NativeQwenReranker.probability(yes: 0, no: .infinity) }
  }

  @Test func chunksUseFinalPositionAndFreshCausalStateForEveryDocument() throws {
    MetalLibraryAnchor.register
    let model = QwenDecisionLogitProbe()
    let first = try NativeQwenReranker.scoreTokens(Array(repeating: 3, count: 128) + [10], model: model)
    let second = try NativeQwenReranker.scoreTokens([1, 2], model: model)
    #expect(abs(first - (1 / (1 + exp(-10.0)))) < 1e-12)
    #expect(abs(second - (1 / (1 + exp(-2.0)))) < 1e-12)
    #expect(model.lengths == [128, 1, 2])
    #expect(model.offsets == [0, 128, 0])
  }

  private func response(_ api: EngineUtilityAPI, _ object: [String: Any]) async throws -> (Int, [String: Any]) {
    var sockets = [Int32](repeating: -1, count: 2)
    guard socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0 else { throw NativeQwenReranker.invalid("Test socket pair failed.") }
    defer { close(sockets[0]); close(sockets[1]) }
    let outcome = await api.serve(sockets[0], method: "POST", route: "/v1/rerank", body: try JSONSerialization.data(withJSONObject: object))
    shutdown(sockets[0], SHUT_WR)
    var bytes = Data(), buffer = [UInt8](repeating: 0, count: 4096)
    while true {
      let count = recv(sockets[1], &buffer, buffer.count, 0)
      if count <= 0 { break }
      bytes.append(contentsOf: buffer.prefix(count))
    }
    let text = String(decoding: bytes, as: UTF8.self)
    let body = text.components(separatedBy: "\r\n\r\n").dropFirst().joined(separator: "\r\n\r\n")
    return (outcome.status, (try? JSONSerialization.jsonObject(with: Data(body.utf8))) as? [String: Any] ?? [:])
  }

  @Test func explicitRouteUsesProbabilitiesStableTiesAndRequestedDocuments() async throws {
    let fake = QwenRerankFake(), api = EngineUtilityAPI(tokens: nil, embeddings: nil, reranker: QwenRerankFake())
    let request: [String: Any] = ["model": "qwen3-reranker:/tmp/model", "query": "q", "documents": ["first", "second", "third"],
      "instruction": "Find relevant text", "top_n": 2, "return_documents": true]
    let (status, body) = try await response(api, request)
    #expect(status == 200)
    #expect(body["scoring"] as? String == "qwen3-yes-no-logits")
    let rows = try #require(body["results"] as? [[String: Any]])
    #expect(rows.map { $0["index"] as? Int } == [0, 2])
    #expect((rows[1]["document"] as? [String: Any])?["text"] as? String == "third")
    let configured = EngineUtilityAPI(tokens: nil, embeddings: nil, reranker: fake)
    _ = try await response(configured, request)
    #expect(await fake.calls == 1)
    #expect(await fake.instruction == "Find relevant text")
  }

  @Test func routeRefusesMissingBackendInvalidOutputAndNonOwnerWithoutFallback() async throws {
    let request: [String: Any] = ["model": "qwen3-reranker:/tmp/model", "query": "q", "documents": ["d"]]
    let missing = try await response(EngineUtilityAPI(tokens: nil, embeddings: nil), request)
    #expect(missing.0 != 200)
    let invalid = try await response(EngineUtilityAPI(tokens: nil, embeddings: nil, reranker: QwenRerankFake(scores: [.nan])), request)
    #expect(invalid.0 != 200)
    let fake = QwenRerankFake(scores: [0.8])
    let forbidden = try await EngineCallerScope.$current.withValue("key:test") {
      try await response(EngineUtilityAPI(tokens: nil, embeddings: nil, reranker: fake), request)
    }
    #expect(forbidden.0 != 200)
    #expect(await fake.calls == 0)
  }

  @Test func failedCheckpointReleasesSharedTurnAndAllMemory() async throws {
    let governor = EngineGovernor(observeSystem: false), turns = QwenRerankTurns()
    let host = NativeQwenReranker(governor: governor, turns: turns)
    do {
      _ = try await host.rerank(model: "qwen3-reranker:/tmp/missing-qwen-\(UUID().uuidString)", query: "q", documents: ["d"], instruction: nil)
      Issue.record("An incomplete checkpoint unexpectedly loaded.")
    } catch { }
    #expect(await turns.began == 1)
    #expect(await turns.ended == [false])
    #expect(governor.reservedBytes == 0)
  }

  @Test func cancelledQueueWaiterDoesNotReleaseAnotherRequestsTurn() async throws {
    let host = NativeQwenReranker(governor: EngineGovernor(observeSystem: false)), latch = QwenRerankLatch()
    let held = Task { try await host.withTurnForTesting { await latch.wait() } }
    let deadline = ContinuousClock.now.advanced(by: .seconds(5))
    while !(await latch.entered), ContinuousClock.now < deadline { await Task.yield() }
    let cancelled = Task { try await host.withTurnForTesting { Issue.record("Cancelled waiter entered.") } }
    while await host.queuedRequestsForTesting() == 0, ContinuousClock.now < deadline { await Task.yield() }
    cancelled.cancel()
    do { try await cancelled.value; Issue.record("Cancelled waiter succeeded.") } catch is CancellationError { }
    #expect(await host.queuedRequestsForTesting() == 0)
    let following = Task { try await host.withTurnForTesting {} }
    while await host.queuedRequestsForTesting() == 0, ContinuousClock.now < deadline { await Task.yield() }
    #expect(await host.queuedRequestsForTesting() == 1)
    await latch.open()
    try await held.value
    try await following.value
  }
}
