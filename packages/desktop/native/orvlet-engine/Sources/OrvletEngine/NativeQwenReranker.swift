// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon

enum NativeRerankScoring: String, Sendable {
  case qwenYesNo = "qwen3-yes-no-logits"
  case bertLogit = "bert-cross-encoder-logit"
  case bertSigmoid = "bert-cross-encoder-sigmoid"
  case ggufRank = "gguf-cross-encoder-rank"
}

struct NativeQwenRerankResult: Sendable {
  let scores: [Double]
  let promptTokens: Int
  let scoring: NativeRerankScoring

  init(scores: [Double], promptTokens: Int, scoring: NativeRerankScoring = .qwenYesNo) {
    self.scores = scores; self.promptTokens = promptTokens; self.scoring = scoring
  }
}

protocol LocalQwenRerankResponding: Sendable {
  func rerank(model: String, query: String, documents: [String], instruction: String?) async throws -> NativeQwenRerankResult
}

/// Owns request lifetime; the process governor remains the single memory admission authority.
actor NativeQwenReranker: LocalQwenRerankResponding, LocalBertPredicting, LocalT5Generating {
  static let prefix = "qwen3-reranker:"
  static let maximumTokens = 8192
  static let maximumBatchTokens = 32768
  static let maximumDocuments = 64
  static let forwardChunk = 128
  static let defaultInstruction = "Given a web search query, retrieve relevant passages that answer the query"
  static let promptPrefix = "<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be \"yes\" or \"no\".<|im_end|>\n<|im_start|>user\n"
  static let promptSuffix = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
  private let governor: EngineGovernor
  private let turns: (any EngineSpeechModelTurns)?
  private var gate = EngineTurnGate()

  init(governor: EngineGovernor, turns: (any EngineSpeechModelTurns)? = nil) {
    self.governor = governor; self.turns = turns
  }

  static func directory(model: String) throws -> URL {
    guard model.hasPrefix(prefix) else { throw invalid("Choose a qwen3-reranker: model selector.") }
    let path = String(model.dropFirst(prefix.count))
    guard path.hasPrefix("/"), path.utf8.count <= 2000,
      !path.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
      throw invalid("Qwen reranking requires an absolute local checkpoint folder.")
    }
    return URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
  }

  static func validateInputs(query: String, documents: [String], instruction: String?) throws {
    guard !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, query.utf8.count <= 65_536,
      (1...maximumDocuments).contains(documents.count), documents.allSatisfy({
        !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.utf8.count <= 65_536
      }), instruction.map({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.utf8.count <= 4096 }) ?? true else {
      throw invalid("Qwen reranking accepts a nonempty query, 1–64 nonempty documents of at most 64 KB each, and an optional instruction of at most 4 KB.")
    }
    guard documents.reduce(query.utf8.count + (instruction?.utf8.count ?? 0), { $0 + $1.utf8.count }) <= 1 << 20 else {
      throw invalid("Qwen reranking text exceeds its 1 MiB request limit.")
    }
  }

  static func content(query: String, document: String, instruction: String?) -> String {
    "<Instruct>: \(instruction ?? defaultInstruction)\n<Query>: \(query)\n<Document>: \(document)"
  }

  static func joinedTokens(prefix: [Int], content: [Int], suffix: [Int]) throws -> [Int] {
    guard !prefix.isEmpty, !content.isEmpty, !suffix.isEmpty,
      prefix.count + content.count + suffix.count <= maximumTokens,
      (prefix + content + suffix).allSatisfy({ (0..<151669).contains($0) }),
      !content.contains(where: { [151643, 151644, 151645].contains($0) }) else {
      throw invalid("Qwen reranking text exceeds 8192 tokens, contains chat boundary tokens, or produced invalid token ids. No prompt boundaries are truncated.")
    }
    return prefix + content + suffix
  }

  static func probability(yes: Double, no: Double) throws -> Double {
    guard yes.isFinite, no.isFinite else { throw invalid("Qwen reranker returned non-finite decision logits.") }
    // Stable sigmoid of the difference, equivalent to softmax over only yes/no.
    if yes >= no { return 1 / (1 + exp(no - yes)) }
    let numerator = exp(yes - no)
    return numerator / (1 + numerator)
  }

  func rerank(model: String, query: String, documents: [String], instruction: String?) async throws -> NativeQwenRerankResult {
    guard EngineCallerScope.current == nil else {
      throw CoreFailure(code: "unavailable_capability", message: "Absolute-folder Qwen reranking loads a local model and is available only to the owner loopback caller.")
    }
    let encoder = model.hasPrefix(NativeEncoderReranker.prefix)
    let gguf = model.hasPrefix(NativeGGUFReranker.prefix)
    let location: URL
    if gguf {
      location = try NativeGGUFReranker.file(model: model)
    } else if encoder {
      location = try NativeEncoderReranker.directory(model: model)
    } else {
      location = try Self.directory(model: model)
    }
    if (encoder || gguf), instruction != nil {
      throw Self.invalid(gguf ? "instruction is not supported by a GGUF cross encoder." : "instruction is not supported by a BERT cross encoder.")
    }
    try Self.validateInputs(query: query, documents: documents, instruction: instruction)
    try await acquire()
    defer { release() }
    try await turns?.beginSpeechModelTurn()
    let meter = EngineRequestMeter.current
    meter?.admitted(model: model, gguf: gguf)
    defer { meter?.finished() }
    do {
      let result: NativeQwenRerankResult
      if gguf {
        result = try await NativeGGUFReranker.execute(url: location, query: query, documents: documents, governor: governor)
      } else if encoder {
        result = try await NativeEncoderReranker.execute(directory: location, query: query, documents: documents, governor: governor)
      } else {
        result = try await Self.execute(directory: location, query: query, documents: documents, instruction: instruction, governor: governor)
      }
      await turns?.endSpeechModelTurn(counted: true)
      return result
    } catch {
      await turns?.endSpeechModelTurn(counted: false)
      throw error
    }
  }

  private func acquire() async throws {
    try Task.checkCancellation()
    let cancellation = EngineTurnWaiterCancellation()
    if !gate.tryEnter(shared: false, priority: EngineRequestPriority.current) {
      guard gate.waiters.count < 16 else { throw CoreFailure(code: "resource_pressure", message: "The Qwen reranker queue is full. Retry after a request finishes.") }
      await withTaskCancellationHandler {
        await withCheckedContinuation { continuation in
          if Task.isCancelled { cancellation.markRemovedBeforeAdmission(); continuation.resume(); return }
          let id = gate.enqueue(priority: EngineRequestPriority.current, shared: false, now: .now, continuation: continuation)
          if cancellation.install(id) { cancel(id, state: cancellation) }
          for waiter in gate.admit(now: .now) { waiter.resume() }
        }
      } onCancel: {
        if let id = cancellation.requestCancellation() { Task { await self.cancel(id, state: cancellation) } }
      }
    }
    if Task.isCancelled {
      if !cancellation.wasRemovedBeforeAdmission { release() }
      throw CancellationError()
    }
  }

  func predictBert(_ request: NativeBertTaskRequest) async throws -> NativeBertTaskResult {
    guard EngineCallerScope.current == nil else {
      throw CoreFailure(code: "unavailable_capability", message: "Absolute-folder BERT prediction is available only to the owner loopback caller.")
    }
    try request.validate()
    try await acquire()
    defer { release() }
    try await turns?.beginSpeechModelTurn()
    let meter = EngineRequestMeter.current
    meter?.admitted(model: request.model)
    defer { meter?.finished() }
    do {
      let result = try await NativeBertTasks.execute(request, governor: governor)
      await turns?.endSpeechModelTurn(counted: true)
      return result
    } catch {
      await turns?.endSpeechModelTurn(counted: false)
      throw error
    }
  }

  func generateT5(_ request: NativeT5TaskRequest) async throws -> NativeT5TaskResult {
    guard EngineCallerScope.current == nil else {
      throw CoreFailure(code: "unavailable_capability", message: "Absolute-folder T5 generation is available only to the owner loopback caller.")
    }
    try request.validate()
    try await acquire()
    defer { release() }
    try await turns?.beginSpeechModelTurn()
    let meter = EngineRequestMeter.current
    meter?.admitted(model: request.model)
    defer { meter?.finished() }
    do {
      let result = try await NativeT5Tasks.execute(request, governor: governor)
      try Task.checkCancellation()
      await turns?.endSpeechModelTurn(counted: true)
      return result
    } catch {
      await turns?.endSpeechModelTurn(counted: false)
      throw error
    }
  }

  private func cancel(_ id: UInt64, state: EngineTurnWaiterCancellation) {
    let result = gate.cancelWaiter(id, now: .now)
    guard let removed = result.removed else { return }
    state.markRemovedBeforeAdmission(); removed.resume()
    for waiter in result.resumed { waiter.resume() }
  }

  private func release() { for waiter in gate.leave(shared: false, now: .now) { waiter.resume() } }

  func queuedRequestsForTesting() -> Int { gate.waiters.count }

  func withTurnForTesting(_ operation: @Sendable () async throws -> Void) async throws {
    try await acquire()
    defer { release() }
    try await operation()
  }

  @concurrent
  private static func execute(directory: URL, query: String, documents: [String], instruction: String?, governor: EngineGovernor) async throws -> NativeQwenRerankResult {
    let selection = try await NativeQwenRerankerSelection.inspect(directory)
    try Task.checkCancellation()
    let resident = try governor.reserveModelMemory(.init(weightsBytes: selection.weightsBytes, overheadBytes: 256 << 20), job: UUID().uuidString)
    let pool = EngineMLXMemoryPool.shared.acquire()
    defer { withExtendedLifetime((resident, pool)) {} }
    return try await score(selection: selection, query: query, documents: documents, instruction: instruction, governor: governor)
  }

  private static func load(_ selection: NativeQwenRerankerSelection, governor: EngineGovernor) async throws -> ModelContainer {
    let scratch = try governor.reserveModelMemory(.init(scratchBytes: selection.weightsBytes, overheadBytes: 256 << 20), job: UUID().uuidString)
    defer { withExtendedLifetime(scratch) {} }
    let container = try await LLMModelFactory.shared.loadContainer(from: selection.directory, using: NativeMLXTokenizerLoader())
    try await selection.validate(); try Task.checkCancellation()
    return container
  }

  private static func score(selection: NativeQwenRerankerSelection, query: String, documents: [String], instruction: String?, governor: EngineGovernor) async throws -> NativeQwenRerankResult {
    let container = try await load(selection, governor: governor)
    let result = try await container.perform { context in
      guard context.tokenizer.encode(text: "yes", addSpecialTokens: false) == [9693],
        context.tokenizer.encode(text: "no", addSpecialTokens: false) == [2152] else {
        throw invalid("The Qwen reranker tokenizer does not match its yes/no decision head.")
      }
      let prefix = context.tokenizer.encode(text: promptPrefix, addSpecialTokens: false)
      let suffix = context.tokenizer.encode(text: promptSuffix, addSpecialTokens: false)
      var sequences: [[Int]] = [], total = 0
      for document in documents {
        try Task.checkCancellation()
        let payload = context.tokenizer.encode(text: content(query: query, document: document, instruction: instruction), addSpecialTokens: false)
        let tokens = try joinedTokens(prefix: prefix, content: payload, suffix: suffix)
        total += tokens.count
        guard total <= maximumBatchTokens else { throw invalid("Qwen reranking exceeds its 32768-token batch limit. Use fewer or shorter documents.") }
        sequences.append(tokens)
      }
      var scores: [Double] = []
      for tokens in sequences {
        try Task.checkCancellation()
        let scratch = try governor.reserveModelMemory(.init(scratchBytes: try selection.scratchBytes(tokens: tokens.count)), job: UUID().uuidString)
        defer { withExtendedLifetime(scratch) {} }
        scores.append(try scoreTokens(tokens, model: context.model))
      }
      return NativeQwenRerankResult(scores: scores, promptTokens: total)
    }
    try Task.checkCancellation(); try await selection.validate()
    return result
  }

  static func scoreTokens(_ tokens: [Int], model: any LanguageModel) throws -> Double {
    guard (1...maximumTokens).contains(tokens.count) else { throw invalid("Qwen reranking token sequence is outside its native window.") }
    let cache = try model.newCache(parameters: GenerateParameters(maxTokens: 1, temperature: 0))
    guard !cache.isEmpty else { throw invalid("Qwen reranker did not provide a causal cache.") }
    for start in stride(from: 0, to: tokens.count, by: forwardChunk) {
      try Task.checkCancellation()
      let end = min(tokens.count, start + forwardChunk)
      let logits = model(MLXArray(tokens[start..<end].map(Int32.init))[.newAxis], cache: cache)
      guard logits.shape == [1, end - start, 151669] else { throw invalid("Qwen reranker returned an unexpected vocabulary-logit shape.") }
      eval(logits, cache.flatMap { $0.state })
      if end == tokens.count {
        let final = logits[0, end - start - 1, 0...].asType(.float32)
        let yes = Double(final[9693].item(Float.self)), no = Double(final[2152].item(Float.self))
        return try probability(yes: yes, no: no)
      }
    }
    throw invalid("Qwen reranking requires a nonempty token sequence.")
  }

  static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_input", message: message) }
}

