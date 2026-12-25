// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import CryptoKit
import Foundation

/// A sentence encoder served by the embedding and rerank APIs: the MLX BERT/RoBERTa
/// encoder (`NativeEmbeddingModel`) or a GGUF encoder through llama.cpp (`NativeGGUFEncoder`).
protocol NativeSentenceEncoder: Sendable {
  var dimensions: Int { get }
  var supportsCrossEncoderRerank: Bool { get }
  /// Present only for a Core ML backend; compute-plan placement is anticipated, not measured.
  var computePlanReport: CoreMLComputePlanReportRow1122? { get }
  var checkpointPipeline: NativeCheckpointEmbeddingPipeline? { get }
  /// The normalized vector and submitted tokens. Complete-window callers skip empty content;
  /// Ollama policies may encode the real boundary-only sequence for an empty batch element.
  func sentenceVector(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws -> (vector: [Double], promptTokens: Int)?
  func checkpointSentenceVector(_ text: String) async throws -> (vector: [Double], promptTokens: Int)?
  /// Scores query/document pairs directly when `supportsCrossEncoderRerank` is true.
  func rankDocuments(query: String, documents: [String]) async throws -> (scores: [Double], promptTokens: Int)
  /// The compatibility identity of vectors produced with these options
  /// (specs/orvlet-engine-embedding-runtime-identity.md); nil makes the Host refuse to store them.
  func compatibilityIdentity(policy: NativeEmbeddingInputPolicy, contextTokens: Int?, checkpoint: Bool) -> KnowledgeEmbeddingIdentity?
}

extension NativeSentenceEncoder {
  var supportsCrossEncoderRerank: Bool { false }
  var computePlanReport: CoreMLComputePlanReportRow1122? { nil }
  func compatibilityIdentity(policy: NativeEmbeddingInputPolicy, contextTokens: Int?, checkpoint: Bool) -> KnowledgeEmbeddingIdentity? { nil }
  var checkpointPipeline: NativeCheckpointEmbeddingPipeline? { nil }
  func checkpointSentenceVector(_ text: String) async throws -> (vector: [Double], promptTokens: Int)? {
    throw CoreFailure(code: "unavailable_capability", message: "The selected encoder does not support the checkpoint sentence pipeline.")
  }
  func rankDocuments(query: String, documents: [String]) async throws -> (scores: [Double], promptTokens: Int) {
    throw CoreFailure(code: "unavailable_capability", message: "The selected encoder does not support cross-encoder reranking.")
  }
  func sentenceVector(_ text: String) async throws -> (vector: [Double], promptTokens: Int)? {
    try await sentenceVector(text, policy: .completeWindows, contextTokens: nil)
  }
}

extension NativeEmbeddingModel: NativeSentenceEncoder {
  var dimensions: Int { selection.choice.identity.dimension }
  var checkpointPipeline: NativeCheckpointEmbeddingPipeline? {
    let choice = selection.choice
    guard choice.backend == .mlx, selection.bert != nil || selection.mpnet != nil,
      let normalize = choice.checkpointNormalize, let side = choice.checkpointTruncationSide else { return nil }
    return .init(tokenLimit: choice.maximumTokens, truncationSide: side, pooling: choice.pooling, normalize: normalize)
  }
  func checkpointSentenceVector(_ text: String) async throws -> (vector: [Double], promptTokens: Int)? {
    guard let value = try await encode(text, checkpointPipeline: true) else { return nil }
    return (value.vector, value.promptTokens ?? 0)
  }
  func compatibilityIdentity(policy: NativeEmbeddingInputPolicy, contextTokens: Int?, checkpoint: Bool) -> KnowledgeEmbeddingIdentity? {
    vectorIdentity(policy: policy, contextTokens: contextTokens, checkpoint: checkpoint)
  }
  func sentenceVector(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws -> (vector: [Double], promptTokens: Int)? {
    guard let value = try await encode(text, policy: policy, contextTokens: contextTokens) else { return nil }
    return (value.vector, value.promptTokens ?? 0)
  }
}

/// What a GGUF file's metadata says about it as a sentence encoder (specs/orvlet-engine-runtime-parity.md,
/// "GGUF sentence encoders").
enum GGUFEncoderInfo {
  /// llama.cpp's pooling types.
  static let sentencePooling: [UInt64: String] = [1: "mean", 2: "CLS", 3: "last-token"]
  static let rankPooling: UInt64 = 4

