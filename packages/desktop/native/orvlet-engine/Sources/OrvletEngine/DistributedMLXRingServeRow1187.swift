// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Dispatch
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// Row 1187 closeout: a formed ring that stays resident and serves OpenAI-compatible turns from
/// rank 0 (`orvlet-engine mlx-ring-serve`, specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md,
/// "Ring API server"). There is no singleton mode: the HTTP listener starts only after every rank
/// joined, proved the pairing key, agreed on model and placement and loaded its layer range.

/// Rank-local warm-up: this rank's stage once over throwaway caches (a 16-position prefill, the
/// head on rank 0, then two single-position decode steps). No collective is entered and nothing is
/// kept, so every rank may run it independently before its first collective step.
enum DistributedMLXRingStageWarmupRow1187 {
  static let prefillPositions = 16
  static let labels = ["prefill", "head", "decode", "decode"]

  /// Milliseconds for [prefill, head (0 on stage ranks), decode, decode].
  static func run(stage: DistributedQwen3Stage, configuration: DistributedQwen3StageConfiguration) -> [Double] {
    let caches = stage.newCaches()
    let activationType = stage.layers.first?.inputLayerNorm.weight.dtype ?? .float16
    func input(_ length: Int) -> MLXArray {
      if stage.coordinator { return stage.embed(MLXArray((0..<Int32(length)).map { $0 })[.newAxis, .ellipsis]) }
      return MLXArray.zeros([1, length, configuration.hiddenSize], dtype: activationType)
    }
    var times: [Double] = []
    func timed(_ body: () -> Void) {
      let started = Date()
      body()
      times.append(Date().timeIntervalSince(started) * 1000)
    }
    var last = MLXArray.zeros([1, 1, configuration.hiddenSize], dtype: activationType)
    timed {
      last = stage(input(prefillPositions), caches: caches)
      eval(last)
    }
    timed {
      guard stage.coordinator else { return }
      eval(argMax(stage.logits(last[0..., (-1)..., 0...])[0, -1, 0...]))
    }
    for _ in 0..<2 {
      timed {
        last = stage(input(1), caches: caches)
        eval(last)
        if stage.coordinator { eval(argMax(stage.logits(last)[0, -1, 0...])) }
      }
    }
    return times
  }
}

/// `--profile-stage`: rank 0's stage forward with one evaluation per op group, for the first steps
/// only. The ops are the stage's own (row 1113's modules) in the same order, so results are the
/// same; only the evaluation boundaries differ.
enum DistributedMLXRingStageProfilerRow1187 {
  static let profiledSteps = 4

  static func labels(layers: Int) -> [String] {
    ["embed", "layer0.norm+qkv_proj", "layer0.qk_norm+rope", "layer0.attention+cache", "layer0.o_proj+residual",
     "layer0.mlp+residual"] + (1..<max(layers, 1)).map { "layer\($0)" }
  }

  static func forward(stage: DistributedQwen3Stage, tokens: [Int], caches: [KVCache]) -> (MLXArray, [Double]) {
    var row: [Double] = []
    var mark = Date()
    func lap(_ arrays: [MLXArray]) {
      eval(arrays)
      let now = Date()
      row.append(now.timeIntervalSince(mark) * 1000)
      mark = now
    }
    let embedded = stage.embed(MLXArray(tokens.map { Int32($0) })[.newAxis, .ellipsis])
    lap([embedded])
    let mask = createAttentionMask(h: embedded, cache: caches.first)
    var h = embedded
    for (index, layer) in stage.layers.enumerated() {
      if index == 0 {
        h = block(layer, h, mask: mask, cache: caches[0], lap: lap)
      } else {
        h = layer(h, mask: mask, cache: caches[index])
        lap([h])
      }
    }
    return (h, row)
  }

  /// `DistributedQwen3Block.callAsFunction` with `DistributedQwen3Attention` inlined, op for op.
  private static func block(_ layer: DistributedQwen3Block, _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode,
    cache: KVCache?, lap: ([MLXArray]) -> Void) -> MLXArray {
    let attention = layer.attention
    let (batch, length) = (x.dim(0), x.dim(1))
    let normed = layer.inputLayerNorm(x)
    let q = attention.wq(normed), k = attention.wk(normed), v = attention.wv(normed)
    lap([q, k, v])
    var queries = attention.qNorm(q.reshaped(batch, length, attention.heads, -1)).transposed(0, 2, 1, 3)
    var keys = attention.kNorm(k.reshaped(batch, length, attention.kvHeads, -1)).transposed(0, 2, 1, 3)
    let values = v.reshaped(batch, length, attention.kvHeads, -1).transposed(0, 2, 1, 3)
    let offset = cache?.ropeOffset
    queries = applyRotaryPosition(attention.rope, to: queries, offset: offset)
    keys = applyRotaryPosition(attention.rope, to: keys, offset: offset)
    lap([queries, keys, values])
    let attended = attentionWithCacheUpdate(queries: queries, keys: keys, values: values, cache: cache,
      scale: attention.scale, mask: mask)
    lap([attended])
    let h = x + attention.wo(attended.transposed(0, 2, 1, 3).reshaped(batch, length, -1))
    lap([h])
    let output = h + layer.mlp(layer.postAttentionLayerNorm(h))
    lap([output])
    return output
  }
}