/// Task-specific admission prevents embedding or classification weights from becoming a reranker.
struct NativeQwenRerankerSelection: Sendable {
  typealias Geometry = NativeDecoderEmbeddingSelection.Geometry
  let directory: URL
  let geometry: Geometry
  let files: [(String, LocalMLXModel.FileIdentity)]
  let weightFiles: [String]
  let weightsBytes: UInt64
  static let metadataFiles = ["config.json", "modules.json", "config_sentence_transformers.json", "1_LogitScore/config.json", "tokenizer.json", "tokenizer_config.json"]
  static let optionalFiles = NativeDecoderEmbeddingSelection.optionalFiles + ["model.safetensors.index.json"]

  static func validateMetadata(config: [String: Any], task: [String: Any], modules: [[String: Any]], score: [String: Any]) throws -> Geometry {
    guard let geometry = Geometry.allCases.first(where: {
      config["hidden_size"] as? Int == $0.dimensions && config["num_hidden_layers"] as? Int == $0.layers
        && config["num_attention_heads"] as? Int == $0.attentionHeads && config["intermediate_size"] as? Int == $0.intermediate
        && config["tie_word_embeddings"] as? Bool == $0.tiedEmbeddings
    }), config["architectures"] as? [String] == ["Qwen3ForCausalLM"], config["model_type"] as? String == "qwen3",
      config["num_key_value_heads"] as? Int == 8, config["head_dim"] as? Int == 128,
      config["vocab_size"] as? Int == 151669, config["max_position_embeddings"] as? Int == 40960,
      config["hidden_act"] as? String == "silu", config["rms_norm_eps"] as? Double == 0.000001,
      config["rope_theta"] as? Double == 1_000_000, config["attention_bias"] as? Bool == false,
      config["use_sliding_window"] as? Bool == false, config["torch_dtype"] as? String == "bfloat16",
      config["auto_map"] == nil, config["quantization"] == nil, config["quantization_config"] == nil,
      config["rope_scaling"] == nil || config["rope_scaling"] is NSNull,
      task["model_type"] as? String == "CrossEncoder", task["default_prompt_name"] as? String == "query",
      task["activation_fn"] as? String == "torch.nn.modules.linear.Identity",
      let prompts = task["prompts"] as? [String: String], prompts["query"] == NativeQwenReranker.defaultInstruction,
      modules.count == 2, modules[0]["idx"] as? Int == 0, modules[0]["path"] as? String == "",
      modules[0]["type"] as? String == "sentence_transformers.base.modules.transformer.Transformer",
      modules[1]["idx"] as? Int == 1, modules[1]["path"] as? String == "1_LogitScore",
      modules[1]["type"] as? String == "sentence_transformers.cross_encoder.modules.logit_score.LogitScore",
      score["true_token_id"] as? Int == 9693, score["false_token_id"] as? Int == 2152 else {
      throw NativeQwenReranker.invalid("Choose a complete official BF16 Qwen3 Reranker 0.6B, 4B, or 8B CrossEncoder checkpoint with its yes/no LogitScore metadata.")
    }
    return geometry
  }

