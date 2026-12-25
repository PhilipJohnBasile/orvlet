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

/// Row 1633: the Engine API served through the tensor-parallel ring (`orvlet-engine mlx-tp-serve`,
/// specs/orvlet-engine-distributed-tensor-parallel-row-1633.md, "Engine API serving"). Rank 0
/// serves `LocalModelServer` on loopback; every rank runs the same collectives per request. A ring
/// failure ends the request in progress with its reason and ends the session: nothing falls back.
enum DistributedMLXTensorParallelServeRow1633 {
  /// Control word operations. `end` closes one request; `shutdown` ends the session.
  enum Operation {
    static let end: Int32 = 0
    static let forward: Int32 = 1
    static let shutdown: Int32 = 2
  }

  /// Request failure codes the wire names, so a client can show why the request was cancelled.
  static let requestFailureCodes: Set<String> = ["peer_lost", "timeout", "cancelled", "rank_divergence", "config_mismatch"]

  static let defaultMaximumTokens = 2048
  static let maximumPromptTokens = 65_536

  static func modelID(directory: URL) -> String { "tensor-parallel/" + directory.standardizedFileURL.lastPathComponent }

  /// Exit status for a session-ending failure.
  static func exitStatus(for code: String) -> Int32 {
    switch code {
    case "timeout": return 75
    case "cancelled": return 143
    default: return 1
    }
  }

  /// Incremental text: what `full` adds to `previous`, held back while the tail is an incomplete
  /// UTF-8 sequence (decoded as U+FFFD).
  static func delta(previous: String, full: String) -> String? {
    guard full.hasPrefix(previous), full.count > previous.count else { return nil }
    if full.hasSuffix("\u{FFFD}") { return nil }
    return String(full.dropFirst(previous.count))
  }

  /// Mean of each per-step column ([wall, compute, collective, collectives] or [wall, control]).
  static func meanColumns(_ rows: [[Double]]) -> [Double] {
    guard let width = rows.first?.count, width > 0 else { return [] }
    return (0..<width).map { column in rows.reduce(0) { $0 + ($1.count > column ? $1[column] : 0) } / Double(rows.count) }
  }
}

/// A step deadline for serve mode. On expiry the handler ends the request in progress with
/// `timeout` and then ends the process; a deadline is armed only while a request runs.
final class DistributedMLXTensorParallelDeadlineRow1633: @unchecked Sendable {
  private let lock = NSLock()
  private var generation = 0
  private let expired: @Sendable (String, Double) -> Void

  init(expired: @escaping @Sendable (String, Double) -> Void) { self.expired = expired }

  func arm(_ stage: String, seconds: Double) {
    let token = lock.withLock { () -> Int in generation += 1; return generation }
    DispatchQueue.global().asyncAfter(deadline: .now() + seconds) { [weak self] in
      guard let self, lock.withLock({ generation == token }) else { return }
      expired(stage, seconds)
    }
  }

  func disarm() { lock.withLock { generation += 1 } }
}

/// One request's event stream, finished exactly once from the generation queue, the deadline or a
/// signal handler.
final class DistributedMLXTensorParallelPendingRow1633: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: AsyncThrowingStream<LocalModelStreamEvent, Error>.Continuation?
  private var cancelledFlag = false
  private var finished = false

  func attach(_ continuation: AsyncThrowingStream<LocalModelStreamEvent, Error>.Continuation) {
    lock.withLock { self.continuation = continuation }
  }

  var isCancelled: Bool { lock.withLock { cancelledFlag } }
  func cancel() { lock.withLock { cancelledFlag = true } }

  func yield(_ event: LocalModelStreamEvent) {
    let target = lock.withLock { finished ? nil : continuation }
    target?.yield(event)
  }

  func finish(_ completion: LocalChatCompletion) {
    guard let target = take() else { return }
    target.yield(.completion(completion))
    target.finish()
  }

  func fail(_ error: Error) { take()?.finish(throwing: error) }

  private func take() -> AsyncThrowingStream<LocalModelStreamEvent, Error>.Continuation? {
    lock.withLock { () -> AsyncThrowingStream<LocalModelStreamEvent, Error>.Continuation? in
      guard !finished else { return nil }
      finished = true
      return continuation
    }
  }
}