/// `usage.distributed` of a chat completion that a ring group served.
public struct LocalDistributedUsage: Sendable, Equatable {
  public struct Rank: Sendable, Equatable {
    let rank: Int
    let firstLayer: Int
    let endLayerExclusive: Int
    let stepsServed: Int
  }

  public struct Reference: Sendable, Equatable {
    let tokensCompared: Int
    let tokensMatched: Int
    let maximumLogitDifference: Double
  }

  let backend: String
  let channel: String
  let groupID: String
  let configurationDigest: String
  let modelDigest: String
  let placementDigest: String
  let size: Int
  let turn: Int
  let ranks: [Rank]
  let sampling: String
  let timeToFirstTokenSeconds: Double
  let decodeTokensPerSecond: Double
  var reference: Reference?
  /// Qualification (`--reference`) only.
  var generatedTokenIDs: [Int]?

  var json: [String: Any] {
    var value: [String: Any] = ["backend": backend, "channel": channel, "group_id": groupID,
      "configuration_digest": configurationDigest, "model_digest": modelDigest, "placement_digest": placementDigest,
      "size": size, "turn": turn, "sampling": sampling, "time_to_first_token_seconds": timeToFirstTokenSeconds,
      "decode_tokens_per_second": decodeTokensPerSecond,
      "ranks": ranks.map { ["rank": $0.rank, "first_layer": $0.firstLayer, "end_layer_exclusive": $0.endLayerExclusive,
        "holds_embedding_and_head": $0.rank == 0, "steps_served": $0.stepsServed] }]
    if let reference {
      value["reference"] = ["tokens_compared": reference.tokensCompared, "tokens_matched": reference.tokensMatched,
        "maximum_logit_difference": reference.maximumLogitDifference]
    }
    if let generatedTokenIDs { value["generated_token_ids"] = generatedTokenIDs }
    return value
  }
}

/// Writes exactly one failure line for the process and ends it; later calls do nothing.
final class DistributedMLXRingExitRow1187: @unchecked Sendable {
  private let lock = NSLock()
  private var finished = false
  private let write: @Sendable (String) -> Void

  init(write: @escaping @Sendable (String) -> Void) { self.write = write }

  var hasFinished: Bool { lock.withLock { finished } }

  /// `delaySeconds` lets an HTTP reply that is already being written leave the process first.
  func fail(_ error: Error, status: Int32, delaySeconds: Double = 0) {
    let first = lock.withLock { () -> Bool in defer { finished = true }; return !finished }
    guard first else { return }
    write(EngineMLXRingCommandRow1187.failureJSON(error))
    let end: @Sendable () -> Void = { fflush(nil); _exit(status) }
    if delaySeconds > 0 { DispatchQueue.global().asyncAfter(deadline: .now() + delaySeconds, execute: end) } else { end() }
  }
}

/// FIFO admission of distributed turns: one runs, a bounded number wait.
actor DistributedMLXRingTurnGateRow1187 {
  private let limit: Int
  private var busy = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  init(limit: Int) { self.limit = limit }

  func acquire() async throws {
    guard busy else { busy = true; return }
    guard waiters.count < limit else {
      throw CoreFailure(code: "busy_service", message: "The ring group is serving other requests; retry shortly.")
    }
    await withCheckedContinuation { waiters.append($0) }
  }

  func release() {
    if waiters.isEmpty { busy = false } else { waiters.removeFirst().resume() }
  }
}

/// One rank of a resident ring group. Rank 0 is also the `LocalModelResponding` behind the HTTP
/// listener; stage ranks only run `serveStage()`. MLX state is touched on `queue` only (after
/// `prepare()`), and one turn runs at a time.
final class DistributedMLXRingServerRow1187: LocalModelResponding, @unchecked Sendable {
  struct Options: Sendable {
    let modelDirectory: URL
    var contextTokens = 8192
    var stepTimeoutSeconds: Double = 120
    var reference = false
    var warmup = true
    var reportSteps = false
  }

