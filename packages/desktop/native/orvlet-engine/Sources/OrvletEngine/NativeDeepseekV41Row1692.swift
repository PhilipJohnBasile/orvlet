// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXNN

// Row 1692 (specs/orvlet-engine-deepinfer-rows-1691-1694.md): the DeepSeek V4.1 architecture
// (`model_type: deepseek_v41`). This file holds the admission contract, the Engram n-gram memory read
// from memory-mapped tables with a bounded prefetch, the YOCO prefill-truncation plan, and a small
// synthetic model that exercises cross-layer KV sharing, candidate-block attention, YOCO consumer
// layers and Engram layers together. Semantics are Orvlet's reading of the published configuration
// and DeepInfer's documentation (Apache-2.0; no code copied). The mini model remains a consistency
// fixture. Its Engram hash and attention are not the checkpoint's execution graph.

/// The V4.1 fields that `deepseek_v4` does not have, decoded from `text_config` when present.
struct NativeDeepseekV41Contract: Equatable, Sendable {
  static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_model", message: message) }

  let numHiddenLayers: Int
  let hiddenSize: Int
  let vocabSize: Int
  let slidingWindow: Int
  /// Per layer, plus the next-n layers at the end: 0 plain sliding window, 1 and 2 compressed.
  let compressRatios: [Int]
  /// Per layer: the layer whose compressed KV (and indexer keys) this layer reads; itself for a source.
  let kvSourceLayerIDs: [Int]
  let indexSourceLayerIDs: [Int]
  let candidateSourceLayerID: Int?
  let candidateTopkBlocks: Int
  let candidateBlockSize: Int
  /// Layers from `nPrefillLayer` on are YOCO consumer layers.
  let nPrefillLayer: Int
  let yocoSwaShareHidden: Bool
  let engram: Engram?
  let dspark: DSpark?

  struct Engram: Equatable, Sendable {
    let layerIDs: [Int]
    /// Table rows, one entry per `layerIDs` entry. The published 1017 config declares a different
    /// count for each Engram layer (`[384006168, 384016682]`), not one shared count.
    let numEmbeddings: [Int]
    let maxNgramSize: Int
    let heads: Int
    let headDim: Int
    let vocabSize: Int
    let compressedVocabSize: Int
    let padTokenID: Int

    /// Total float32 bytes every Engram table maps: `sum(numEmbeddings) × heads × headDim × 4`.
    /// Overflow-checked; nil when the product exceeds a `UInt64`, which `validate` refuses.
    var mappedBytes: UInt64? {
      guard heads > 0, headDim > 0, numEmbeddings.allSatisfy({ $0 > 0 }) else { return nil }
      var rows: UInt64 = 0
      for count in numEmbeddings {
        let (sum, overflow) = rows.addingReportingOverflow(UInt64(count))
        guard !overflow else { return nil }
        rows = sum
      }
      var values = rows
      for factor in [UInt64(heads), UInt64(headDim), UInt64(4)] {
        let (product, overflow) = values.multipliedReportingOverflow(by: factor)
        guard !overflow else { return nil }
        values = product
      }
      return values
    }
  }

  struct DSpark: Equatable, Sendable {
    let nextNLayers: Int
    let blockSize: Int
    let noiseTokenID: Int
    let targetLayerIDs: [Int]
    let markovRank: Int
  }

  var consumerLayers: [Int] { Array(nPrefillLayer..<numHiddenLayers) }
  /// Layers that hold their own KV: sources of KV sharing that are not YOCO consumers.
  var kvHoldingLayers: [Int] {
    (0..<numHiddenLayers).filter { kvSourceLayerIDs[$0] == $0 && $0 < nPrefillLayer }
  }

  /// KV bytes per token: only layers that hold KV are priced; YOCO consumers share one projected KV.
  func kvBytesPerToken(bytesPerLayerToken: Int) -> Int {
    (kvHoldingLayers.count + (consumerLayers.isEmpty ? 0 : 1)) * bytesPerLayerToken
  }