/// What rank 0 writes after each request: numbers and codes only, never prompt or output text.
struct DistributedMLXTensorParallelRequestReceiptRow1633: Codable, Sendable {
  var event = "request"
  var ok: Bool
  var code: String?
  let strategy: String
  let groupID: String
  let modelDigest: String
  let placementDigest: String
  let size: Int
  let profileCommunication: Bool
  let requestIndex: Int
  let promptTokens: Int
  let outputTokens: Int
  let finishReason: String
  let timeToFirstTokenSeconds: Double
  let decodeTokensPerSecond: Double
  /// Per step: [wall, compute, collective, collectives] with --profile-communication, else [wall, control].
  let stepMilliseconds: [[Double]]
  /// Column means of `stepMilliseconds`, prefill (step 1) excluded when there are decode steps.
  let meanDecodeStepMilliseconds: [Double]
  let steps: Int
  let collectives: Int
  let collectiveBytes: Int
  let hiddenStateDigest: String
  let ranksAgreeOnHiddenStates: Bool
  let ranks: [DistributedMLXTensorParallelGenerationRow1633.RankEvidence]
  var reference: DistributedMLXTensorParallelGenerationRow1633.Reference?
}

/// One rank's tensor-parallel serving session over a formed ring.
final class DistributedMLXTensorParallelSessionRow1633: @unchecked Sendable {
  let ring: DistributedMLXRingGroupRow1187
  let configuration: DistributedQwen3StageConfiguration
  let manifest: DistributedPipelineModelManifest
  let plan: DistributedQwen3TensorPlanRow1633
  let shard: any DistributedDecoderShard
  let heldBytes: Int
  let placementDigest: String
  let modelDirectory: URL
  let profile: Bool
  let stepTimeoutSeconds: Double
  let reference: Bool
  let maximumTokens: Int
  let write: @Sendable (String) -> Void
  private(set) var deadline: DistributedMLXTensorParallelDeadlineRow1633!

  /// All MLX work of this session runs here, one request at a time.
  let queue = DispatchQueue(label: "org.orvlet.engine.tp-serve.generation")
  private let lock = NSLock()
  private var active: DistributedMLXTensorParallelPendingRow1633?
  private var ended: CoreFailure?
  private var stopping = false
  private var requestIndex = 0

  // Per-request state, touched only on `queue`.
  private var caches: [KVCache] = []
  private var steps = 0
  private var collectives = 0
  private var collectiveBytes = 0
  private var timings: [[Double]] = []
  private var hiddenDigest = SHA256()

  // Rank 0 only.
  private(set) var tokenizer: (any MLXLMCommon.Tokenizer)?
  private(set) var eos = Set<Int>()

  private init(ring: DistributedMLXRingGroupRow1187, configuration: DistributedQwen3StageConfiguration,
    manifest: DistributedPipelineModelManifest, plan: DistributedQwen3TensorPlanRow1633, shard: any DistributedDecoderShard,
    heldBytes: Int, placementDigest: String, modelDirectory: URL, profile: Bool, stepTimeoutSeconds: Double, reference: Bool,
    maximumTokens: Int, write: @escaping @Sendable (String) -> Void) {
    self.ring = ring
    self.configuration = configuration
    self.manifest = manifest
    self.plan = plan
    self.shard = shard
    self.heldBytes = heldBytes
    self.placementDigest = placementDigest
    self.modelDirectory = modelDirectory
    self.profile = profile
    self.stepTimeoutSeconds = stepTimeoutSeconds
    self.reference = reference
    self.maximumTokens = maximumTokens
    self.write = write
  }