  struct TurnRequest: Sendable {
    let promptTokens: [Int]
    let maxTokens: Int
    let temperature: Double?
  }

  struct TurnResult: Sendable {
    let turn: Int
    let generated: [Int]
    let text: String
    let finishReason: String
    let timeToFirstTokenSeconds: Double
    let decodeTokensPerSecond: Double
    let ranks: [LocalDistributedUsage.Rank]
    let logits: [[Float]]?
  }

  static let maximumQueuedTurns = 8
  static let defaultMaxTokens = 512
  static let maximumMaxTokens = 4096
  static let maximumReferenceTokens = 256

  let ring: DistributedMLXRingGroupRow1187
  let options: Options
  let watchdog: DistributedMLXRingWatchdog
  let processExit: DistributedMLXRingExitRow1187
  let write: @Sendable (String) -> Void
  private let queue = DispatchQueue(label: "orvlet.engine.mlx-ring.turns")
  private let gate = DistributedMLXRingTurnGateRow1187(limit: maximumQueuedTurns)
  private let tokenizerLock = NSLock()
  private let activeLock = NSLock()
  private var activeTurn = false
  // Set once by prepare(); read on `queue` (and the tokenizer under tokenizerLock) afterwards.
  private var stage: DistributedQwen3Stage?
  private var configuration: DistributedQwen3StageConfiguration?
  private var manifestDigest = ""
  private var placementDigest = ""
  private var firstLayer = 0
  private var endLayer = 0
  private var tokenizer: (any MLXLMCommon.Tokenizer)?
  private var eos = Set<Int>()
  private var turns = 0
  private(set) var modelID = ""

  init(ring: DistributedMLXRingGroupRow1187, options: Options, watchdog: DistributedMLXRingWatchdog,
    processExit: DistributedMLXRingExitRow1187, write: @escaping @Sendable (String) -> Void) {
    self.ring = ring
    self.options = options
    self.watchdog = watchdog
    self.processExit = processExit
    self.write = write
  }

  var isTurnActive: Bool { activeLock.withLock { activeTurn } }

  static func modelID(groupID: String, modelDirectory: URL) -> String { "ring:\(groupID)/\(modelDirectory.lastPathComponent)" }

  /// Agreement, the owned layer range, the warm-up and (rank 0) the tokenizer. Every rank calls it
  /// once, before any status says ready.
  func prepare() async throws {
    let rank = ring.rank, size = ring.size
    let configuration = try DistributedQwen3StageConfiguration.load(directory: options.modelDirectory)
    let manifest = try DistributedPipelineModelManifest.load(directory: options.modelDirectory, configuration: configuration)
    guard configuration.hiddenLayers >= size else {
      throw CoreFailure(code: "unsupported_model", message: "The model has fewer layers than ranks.")
    }
    let ranges = DistributedMLXRingGenerationRow1187.placement(layers: configuration.hiddenLayers, size: size)
    var placementText = "row1187-pipeline-v1|\(manifest.digest)|\(size)"
    for (first, end) in ranges { placementText += "|\(first)-\(end)" }
    placementDigest = DistributedMLXRingRow1187.hex(SHA256.hash(data: Data(placementText.utf8)))
    watchdog.arm("agreement", seconds: options.stepTimeoutSeconds)
    try ring.agree(Array(SHA256.hash(data: Data((ring.configuration.digest + "|" + placementText).utf8))),
      what: "model checkpoint or placement")
    watchdog.disarm()
    (firstLayer, endLayer) = ranges[rank]
    let stage = try DistributedQwen3Stage(configuration: configuration, firstLayer: firstLayer, endLayerExclusive: endLayer,
      coordinator: rank == 0)
    let loadedBytes = try stage.loadWeights(manifest: manifest)
    write(DistributedMLXRingGenerationRow1187.event(["event": "loaded", "rank": rank, "firstLayer": firstLayer,
      "endLayerExclusive": endLayer, "loadedWeightBytes": Int(loadedBytes)]))
    if options.warmup {
      let times = DistributedMLXRingStageWarmupRow1187.run(stage: stage, configuration: configuration)
      write(DistributedMLXRingGenerationRow1187.event(["event": "warmup", "rank": rank, "milliseconds": times]))
    }
    if rank == 0 {
      let loaded = try await NativeMLXTokenizerLoader().load(from: options.modelDirectory)
      tokenizer = loaded
      eos = Set([loaded.eosTokenId, loaded.unknownTokenId].compactMap { $0 })
    }
    self.stage = stage
    self.configuration = configuration
    manifestDigest = manifest.digest
    modelID = Self.modelID(groupID: ring.configuration.groupID, modelDirectory: options.modelDirectory)
  }