  static func decode(_ data: Data) throws -> Self {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw invalid("The DeepSeek V4.1 config is not a JSON object.")
    }
    return try decode(root: root)
  }

  static func decode(root: [String: Any]) throws -> Self {
    guard root["model_type"] as? String == "deepseek_v41" else {
      throw invalid("This adapter loads model_type deepseek_v41 only.")
    }
    let text = try textConfiguration(root)
    func int(_ key: String) throws -> Int {
      guard let value = text[key] as? Int else { throw invalid("The DeepSeek V4.1 config lacks \(key).") }
      return value
    }
    func ints(_ key: String) throws -> [Int] {
      guard let value = text[key] as? [Int] else { throw invalid("The DeepSeek V4.1 config lacks \(key).") }
      return value
    }
    let layers = try int("num_hidden_layers")
    guard (1...1024).contains(layers) else { throw invalid("num_hidden_layers must be from 1 to 1024.") }
    let nextN = try text["num_nextn_predict_layers"].map { _ in try int("num_nextn_predict_layers") } ?? 0
    guard (0...16).contains(nextN) else { throw invalid("num_nextn_predict_layers must be from 0 to 16.") }
    let ratios = try ints("compress_ratios")
    guard ratios.count == layers + nextN else {
      throw invalid("compress_ratios must list every layer and next-n layer (\(layers + nextN)).")
    }
    func sources(_ key: String) throws -> [Int] {
      guard text[key] != nil else { return Array(0..<layers) }
      let ids = try ints(key)
      if ids.count == layers { return ids }

      // The reference releases a compact list of producer IDs. Every plain-window layer
      // keeps its own window, and a compressed layer reads from the latest producer.
      let producers = Set(ids)
      guard ids == producers.sorted(),
        ids.allSatisfy({ (0..<layers).contains($0) && ratios[$0] > 0 }) else {
        throw invalid("\(key) must list distinct compressed producer layers in order.")
      }
      var producer: Int?
      return try (0..<layers).map { layer in
        guard ratios[layer] > 0 else { return layer }
        if producers.contains(layer) { producer = layer }
        guard let producer else {
          throw invalid("\(key) has no producer for compressed layer \(layer).")
        }
        return producer
      }
    }
    let engramLayerIDs = try text["engram_layer_ids"].map { _ in try ints("engram_layer_ids") } ?? []
    var engram: Engram?
    if !engramLayerIDs.isEmpty {
      let ids = engramLayerIDs
      // `engram_num_embeddings` is a scalar shared by every Engram layer or a non-empty per-layer
      // list (the published 1017 config declares `[384006168, 384016682]`). An empty list is
      // refused here; a non-positive entry and a non-matching length are refused here or in `validate`.
      let rows: [Int]
      if let perLayer = text["engram_num_embeddings"] as? [Int] {
        guard !perLayer.isEmpty else {
          throw invalid("engram_num_embeddings must be a non-empty list of positive table sizes.")
        }
        rows = perLayer.count == 1 ? [Int](repeating: perLayer[0], count: ids.count) : perLayer
      } else {
        rows = [Int](repeating: try int("engram_num_embeddings"), count: ids.count)
      }
      guard rows.count == ids.count else {
        throw invalid("engram_num_embeddings must name one row count per Engram layer.")
      }
      engram = Engram(layerIDs: ids, numEmbeddings: rows, maxNgramSize: try int("engram_max_ngram_size"),
        heads: try int("engram_n_heads"), headDim: try int("engram_head_dim"), vocabSize: try int("engram_vocab_size"),
        compressedVocabSize: try int("engram_compressed_vocab_size"), padTokenID: try int("engram_pad_token_id"))
    }
    var dspark: DSpark?
    if text["dspark_block_size"] != nil {
      let block = try int("dspark_block_size")
      dspark = DSpark(nextNLayers: nextN, blockSize: block, noiseTokenID: try int("dspark_noise_token_id"),
        targetLayerIDs: try ints("dspark_target_layer_ids"), markovRank: try int("dspark_markov_rank"))
    }
    let contract = Self(numHiddenLayers: layers, hiddenSize: try int("hidden_size"), vocabSize: try int("vocab_size"),
      slidingWindow: try int("sliding_window"), compressRatios: ratios,
      kvSourceLayerIDs: try sources("kv_source_layer_ids"),
      indexSourceLayerIDs: try sources("index_source_layer_ids"),
      candidateSourceLayerID: text["candidate_source_layer_id"] as? Int,
      candidateTopkBlocks: text["candidate_topk_blocks"] as? Int ?? 0, candidateBlockSize: text["candidate_block_size"] as? Int ?? 0,
      nPrefillLayer: text["n_prefill_layer"] as? Int ?? layers, yocoSwaShareHidden: text["yoco_swa_share_hidden"] as? Bool ?? false,
      engram: engram, dspark: dspark)
    try contract.validate(nextN: nextN)
    return contract
  }

  static func textConfiguration(_ root: [String: Any]) throws -> [String: Any] {
    guard let nested = root["text_config"] else { return root }
    guard let text = nested as? [String: Any] else { throw invalid("text_config must be an object.") }
    return text
  }

  static func plainTextConfiguration(_ data: Data) throws -> Data {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw invalid("The DeepSeek V4.1 config is not a JSON object.")
    }
    let contract = try decode(root: root)
    var text = try textConfiguration(root)
    var unsupported: [String] = []
    if contract.compressRatios.contains(where: { $0 > 0 }) { unsupported.append("V4.1 KV compression and indexers") }
    if contract.kvSourceLayerIDs.indices.contains(where: { contract.kvSourceLayerIDs[$0] != $0 })
      || contract.indexSourceLayerIDs.indices.contains(where: { contract.indexSourceLayerIDs[$0] != $0 }) {
      unsupported.append("cross-layer KV/indexer sharing")
    }
    if contract.candidateSourceLayerID != nil { unsupported.append("candidate-block attention") }
    if !contract.consumerLayers.isEmpty || contract.yocoSwaShareHidden { unsupported.append("YOCO") }
    if contract.engram != nil { unsupported.append("Engram tables") }
    if contract.dspark != nil || contract.compressRatios.count > contract.numHiddenLayers {
      unsupported.append("DSpark/next-token prediction weights")
    }
    if let vision = root["vision_config"], !(vision is NSNull) { unsupported.append("the vision tower") }
    if root["quantization_config"] != nil || text["quantization_config"] != nil {
      unsupported.append("source quantization pack conversion")
    }
    if !unsupported.isEmpty {
      throw CoreFailure(code: "unavailable_capability",
        message: "The DeepSeek V4.1 checkpoint requires unsupported native execution for \(unsupported.joined(separator: ", ")).")
    }
    text["model_type"] = "deepseek_v41"
    if let quantization = root["quantization"] { text["quantization"] = quantization }
    return try JSONSerialization.data(withJSONObject: text)
  }

  /// Refusals before any allocation.
  func validate(nextN: Int) throws {
    guard (1...1024).contains(numHiddenLayers), hiddenSize > 0, vocabSize > 0, slidingWindow > 0 else {
      throw Self.invalid("The DeepSeek V4.1 geometry is out of range.")
    }
    guard compressRatios.count == numHiddenLayers + nextN else {
      throw Self.invalid("compress_ratios must list every layer and next-n layer (\(numHiddenLayers + nextN)), not \(compressRatios.count).")
    }
    guard compressRatios.allSatisfy({ [0, 1, 2].contains($0) }) else {
      throw Self.invalid("DeepSeek V4.1 compress ratios must be 0, 1 or 2.")
    }
    for (name, ids) in [("kv_source_layer_ids", kvSourceLayerIDs), ("index_source_layer_ids", indexSourceLayerIDs)] {
      guard ids.count == numHiddenLayers else { throw Self.invalid("\(name) must have one entry per layer.") }
      for (layer, source) in ids.enumerated() where source != layer {
        guard source >= 0, source < layer, ids[source] == source else {
          throw Self.invalid("\(name)[\(layer)] must name an earlier layer that holds its own state.")
        }
      }
    }
    guard (1...numHiddenLayers).contains(nPrefillLayer) else {
      throw Self.invalid("n_prefill_layer must be from 1 to num_hidden_layers.")
    }
    if let source = candidateSourceLayerID {
      guard (0..<numHiddenLayers).contains(source), candidateTopkBlocks > 0, candidateBlockSize > 0 else {
        throw Self.invalid("Candidate-block attention needs a valid source layer, top-k blocks and block size.")
      }
    }
    if let engram {
      guard !engram.layerIDs.isEmpty, engram.layerIDs.allSatisfy({ (0..<numHiddenLayers).contains($0) }),
        Set(engram.layerIDs).count == engram.layerIDs.count,
        engram.numEmbeddings.allSatisfy({ $0 > 0 }), engram.mappedBytes != nil, (2...8).contains(engram.maxNgramSize),
        engram.vocabSize > 0, (1...vocabSize).contains(engram.compressedVocabSize),
        (0..<vocabSize).contains(engram.padTokenID) else {
        throw Self.invalid("The Engram declaration is inconsistent with the model.")
      }
    }
    if let dspark {
      guard dspark.nextNLayers >= 1, (2...16).contains(dspark.blockSize), (0..<vocabSize).contains(dspark.noiseTokenID),
        dspark.markovRank > 0, dspark.targetLayerIDs.allSatisfy({ (0..<numHiddenLayers).contains($0) }) else {
        throw Self.invalid("The DSpark head declaration is inconsistent with the model.")
      }
    }
  }
}