  static func expectedTensors(_ geometry: Geometry) -> [String: [Int]] {
    var tensors = Dictionary(uniqueKeysWithValues: NativeDecoderEmbeddingSelection.expectedTensors(geometry: geometry).map { ("model." + $0.key, $0.value) })
    tensors["model.embed_tokens.weight"] = [151669, geometry.dimensions]
    if !geometry.tiedEmbeddings { tensors["lm_head.weight"] = [151669, geometry.dimensions] }
    return tensors
  }

  static func validateShard(_ header: [String: Any], bytes: UInt64, expected: [String: [Int]]) throws {
    guard !expected.isEmpty, Set(header.keys.filter { $0 != "__metadata__" }) == Set(expected.keys) else { throw NativeQwenReranker.invalid("Qwen reranker tensor names do not match its causal model and output head.") }
    var ranges: [(UInt64, UInt64)] = []
    for (name, shape) in expected {
      guard let value = header[name] as? [String: Any], value["dtype"] as? String == "BF16", value["shape"] as? [Int] == shape,
        let offsets = value["data_offsets"] as? [UInt64], offsets.count == 2, offsets[0] <= offsets[1], offsets[1] <= bytes,
        offsets[1] - offsets[0] == (try LocalMLXModel.checkedProduct(shape.map(UInt64.init) + [2])) else {
        throw NativeQwenReranker.invalid("Invalid Qwen reranker tensor shape, dtype, or offsets: \(name).")
      }
      ranges.append((offsets[0], offsets[1]))
    }
    var cursor: UInt64 = 0
    for range in ranges.sorted(by: { $0.0 < $1.0 }) {
      guard range.0 == cursor else { throw NativeQwenReranker.invalid("Qwen reranker tensor ranges overlap or leave gaps.") }
      cursor = range.1
    }
    guard cursor == bytes else { throw NativeQwenReranker.invalid("Qwen reranker weights have unvalidated trailing bytes.") }
  }