  private func onQueue<T: Sendable>(_ body: @escaping @Sendable () throws -> T) async throws -> T {
    try await withCheckedThrowingContinuation { continuation in
      queue.async {
        do { continuation.resume(returning: try body()) } catch { continuation.resume(throwing: error) }
      }
    }
  }

  // MARK: Collective steps (every rank, same order)

  private func control(_ code: Int32, length: Int, dtype: Int32) throws -> (Int32, Int, Int32) {
    let word: [Int32] = ring.rank == 0 ? [code, Int32(length), dtype] : [0, 0, 0]
    let summed = MLXDistributed.allSum(MLXArray(word), group: ring.group)
    try ring.evaluate(summed)
    let values = summed.asArray(Int32.self)
    return (values[0], Int(values[1]), values[2])
  }

  /// [rank, first, end, steps] of every rank for this turn.
  private func gatherTurnEvidence(steps: Int) throws -> [LocalDistributedUsage.Rank] {
    let own: [Int64] = [Int64(ring.rank), Int64(firstLayer), Int64(endLayer), Int64(steps)]
    let gathered = MLXDistributed.allGather(MLXArray(own), group: ring.group)
    try ring.evaluate(gathered)
    let values = gathered.asArray(Int64.self)
    return (0..<ring.size).map { index in
      let row = Array(values[(index * 4)..<(index * 4 + 4)])
      return .init(rank: Int(row[0]), firstLayer: Int(row[1]), endLayerExclusive: Int(row[2]), stepsServed: Int(row[3]))
    }
  }

  /// Stage ranks: wait (unbounded, no watchdog) for rank 0's next control word; run each step under
  /// the step watchdog; drop caches at the end of every turn. Returns only on a stop word.
  func serveStage() async throws {
    try await onQueue { try self.stageLoop() }
  }

  private func stageLoop() throws {
    guard let stage, let configuration else { throw CoreFailure(code: "invalid_input", message: "The stage is not loaded.") }
    var caches = stage.newCaches()
    var steps = 0
    var total = 0
    while true {
      let (code, length, dtypeCode) = try control(0, length: 0, dtype: 0)
      switch code {
      case DistributedMLXRingGenerationRow1187.Control.forward:
        watchdog.arm("turn \(turns + 1) step \(steps + 1)", seconds: options.stepTimeoutSeconds)
        guard (1...65_536).contains(length) else {
          throw CoreFailure(code: "config_mismatch", message: "Rank 0 sent an invalid length.")
        }
        let dtype = try DistributedMLXRingGenerationRow1187.dtype(code: dtypeCode)
        let hidden = MLXDistributed.recv([1, length, configuration.hiddenSize], dtype: dtype, from: ring.left, group: ring.group)
        try ring.evaluate(hidden)
        let output = stage(hidden, caches: caches)
        eval(output)
        try ring.evaluate(MLXDistributed.send(output, to: ring.right, group: ring.group))
        watchdog.disarm()
        steps += 1
        total += 1
        if options.reportSteps {
          write(DistributedMLXRingGenerationRow1187.event(["event": "step", "rank": ring.rank, "turn": turns + 1, "step": total]))
        }
      case DistributedMLXRingGenerationRow1187.Control.endTurn:
        watchdog.arm("turn \(turns + 1) end", seconds: options.stepTimeoutSeconds)
        _ = try gatherTurnEvidence(steps: steps)
        watchdog.disarm()
        caches = stage.newCaches()
        turns += 1
        write(DistributedMLXRingGenerationRow1187.event(["event": "turn", "rank": ring.rank, "turn": turns, "stepsServed": steps]))
        steps = 0
      case DistributedMLXRingGenerationRow1187.Control.stop:
        return
      default:
        throw CoreFailure(code: "config_mismatch", message: "Rank 0 sent an unknown control word.")
      }
    }
  }