// MARK: Engram

/// Engram n-gram memory. Token ids map to a compressed vocabulary; for every position, head and n-gram
/// order 2...N, a hash of the last n compressed ids (padded with `padTokenID` before the sequence)
/// addresses a row of that head's table. Row indices depend on the token ids only, so they are known
/// before the forward and can be prefetched.
struct NativeEngramHasher: Sendable {
  let compressed: [Int32]
  let numEmbeddings: Int
  let maxNgramSize: Int
  let heads: Int
  let padTokenID: Int

  /// Odd 64-bit multipliers, one per (head, order, offset).
  func multiplier(head: Int, order: Int, offset: Int) -> UInt64 {
    MLXCounterSampler.mix(UInt64(head &* 131 &+ order &* 17 &+ offset) &+ 0x5EED) | 1
  }

  /// Rows for `positions` of `tokens` (the whole sequence so far): [position][head][order - 2].
  func rows(tokens: [Int], positions: Range<Int>) -> [[[Int]]] {
    positions.map { position in
      (0..<heads).map { head in
        (2...maxNgramSize).map { order in
          var hash: UInt64 = 0
          for offset in 0..<order {
            let index = position - offset
            let id = index >= 0 ? Int(compressed[tokens[index]]) : padTokenID
            hash = hash &+ UInt64(id &+ 1) &* multiplier(head: head, order: order, offset: offset)
          }
          return Int(MLXCounterSampler.mix(hash) % UInt64(numEmbeddings))
        }
      }
    }
  }
}