  /// Agreement, then this rank's shard, exactly as `mlx-tp-generate` loads it.
  static func open(ring: DistributedMLXRingGroupRow1187, modelDirectory: URL, profile: Bool, stepTimeoutSeconds: Double,
    reference: Bool, maximumTokens: Int, watchdog: DistributedMLXRingWatchdog, write: @escaping @Sendable (String) -> Void)
    async throws -> DistributedMLXTensorParallelSessionRow1633 {
    let configuration = try DistributedQwen3StageConfiguration.load(directory: modelDirectory, allowDSA: true)
    let manifest = try DistributedPipelineModelManifest.load(directory: modelDirectory, configuration: configuration)
    let plans = try DistributedQwen3TensorPlanRow1633.make(configuration: configuration, size: ring.size)
    let placementText = DistributedQwen3TensorPlanRow1633.placementText(plans, manifestDigest: manifest.digest)
    watchdog.arm("agreement", seconds: stepTimeoutSeconds)
    try ring.agree(Array(SHA256.hash(data: Data((ring.configuration.digest + "|serve|" + placementText).utf8))),
      what: "model checkpoint or tensor-parallel plan")
    watchdog.disarm()
    let plan = plans[ring.rank]
    let shard = try makeDistributedDecoderShard(configuration: configuration, plan: plan)
    let held = try shard.loadWeights(manifest: manifest)
    let session = DistributedMLXTensorParallelSessionRow1633(ring: ring, configuration: configuration, manifest: manifest,
      plan: plan, shard: shard, heldBytes: held,
      placementDigest: DistributedMLXRingRow1187.hex(SHA256.hash(data: Data(placementText.utf8))),
      modelDirectory: modelDirectory, profile: profile, stepTimeoutSeconds: stepTimeoutSeconds, reference: reference,
      maximumTokens: maximumTokens, write: write)
    session.deadline = DistributedMLXTensorParallelDeadlineRow1633 { [weak session] stage, seconds in
      session?.end(CoreFailure(code: "timeout",
        message: "The tensor-parallel step '\(stage)' did not finish within \(Int(seconds)) s; the request was cancelled and the session ended."))
    }
    if ring.rank == 0 {
      let loaded = try await NativeMLXTokenizerLoader().load(from: modelDirectory)
      session.tokenizer = loaded
      session.eos = Set([loaded.eosTokenId, loaded.unknownTokenId].compactMap { $0 })
    }
    write(DistributedMLXTensorParallelGenerationRow1633.event(["event": "loaded", "rank": ring.rank,
      "heads": [plan.heads.lowerBound, plan.heads.upperBound],
      "intermediate": [plan.intermediate.lowerBound, plan.intermediate.upperBound], "heldWeightBytes": held]))
    MLX.Memory.peakMemory = 0
    return session
  }

  var modelID: String { DistributedMLXTensorParallelServeRow1633.modelID(directory: modelDirectory) }

  // MARK: - Session end

  /// Ends the session on a ring failure: the request in progress fails with the reason, rank 0
  /// writes the failure line, and the process exits once the reply had a moment to leave.
  func end(_ failure: CoreFailure) {
    let pending = lock.withLock { () -> DistributedMLXTensorParallelPendingRow1633? in
      if ended == nil { ended = failure }
      return active
    }
    pending?.fail(failure)
    write(EngineMLXRingCommandRow1187.failureJSON(failure))
    let status = DistributedMLXTensorParallelServeRow1633.exitStatus(for: failure.code)
    DispatchQueue.global().asyncAfter(deadline: .now() + (pending == nil ? 0.1 : 1.0)) {
      fflush(nil)
      _exit(status)
    }
  }

  /// SIGTERM. During a request: `cancelled`. Between requests: `shutdown`, the closing barrier and exit 0.
  func terminate() {
    let busy = lock.withLock { () -> Bool in
      stopping = true
      return active != nil
    }
    if busy || ring.rank != 0 {
      end(CoreFailure(code: "cancelled", message: "The tensor-parallel session was stopped on rank \(ring.rank)."))
      return
    }
    DispatchQueue.global().asyncAfter(deadline: .now() + 10) { [write] in
      write(EngineMLXRingCommandRow1187.failureJSON(CoreFailure(code: "cancelled", message: "The ring did not close within 10 s.")))
      _exit(143)
    }
    queue.async { [self] in
      do {
        _ = try control(DistributedMLXTensorParallelServeRow1633.Operation.shutdown, length: 0, dtype: 0)
        try ring.finish()
        write(DistributedMLXTensorParallelGenerationRow1633.event(["event": "stopped", "rank": ring.rank, "requests": requestIndex]))
        fflush(nil)
        _exit(0)
      } catch {
        end(error as? CoreFailure ?? CoreFailure(code: "peer_lost", message: describePipelineError(error)))
      }
    }
  }

  // MARK: - Collectives (on `queue`)

  private func control(_ operation: Int32, length: Int, dtype: Int32) throws -> (Int32, Int, Int32) {
    let word: [Int32] = ring.rank == 0 ? [operation, Int32(length), dtype] : [0, 0, 0]
    let summed = MLXDistributed.allSum(MLXArray(word), group: ring.group)
    try ring.evaluate(summed)
    let values = summed.asArray(Int32.self)
    return (values[0], Int(values[1]), values[2])
  }

  private func resetRequest() {
    caches = shard.newCaches()
    steps = 0
    collectives = 0
    collectiveBytes = 0
    timings = []
    hiddenDigest = SHA256()
  }