  /// Rank 0: one distributed turn. `onToken` receives the tokens so far and returns false to end the
  /// turn early (client gone); the end-of-turn word is sent either way.
  private func runTurn(_ request: TurnRequest, onToken: @escaping @Sendable ([Int]) -> Bool) throws -> TurnResult {
    guard let stage, let tokenizer else { throw CoreFailure(code: "invalid_input", message: "The ring group is not ready.") }
    guard !ring.linkEnded else { throw CoreFailure(code: "peer_lost", message: "A ring peer is gone; the group cannot serve.") }
    let turn = turns + 1
    var caches = stage.newCaches()
    var steps = 0
    var logits: [[Float]]? = options.reference ? [] : nil
    func pass(_ tokens: [Int]) throws -> MLXArray {
      watchdog.arm("turn \(turn) step \(steps + 1)", seconds: options.stepTimeoutSeconds)
      defer { watchdog.disarm() }
      let hidden = stage(stage.embed(MLXArray(tokens.map { Int32($0) })[.newAxis, .ellipsis]), caches: caches)
      eval(hidden)
      _ = try control(DistributedMLXRingGenerationRow1187.Control.forward, length: tokens.count,
        dtype: try DistributedMLXRingGenerationRow1187.dtypeCode(hidden.dtype))
      try ring.evaluate(MLXDistributed.send(hidden, to: ring.right, group: ring.group))
      let back = MLXDistributed.recv(hidden.shape, dtype: hidden.dtype, from: ring.left, group: ring.group)
      try ring.evaluate(back)
      steps += 1
      return back
    }
    func sample(_ hidden: MLXArray) -> Int {
      let last = stage.logits(hidden[0..., (-1)..., 0...])[0, -1, 0...]
      let token: Int
      if let temperature = request.temperature, temperature > 0 {
        token = MLXRandom.categorical(last.asType(.float32) / Float(temperature)).item(Int.self)
      } else {
        token = argMax(last).item(Int.self)
      }
      if logits != nil { logits!.append(last.asType(.float32).asArray(Float.self)) }
      return token
    }
    let started = Date()
    var next = sample(try pass(request.promptTokens))
    let firstToken = Date().timeIntervalSince(started)
    var generated = [next]
    var open = onToken(generated)
    let decodeStarted = Date()
    while open, generated.count < request.maxTokens, !eos.contains(next) {
      next = sample(try pass([next]))
      generated.append(next)
      open = onToken(generated)
    }
    let decodeSeconds = Date().timeIntervalSince(decodeStarted)
    watchdog.arm("turn \(turn) end", seconds: options.stepTimeoutSeconds)
    _ = try control(DistributedMLXRingGenerationRow1187.Control.endTurn, length: 0, dtype: 0)
    let ranks = try gatherTurnEvidence(steps: steps)
    watchdog.disarm()
    caches.removeAll()
    turns = turn
    let text = tokenizerLock.withLock { tokenizer.decode(tokenIds: generated.filter { !eos.contains($0) }) }
    let rate = generated.count > 1 ? Double(generated.count - 1) / max(decodeSeconds, 1e-9) : 0
    return TurnResult(turn: turn, generated: generated, text: text, finishReason: eos.contains(next) ? "stop" : "length",
      timeToFirstTokenSeconds: firstToken, decodeTokensPerSecond: rate, ranks: ranks, logits: logits)
  }

  // MARK: LocalModelResponding (rank 0)

  func modelIdentifiers() async -> [String] { modelID.isEmpty ? [] : [modelID] }

  func modelListing() async -> [LocalModelListing] {
    modelID.isEmpty ? [] : [LocalModelListing(id: modelID, loaded: true, format: "mlx", contextTokens: options.contextTokens)]
  }

  /// Validates and tokenizes before a turn is admitted, so a bad request is a 400 and never enters
  /// a collective.
  func turnRequest(messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) throws -> TurnRequest {
    guard let tokenizer else { throw CoreFailure(code: "invalid_input", message: "The ring group is not ready.") }
    guard !messages.isEmpty else { throw LocalAPIInputError.invalid("messages must not be empty.") }
    for message in messages {
      guard message.images.isEmpty, message.videos.isEmpty, message.audios.isEmpty else {
        throw LocalAPIInputError.invalid("A ring group serves text only; images, video and audio are not supported.")
      }
      guard message.role != .tool, message.toolCalls.isEmpty else {
        throw LocalAPIInputError.invalid("A ring group does not serve tool calls or tool results.")
      }
    }
    let limit = maxTokens ?? Self.defaultMaxTokens
    guard (1...Self.maximumMaxTokens).contains(limit) else {
      throw LocalAPIInputError.invalid("max_tokens must be 1 to \(Self.maximumMaxTokens) for a ring group.")
    }
    if options.reference, limit > Self.maximumReferenceTokens {
      throw LocalAPIInputError.invalid("With --reference, max_tokens must be at most \(Self.maximumReferenceTokens).")
    }
    if let temperature, !(0...2).contains(temperature) {
      throw LocalAPIInputError.invalid("temperature must be 0 to 2.")
    }
    let rendered: [[String: any Sendable]] = messages.map { ["role": $0.role.rawValue, "content": $0.content] }
    let tokens = try tokenizerLock.withLock { try tokenizer.applyChatTemplate(messages: rendered) }
    guard !tokens.isEmpty else { throw LocalAPIInputError.invalid("The conversation tokenized to nothing.") }
    guard tokens.count + limit <= options.contextTokens else {
      throw CoreFailure(code: "context_too_large",
        message: "The prompt (\(tokens.count) tokens) plus max_tokens (\(limit)) exceeds the ring group's \(options.contextTokens)-token context.")
    }
    return TurnRequest(promptTokens: tokens, maxTokens: limit, temperature: temperature)
  }