/// One Engram table: `rows` × `dimension` float32 values memory-mapped from a file in the model folder.
/// It is never copied whole into memory.
final class NativeEngramTable: @unchecked Sendable {
  let rows: Int
  let dimension: Int
  private let base: UnsafeMutableRawPointer
  private let length: Int

  init(url: URL, rows: Int, dimension: Int) throws {
    let descriptor = open(url.path, O_RDONLY)
    guard descriptor >= 0 else { throw CoreFailure(code: "invalid_model", message: "An Engram table cannot be opened.") }
    defer { close(descriptor) }
    let expected = rows * dimension * MemoryLayout<Float>.size
    var info = stat()
    guard fstat(descriptor, &info) == 0, Int(info.st_size) == expected else {
      throw CoreFailure(code: "invalid_model", message: "An Engram table's size does not match its declaration.")
    }
    guard let mapped = mmap(nil, expected, PROT_READ, MAP_PRIVATE, descriptor, 0), mapped != MAP_FAILED else {
      throw CoreFailure(code: "invalid_model", message: "An Engram table cannot be memory-mapped.")
    }
    base = mapped; length = expected; self.rows = rows; self.dimension = dimension
  }

  deinit { munmap(base, length) }

  func copyRow(_ row: Int, into destination: UnsafeMutablePointer<Float>) {
    let source = base.advanced(by: row * dimension * MemoryLayout<Float>.size).assumingMemoryBound(to: Float.self)
    destination.update(from: source, count: dimension)
  }

  /// Asks the kernel to start reading the pages of `rows`.
  func adviseWillNeed(_ rows: [Int]) {
    let page = Int(getpagesize())
    for row in rows {
      let offset = row * dimension * MemoryLayout<Float>.size
      let start = offset / page * page
      madvise(base.advanced(by: start), min(length - start, offset - start + dimension * 4), MADV_WILLNEED)
    }
  }
}