  /// The readiness of an encoder-only GGUF, or nil when the file is not one.
  static func readiness(_ url: URL) -> NativeModelReadiness? {
    guard let artifacts = try? GGUFArtifactSet.inspect(url), let architecture = artifacts.strings["general.architecture"] else {
      return nil
    }
    let pooling = artifacts.numbers[architecture + ".pooling_type"]
    let encoder = GGUFModelMetadata.encoderArchitectures.contains(architecture)
      || artifacts.numbers[architecture + ".attention.causal"] == 0
    guard encoder || pooling != nil else { return nil }
    if let pooling, let name = sentencePooling[pooling] {
      return .init(loader: nil, reason: "Sentence encoder (GGUF, \(architecture), \(name) pooling), served by /v1/embeddings and /v1/rerank. Files are verified when it loads.",
        embeddingCandidate: true)
    }
    if pooling == rankPooling {
      return .init(loader: nil, reason: "Cross-encoder reranker (GGUF, \(architecture), rank pooling), served by /v1/rerank. Files are verified when it loads.",
        embeddingCandidate: true, notForChat: true)
    }
    return nil
  }
}

/// A GGUF sentence encoder or cross-encoder reranker (supporting single-file and split GGUF shards).
/// Sentence encoders aggregate complete windows with the tokenizer's own boundaries and return
/// L2-normalized vectors; rank-pooling models score query/document pairs directly via `/v1/rerank`.
final class NativeGGUFEncoder: NativeSentenceEncoder, @unchecked Sendable {
  private let pointer: OpaquePointer
  private let lease: NativeMemoryLease
  private let lock = NSLock()
  let dimensions: Int
  let window: Int
  let isReranker: Bool
  let urls: [URL]
  let files: [LocalMLXModel.FileIdentity]

  var supportsCrossEncoderRerank: Bool { isReranker }

  private init(pointer: OpaquePointer, lease: NativeMemoryLease, urls: [URL], files: [LocalMLXModel.FileIdentity]) {
    self.pointer = pointer; self.lease = lease; self.urls = urls; self.files = files
    dimensions = Int(lab_gguf_encoder_dimensions(pointer))
    window = Int(lab_gguf_encoder_window(pointer))
    isReranker = lab_gguf_encoder_is_reranker(pointer)
  }
  deinit { lab_gguf_encoder_free(pointer) }

  static func load(_ url: URL, core: EngineGovernor) async throws -> NativeGGUFEncoder {
    try Task.checkCancellation()
    let artifacts = try GGUFArtifactSet.inspect(url)
    guard let primary = artifacts.urls.first else {
      throw CoreFailure(code: "invalid_input", message: "No GGUF encoder files were found.")
    }
    let files = artifacts.files
    let bytes = files.reduce(UInt64(0)) { $0 + $1.size }
    let lease = try core.reserveModelMemory(NativeMemoryEstimate(weightsBytes: bytes, overheadBytes: 256 << 20), job: UUID().uuidString)
    let path = primary.resolvingSymlinksInPath().path
    let control = try GGUFControl()
    let loader = Task.detached(priority: .userInitiated) { () throws -> NativeUncheckedBox<OpaquePointer> in
      var error = [CChar](repeating: 0, count: 2048)
      guard let pointer = path.withCString({ lab_gguf_encoder_load($0, control.pointer, &error, error.count) }) else {
        throw CoreFailure(code: "provider_failure", message: NativeGGUFModel.message(error))
      }
      return NativeUncheckedBox(value: pointer)
    }
    let loaded = try await withTaskCancellationHandler {
      return try await loader.value
    } onCancel: { control.cancel() }
    let encoder = NativeGGUFEncoder(pointer: loaded.value, lease: lease, urls: artifacts.urls, files: files)
    try Task.checkCancellation()
    guard encoder.window > 2, encoder.isReranker || encoder.dimensions > 0 else {
      throw CoreFailure(code: "provider_failure", message: "The GGUF encoder reported no dimensions.")
    }
    try encoder.validate()
    return encoder
  }

  /// The GGUF file is bound by name, size, inode and modification time (a replacement changes them)
  /// and by the pinned llama.cpp revision; pooling and boundaries come from the file's metadata.
  func compatibilityIdentity(policy: NativeEmbeddingInputPolicy, contextTokens: Int?, checkpoint: Bool) -> KnowledgeEmbeddingIdentity? {
    guard !checkpoint else { return nil }
    let files = self.files.map { "\($0.name)\0\($0.size)\0\($0.inode)\0\($0.modified.timeIntervalSince1970)" }.joined(separator: "\n")
    let digest = SHA256.hash(data: Data(files.utf8)).map { String(format: "%02x", $0) }.joined()
    let identity = KnowledgeEmbeddingIdentity(provider: "llama-cpp-gguf-embedding-v1", model: digest, language: "und",
      revision: 1, dimension: dimensions, systemVersion: NativeGGUFModel.revision, strategy: "gguf-metadata", normalization: "l2-v1",
      pipeline: "gguf-encoder/window\(window)/complete-token-windows")
    return policy.identity(identity, contextTokens: contextTokens.map { min($0, window) })
  }