  /// One admitted turn: FIFO gate, the turn on `queue`, the optional reference, then the gate opens.
  /// A failed collective is fatal for the process; the reply is written before it exits.
  private func admitted(_ request: TurnRequest, onToken: @escaping @Sendable ([Int]) -> Bool) async throws -> LocalChatCompletion {
    try await gate.acquire()
    activeLock.withLock { activeTurn = true }
    let result: TurnResult
    do {
      result = try await onQueue { try self.runTurn(request, onToken: onToken) }
    } catch {
      activeLock.withLock { activeTurn = false }
      let failure = (error as? CoreFailure) ?? CoreFailure(code: "peer_lost", message: describePipelineError(error))
      processExit.fail(failure, status: 1, delaySeconds: 1)
      await gate.release()
      throw failure
    }
    var usage = LocalDistributedUsage(backend: ring.backend, channel: ring.channel,
      groupID: ring.configuration.groupID, configurationDigest: ring.configuration.digest, modelDigest: manifestDigest,
      placementDigest: placementDigest, size: ring.size, turn: result.turn, ranks: result.ranks,
      sampling: (request.temperature ?? 0) > 0 ? "temperature" : "greedy",
      timeToFirstTokenSeconds: result.timeToFirstTokenSeconds, decodeTokensPerSecond: result.decodeTokensPerSecond)
    if let logits = result.logits {
      do {
        usage.reference = try await Self.compareWithSingleProcess(directory: options.modelDirectory,
          promptTokens: request.promptTokens, generated: result.generated, pipelineLogits: logits)
        usage.generatedTokenIDs = result.generated
      } catch {
        activeLock.withLock { activeTurn = false }
        await gate.release()
        throw CoreFailure(code: "reference_failed", message: "The single-process reference failed: \(describePipelineError(error))")
      }
    }
    activeLock.withLock { activeTurn = false }
    await gate.release()
    write(DistributedMLXRingGenerationRow1187.event(["event": "turn", "rank": 0, "turn": result.turn,
      "promptTokens": request.promptTokens.count, "completionTokens": result.generated.count, "finishReason": result.finishReason,
      "timeToFirstTokenSeconds": result.timeToFirstTokenSeconds, "decodeTokensPerSecond": result.decodeTokensPerSecond,
      "stepsServed": result.ranks.map(\.stepsServed)]))
    var completion = LocalChatCompletion(text: result.text, promptTokens: request.promptTokens.count,
      outputTokens: result.generated.count, finishReason: result.finishReason)
    completion.distributedUsage = usage
    return completion
  }

  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    let request = try turnRequest(messages: messages, maxTokens: maxTokens, temperature: temperature)
    // A client that disconnects ends the turn at the next step boundary.
    let cancelled = DistributedMLXRingFlagRow1187()
    return try await withTaskCancellationHandler {
      try await admitted(request) { _ in !cancelled.isSet }
    } onCancel: { cancelled.set() }
  }

  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    let request = try turnRequest(messages: messages, maxTokens: maxTokens, temperature: temperature)
    let cancelled = DistributedMLXRingFlagRow1187()
    let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
    let emitted = DistributedMLXRingTextRow1187()
    let task = Task { [self] in
      do {
        let completion = try await self.admitted(request) { [weak self] tokens in
          guard let self, !cancelled.isSet else { return false }
          if let delta = emitted.delta(self.decodeVisible(tokens)) { continuation.yield(.text(delta)) }
          return !cancelled.isSet
        }
        if let rest = emitted.delta(completion.text, final: true) { continuation.yield(.text(rest)) }
        continuation.yield(.completion(completion))
        continuation.finish()
      } catch {
        continuation.finish(throwing: error)
      }
    }
    return LocalModelStream(events: events, cancel: { cancelled.set() }, wait: { _ = await task.result })
  }

  private func decodeVisible(_ tokens: [Int]) -> String {
    guard let tokenizer else { return "" }
    return tokenizerLock.withLock { tokenizer.decode(tokenIds: tokens.filter { !eos.contains($0) }) }
  }

  /// Teacher-forced single-process replay through mlx-swift-lm's own Qwen3 on the same tokens (row
  /// 1113's comparison, with the pipeline's logits already copied out as floats).
  static func compareWithSingleProcess(directory: URL, promptTokens: [Int], generated: [Int],
    pipelineLogits: [[Float]]) async throws -> LocalDistributedUsage.Reference {
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let (matched, maximum) = try await container.perform { context in
      let model = context.model
      let caches = try model.newCache(parameters: nil)
      var maximum: Double = 0
      var matched = 0
      var input = promptTokens
      for step in 0..<generated.count {
        let logits = model(MLXArray(input.map { Int32($0) })[.newAxis, .ellipsis], cache: caches)[0, -1, 0...].asType(.float32)
        if argMax(logits).item(Int.self) == generated[step] { matched += 1 }
        if step < pipelineLogits.count {
          maximum = max(maximum, Double(abs(logits - MLXArray(pipelineLogits[step])).max().item(Float.self)))
        }
        input = [generated[step]]
      }
      return (matched, maximum)
    }
    return .init(tokensCompared: generated.count, tokensMatched: matched, maximumLogitDifference: maximum)
  }
}