/// Engram reads for a chunk: every row index is computed before the forward and the rows are gathered
/// into a bounded staging buffer on a background queue; the Engram layer waits for its rows. A row is
/// never replaced by zeros. Telemetry counts rows, bytes, prefetch hits and stall time.
final class NativeEngramPrefetcher: @unchecked Sendable {
  struct Telemetry: Equatable, Sendable {
    var rowsFetched = 0
    var bytesRead = 0
    var prefetchHits = 0
    var stalls = 0
    var stallSeconds = 0.0
  }

  let enabled: Bool
  let stagingRows: Int
  private let lock = NSLock()
  private var telemetryValue = Telemetry()
  private var pending: [Int: (group: DispatchGroup, buffer: UnsafeMutablePointer<Float>, count: Int)] = [:]
  private let queue = DispatchQueue(label: "orvlet.engram.prefetch", qos: .userInitiated)

  init(enabled: Bool, stagingRows: Int = 65_536) {
    self.enabled = enabled
    self.stagingRows = max(1, stagingRows)
  }

  var telemetry: Telemetry { lock.withLock { telemetryValue } }

  /// Starts gathering `rows` of `table` for the layer `key`. Beyond the staging bound the layer reads
  /// directly (and counts a stall).
  func prefetch(key: Int, table: NativeEngramTable, rows: [Int]) {
    guard enabled, !rows.isEmpty, rows.count <= stagingRows else { return }
    table.adviseWillNeed(rows)
    let buffer = UnsafeMutablePointer<Float>.allocate(capacity: rows.count * table.dimension)
    let group = DispatchGroup()
    group.enter()
    queue.async {
      for (index, row) in rows.enumerated() { table.copyRow(row, into: buffer.advanced(by: index * table.dimension)) }
      group.leave()
    }
    lock.withLock { pending[key] = (group, buffer, rows.count) }
  }

  /// The gathered rows as [count, dimension], waiting for a running prefetch.
  func gather(key: Int, table: NativeEngramTable, rows: [Int]) -> MLXArray {
    let staged = lock.withLock { pending.removeValue(forKey: key) }
    let started = Date()
    var values = [Float](repeating: 0, count: rows.count * table.dimension)
    if let staged, staged.count == rows.count {
      let ready = staged.group.wait(timeout: .now()) == .success
      if !ready { staged.group.wait() }
      values.withUnsafeMutableBufferPointer { $0.baseAddress!.update(from: staged.buffer, count: rows.count * table.dimension) }
      staged.buffer.deallocate()
      lock.withLock {
        if ready { telemetryValue.prefetchHits += rows.count } else {
          telemetryValue.stalls += 1; telemetryValue.stallSeconds += Date().timeIntervalSince(started)
        }
      }
    } else {
      staged?.group.wait(); staged?.buffer.deallocate()
      values.withUnsafeMutableBufferPointer { buffer in
        for (index, row) in rows.enumerated() { table.copyRow(row, into: buffer.baseAddress!.advanced(by: index * table.dimension)) }
      }
      if enabled { lock.withLock { telemetryValue.stalls += 1; telemetryValue.stallSeconds += Date().timeIntervalSince(started) } }
    }
    lock.withLock {
      telemetryValue.rowsFetched += rows.count
      telemetryValue.bytesRead += rows.count * table.dimension * MemoryLayout<Float>.size
    }
    return MLXArray(values, [rows.count, table.dimension])
  }
}

// MARK: YOCO

/// YOCO prefill truncation: consumer layers run only the last `keep` query positions of a prompt.
struct NativeYOCOPlan: Equatable, Sendable {
  static let defaultKeep = 140
  let keep: Int

  /// `keep` is at least the sliding window plus the maximum speculative backtracking.
  init(requested: Int = defaultKeep, slidingWindow: Int, backtracking: Int) throws {
    let minimum = slidingWindow + backtracking
    guard requested >= minimum else {
      throw CoreFailure(code: "invalid_input", message: "YOCO keep tokens must be at least \(minimum) (window \(slidingWindow) + backtracking \(backtracking)).")
    }
    keep = requested
  }

  func queryRange(promptTokens: Int) -> Range<Int> { max(0, promptTokens - keep)..<promptTokens }
}

// MARK: Synthetic model