  /// The embedding broadcast and every block for one step; returns the full final hidden state.
  private func blocks(embedded: MLXArray?, length: Int, dtype: DType, compute: inout Double, communication: inout Double)
    throws -> MLXArray {
    guard (1...DistributedMLXTensorParallelServeRow1633.maximumPromptTokens).contains(length) else {
      throw CoreFailure(code: "config_mismatch", message: "Rank 0 sent an invalid length.")
    }
    var count = 0
    var computeSeconds = 0.0
    var communicationSeconds = 0.0
    var bytes = 0
    let profile = self.profile
    func reduce(_ partial: MLXArray) throws -> MLXArray {
      count += 1
      let wide = partial.asType(DistributedMLXTensorParallelRow1633.reductionDType)
      bytes += wide.nbytes
      if profile {
        let before = Date()
        try ring.evaluate(wide)
        let computed = Date()
        computeSeconds += computed.timeIntervalSince(before)
        let summed = MLXDistributed.allSum(wide, group: ring.group)
        try ring.evaluate(summed)
        communicationSeconds += Date().timeIntervalSince(computed)
        return summed
      }
      return MLXDistributed.allSum(wide, group: ring.group)
    }
    let source = embedded ?? MLXArray.zeros([1, length, configuration.hiddenSize], dtype: dtype)
    guard source.dtype == dtype, source.shape == [1, length, configuration.hiddenSize] else {
      throw CoreFailure(code: "config_mismatch", message: "The embedding broadcast shape or dtype differs from rank 0's.")
    }
    let broadcastStarted = Date()
    var x = MLXDistributed.allSum(source, group: ring.group)
    try ring.evaluate(x)
    communicationSeconds += Date().timeIntervalSince(broadcastStarted)
    count += 1
    bytes += source.nbytes
    x = try shard.forward(x, caches: caches, reduce: reduce)
    let finalStarted = Date()
    try ring.evaluate(x)
    if profile { computeSeconds += Date().timeIntervalSince(finalStarted) }
    hiddenDigest.update(data: x.asData(access: .copy).data)
    steps += 1
    collectives += count + 1
    collectiveBytes += bytes
    compute = computeSeconds
    communication = communicationSeconds
    lastStepCollectives = count + 1
    return x
  }
  private var lastStepCollectives = 0

  /// After `end`: every rank's digest and evidence, as `mlx-tp-generate` gathers them at its end.
  private func gatherEvidence() throws -> ([DistributedMLXTensorParallelGenerationRow1633.RankEvidence], String, Bool) {
    let digest = Array(hiddenDigest.finalize())
    let gathered = MLXDistributed.allGather(MLXArray(digest), group: ring.group)
    try ring.evaluate(gathered)
    let all = gathered.asArray(UInt8.self)
    let agree = (0..<ring.size).allSatisfy { Array(all[($0 * 32)..<($0 * 32 + 32)]) == digest }
    let own: [Int64] = [Int64(ring.rank), Int64(plan.heads.lowerBound), Int64(plan.heads.upperBound),
      Int64(plan.kvHeads.lowerBound), Int64(plan.kvHeads.upperBound), Int64(plan.intermediate.lowerBound),
      Int64(plan.intermediate.upperBound), Int64(heldBytes), Int64(MLX.Memory.peakMemory), Int64(steps)]
    let rows = MLXDistributed.allGather(MLXArray(own), group: ring.group)
    try ring.evaluate(rows)
    let values = rows.asArray(Int64.self)
    let width = own.count
    let plans = try DistributedQwen3TensorPlanRow1633.make(configuration: configuration, size: ring.size)
    let evidence = (0..<ring.size).map { index -> DistributedMLXTensorParallelGenerationRow1633.RankEvidence in
      let row = values[(index * width)..<(index * width + width)].map { Int($0) }
      return .init(rank: row[0], heads: [row[1], row[2]], kvHeads: [row[3], row[4]], intermediate: [row[5], row[6]],
        holdsEmbeddingAndHead: row[0] == 0, heldWeightBytes: row[7], layers: plans[index].layerRange.map { [$0.lowerBound, $0.upperBound] }, peakMemoryBytes: row[8], stepsServed: row[9])
    }
    return (evidence, DistributedMLXRingRow1187.hex(digest), agree)
  }

  // MARK: - Other ranks