  /// Refuses an encoder whose file changed after it was loaded.
  func validate() throws {
    for (url, file) in zip(urls, files) {
      guard try LocalMLXModel.fileIdentity(url) == file else {
        throw CoreFailure(code: "invalid_input", message: "The embedding model's file changed. Choose it again.")
      }
    }
  }

  private func tokenize(_ text: String, addSpecial: Bool) throws -> [Int32] {
    var error = [CChar](repeating: 0, count: 1024)
    let length = text.utf8.count
    var capacity = max(16, length + 8)
    for _ in 0..<2 {
      var tokens = [Int32](repeating: 0, count: capacity)
      var count = 0
      let status = text.withCString { lab_gguf_encoder_tokenize(pointer, $0, length, addSpecial, &tokens, capacity, &count, &error, error.count) }
      if status == 0 { return Array(tokens.prefix(count)) }
      if status == 2 { capacity = count; continue }
      throw CoreFailure(code: "provider_failure", message: NativeGGUFModel.message(error))
    }
    throw CoreFailure(code: "provider_failure", message: "GGUF tokenization returned inconsistent sizes.")
  }

  func sentenceVector(_ text: String, policy: NativeEmbeddingInputPolicy, contextTokens: Int?) async throws -> (vector: [Double], promptTokens: Int)? {
    let clean = policy == .completeWindows ? text.trimmingCharacters(in: .whitespacesAndNewlines) : text
    guard !clean.isEmpty || policy != .completeWindows else { return nil }
    guard clean.utf8.count <= 65_536 else { throw LocalAPIInputError.invalid("Embedding input exceeds 64 KB. Use a smaller excerpt.") }
    try Task.checkCancellation()
    try validate()
    return try lock.withLock {
      let boundary = try tokenize("", addSpecial: true)
      let plain = try tokenize(clean, addSpecial: false)
      let decorated = try tokenize(clean, addSpecial: true)
      guard !plain.isEmpty || (policy != .completeWindows && !boundary.isEmpty) else { return nil }
      let (prefix, suffix) = try Self.boundaries(plain: plain, decorated: decorated, empty: boundary)
      let step = min(contextTokens ?? window, window) - prefix.count - suffix.count
      let count = try policy.tokenCount(plain.count, capacity: step)
      var total = [Double](repeating: 0, count: dimensions)
      var promptTokens = 0
      var output = [Float](repeating: 0, count: dimensions)
      var error = [CChar](repeating: 0, count: 1024)
      for start in stride(from: 0, to: max(1, count), by: step) {
        try Task.checkCancellation()
        let end = min(count, start + step)
        let tokens = prefix + Array(plain[start..<end]) + suffix
        promptTokens += tokens.count
        guard lab_gguf_encoder_embed(pointer, tokens, tokens.count, &output, dimensions, &error, error.count) == 0 else {
          throw CoreFailure(code: "provider_failure", message: NativeGGUFModel.message(error))
        }
        guard output.allSatisfy(\.isFinite) else { throw CoreFailure(code: "provider_failure", message: "The embedding model returned non-finite values.") }
        let norm = sqrt(output.reduce(Float(0)) { $0 + $1 * $1 })
        for index in total.indices { total[index] += Double(norm > 0 ? output[index] / norm : 0) * Double(max(1, end - start)) }
      }
      let norm = sqrt(total.reduce(0) { $0 + $1 * $1 })
      guard norm.isFinite, norm > 1e-10 else { throw CoreFailure(code: "provider_failure", message: "The embedding model returned an empty vector.") }
      return (total.map { $0 / norm }, promptTokens)
    }
  }

  private func pairTokens(query: String, document: String) throws -> [Int32] {
    var error = [CChar](repeating: 0, count: 1024)
    let qLength = query.utf8.count
    let dLength = document.utf8.count
    var capacity = max(32, qLength + dLength + 16)
    for _ in 0..<2 {
      var tokens = [Int32](repeating: 0, count: capacity)
      var count = 0
      let status = query.withCString { qPtr in
        document.withCString { dPtr in
          lab_gguf_encoder_pair_tokens(pointer, qPtr, qLength, dPtr, dLength, &tokens, capacity, &count, &error, error.count)
        }
      }
      if status == 0 { return Array(tokens.prefix(count)) }
      if status == 2 { capacity = count; continue }
      throw CoreFailure(code: "provider_failure", message: NativeGGUFModel.message(error))
    }
    throw CoreFailure(code: "provider_failure", message: "GGUF reranker pair tokenization returned inconsistent sizes.")
  }