/// A small random-weight model with the V4.1 mechanisms, for the engine's own consistency tests:
/// self layers with their own KV (sliding-window attention) and Engram injections, then YOCO consumer
/// layers that share one KV projected from the first consumer layer's hidden state, with key blocks
/// selected once at the candidate source layer and reused by the later consumers.
final class NativeDeepseekV41Mini {
  struct Config: Sendable {
    var vocabulary = 64
    var hidden = 32
    var heads = 2
    var selfLayers = 2
    var consumerLayers = 2
    var window = 8
    var candidateBlockSize = 4
    var candidateTopkBlocks = 2
    var engramLayers: [Int] = [0, 1]
    var engramRows = 97
    var engramHeads = 2
    var engramHeadDim = 8
    var maxNgram = 3
    var compressedVocabulary = 16
  }

  struct Layer {
    let q: MLXArray, k: MLXArray, v: MLXArray, o: MLXArray, up: MLXArray, down: MLXArray
  }

  let config: Config
  let embedding: MLXArray
  let selfLayers: [Layer]
  let consumerLayers: [Layer]
  /// The shared YOCO KV projection, applied to the first consumer layer's input.
  let sharedK: MLXArray, sharedV: MLXArray
  let head: MLXArray
  let engramProjection: [Int: MLXArray]
  let engramGate: [Int: MLXArray]
  let tables: [Int: [NativeEngramTable]]
  let hasher: NativeEngramHasher
  /// Test control: false skips the Engram hash and reads row 0 for every position (must diverge).
  var hashed = true

  init(config: Config, tableDirectory: URL, seed: UInt64 = 1692) throws {
    self.config = config
    var key = MLXRandom.key(seed)
    func next(_ shape: [Int], scale: Float = 0.2) -> MLXArray {
      let parts = MLXRandom.split(key: key)
      key = parts.0
      return MLXRandom.normal(shape, key: parts.1) * scale
    }
    let d = config.hidden
    func layer() -> Layer {
      Layer(q: next([d, d]), k: next([d, d]), v: next([d, d]), o: next([d, d]), up: next([d, 2 * d]), down: next([2 * d, d]))
    }
    embedding = next([config.vocabulary, d], scale: 1)
    selfLayers = (0..<config.selfLayers).map { _ in layer() }
    consumerLayers = (0..<config.consumerLayers).map { _ in layer() }
    sharedK = next([d, d]); sharedV = next([d, d])
    head = next([d, config.vocabulary])
    let engramWidth = config.engramHeads * (config.maxNgram - 1) * config.engramHeadDim
    var projection: [Int: MLXArray] = [:], gate: [Int: MLXArray] = [:], tables: [Int: [NativeEngramTable]] = [:]
    try FileManager.default.createDirectory(at: tableDirectory, withIntermediateDirectories: true)
    for layerID in config.engramLayers {
      projection[layerID] = next([engramWidth, d])
      gate[layerID] = next([d, d])
      var heads: [NativeEngramTable] = []
      for h in 0..<config.engramHeads {
        let url = tableDirectory.appendingPathComponent("engram-\(layerID)-\(h).f32")
        let values = next([config.engramRows, config.engramHeadDim], scale: 1)
        eval(values)
        try Data(values.asArray(Float.self).withUnsafeBufferPointer { Data(buffer: $0) }).write(to: url)
        heads.append(try NativeEngramTable(url: url, rows: config.engramRows, dimension: config.engramHeadDim))
      }
      tables[layerID] = heads
    }
    engramProjection = projection; engramGate = gate; self.tables = tables
    let compressed = (0..<config.vocabulary).map { Int32($0 % config.compressedVocabulary) }
    hasher = NativeEngramHasher(compressed: compressed, numEmbeddings: config.engramRows, maxNgramSize: config.maxNgram,
      heads: config.engramHeads, padTokenID: 0)
  }

  /// Per-request decode state: self-layer KV and the one shared consumer KV.
  final class Cache {
    var selfKeys: [MLXArray?]
    var selfValues: [MLXArray?]
    var sharedKeys: MLXArray?
    var sharedValues: MLXArray?
    var tokens: [Int] = []
    init(layers: Int) { selfKeys = Array(repeating: nil, count: layers); selfValues = Array(repeating: nil, count: layers) }
    /// Arrays held: self layers plus one shared consumer KV (consumers hold none of their own).
    var heldKVArrays: Int { selfKeys.compactMap { $0 }.count * 2 + (sharedKeys == nil ? 0 : 2) }
  }