final class DistributedMLXRingFlagRow1187: @unchecked Sendable {
  private let lock = NSLock()
  private var value = false
  var isSet: Bool { lock.withLock { value } }
  func set() { lock.withLock { value = true } }
}

/// Streamed text so far; a delta is sent only once the decoded text extends what was sent and does
/// not end inside a multi-byte character.
final class DistributedMLXRingTextRow1187: @unchecked Sendable {
  private let lock = NSLock()
  private var sent = ""

  func delta(_ decoded: String, final: Bool = false) -> String? {
    lock.withLock {
      guard decoded.hasPrefix(sent), decoded.count > sent.count else { return nil }
      if !final, decoded.hasSuffix("\u{FFFD}") { return nil }
      let delta = String(decoded.dropFirst(sent.count))
      sent = decoded
      return delta
    }
  }
}

/// `orvlet-engine mlx-ring-serve …`. Status lines go to the real stdout; the pairing secret and the
/// API token are read from files (or the token from stdin), never from an argument.
enum EngineMLXRingServeCommandRow1187 {
  static let usage = "Usage: orvlet-engine mlx-ring-serve --group <file> --rank <n> --psk-file <file> --model-dir <dir> [--backend ring|jaccl] [--jaccl-devices <file>] [--jaccl-coordinator <ipv4:port>] [--api-token-file <file>|- (rank 0 only)] [--api-port <p> (rank 0 only)] [--context-tokens <n>] [--join-timeout <s>] [--step-timeout <s>] [--no-warmup] [--reference] [--report-steps]"