  /// Serves rank 0's requests until `shutdown` (returns 0) or a ring failure (ends the process).
  func serveShard() -> Int32 {
    precondition(ring.rank != 0)
    var served = 0
    do {
      while true {
        resetRequest()
        var inRequest = false
        requestLoop: while true {
          // Between requests the shard waits for rank 0 with no deadline.
          if inRequest { deadline.arm("step \(steps + 1)", seconds: stepTimeoutSeconds) }
          let (operation, length, code) = try control(0, length: 0, dtype: 0)
          switch operation {
          case DistributedMLXTensorParallelServeRow1633.Operation.forward:
            inRequest = true
            deadline.arm("step \(steps + 1)", seconds: stepTimeoutSeconds)
            var compute = 0.0, communication = 0.0
            _ = try blocks(embedded: nil, length: length, dtype: try DistributedMLXRingGenerationRow1187.dtype(code: code),
              compute: &compute, communication: &communication)
            deadline.disarm()
            write(DistributedMLXTensorParallelGenerationRow1633.event(["event": "step", "rank": ring.rank, "request": served + 1,
              "step": steps]))
          case DistributedMLXTensorParallelServeRow1633.Operation.end:
            deadline.arm("end", seconds: stepTimeoutSeconds)
            let (_, _, agree) = try gatherEvidence()
            deadline.disarm()
            served += 1
            write(DistributedMLXTensorParallelGenerationRow1633.event(["event": "served", "rank": ring.rank, "request": served,
              "steps": steps, "ranksAgreeOnHiddenStates": agree]))
            break requestLoop
          case DistributedMLXTensorParallelServeRow1633.Operation.shutdown:
            deadline.arm("shutdown", seconds: stepTimeoutSeconds)
            try ring.finish()
            deadline.disarm()
            write(DistributedMLXTensorParallelGenerationRow1633.event(["event": "stopped", "rank": ring.rank, "requests": served]))
            return 0
          default:
            throw CoreFailure(code: "config_mismatch", message: "Rank 0 sent an unknown control operation.")
          }
        }
      }
    } catch {
      deadline.disarm()
      end(error as? CoreFailure ?? CoreFailure(code: "peer_lost", message: describePipelineError(error)))
      // `end` exits the process; park this thread until it does.
      while true { pause() }
    }
  }

  // MARK: - Rank 0

  /// Tokenizes a chat request with the model's chat template. Only text system/user/assistant turns.
  func promptTokens(_ messages: [LocalChatMessage]) throws -> [Int] {
    guard let tokenizer else { throw CoreFailure(code: "invalid_input", message: "Only rank 0 takes requests.") }
    guard !messages.isEmpty else { throw LocalAPIInputError.invalid("Send at least one message.") }
    var turns: [[String: any Sendable]] = []
    for message in messages {
      guard message.role != .tool, message.toolCalls.isEmpty else {
        throw LocalAPIInputError.invalid("Tensor-parallel serving does not support function tools.")
      }
      guard message.images.isEmpty, message.videos.isEmpty, message.audios.isEmpty else {
        throw LocalAPIInputError.invalid("Tensor-parallel serving takes text messages only.")
      }
      turns.append(["role": message.role.rawValue, "content": message.content])
    }
    let tokens = try tokenizer.applyChatTemplate(messages: turns)
    guard !tokens.isEmpty else { throw LocalAPIInputError.invalid("The prompt tokenized to nothing.") }
    guard tokens.count <= DistributedMLXTensorParallelServeRow1633.maximumPromptTokens else {
      throw LocalAPIInputError.invalid("The prompt is longer than \(DistributedMLXTensorParallelServeRow1633.maximumPromptTokens) tokens.")
    }
    return tokens
  }

  /// Queues one request; its events arrive on the returned stream.
  func submit(tokens: [Int], maxTokens: Int?) -> LocalModelStream {
    let pending = DistributedMLXTensorParallelPendingRow1633()
    let events = AsyncThrowingStream<LocalModelStreamEvent, Error> { continuation in
      pending.attach(continuation)
      continuation.onTermination = { termination in
        if case .cancelled = termination { pending.cancel() }
      }
    }
    if let failure = lock.withLock({ ended }) {
      pending.fail(failure)
    } else if lock.withLock({ stopping }) {
      pending.fail(CoreFailure(code: "engine_stopping", message: "The tensor-parallel session is stopping."))
    } else {
      let limit = min(max(1, maxTokens ?? maximumTokens), maximumTokens)
      queue.async { [self] in run(pending, tokens: tokens, maxTokens: limit) }
    }
    return LocalModelStream(events: events, cancel: { pending.cancel() })
  }