  func newCache() -> Cache { Cache(layers: config.selfLayers) }

  private func rmsNorm(_ x: MLXArray) -> MLXArray { x * rsqrt((x * x).mean(axis: -1, keepDims: true) + 1e-6) }

  /// Row-invariant linear projection so multi-row prefill and one-row decode reduce in the same order on M5.
  private func linear(_ x: MLXArray, _ w: MLXArray) -> MLXArray {
    (x[.ellipsis, .newAxis] * w).sum(axis: -2)
  }

  /// Attention of queries at absolute positions `queryPositions` over keys at 0..<keys.dim(0).
  /// `window` limits each query to its last `window` keys; `allowed` restricts keys further.
  private func attention(_ q: MLXArray, _ k: MLXArray, _ v: MLXArray, queryPositions: [Int], window: Int?,
    allowed: MLXArray? = nil) -> MLXArray {
    let heads = config.heads, dh = config.hidden / heads
    let tq = q.dim(0), tk = k.dim(0)
    let qh = q.reshaped(tq, heads, dh).transposed(1, 0, 2)
    let kh = k.reshaped(tk, heads, dh).transposed(1, 0, 2)
    let vh = v.reshaped(tk, heads, dh).transposed(1, 0, 2)
    var scores = (qh[0..., 0..., .newAxis, 0...] * kh[0..., .newAxis, 0..., 0...]).sum(axis: -1) / sqrt(Float(dh))
    let positions = MLXArray(queryPositions.map(Int32.init)).reshaped(tq, 1)
    let keyPositions = MLXArray((0..<tk).map(Int32.init)).reshaped(1, tk)
    var mask = keyPositions .<= positions
    if let window { mask = mask .&& (keyPositions .> positions - Int32(window)) }
    if let allowed { mask = mask .&& allowed }
    scores = MLX.where(mask.reshaped(1, tq, tk), scores, MLXArray(-Float.infinity))
    let weights = softmax(scores, axis: -1)
    let attended = (weights[0..., 0..., 0..., .newAxis] * vh[0..., .newAxis, 0..., 0...]).sum(axis: -2)
    return attended.transposed(1, 0, 2).reshaped(tq, heads * dh)
  }

  private func feedForward(_ layer: Layer, _ x: MLXArray) -> MLXArray { linear(silu(linear(rmsNorm(x), layer.up)), layer.down) }

  private func engram(layer: Int, tokens: [Int], positions: Range<Int>, prefetcher: NativeEngramPrefetcher) -> MLXArray? {
    guard let tables = tables[layer], let projection = engramProjection[layer] else { return nil }
    let rows = hashed ? hasher.rows(tokens: tokens, positions: positions)
      : positions.map { _ in (0..<config.engramHeads).map { _ in Array(repeating: 0, count: config.maxNgram - 1) } }
    var perHead: [MLXArray] = []
    for (h, table) in tables.enumerated() {
      let flat = rows.flatMap { $0[h] }
      perHead.append(prefetcher.gather(key: layer * 1000 + h, table: table, rows: flat)
        .reshaped(positions.count, (config.maxNgram - 1) * config.engramHeadDim))
    }
    return linear(concatenated(perHead, axis: 1), projection)
  }

  /// Engram row prefetch for every Engram layer of a chunk, issued before the forward.
  func prefetchEngram(tokens: [Int], positions: Range<Int>, prefetcher: NativeEngramPrefetcher) {
    guard hashed else { return }
    let rows = hasher.rows(tokens: tokens, positions: positions)
    for layer in config.engramLayers {
      for (h, table) in (tables[layer] ?? []).enumerated() {
        prefetcher.prefetch(key: layer * 1000 + h, table: table, rows: rows.flatMap { $0[h] })
      }
    }
  }