  /// Reads the 256-bit API token: one line on stdin for `-`, else an owner-only file.
  static func readToken(_ source: String) throws -> String {
    let raw: String
    if source == "-" {
      var bytes: [UInt8] = []
      var byte: UInt8 = 0
      while bytes.count <= 256, Darwin.read(STDIN_FILENO, &byte, 1) == 1, byte != 10 { bytes.append(byte) }
      raw = String(decoding: bytes, as: UTF8.self)
    } else {
      try DistributedMLXRingSecretFile.checkOwnerOnly(path: source)
      guard let text = try? String(contentsOfFile: source, encoding: .utf8) else {
        throw CoreFailure(code: "invalid_input", message: "The API token file could not be read.")
      }
      raw = text
    }
    let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard token.utf8.count == 64, token.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
      throw CoreFailure(code: "invalid_input", message: "The API token must be 64 lowercase hexadecimal characters.")
    }
    return token
  }

  static func run(_ arguments: [String], write: @escaping @Sendable (String) -> Void) async -> Int32 {
    let processExit = DistributedMLXRingExitRow1187(write: write)
    let watchdog = DistributedMLXRingWatchdog(write: write)
    let cancel = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    signal(SIGTERM, SIG_IGN)
    cancel.setEventHandler {
      processExit.fail(CoreFailure(code: "cancelled", message: "The ring group was stopped on this rank."), status: 143)
    }
    cancel.resume()
    do {
      let values = try EnginePipelineCommandRow1113.parse(arguments, usage: usage)
      guard let groupPath = values["group"], let rank = values["rank"].flatMap(Int.init), let pskFile = values["psk-file"],
        let modelDir = values["model-dir"] else { throw CoreFailure(code: "invalid_input", message: usage) }
      let configuration = try DistributedMLXRingConfiguration.load(path: groupPath, backend: values["backend"],
        jacclDevices: values["jaccl-devices"], jacclCoordinator: values["jaccl-coordinator"])
      let pairing = try DistributedMLXRingSecretFile.read(path: pskFile, identity: configuration.groupID)
      var options = DistributedMLXRingServerRow1187.Options(modelDirectory: URL(fileURLWithPath: modelDir))
      options.contextTokens = values["context-tokens"].flatMap(Int.init) ?? 8192
      guard (256...131_072).contains(options.contextTokens) else {
        throw CoreFailure(code: "invalid_input", message: "--context-tokens must be 256 to 131072.")
      }
      options.stepTimeoutSeconds = values["step-timeout"].flatMap(Double.init) ?? 120
      guard (1...3600).contains(options.stepTimeoutSeconds) else {
        throw CoreFailure(code: "invalid_input", message: "--step-timeout must be 1 to 3600 seconds.")
      }
      options.reference = values["reference"] != nil
      options.warmup = values["no-warmup"] == nil
      options.reportSteps = values["report-steps"] != nil
      let joinTimeout = values["join-timeout"].flatMap(Double.init) ?? 60
      guard (1...600).contains(joinTimeout) else { throw CoreFailure(code: "invalid_input", message: "--join-timeout must be 1 to 600 seconds.") }
      var token: String?
      var port: UInt16 = 0
      if rank == 0 {
        guard let source = values["api-token-file"] else {
          throw CoreFailure(code: "invalid_input", message: "Rank 0 needs --api-token-file <file> or --api-token-file - (stdin).")
        }
        token = try readToken(source)
        if let raw = values["api-port"] {
          guard let value = UInt16(raw), value == 0 || value >= 1024 else {
            throw CoreFailure(code: "invalid_input", message: "--api-port must be 0 (any free port) or 1024 to 65535.")
          }
          port = value
        }
      } else if values["api-token-file"] != nil || values["api-port"] != nil {
        throw CoreFailure(code: "invalid_input", message: "Only rank 0 serves the API; stage ranks take no --api-token-file or --api-port.")
      }

      let ring = try DistributedMLXRingGroupRow1187.form(configuration: configuration, rank: rank, pairing: pairing,
        timeoutSeconds: joinTimeout, watchdog: watchdog)
      write(DistributedMLXRingGenerationRow1187.event(["event": "joined", "rank": rank, "size": ring.size,
        "backend": ring.backend, "channel": ring.channel, "bindingVerified": true]))
      let server = DistributedMLXRingServerRow1187(ring: ring, options: options, watchdog: watchdog, processExit: processExit,
        write: write)
      try await server.prepare()

      // A tunnel that ends means a neighbour is gone. Idle, the rank reports it at once; during a
      // turn the failing collective reports it and the reply goes out first.
      let monitor = DispatchSource.makeTimerSource(queue: .global())
      monitor.schedule(deadline: .now() + 0.25, repeating: 0.25)
      monitor.setEventHandler {
        guard ring.linkEnded else { return }
        processExit.fail(CoreFailure(code: "peer_lost", message: "A ring neighbour closed its tunnel; the group cannot serve."), status: 1,
          delaySeconds: server.isTurnActive ? 3 : 0)
      }
      monitor.resume()

      if rank == 0, let token {
        let http = LocalModelServer(responder: server, port: port, accessToken: token, portCandidates: [port])
        do { try http.start() } catch {
          throw CoreFailure(code: "busy_service", message: "The ring API could not listen on 127.0.0.1: \(error)")
        }
        guard let bound = http.endpoint?.port else { throw CoreFailure(code: "busy_service", message: "The ring API reported no port.") }
        write(DistributedMLXRingGenerationRow1187.event(["event": "ready", "rank": 0, "size": ring.size, "port": bound,
          "model": server.modelID, "groupID": configuration.groupID]))
        while true { try await Task.sleep(for: .seconds(3600)) }
      }
      write(DistributedMLXRingGenerationRow1187.event(["event": "ready", "rank": rank, "size": ring.size,
        "groupID": configuration.groupID]))
      try await server.serveStage()
      monitor.cancel()
      try ring.finish()
      return 0
    } catch {
      processExit.fail(error, status: (error as? CoreFailure)?.code == "peer_authentication_failed" ? 77 : 1)
      return 1
    }
  }
}