  private func run(_ pending: DistributedMLXTensorParallelPendingRow1633, tokens: [Int], maxTokens: Int) {
    let refusal = lock.withLock { () -> Error? in
      if let ended { return ended }
      if stopping { return CoreFailure(code: "engine_stopping", message: "The tensor-parallel session is stopping.") }
      if pending.isCancelled { return CancellationError() }
      active = pending
      requestIndex += 1
      return nil
    }
    if let refusal { pending.fail(refusal); return }
    defer { lock.withLock { active = nil } }
    do {
      try generate(pending, promptTokens: tokens, maxTokens: maxTokens)
    } catch {
      deadline.disarm()
      end(error as? CoreFailure ?? CoreFailure(code: "peer_lost", message: describePipelineError(error)))
    }
  }

  private func generate(_ pending: DistributedMLXTensorParallelPendingRow1633, promptTokens: [Int], maxTokens: Int) throws {
    guard let tokenizer else { return }
    resetRequest()
    var logitsByStep: [[Float]] = []
    let referenceWanted = reference

    func step(_ input: [Int]) throws -> Int {
      deadline.arm("step \(steps + 1)", seconds: stepTimeoutSeconds)
      let started = Date()
      let embedded = shard.embed(MLXArray(input.map { Int32($0) })[.newAxis, .ellipsis])
      eval(embedded)
      _ = try control(DistributedMLXTensorParallelServeRow1633.Operation.forward, length: input.count,
        dtype: try DistributedMLXRingGenerationRow1187.dtypeCode(embedded.dtype))
      let controlled = Date()
      var compute = 0.0, communication = 0.0
      let hidden = try blocks(embedded: embedded, length: input.count, dtype: embedded.dtype, compute: &compute,
        communication: &communication)
      let logits = shard.logits(hidden[0..., (-1)..., 0...])[0, -1, 0...]
      if referenceWanted { logitsByStep.append(logits.asType(.float32).asArray(Float.self)) }
      let next = argMax(logits).item(Int.self)
      let wall = Date().timeIntervalSince(started) * 1000
      timings.append(profile ? [wall, compute * 1000, communication * 1000, Double(lastStepCollectives)]
        : [wall, controlled.timeIntervalSince(started) * 1000])
      deadline.disarm()
      return next
    }

    let started = Date()
    var next = try step(promptTokens)
    let firstToken = Date().timeIntervalSince(started)
    var generated = [next]
    var shown = ""
    func emit() {
      let text = tokenizer.decode(tokenIds: generated.filter { !eos.contains($0) })
      if let delta = DistributedMLXTensorParallelServeRow1633.delta(previous: shown, full: text) {
        shown = text
        pending.yield(.text(delta))
      }
    }
    emit()
    let decodeStarted = Date()
    while generated.count < maxTokens, !eos.contains(next), !pending.isCancelled {
      next = try step([next])
      generated.append(next)
      emit()
    }
    let decodeSeconds = Date().timeIntervalSince(decodeStarted)
    let cancelled = pending.isCancelled && !eos.contains(next) && generated.count < maxTokens
    deadline.arm("end", seconds: stepTimeoutSeconds)
    _ = try control(DistributedMLXTensorParallelServeRow1633.Operation.end, length: 0, dtype: 0)
    let (evidence, digest, agree) = try gatherEvidence()
    deadline.disarm()
    let finishReason = cancelled ? "cancelled" : eos.contains(next) ? "stop" : "length"
    let decodeRate = generated.count > 1 ? Double(generated.count - 1) / max(decodeSeconds, 1e-9) : 0
    let decodeTimings = timings.count > 1 ? Array(timings.dropFirst()) : timings
    var receipt = DistributedMLXTensorParallelRequestReceiptRow1633(ok: agree && !cancelled,
      code: agree ? (cancelled ? "request_cancelled" : nil) : "rank_divergence",
      strategy: plan.strategy, groupID: ring.configuration.groupID, modelDigest: manifest.digest,
      placementDigest: placementDigest, size: ring.size, profileCommunication: profile, requestIndex: requestIndex,
      promptTokens: promptTokens.count, outputTokens: generated.count, finishReason: finishReason,
      timeToFirstTokenSeconds: firstToken, decodeTokensPerSecond: decodeRate, stepMilliseconds: timings,
      meanDecodeStepMilliseconds: DistributedMLXTensorParallelServeRow1633.meanColumns(decodeTimings), steps: steps,
      collectives: collectives, collectiveBytes: collectiveBytes, hiddenStateDigest: digest, ranksAgreeOnHiddenStates: agree,
      ranks: evidence)
    guard agree else {
      writeReceipt(receipt)
      throw CoreFailure(code: "rank_divergence", message: "The ranks held different hidden states; the answer was not returned.")
    }
    if cancelled {
      pending.fail(CancellationError())
      writeReceipt(receipt)
      return
    }
    let text = tokenizer.decode(tokenIds: generated.filter { !eos.contains($0) })
    pending.finish(LocalChatCompletion(text: text, promptTokens: promptTokens.count, outputTokens: generated.count,
      finishReason: finishReason))
    if referenceWanted {
      // After the reply, so the client's latency is the tensor-parallel run's alone.
      receipt.reference = Self.blockingReference(directory: modelDirectory, promptTokens: promptTokens, generated: generated,
        logits: logitsByStep)
      if let reference = receipt.reference, reference.tokensMatched != reference.tokensCompared {
        receipt.ok = false
        receipt.code = "reference_mismatch"
      }
    }
    writeReceipt(receipt)
  }