  @concurrent
  static func inspect(_ directory: URL) async throws -> Self {
    let optional = optionalFiles.filter { FileManager.default.fileExists(atPath: directory.appendingPathComponent($0).path) }
    var files = try (metadataFiles + optional).map { ($0, try LocalMLXModel.fileIdentity(directory.appendingPathComponent($0))) }
    let config = try await NativeDecoderEmbeddingSelection.json(directory, "config.json") as? [String: Any] ?? [:]
    let task = try await NativeDecoderEmbeddingSelection.json(directory, "config_sentence_transformers.json") as? [String: Any] ?? [:]
    let modules = try await NativeDecoderEmbeddingSelection.json(directory, "modules.json") as? [[String: Any]] ?? []
    let score = try await NativeDecoderEmbeddingSelection.json(directory, "1_LogitScore/config.json") as? [String: Any] ?? [:]
    let geometry = try validateMetadata(config: config, task: task, modules: modules, score: score)
    let tokenizer = try await NativeDecoderEmbeddingSelection.json(directory, "tokenizer_config.json") as? [String: Any] ?? [:]
    guard tokenizer["tokenizer_class"] as? String == "Qwen2Tokenizer", tokenizer["auto_map"] == nil,
      tokenizer["add_bos_token"] as? Bool != true, tokenizer["add_eos_token"] as? Bool != true else { throw NativeQwenReranker.invalid("Qwen reranking requires its data-only Qwen tokenizer without synthetic boundaries.") }
    let tensors = expectedTensors(geometry)
    var map = Dictionary(uniqueKeysWithValues: tensors.keys.map { ($0, "model.safetensors") })
    if optional.contains("model.safetensors.index.json") {
      let index = try await NativeDecoderEmbeddingSelection.json(directory, "model.safetensors.index.json") as? [String: Any] ?? [:]
      guard let indexed = index["weight_map"] as? [String: String], Set(indexed.keys) == Set(tensors.keys),
        (1...8).contains(Set(indexed.values).count), indexed.values.allSatisfy({ $0.range(of: #"^model-[0-9]{5}-of-[0-9]{5}\.safetensors$"#, options: .regularExpression) != nil }),
        let metadata = index["metadata"] as? [String: Any], metadata["total_size"] as? UInt64 == tensors.values.reduce(UInt64(0), { $0 + $1.reduce(UInt64(2)) { $0 * UInt64($1) } }) else { throw NativeQwenReranker.invalid("Qwen reranker shard index does not match its exact tensor geometry.") }
      map = indexed
    }
    let weights = Array(Set(map.values)).sorted()
    try NativeDecoderEmbeddingSelection.validateWeightFiles(directory, expected: weights)
    var weightBytes: UInt64 = 0
    for name in weights {
      try Task.checkCancellation()
      let url = directory.appendingPathComponent(name), identity = try LocalMLXModel.fileIdentity(url)
      guard identity.size >= 8, identity.size <= 20 << 30, weightBytes <= (20 << 30) - identity.size else { throw NativeQwenReranker.invalid("Qwen reranker weights exceed the 20 GiB load bound.") }
      weightBytes += identity.size; files.append((name, identity))
      let input = try FileHandle(forReadingFrom: url)
      defer { try? input.close() }
      guard let first = try input.read(upToCount: 8), first.count == 8 else { throw NativeQwenReranker.invalid("Incomplete Qwen reranker safetensors header.") }
      let count = first.enumerated().reduce(UInt64(0)) { $0 | UInt64($1.element) << (8 * $1.offset) }
      guard count > 0, count <= 8 << 20, count <= identity.size - 8,
        let data = try input.read(upToCount: Int(count)), data.count == Int(count),
        let header = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw NativeQwenReranker.invalid("Invalid Qwen reranker safetensors header.") }
      try validateShard(header, bytes: identity.size - 8 - count, expected: tensors.filter { map[$0.key] == name })
    }
    guard files.allSatisfy({ $0.1.size <= ($0.0.hasSuffix(".safetensors") ? 20 << 30 : 128 << 20) }) else { throw NativeQwenReranker.invalid("Qwen reranker metadata exceeds its file bound.") }
    let result = Self(directory: directory, geometry: geometry, files: files, weightFiles: weights, weightsBytes: weightBytes)
    try await result.validate()
    return result
  }

  @concurrent
  func validate() async throws {
    try Task.checkCancellation()
    for (name, identity) in files {
      guard try LocalMLXModel.fileIdentity(directory.appendingPathComponent(name)) == identity else { throw NativeQwenReranker.invalid("Qwen reranker artifacts changed during the request.") }
    }
    for name in Self.optionalFiles where FileManager.default.fileExists(atPath: directory.appendingPathComponent(name).path) != files.contains(where: { $0.0 == name }) { throw NativeQwenReranker.invalid("Qwen reranker optional artifacts changed during the request.") }
    try NativeDecoderEmbeddingSelection.validateWeightFiles(directory, expected: weightFiles)
  }

  func scratchBytes(tokens: Int) throws -> UInt64 {
    let cache = try LocalMLXModel.checkedProduct([UInt64(tokens + 256), UInt64(geometry.layers), 8, 128, 2, 4])
    let attention = try LocalMLXModel.checkedProduct([UInt64(tokens), UInt64(NativeQwenReranker.forwardChunk), UInt64(geometry.attentionHeads), 8])
    let logits = UInt64(NativeQwenReranker.forwardChunk * 151669 * 8)
    let activations = UInt64(NativeQwenReranker.forwardChunk * geometry.intermediate * 64)
    return cache + attention + logits + activations + (256 << 20)
  }
}