  /// Runs `newTokens` (appended to the cache's tokens) and returns logits for the last position.
  /// `yoco`: consumer layers compute only the plan's query positions of this chunk.
  func forward(_ newTokens: [Int], cache: Cache, yoco: NativeYOCOPlan?, prefetcher: NativeEngramPrefetcher) -> MLXArray {
    let start = cache.tokens.count
    cache.tokens += newTokens
    let positions = start..<cache.tokens.count
    prefetchEngram(tokens: cache.tokens, positions: positions, prefetcher: prefetcher)
    var x = embedding[MLXArray(newTokens.map(Int32.init))]
    for (index, layer) in selfLayers.enumerated() {
      let h = rmsNorm(x)
      let k = linear(h, layer.k), v = linear(h, layer.v)
      let keys = cache.selfKeys[index].map { concatenated([$0, k], axis: 0) } ?? k
      let values = cache.selfValues[index].map { concatenated([$0, v], axis: 0) } ?? v
      cache.selfKeys[index] = keys; cache.selfValues[index] = values
      x = x + linear(attention(linear(h, layer.q), keys, values, queryPositions: Array(positions), window: config.window), layer.o)
      if let memory = engram(layer: index, tokens: cache.tokens, positions: positions, prefetcher: prefetcher),
        let gate = engramGate[index] {
        x = x + sigmoid(linear(rmsNorm(x), gate)) * memory
      }
      x = x + feedForward(layer, x)
    }
    // YOCO: one shared KV from the first consumer layer's hidden state, for every position.
    let shared = rmsNorm(x)
    let sk = linear(shared, sharedK), sv = linear(shared, sharedV)
    let keys = cache.sharedKeys.map { concatenated([$0, sk], axis: 0) } ?? sk
    let values = cache.sharedValues.map { concatenated([$0, sv], axis: 0) } ?? sv
    cache.sharedKeys = keys; cache.sharedValues = values
    // Consumer layers need only the query positions whose outputs are read.
    let kept = yoco.map { plan -> Range<Int> in
      let range = plan.queryRange(promptTokens: positions.upperBound)
      return max(range.lowerBound, positions.lowerBound)..<positions.upperBound
    } ?? positions
    var y = x[(kept.lowerBound - positions.lowerBound)..<(kept.upperBound - positions.lowerBound)]
    var allowed: MLXArray?
    for (index, layer) in consumerLayers.enumerated() {
      let h = rmsNorm(y)
      let q = linear(h, layer.q)
      if index == 0 { allowed = candidateBlocks(q: q, keys: keys, queryPositions: Array(kept)) }
      y = y + linear(attention(q, keys, values, queryPositions: Array(kept), window: nil, allowed: allowed), layer.o)
      y = y + feedForward(layer, y)
    }
    return linear(rmsNorm(y[(y.dim(0) - 1)...]), head)
  }

  /// Candidate-block selection at the first consumer layer, shared by the later consumers: each query
  /// keeps its own block and the top-k other blocks by mean query-key score.
  private func candidateBlocks(q: MLXArray, keys: MLXArray, queryPositions: [Int]) -> MLXArray {
    let size = config.candidateBlockSize, blocks = (keys.dim(0) + size - 1) / size
    let scores = matmul(q, keys.transposed(1, 0)).asArray(Float.self)
    var mask = [Bool](repeating: false, count: queryPositions.count * keys.dim(0))
    for (row, position) in queryPositions.enumerated() {
      let own = position / size
      var blockScores: [(Int, Float)] = []
      for block in 0..<blocks where block * size <= position && block != own {
        let end = min((block + 1) * size, position + 1)
        let values = (block * size..<end).map { scores[row * keys.dim(0) + $0] }
        blockScores.append((block, values.reduce(0, +) / Float(values.count)))
      }
      let chosen = Set([own] + blockScores.sorted { $0.1 != $1.1 ? $0.1 > $1.1 : $0.0 < $1.0 }.prefix(config.candidateTopkBlocks).map(\.0))
      for key in 0..<keys.dim(0) where chosen.contains(key / size) { mask[row * keys.dim(0) + key] = true }
    }
    return MLXArray(mask, [queryPositions.count, keys.dim(0)])
  }

  static func selfTest(contract: NativeDeepseekV41Contract) throws -> Bool {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-deepseek-v41-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }
    var cfg = Config()
    cfg.engramLayers = []
    let mini = try NativeDeepseekV41Mini(config: cfg, tableDirectory: tempDir)
    let cache = mini.newCache()
    let prefetcher = NativeEngramPrefetcher(enabled: false)
    let logits = mini.forward([1, 2, 3, 4], cache: cache, yoco: nil, prefetcher: prefetcher)
    let values = logits.asType(.float32).asArray(Float.self)
    return !values.isEmpty && values.allSatisfy { $0.isFinite } && contract.numHiddenLayers > 0
  }
}