  private func writeReceipt(_ receipt: DistributedMLXTensorParallelRequestReceiptRow1633) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    if let data = try? encoder.encode(receipt) { write(String(decoding: data, as: UTF8.self)) }
  }

  /// Row 1633's teacher-forced single-process replay, run to completion from this queue.
  private static func blockingReference(directory: URL, promptTokens: [Int], generated: [Int], logits: [[Float]])
    -> DistributedMLXTensorParallelGenerationRow1633.Reference? {
    final class Box: @unchecked Sendable { var value: DistributedMLXTensorParallelGenerationRow1633.Reference? }
    let box = Box()
    let done = DispatchSemaphore(value: 0)
    Task.detached {
      box.value = try? await DistributedMLXTensorParallelGenerationRow1633.singleProcessReference(directory: directory,
        promptTokens: promptTokens, generated: generated, distributedLogits: logits)
      done.signal()
    }
    done.wait()
    return box.value
  }
}

/// Rank 0's `LocalModelResponding`: one model, served through the session's ring.
struct DistributedMLXTensorParallelResponderRow1633: LocalModelResponding {
  let session: DistributedMLXTensorParallelSessionRow1633

  func modelIdentifiers() async -> [String] { [session.modelID] }

  func modelListing() async -> [LocalModelListing] {
    [LocalModelListing(id: session.modelID, loaded: true, format: "mlx",
      contextTokens: session.configuration.maxPositionEmbeddings)]
  }

  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws
    -> LocalChatCompletion {
    let stream = try await self.stream(model: model, messages: messages, maxTokens: maxTokens, temperature: temperature)
    return try await withTaskCancellationHandler {
      for try await event in stream.events {
        if case .completion(let completion) = event { return completion }
      }
      throw CancellationError()
    } onCancel: { stream.cancel() }
  }

  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    guard model == session.modelID else { throw CoreFailure(code: "model_not_found", message: "This endpoint serves \(session.modelID) only.") }
    return session.submit(tokens: try session.promptTokens(messages), maxTokens: maxTokens)
  }
}

/// `orvlet-engine mlx-tp-serve …`: row 1187's group, tunnel and binding, the shard, then the Engine
/// API on rank 0 and request service on the other ranks.
enum EngineMLXTensorParallelServeCommandRow1633 {
  static let usage = "Usage: orvlet-engine mlx-tp-serve --group <file> --rank <n> --psk-file <file> --model-dir <dir> [--backend ring|jaccl] [--jaccl-devices <file>] [--jaccl-coordinator <ipv4:port>] [--port <n> (rank 0)] [--reference (rank 0)] [--profile-communication] [--max-tokens-limit <n>] [--join-timeout <s>] [--step-timeout <s>]  (rank 0 reads its 64-hex API key from the first line of standard input)"