  func rankDocuments(query: String, documents: [String]) async throws -> (scores: [Double], promptTokens: Int) {
    guard isReranker else {
      throw CoreFailure(code: "unavailable_capability", message: "This GGUF encoder does not declare rank pooling for cross-encoder reranking.")
    }
    let cleanQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanQuery.isEmpty, cleanQuery.utf8.count <= 65_536 else {
      throw LocalAPIInputError.invalid("Rerank query must be non-empty and at most 64 KB.")
    }
    try Task.checkCancellation()
    try validate()
    return try lock.withLock {
      var scores: [Double] = []
      scores.reserveCapacity(documents.count)
      var promptTokens = 0
      var error = [CChar](repeating: 0, count: 1024)
      for document in documents {
        try Task.checkCancellation()
        let cleanDoc = document.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanDoc.isEmpty, cleanDoc.utf8.count <= 65_536 else {
          throw LocalAPIInputError.invalid("Each rerank document must be non-empty and at most 64 KB.")
        }
        let tokens = try pairTokens(query: cleanQuery, document: cleanDoc)
        guard !tokens.isEmpty, tokens.count <= window else {
          throw LocalAPIInputError.invalid("Query/document pair (\(tokens.count) tokens) exceeds the GGUF reranker window (\(window) tokens).")
        }
        promptTokens += tokens.count
        var score: Float = 0
        guard lab_gguf_encoder_rank(pointer, tokens, tokens.count, &score, &error, error.count) == 0 else {
          throw CoreFailure(code: "provider_failure", message: NativeGGUFModel.message(error))
        }
        guard score.isFinite else {
          throw CoreFailure(code: "provider_failure", message: "The GGUF reranker returned a non-finite score.")
        }
        scores.append(Double(score))
      }
      return (scores, promptTokens)
    }
  }

  static func boundaries(plain: [Int32], decorated: [Int32], empty: [Int32]) throws -> ([Int32], [Int32]) {
    guard empty.count <= 16 else { throw LocalAPIInputError.invalid("This encoder has an unsupported boundary-token layout.") }
    for split in 0...empty.count {
      let prefix = Array(empty.prefix(split)), suffix = Array(empty.dropFirst(split))
      if decorated == prefix + plain + suffix { return (prefix, suffix) }
    }
    throw LocalAPIInputError.invalid("This encoder needs a dedicated sentence-boundary adapter.")
  }
}

/// Explicit `gguf-reranker:/abs/path/to/model.gguf` cross-encoder reranking adapter backed by
/// llama.cpp `LLAMA_POOLING_TYPE_RANK` via `NativeGGUFEncoder`.
enum NativeGGUFReranker {
  static let prefix = "gguf-reranker:"

  static func file(model: String) throws -> URL {
    guard model.hasPrefix(prefix) else { throw NativeQwenReranker.invalid("Choose a gguf-reranker: model selector.") }
    let path = String(model.dropFirst(prefix.count))
    guard path.hasPrefix("/"), path.lowercased().hasSuffix(".gguf"), path.utf8.count <= 2000,
      !path.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
      throw NativeQwenReranker.invalid("GGUF reranking requires an absolute local .gguf file path.")
    }
    return URL(fileURLWithPath: path, isDirectory: false).standardizedFileURL
  }

  static func execute(url: URL, query: String, documents: [String], governor: EngineGovernor) async throws -> NativeQwenRerankResult {
    let encoder = try await NativeGGUFEncoder.load(url, core: governor)
    guard encoder.isReranker else {
      throw NativeQwenReranker.invalid("The selected GGUF file does not declare rank pooling (pooling_type = 4) for cross-encoder reranking.")
    }
    let ranked = try await encoder.rankDocuments(query: query, documents: documents)
    guard ranked.promptTokens <= NativeQwenReranker.maximumBatchTokens else {
      throw NativeQwenReranker.invalid("GGUF reranking batch exceeded its \(NativeQwenReranker.maximumBatchTokens)-token limit.")
    }
    return NativeQwenRerankResult(scores: ranked.scores, promptTokens: ranked.promptTokens, scoring: .ggufRank)
  }
}