  static func run(_ arguments: [String], write: @escaping @Sendable (String) -> Void) async -> Int32 {
    let watchdog = DistributedMLXRingWatchdog(write: write)
    nonisolated(unsafe) var session: DistributedMLXTensorParallelSessionRow1633?
    let sessionLock = NSLock()
    let cancel = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    signal(SIGTERM, SIG_IGN)
    cancel.setEventHandler {
      if let current = sessionLock.withLock({ session }) {
        current.terminate()
      } else {
        write(EngineMLXRingCommandRow1187.failureJSON(CoreFailure(code: "cancelled", message: "The tensor-parallel session was stopped before it served.")))
        _exit(143)
      }
    }
    cancel.resume()
    do {
      let values = try EnginePipelineCommandRow1113.parse(arguments, usage: usage)
      guard let groupPath = values["group"], let rank = values["rank"].flatMap(Int.init), let pskFile = values["psk-file"],
        let modelDir = values["model-dir"] else { throw CoreFailure(code: "invalid_input", message: usage) }
      let modelDirectory = URL(fileURLWithPath: modelDir)
      let stepTimeout = values["step-timeout"].flatMap(Double.init) ?? 120
      guard (1...3600).contains(stepTimeout) else { throw CoreFailure(code: "invalid_input", message: "--step-timeout must be 1 to 3600 seconds.") }
      let joinTimeout = values["join-timeout"].flatMap(Double.init) ?? 30
      guard (1...600).contains(joinTimeout) else { throw CoreFailure(code: "invalid_input", message: "--join-timeout must be 1 to 600 seconds.") }
      let limit = values["max-tokens-limit"].flatMap(Int.init) ?? DistributedMLXTensorParallelServeRow1633.defaultMaximumTokens
      guard (1...32_768).contains(limit) else { throw CoreFailure(code: "invalid_input", message: "--max-tokens-limit must be 1 to 32768.") }
      let port = values["port"].flatMap(UInt16.init) ?? 0
      if rank != 0, values["port"] != nil || values["reference"] != nil {
        throw CoreFailure(code: "invalid_input", message: "Only rank 0 takes --port and --reference.")
      }
      // The API key comes before any network listener opens (rank 0 only).
      var accessToken = ""
      if rank == 0 {
        accessToken = (readLine(strippingNewline: true) ?? "").trimmingCharacters(in: .whitespaces)
        guard LocalAPIKeyStore.valid(accessToken) else {
          throw CoreFailure(code: "invalid_input", message: "Rank 0 needs a 64-hex API key on the first line of standard input.")
        }
      }
      // The plan is checked before any network listener opens.
      let configuration = try DistributedMLXRingConfiguration.load(path: groupPath, backend: values["backend"],
        jacclDevices: values["jaccl-devices"], jacclCoordinator: values["jaccl-coordinator"])
      let groupPlan = try DistributedQwen3TensorPlanRow1633.make(configuration: try DistributedQwen3StageConfiguration.load(directory: modelDirectory, allowDSA: true),
        size: configuration.ranks.count)
      write(DistributedMLXTensorParallelRow1633.planPreview(configuration: configuration, plans: groupPlan, rank: rank))
      let pairing = try DistributedPipelineCredentialFile.read(path: pskFile, identity: configuration.groupID)
      let formed = try DistributedMLXRingGroupRow1187.form(configuration: configuration, rank: rank, pairing: pairing,
        timeoutSeconds: joinTimeout, watchdog: watchdog)
      write(DistributedMLXTensorParallelGenerationRow1633.event(["event": "joined", "rank": rank, "size": formed.size,
        "backend": formed.backend, "channel": formed.channel, "bindingVerified": true,
        "strategy": groupPlan[0].strategy, "mode": "serve"]))
      let opened = try await DistributedMLXTensorParallelSessionRow1633.open(ring: formed, modelDirectory: modelDirectory,
        profile: values["profile-communication"] != nil, stepTimeoutSeconds: stepTimeout, reference: values["reference"] != nil,
        maximumTokens: limit, watchdog: watchdog, write: write)
      sessionLock.withLock { session = opened }
      if rank != 0 {
        let status = await withCheckedContinuation { continuation in
          Thread.detachNewThread { continuation.resume(returning: opened.serveShard()) }
        }
        return status
      }
      let server = LocalModelServer(responder: DistributedMLXTensorParallelResponderRow1633(session: opened), port: port,
        accessToken: accessToken)
      try server.start()
      guard let endpoint = server.endpoint else { throw CoreFailure(code: "unavailable", message: "The Engine API did not start.") }
      write(DistributedMLXTensorParallelGenerationRow1633.event(["event": "serving", "rank": 0, "endpoint": endpoint.absoluteString,
        "port": endpoint.port ?? 0, "model": opened.modelID, "size": formed.size, "profileCommunication": opened.profile,
        "reference": opened.reference, "placementDigest": opened.placementDigest, "modelDigest": opened.manifest.digest,
        "groupID": configuration.groupID]))
      // Serves until SIGTERM or a ring failure ends the process.
      while true { try? await Task.sleep(nanoseconds: 3_600_000_000_000) }
    } catch {
      write(EngineMLXRingCommandRow1187.failureJSON(error))
      return 1
    }
  }
}
