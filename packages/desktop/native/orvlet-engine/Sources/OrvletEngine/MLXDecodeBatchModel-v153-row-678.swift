// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

struct MLXDecodeBatchMetrics: Sendable, Equatable {
  /// Decode model calls; a call that carries several request rows counts once.
  let steps: Int
  /// Decode model calls that carried more than one request row.
  let sharedSteps: Int
  let peakRows: Int
  /// Request rows summed over all decode model calls. Divided by `steps` it is the mean batch width.
  var decodeRows = 0
  /// Prompt chunks and other single-request forwards, each run alone between decode steps.
  var exclusiveForwards = 0
  /// Shared speculative verify (or hybrid decode) forwards that carried more than one request row.
  var sharedVerifySteps = 0
  /// Request rows summed over shared verify forwards.
  var verifyRows = 0
  /// Widest shared verify forward.
  var peakVerifyRows = 0
}

final class MLXDecodeBatchMetricsStore: @unchecked Sendable {
  private let lock = NSLock()
  private var value = MLXDecodeBatchMetrics(steps: 0, sharedSteps: 0, peakRows: 0)

  var snapshot: MLXDecodeBatchMetrics { lock.withLock { value } }

  func recordDecode(calls: Int, rows: Int, shared: Bool) {
    lock.withLock {
      var next = MLXDecodeBatchMetrics(steps: value.steps + calls,
        sharedSteps: value.sharedSteps + (shared ? 1 : 0), peakRows: max(value.peakRows, shared ? rows : 1))
      next.decodeRows = value.decodeRows + rows
      next.exclusiveForwards = value.exclusiveForwards
      value = next
    }
  }

  func recordExclusive() {
    lock.withLock { value.exclusiveForwards += 1 }
  }

  func recordVerify(rows: Int, shared: Bool) {
    lock.withLock {
      if shared { value.sharedVerifySteps += 1 }
      value.verifyRows += rows
      value.peakVerifyRows = max(value.peakVerifyRows, shared ? rows : 1)
    }
  }
}

/// A temporary model view used only while the engine's MLX batch driver owns ModelContainer.
/// Prompt preparation stays request-local, but each prompt chunk is its own forward, so the other
/// requests' decode steps run between chunks. Concurrent one-token decode calls meet at the model
/// boundary and share one real base-model forward when more than one request is ready; in that
/// forward each row attends over its own cache in place.
/// Row 2298: how many generation requests the batch driver is running. The shared-forward barrier
/// stops waiting once every running request that is decoding is present, so a row whose request
/// has finished never holds the others for a coalescing window.
final class MLXDecodeBatchActivity: @unchecked Sendable {
  @TaskLocal static var currentJobID: UUID?
  private let lock = NSLock()
  private var anonymousRunning = 0
  private var runningJobs: Set<UUID> = []

  func begin(_ id: UUID? = nil) {
    lock.withLock {
      if let id {
        runningJobs.insert(id)
      } else {
        anonymousRunning += 1
      }
    }
  }

  func end(_ id: UUID? = nil) {
    lock.withLock {
      if let id {
        runningJobs.remove(id)
      } else if let current = Self.currentJobID, runningJobs.remove(current) != nil {
        // Retired by job ID.
      } else {
        anonymousRunning = max(0, anonymousRunning - 1)
      }
    }
  }

  func endCurrentJob() {
    guard let current = Self.currentJobID else { return }
    _ = lock.withLock { runningJobs.remove(current) }
  }

  var active: Int { lock.withLock { runningJobs.count + anonymousRunning } }
}

final class MLXDecodeBatchModel: Module, LanguageModel {
  private let base: any LanguageModel
  private let targetGraphLock = NSLock()
  private let coordinator: MLXDecodeBatchCoordinator
  /// Batch-invariant results (row 1691): a decode step alone also runs through the batched view.
  let batchInvariant: Bool
  /// The base target's native speculative rewind depth, so an MTP iterator built against this
  /// view selects the same hybrid verify path it would on the unwrapped target.
  let nativeTargetCacheRewind: Int

  init(_ base: any LanguageModel, maximumRows: Int, coalescingSeconds: TimeInterval = 0.004,
    metricsStore: MLXDecodeBatchMetricsStore? = nil, batchInvariant: Bool = false, activity: MLXDecodeBatchActivity? = nil) {
    self.base = base
    self.batchInvariant = batchInvariant
    nativeTargetCacheRewind = (base as? any SpeculativeCacheRewindModel)?.maximumNativeTargetCacheRewind ?? 0
    coordinator = MLXDecodeBatchCoordinator(maximumRows: maximumRows, coalescingSeconds: coalescingSeconds,
      metricsStore: metricsStore, batchInvariant: batchInvariant, activity: activity,
      targetGraphLock: targetGraphLock)
    super.init()
    train(false)
  }

  /// Synchronizes CPU graph construction that reads shared target modules (`embedTokens`, `lmHead`)
  /// so an MTP drafter never observes transient `CompiledFunction` tracer swaps during target trace compilation.
  func withTargetGraph<T>(_ body: () throws -> T) rethrows -> T {
    try targetGraphLock.withLock(body)
  }

  /// Immediately retires `cache`'s active decode row so peer requests do not wait out a coalescing
  /// window while this request flushes streaming chunks or stages its prompt cache (row 2972).
  func retire(cache: [KVCache]?) {
    coordinator.retire(row: MLXDecodeBatchCoordinator.rowKey(cache))
  }

  /// Sendable retirement closure capturing only the coordinator (`@unchecked Sendable`), the row's
  /// `ObjectIdentifier`, and the active job `UUID`.
  func retireHandler(cache: [KVCache]?) -> (@Sendable () -> Void) {
    let coordinator = self.coordinator
    let row = MLXDecodeBatchCoordinator.rowKey(cache)
    let jobID = MLXDecodeBatchActivity.currentJobID
    return {
      if let jobID {
        MLXDecodeBatchActivity.$currentJobID.withValue(jobID) {
          coordinator.retire(row: row)
        }
      } else {
        coordinator.retire(row: row)
      }
    }
  }

  var metrics: MLXDecodeBatchMetrics { coordinator.metrics }

  /// Return only a proved schedule; the loaded base model never escapes its driver owner.
  /// The batched model prepares along the serial boundary's fixed schedule (fixed-boundary-v4): a
  /// prompt longer than one step ends with a separate one-token forward, which here rides in a
  /// shared decode step. A prompt therefore forwards the same shapes as on a serial load.
  func promptSchedule(tokens: Int, prefill: PrefillParameters) -> NativePromptSchedule? {
    guard NativePromptSchedule.forModel(base, tokens: tokens, prefill: prefill) != nil else { return nil }
    return NativePromptSchedule.standard(tokens: tokens, prefill: prefill, reservesFinalToken: true)
  }
  var toolCallFormat: ToolCallFormat? { base.toolCallFormat }
  var reasoningConfig: ReasoningConfig? { base.reasoningConfig }

  /// Cache type alone does not prove that the model reads per-row positions and attends through
  /// the cache. Qualification therefore checks the exact model type, the cache type, and then
  /// traces one two-row decode graph (no evaluation) to observe that every layer reads per-row
  /// RoPE offsets and routes attention through the cache.
  static func qualify(_ model: any LanguageModel) throws {
    guard qualifiedTypes(model) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "This MLX model's forward path is not qualified for independent batched positions and attention. Load it with one parallel request.")
    }
    let caches = try model.newCache(parameters: nil)
    guard !caches.isEmpty, caches.allSatisfy({ MLXRowBatchCachePlan.isSupportedAttentionCache($0) }) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "MLX decode batching requires unbounded full-attention KVCacheSimple layers. Load this model with one parallel request.")
    }
    guard tracesRowLocalAttention(model, layers: caches.count) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "This MLX model does not route every layer's attention through its cache with per-row positions. Load it with one parallel request.")
    }
  }

  /// Qualification for a parallel MTP load (rows 2020, 2126, 2133, 2298). Every layer must be one
  /// plain attention cache or one recurrent (Mamba) cache, which the row view knows how to carry;
  /// models whose forward couples rows are refused rather than producing a silently different
  /// stream.
  static func qualifyMTP(_ model: any LanguageModel) throws {
    let kind = String(describing: type(of: model))
    // `Qwen35MoEModel` subclasses `Qwen35Model` and shares its text forward, so the hybrid route
    // carries a Qwen3.6-35B-A3B row exactly as it carries a dense Qwen3.5/3.8 row (row 2298).
    let hybrid = model is Qwen35Model || kind == "Qwen35" || kind == "Qwen35TextModel"
    guard qualifiedTypes(model) || hybrid else {
      throw CoreFailure(code: "unavailable_capability",
        message: "This MLX model's forward path is not qualified for concurrent MTP verification. Load it with one request at a time.")
    }
    let caches = try model.newCache(parameters: nil)
    guard !caches.isEmpty, caches.allSatisfy({ MLXRowBatchCachePlan.isSupportedAttentionCache($0) || type(of: $0) == MambaCache.self }) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "Concurrent MTP verification needs plain attention and recurrent caches. Load this model with one request at a time.")
    }
    guard hybrid || tracesRowLocalAttention(model, layers: caches.count) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "This MLX model does not route every layer's attention through its cache with per-row positions. Load it with one request at a time.")
    }
  }

  /// The qualification a parallel load uses. A model that builds recurrent (Mamba) layers needs the
  /// hybrid row view, which stacks and splits that state per stream (rows 2298/2133); a model with
  /// plain attention layers only takes the full-attention decode route.
  static func qualifyBatched(_ model: any LanguageModel) throws {
    let caches = try model.newCache(parameters: nil)
    if caches.contains(where: { type(of: $0) == MambaCache.self }) {
      try qualifyMTP(model)
    } else {
      try qualify(model)
    }
  }

  /// Standard full-attention text models with `LLMModel`'s own prompt preparation, per-row RoPE
  /// offsets (`applyRotaryPosition`), and cache-routed attention (`attentionWithCacheUpdate`).
  /// Qualification still proves `KVCacheSimple` layers and runs `tracesRowLocalAttention` on every
  /// candidate before admitting it to concurrent decode batching.
  static func qualifiedTypes(_ model: any LanguageModel) -> Bool {
    let kind = type(of: model)
    return kind == Qwen2Model.self
      || kind == Qwen3Model.self
      || kind == Qwen3MoEModel.self
      || kind == LlamaModel.self
      || kind == Mistral3TextModel.self
      || kind == MixtralModel.self
      || kind == PhiModel.self
      || kind == Phi3Model.self
      || kind == PhiMoEModel.self
      || kind == CohereModel.self
      || kind == GLM4Model.self
      || kind == GLM4MoEModel.self
      || kind == MiniMaxModel.self
      || kind == DeepseekV2Model.self
      || kind == DeepseekV3Model.self
      || kind == GemmaModel.self
      || kind == Gemma3TextModel.self
      || kind == GraniteModel.self
      || kind == Olmo2Model.self
      || kind == Olmo3Model.self
      || kind == OlmoEModel.self
      || kind == SmolLM3Model.self
      || kind == Starcoder2Model.self
      || kind == NanbeigeModel.self
      || kind == InternLM2Model.self
      || kind == MiMoModel.self
      || kind == HunyuanModel.self
      || kind == Exaone4Model.self
      || kind == MiniCPMModel.self
      || kind == HeliumModel.self
      || kind == BailingMoeModel.self
      || kind == Ernie45Model.self
      || kind == ApertusModel.self
      || kind == NativeFlintModel.self
  }

  /// Builds (does not evaluate) one two-row decode graph over probe caches and reports whether every
  /// layer read per-row positions and attended through its cache exactly once.
  static func tracesRowLocalAttention(_ model: any LanguageModel, layers: Int) -> Bool {
    guard layers > 0 else { return false }
    let probes = (0..<layers).map { _ in MLXDecodeBatchRouteProbe(rows: 2) }
    _ = model(MLXArray.zeros([2, 1], dtype: .int32), cache: probes)
    return probes.allSatisfy(\.provesRowLocalAttention)
  }

  /// The qualified bases use `LLMModel`'s own prompt preparation. This runs exactly its chunks, one
  /// forward at a time, so a long prompt never holds the model for its whole length.
  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters) throws -> PrepareResult {
    guard Self.preparesInChunks(base), input.image == nil, input.video == nil, input.audio == nil else {
      return try coordinator.withExclusiveForward {
        try targetGraphLock.withLock { try base.prepare(input, cache: cache, state: state, prefill: prefill) }
      }
    }
    let stepSize = prefill.resolvedStepSize()
    let text = input.text
    let total = text.tokens.size
    guard total > stepSize else { return .tokens(text) }
    var processed = 0
    let row = MLXDecodeBatchCoordinator.rowKey(cache)
    try withPreparedCache(cache, lengths: text.sequenceLengths) {
      var carried = state
      processed = try prefill.forEachChunk(
        total: total, reserving: prefill.chunking == .remainder ? stepSize : 1
      ) { range in
        coordinator.withExclusiveForward(row: row, tokens: range.count) {
          let output = targetGraphLock.withLock {
            base(text[.newAxis, range], cache: cache.isEmpty ? nil : cache, state: carried)
          }
          carried = output.state
          // Materialize the chunk before another request may use the model.
          eval(cache)
        }
      }
      // The serial schedule's last chunk stops one token short of the prompt; that final token
      // is the first one-token forward, shared with the other rows' decode step.
      if prefill.chunking == .remainder, processed > 0, total - processed > 1 {
        let range = processed..<(total - 1)
        coordinator.withExclusiveForward(row: row, tokens: range.count) {
          _ = targetGraphLock.withLock {
            base(text[.newAxis, range], cache: cache.isEmpty ? nil : cache, state: carried)
          }
          eval(cache)
        }
        processed = total - 1
        prefill.progress?(processed, total)
      }
    }
    return .tokens(text[processed...])
  }

  /// Bases whose prompt preparation is chunked through the shared forward: the qualified
  /// full-attention models and the Qwen3.5 hybrid targets, whose recurrent layers accept any
  /// sequence chunk. Chunking lets several streams' prompts interleave instead of one request
  /// holding the model for its whole prompt (rows 2020/2126/2133/2298).
  static func preparesInChunks(_ model: any LanguageModel) -> Bool {
    if qualifiedTypes(model) { return true }
    let kind = String(describing: type(of: model))
    return kind == "Qwen35Model" || kind == "Qwen35" || kind == "Qwen35TextModel"
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    coordinator.decode(base: base, input: input, cache: cache, state: state)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    coordinator.decode(base: base, input: .init(tokens: inputs), cache: cache, state: nil).logits
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try base.newCache(parameters: parameters)
  }
}

/// Serializes all access to the base model. Ready one-token calls share one forward; every other
/// forward (a prompt chunk, an unsupported shape) runs alone. When both kinds wait they alternate:
/// a prompt delays the other rows by at most one chunk per token, and decode steps never starve a
/// prompt. MLX model objects are not concurrently reentrant; only this class calls the base model.
private final class MLXDecodeBatchCoordinator: @unchecked Sendable {
  /// Decode forwards are submitted for asynchronous evaluation, so the next step's graph is built
  /// while the GPU runs this one. `ORVLET_ENGINE_BATCH_PIPELINE=0` evaluates every decode forward
  /// before releasing it (measurement and troubleshooting).
  static let pipelinesDecode = ProcessInfo.processInfo.environment["ORVLET_ENGINE_BATCH_PIPELINE"] != "0"
  /// Waiting prompt forwards go in the order their requests arrived, so one prompt completes before
  /// the next starts. `ORVLET_ENGINE_BATCH_PROMPT_ORDER=chunk` restores arrival order per chunk.
  static let ordersPromptsByRequest = ProcessInfo.processInfo.environment["ORVLET_ENGINE_BATCH_PROMPT_ORDER"] != "chunk"

  /// The request a cache belongs to: its first layer, stable for the life of its generation.
  static func rowKey(_ cache: [KVCache]?) -> ObjectIdentifier? {
    cache?.first.map { ObjectIdentifier($0 as AnyObject) }
  }

  private final class Call {
    let input: LMInput.Text
    let cache: [KVCache]?
    let state: LMOutput.State?
    /// The request's first cache layer: stable for the life of its generation.
    let row: ObjectIdentifier?
    /// Tokens this call verifies per row (1 for a decode step, depth + 1 for a verify block).
    let tokensPerRow: Int
    var output: LMOutput?

    init(input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) {
      self.input = input
      self.cache = cache
      self.state = state
      row = MLXDecodeBatchCoordinator.rowKey(cache)
      tokensPerRow = input.tokens.dim(1)
    }
  }

  private let condition = NSCondition()
  private let maximumRows: Int
  private let coalescingSeconds: TimeInterval
  /// Shared verify rounds wait a little longer than decode steps so streams whose draft heads
  /// finish a few milliseconds apart still meet in one forward. All active rows present returns at
  /// once; the window only applies to a straggler. `ORVLET_ENGINE_VERIFY_WINDOW` (seconds, 0-0.2)
  /// is a measurement override.
  static let verifyWindow: TimeInterval = {
    let value = ProcessInfo.processInfo.environment["ORVLET_ENGINE_VERIFY_WINDOW"].flatMap(Double.init) ?? 0.012
    return min(max(value, 0), 0.2)
  }()
  private var mergedCoalescingSeconds: TimeInterval { max(coalescingSeconds, Self.verifyWindow) }
  private let metricsStore: MLXDecodeBatchMetricsStore?
  private var forwarding = false
  private var waiting: [Call] = []
  /// Rows of the latest decode forward. The next decode forward waits up to the coalescing window
  /// for them; a row that has finished is dropped after one window.
  private var expectedRows: Set<ObjectIdentifier> = []
  /// Waiting exclusive forwards, in arrival order.
  private var exclusiveQueue: [UInt64] = []
  private var nextTicket: UInt64 = 0
  /// The ticket of each request's first waiting prompt forward; its later chunks keep it, so the
  /// earliest request's prompt goes first. Removed when the request starts decoding.
  private var rowTickets: [ObjectIdentifier: UInt64] = [:]
  /// Queued tickets whose request is between two of its prompt forwards, with the time its place
  /// lapses. A held place keeps later requests' prompts waiting; decode steps still go.
  private var heldTickets: [UInt64: Date] = [:]
  /// Set when an exclusive forward ends: ready decode rows go before the next exclusive forward,
  /// and rows expected back get until this time to arrive.
  private var decodeOwedUntil: Date?
  /// Shared speculative verify and hybrid decode calls, one entry per ready stream.
  private var mergedWaiting: [Call] = []
  /// Rows of the latest shared verify forward, used to wait for their next round.
  private var expectedMergedRows: Set<ObjectIdentifier> = []
  /// When each row last asked for a shared verify forward. A row of a stream that finished stops
  /// asking, so it drops out of the barrier after a few windows.
  private var mergedRowSeen: [ObjectIdentifier: Date] = [:]
  /// Canonical slot ordering assigned when each row enters decode, so active rows meet in the same
  /// relative order across consecutive steps and reuse stacked recurrent state (`MLXRowBatchMamba`).
  private var rowSlotOrder: [ObjectIdentifier: UInt64] = [:]
  private var nextRowSlot: UInt64 = 0
  private var lastForwardWasMerged = false
  private var counters = MLXDecodeBatchMetrics(steps: 0, sharedSteps: 0, peakRows: 0)
  private let batchInvariant: Bool
  private let activity: MLXDecodeBatchActivity?
  private let targetGraphLock: NSLock

  init(maximumRows: Int, coalescingSeconds: TimeInterval, metricsStore: MLXDecodeBatchMetricsStore?,
    batchInvariant: Bool = false, activity: MLXDecodeBatchActivity? = nil, targetGraphLock: NSLock) {
    self.batchInvariant = batchInvariant
    self.activity = activity
    self.targetGraphLock = targetGraphLock
    self.maximumRows = min(max(maximumRows, 1), 8)
    self.coalescingSeconds = min(max(coalescingSeconds, 0), 0.05)
    self.metricsStore = metricsStore
  }

  var metrics: MLXDecodeBatchMetrics {
    condition.lock(); defer { condition.unlock() }
    return counters
  }

  func retire(row: ObjectIdentifier?) {
    activity?.endCurrentJob()
    condition.lock()
    if let row {
      expectedRows.remove(row)
      expectedMergedRows.remove(row)
      mergedRowSeen.removeValue(forKey: row)
      rowSlotOrder.removeValue(forKey: row)
      if let ticket = rowTickets.removeValue(forKey: row) {
        heldTickets.removeValue(forKey: ticket)
        exclusiveQueue.removeAll { $0 == ticket }
      }
    }
    condition.broadcast()
    condition.unlock()
  }

  private func assignSlotIfNeeded(_ row: ObjectIdentifier?) {
    guard let row, rowSlotOrder[row] == nil else { return }
    nextRowSlot &+= 1
    rowSlotOrder[row] = nextRowSlot
  }

  private func sortCallsCanonically(_ calls: inout [Call]) {
    guard calls.count > 1 else { return }
    calls.sort { left, right in
      let l = left.row.flatMap { rowSlotOrder[$0] } ?? UInt64.max
      let r = right.row.flatMap { rowSlotOrder[$0] } ?? UInt64.max
      return l < r
    }
  }

  func withExclusiveForward<T>(row: ObjectIdentifier? = nil, tokens: Int = 0,
    holdsPlace: Bool = true, owesDecode: Bool = true, isHybrid: Bool = false,
    _ operation: () throws -> T) rethrows -> T {
    let arrived = MLXDecodeBatchTrace.enabled ? MLXDecodeBatchTrace.now() : nil
    condition.lock()
    let ticket: UInt64
    if Self.ordersPromptsByRequest, let row, let held = rowTickets[row] {
      ticket = held
    } else {
      nextTicket &+= 1
      ticket = nextTicket
      if Self.ordersPromptsByRequest, let row { rowTickets[row] = ticket }
    }
    // Tickets are unique per request and a request has one forward waiting at a time; a request
    // returning for its next chunk finds its held place.
    if heldTickets.removeValue(forKey: ticket) == nil {
      exclusiveQueue.insert(ticket, at: exclusiveQueue.firstIndex { $0 > ticket } ?? exclusiveQueue.count)
      condition.broadcast()
    }
    while true {
      if let head = exclusiveQueue.first, head != ticket, let lapses = heldTickets[head] {
        // The earlier request is between its chunks: wait for it, but never past its place.
        if Date() >= lapses { releaseHeld(head); continue }
        _ = condition.wait(until: lapses)
        continue
      }
      guard !forwarding, exclusiveQueue.first == ticket else { condition.wait(); continue }
      guard let owed = decodeOwedUntil else { break }
      if !waiting.isEmpty || !mergedWaiting.isEmpty {
        // A waiting decode row takes the next forward; it wakes this thread when done.
        condition.wait()
      } else if (!expectedRows.isEmpty || !expectedMergedRows.isEmpty), Date() < owed {
        _ = condition.wait(until: owed)
      } else {
        break
      }
    }
    exclusiveQueue.removeFirst()
    forwarding = true
    decodeOwedUntil = nil
    condition.unlock()
    let begun = arrived.map { _ in MLXDecodeBatchTrace.now() }
    defer {
      if let arrived, let begun {
        MLXDecodeBatchTrace.record(kind: "exclusive", rows: 1, tokens: tokens,
          waited: MLXDecodeBatchTrace.milliseconds(arrived, begun), built: 0,
          evaluated: MLXDecodeBatchTrace.milliseconds(begun, .now))
      }
      condition.lock()
      forwarding = false
      if owesDecode {
        decodeOwedUntil = Date(timeIntervalSinceNow: coalescingSeconds)
      }
      if holdsPlace, Self.ordersPromptsByRequest, let row, rowTickets[row] == ticket {
        // Hold this request's place for its next chunk or its first sampled forward.
        exclusiveQueue.insert(ticket, at: exclusiveQueue.firstIndex { $0 > ticket } ?? exclusiveQueue.count)
        heldTickets[ticket] = Date(timeIntervalSinceNow: max(2 * coalescingSeconds, 0.002))
      } else if let row, rowTickets[row] == ticket {
        rowTickets.removeValue(forKey: row)
        assignSlotIfNeeded(row)
        if activity != nil {
          if isHybrid {
            expectedMergedRows.insert(row)
            mergedRowSeen[row] = Date()
          } else {
            expectedRows.insert(row)
          }
        }
      }
      counters.exclusiveForwards += 1
      condition.broadcast()
      condition.unlock()
      metricsStore?.recordExclusive()
    }
    return try operation()
  }

  func decode(base: any LanguageModel, input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    guard input.tokens.ndim == 2, input.tokens.dim(0) == 1, input.mask == nil else {
      return withExclusiveForward(row: Self.rowKey(cache), tokens: input.tokens.size) {
        let output = targetGraphLock.withLock { base(input, cache: cache, state: state) }
        eval([output.logits] + (cache?.flatMap { $0.state } ?? []))
        return output
      }
    }
    let tokensPerRow = input.tokens.dim(1)
    let emitsDrafterState = state?[mtpEmitFlagKey] == true
    let hybridCaches = cache?.contains { type(of: $0) == MambaCache.self } ?? false
    // An MTP prompt prefill (the iterator's unchunked call at cache offset 0) runs on the exact
    // same `NativePromptSchedule` chunk boundaries as `MLXDecodeBatchModel.prepare` + `TokenIterator`,
    // concatenating per-chunk hidden states so `batched` and `batched-mtp` start decoding from
    // identical KV and recurrent states while interleaving multi-chunk prompts cleanly.
    if tokensPerRow > 1, (tokensPerRow > 8 || hybridCaches), emitsDrafterState,
      state?[mtpCacheCheckpointIndexKey] == nil,
      let cache, cache.first?.offset == 0, Self.supportsMergedCaches(cache) {
      return chunkedPrefill(base: base, input: input, cache: cache, state: state)
    }
    // Rows 2020/2126/2133/2298: a multi-token speculative verify block (and hybrid one-token
    // decode) shares one forward with the other ready streams. Each row still writes into and
    // attends over its own caches.
    if tokensPerRow >= 1, Self.supportsMergedCaches(cache), (tokensPerRow > 1 || hybridCaches),
      tokensPerRow == 1 ? state == nil : emitsDrafterState {
      return merged(base: base, input: input, cache: cache!, state: state,
        tokensPerRow: tokensPerRow, emitsDrafterState: emitsDrafterState)
    }
    guard tokensPerRow == 1, state == nil, Self.hasSupportedCaches(cache) else {
      return MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
        MLXRowExactQuantizedMatvec.$trimOutputHeadPrefill.withValue(state == nil) {
          withExclusiveForward(row: Self.rowKey(cache), tokens: input.tokens.size,
            holdsPlace: false, owesDecode: false, isHybrid: hybridCaches) {
            let output = targetGraphLock.withLock { base(input, cache: cache, state: state) }
            eval([output.logits] + (cache?.flatMap { $0.state } ?? []))
            return output
          }
        }
      }
    }

    let call = Call(input: input, cache: cache, state: state)
    condition.lock()
    assignSlotIfNeeded(call.row)
    if let row = call.row, let ticket = rowTickets.removeValue(forKey: row), heldTickets[ticket] != nil {
      releaseHeld(ticket)
    }
    waiting.append(call)
    condition.broadcast()
    while call.output == nil {
      if !forwarding, decodeOwedUntil != nil || !hasPresentExclusive {
        lead(base: base)
      } else {
        condition.wait()
      }
    }
    let result = call.output!
    condition.unlock()
    return result
  }

  /// Split an MTP prompt prefill along `NativePromptBoundary.prefill`'s standard schedule (matching
  /// `MLXDecodeBatchModel.prepare` + `TokenIterator` chunk-for-chunk). Each chunk appends to the
  /// same cache and carried state; the returned state carries every prompt token's hidden row
  /// (concatenated in order) for the drafter, and the returned logits are the last chunk's.
  private func chunkedPrefill(base: any LanguageModel, input: LMInput.Text, cache: [KVCache],
    state: LMOutput.State?) -> LMOutput {
    let total = input.tokens.dim(1)
    let chunks = NativePromptSchedule.standard(
      tokens: total, prefill: NativePromptBoundary.prefill, reservesFinalToken: true)?.chunks ?? [total]
    let row = Self.rowKey(cache)
    var carried = state
    var hidden: [MLXArray] = []
    hidden.reserveCapacity(chunks.count)
    var last: LMOutput?
    var start = 0
    for count in chunks where count > 0 && start < total {
      let end = min(total, start + count)
      let slice = LMInput.Text(tokens: input.tokens[0..., start..<end])
      let output = withExclusiveForward(row: row, tokens: end - start) {
        let result = targetGraphLock.withLock { base(slice, cache: cache, state: carried) }
        eval([result.logits] + cache.flatMap { $0.state })
        return result
      }
      carried = output.state
      if let rows = output.state?[mtpLastHiddenStatesKey] { hidden.append(rows) }
      last = output
      start = end
    }
    guard let output = last else { return LMOutput(logits: MLXArray.zeros([1, 0, 0])) }
    guard !hidden.isEmpty else { return output }
    var result = output.state ?? LMOutput.State()
    result[mtpLastHiddenStatesKey] = hidden.count == 1 ? hidden[0] : concatenated(hidden, axis: 1)
    return LMOutput(logits: output.logits, state: result)
  }

  /// A shared speculative verify block or hybrid decode step. The call joins the other ready rows
  /// and returns when the one shared forward has produced this row's logits and state.
  private func merged(base: any LanguageModel, input: LMInput.Text, cache: [KVCache],
    state: LMOutput.State?, tokensPerRow: Int, emitsDrafterState: Bool) -> LMOutput {
    let call = Call(input: input, cache: cache, state: state)
    condition.lock()
    assignSlotIfNeeded(call.row)
    if let row = call.row, let ticket = rowTickets.removeValue(forKey: row), heldTickets[ticket] != nil {
      releaseHeld(ticket)
    }
    mergedWaiting.append(call)
    if let row = call.row { mergedRowSeen[row] = Date() }
    condition.broadcast()
    while call.output == nil {
      if !forwarding, decodeOwedUntil != nil || !hasPresentExclusive {
        lead(base: base)
      } else {
        condition.wait()
      }
    }
    let result = call.output!
    condition.unlock()
    return result
  }

  /// Caches a shared verify or hybrid decode forward can carry: one plain attention cache or one
  /// recurrent cache per layer, independently owned by each row.
  private static func supportsMergedCaches(_ cache: [KVCache]?) -> Bool {
    guard let cache, !cache.isEmpty else { return false }
    return cache.allSatisfy { MLXRowBatchCachePlan.isSupportedAttentionCache($0) || type(of: $0) == MambaCache.self }
  }

  /// A queued prompt forward whose thread is waiting (not a held place). Called with the lock held.
  private var hasPresentExclusive: Bool {
    exclusiveQueue.contains { heldTickets[$0] == nil }
  }

  /// Drops a held place (its request started decoding, or did not come back in time). Called with
  /// the lock held.
  private func releaseHeld(_ ticket: UInt64) {
    heldTickets.removeValue(forKey: ticket)
    exclusiveQueue.removeAll { $0 == ticket }
    if let row = rowTickets.first(where: { $0.value == ticket })?.key { rowTickets.removeValue(forKey: row) }
    condition.broadcast()
  }

  /// One decode forward. Called with the lock held; returns with it held.
  private func lead(base: any LanguageModel) {
    forwarding = true
    // Share a verify block (or hybrid decode step) whenever it is ready; plain decode steps and
    // merged steps alternate so neither waits behind the other forever.
    if !mergedWaiting.isEmpty, lastForwardWasMerged || waiting.isEmpty {
      leadMerged(base: base)
      return
    }
    lastForwardWasMerged = false
    // Admit more ready rows for a short bounded interval: until the rows of the previous step are
    // back or the batch is full. A fresh batch waits the window for rows arriving together.
    let coalescing = MLXDecodeBatchTrace.enabled ? MLXDecodeBatchTrace.now() : nil
    let deadline = Date(timeIntervalSinceNow: coalescingSeconds)
    while !coalescingSatisfied, condition.wait(until: deadline) {}
    var batch = Array(waiting.prefix(maximumRows))
    waiting.removeFirst(batch.count)
    sortCallsCanonically(&batch)
    condition.unlock()

    let begun = coalescing.map { _ in MLXDecodeBatchTrace.now() }
    let (outputs, calls, shared, built) = forward(base: base, calls: batch)
    if let coalescing, let begun, let built {
      MLXDecodeBatchTrace.record(kind: "decode", rows: batch.count, tokens: batch.count,
        calls: calls, shared: shared,
        waited: MLXDecodeBatchTrace.milliseconds(coalescing, begun), built: MLXDecodeBatchTrace.milliseconds(begun, built),
        evaluated: MLXDecodeBatchTrace.milliseconds(built, .now))
    }

    condition.lock()
    for (call, output) in zip(batch, outputs) { call.output = output }
    expectedRows = Set(batch.compactMap(\.row))
    counters = MLXDecodeBatchMetrics(steps: counters.steps + calls,
      sharedSteps: counters.sharedSteps + (shared ? 1 : 0),
      peakRows: max(counters.peakRows, shared ? batch.count : 1),
      decodeRows: counters.decodeRows + batch.count, exclusiveForwards: counters.exclusiveForwards)
    forwarding = false
    decodeOwedUntil = nil
    condition.broadcast()
    metricsStore?.recordDecode(calls: calls, rows: batch.count, shared: shared)
  }

  /// One shared verify (or hybrid decode) forward. Called with the lock held; returns with it held.
  ///
  /// A row joins when its request is ready to verify; the leader waits for the rows of the previous
  /// shared round, or one coalescing window, so simultaneous streams verify together. Calls that
  /// carry a different verified-token count are left for the next round: a shared forward needs one
  /// token count for every row.
  private func leadMerged(base: any LanguageModel) {
    lastForwardWasMerged = true
    let coalescing = MLXDecodeBatchTrace.enabled ? MLXDecodeBatchTrace.now() : nil
    // A lone stream verifies without waiting; each recently seen peer widens the join window so
    // eight staggered streams still meet, up to 40 ms.
    let expiry = Date(timeIntervalSinceNow: -max(4 * coalescingSeconds, 0.5))
    let peers = mergedRowSeen.filter { $0.value > expiry }.count
    let window = peers > 1 ? min(0.040, 0.008 * Double(peers)) : Self.verifyWindow
    let deadline = Date(timeIntervalSinceNow: max(coalescingSeconds, window))
    while !mergedCoalescingSatisfied, condition.wait(until: deadline) {}
    var batch: [Call] = []
    if let firstTokens = mergedWaiting.first?.tokensPerRow,
      mergedWaiting.allSatisfy({ $0.tokensPerRow == firstTokens }) {
      // Fast path: uniform token width (e.g. steady-state 1-token hybrid decode) avoids grouping allocations.
      batch = Array(mergedWaiting.prefix(maximumRows))
      mergedWaiting.removeFirst(batch.count)
    } else {
      let counts = Dictionary(grouping: mergedWaiting, by: { $0.tokensPerRow })
      let chosen = counts.keys.max { left, right in
        (counts[left]?.count ?? 0) < (counts[right]?.count ?? 0)
      } ?? 1
      var remaining: [Call] = []
      for call in mergedWaiting {
        if call.tokensPerRow == chosen, batch.count < maximumRows { batch.append(call) } else { remaining.append(call) }
      }
      mergedWaiting = remaining
    }
    sortCallsCanonically(&batch)
    condition.unlock()

    let began = coalescing.map { _ in MLXDecodeBatchTrace.now() }
    let (outputs, shared, built) = forwardMerged(base: base, calls: batch)
    if let coalescing, let began, let built {
      MLXDecodeBatchTrace.record(kind: "verify", rows: batch.count, tokens: batch.count * batch[0].tokensPerRow,
        calls: shared ? 1 : batch.count, shared: shared,
        waited: MLXDecodeBatchTrace.milliseconds(coalescing, began), built: MLXDecodeBatchTrace.milliseconds(began, built),
        evaluated: MLXDecodeBatchTrace.milliseconds(built, .now))
    }

    condition.lock()
    for (call, output) in zip(batch, outputs) { call.output = output }
    expectedMergedRows = Set(batch.compactMap(\.row))
    counters = MLXDecodeBatchMetrics(steps: counters.steps, sharedSteps: counters.sharedSteps,
      peakRows: counters.peakRows, decodeRows: counters.decodeRows,
      exclusiveForwards: counters.exclusiveForwards,
      sharedVerifySteps: counters.sharedVerifySteps + (shared ? 1 : 0),
      verifyRows: counters.verifyRows + batch.count,
      peakVerifyRows: max(counters.peakVerifyRows, shared ? batch.count : 1))
    forwarding = false
    decodeOwedUntil = nil
    condition.broadcast()
    metricsStore?.recordVerify(rows: batch.count, shared: shared)
  }

  /// The widest ready group is full, or every row of the previous shared round is back. A fresh
  /// round waits the whole window for rows arriving together. Rows that have asked recently are
  /// part of the barrier even before their next round, so staggered streams fall into lockstep
  /// instead of staying a round apart.
  private var mergedCoalescingSatisfied: Bool {
    guard let first = mergedWaiting.first else { return false }
    let widest: [Call]
    if mergedWaiting.allSatisfy({ $0.tokensPerRow == first.tokensPerRow }) {
      widest = mergedWaiting
    } else {
      guard let grouped = Dictionary(grouping: mergedWaiting, by: { $0.tokensPerRow }).values.max(by: { $0.count < $1.count })
      else { return false }
      widest = grouped
    }
    if widest.count >= maximumRows { return true }
    if allDecodingRowsPresent(widest.count) { return true }
    // The first round waits the whole window: nothing has asked before, so no row set can prove
    // that a partner is still on its way.
    guard !expectedMergedRows.isEmpty else { return false }
    let present = Set(widest.compactMap(\.row))
    let expiry = Date(timeIntervalSinceNow: -max(4 * coalescingSeconds, 0.5))
    let active = Set(mergedRowSeen.filter { $0.value > expiry }.keys)
    if !active.isEmpty, active.isSubset(of: present) { return true }
    return expectedMergedRows.isSubset(of: present)
  }

  /// Every request the driver runs that is past its prompt is waiting (row 2298). Requests still
  /// preparing their prompt hold a ticket and decode later; a finished request is no longer running.
  private func allDecodingRowsPresent(_ present: Int) -> Bool {
    guard let activity else { return false }
    let decoding = activity.active - rowTickets.count
    return decoding > 0 && present >= decoding
  }

  /// One shared forward for `calls`, all with the same verified-token count. Returns each row's
  /// output, whether the forward actually carried several rows, and (when tracing) when the graph
  /// was built.
  private func forwardMerged(base: any LanguageModel, calls: [Call])
    -> ([LMOutput], Bool, ContinuousClock.Instant?) {
    guard !calls.isEmpty else { return ([], false, nil) }
    let tokensPerRow = calls[0].tokensPerRow
    guard calls.count > 1,
      let plan = MLXRowBatchCachePlan.make(rows: calls.map { $0.cache ?? [] }) else {
      // A row whose caches cannot join a shared view (or a lone ready stream) still makes progress
      // in its own forward; wrap multi-token verify blocks with `NativeRowExactAttentionCache` so a
      // lone verify round keeps the same one-row vector SDPA kernel as a shared or plain step.
      // Fallback interleaves graph construction and evaluation; report their combined duration.
      let built = MLXDecodeBatchTrace.enabled ? MLXDecodeBatchTrace.now() : nil
      let outputs = calls.map { call -> LMOutput in
        let caches = call.tokensPerRow > 1
          ? call.cache.map { NativeRowExactAttentionCache.wrapping($0, active: true) }
          : call.cache
        let output = targetGraphLock.withLock { base(call.input, cache: caches, state: call.state) }
        eval([output.logits] + (call.cache?.flatMap { $0.state } ?? []))
        return output
      }
      return (outputs, false, built)
    }
    let tokens = concatenated(calls.map { $0.input.tokens }, axis: 0)
    let sharedState = calls[0].state
    let checkpointing = sharedState?[mtpCacheCheckpointIndexKey] != nil
    let result = targetGraphLock.withLock {
      base(.init(tokens: tokens), cache: plan.caches, state: sharedState)
    }
    for layer in plan.mamba {
      MLXRowBatchMamba.split(layer, tokens: tokensPerRow, savesCheckpoints: checkpointing)
    }
    let hidden = result.state?[mtpLastHiddenStatesKey]
    let emitsDrafterState = sharedState?[mtpEmitFlagKey] == true
    var outputs: [LMOutput] = []
    outputs.reserveCapacity(calls.count)
    for (index, call) in calls.enumerated() {
      let row = index..<(index + 1)
      var state = call.state
      if emitsDrafterState {
        if let hidden {
          state?[mtpLastHiddenStatesKey] = hidden[row, .ellipsis]
        }
        // Every row's own caches hold its K/V; the model's batched snapshot is not a row snapshot.
        state?[mtpSharedKVStatesKey] = nil
        state?[mtpSharedKVSourceIndicesKey] = nil
        state?[mtpSharedKVOffsetsKey] = nil
        if let deltas = result.state?[mtpPositionDeltasKey], deltas.ndim > 0, deltas.dim(0) == calls.count {
          state?[mtpPositionDeltasKey] = deltas[row, .ellipsis]
        }
      }
      outputs.append(LMOutput(logits: result.logits[row, .ellipsis], state: state))
    }
    let built = MLXDecodeBatchTrace.enabled ? MLXDecodeBatchTrace.now() : nil
    var evaluated: [MLXArray] = [result.logits]
    if let hidden { evaluated.append(hidden) }
    for layer in plan.mamba { evaluated.append(contentsOf: layer.merged.state) }
    for cache in plan.caches {
      if let attn = cache as? MLXRowBatchAttentionCache {
        evaluated.append(contentsOf: attn.backingState())
      }
    }
    if Self.pipelinesDecode { asyncEval(evaluated) } else { eval(evaluated) }
    return (outputs, true, built)
  }

  /// The batch is full, or every row of the previous decode step is back. With no previous step the
  /// leader waits the whole window, so rows arriving together share their first forward.
  private var coalescingSatisfied: Bool {
    if waiting.count >= maximumRows { return true }
    if allDecodingRowsPresent(waiting.count) { return true }
    guard !expectedRows.isEmpty else { return false }
    return expectedRows.isSubset(of: Set(waiting.compactMap(\.row)))
  }

  /// Returns each call's output, the number of model calls made, whether one call carried several
  /// rows, and (when tracing) when the graph was built. Runs without the lock; the caller owns the
  /// forward.
  private func forward(base: any LanguageModel, calls: [Call]) -> ([LMOutput], Int, Bool, ContinuousClock.Instant?) {
    guard !calls.isEmpty else { return ([], 0, false, nil) }
    let outputs: [LMOutput]
    let modelCalls: Int
    let shared: Bool
    var evaluatedLogits: [MLXArray]
    if calls.count == 1, batchInvariant, let caches = Self.batchedCaches(calls, minimumRows: 1) {
      // Row 1691: a row alone takes the same batched-view path as a row among others.
      outputs = targetGraphLock.withLock {
        [base(.init(tokens: calls[0].input.tokens), cache: caches, state: nil)]
      }
      evaluatedLogits = [outputs[0].logits]
      modelCalls = 1
      shared = false
    } else if calls.count == 1 {
      outputs = targetGraphLock.withLock {
        [base(calls[0].input, cache: calls[0].cache, state: calls[0].state)]
      }
      evaluatedLogits = [outputs[0].logits]
      modelCalls = 1
      shared = false
    } else if let caches = Self.batchedCaches(calls) {
      let tokens = concatenated(calls.map { $0.input.tokens }, axis: 0)
      let result = targetGraphLock.withLock {
        base(.init(tokens: tokens), cache: caches, state: nil)
      }
      let splitLogits = MLX.split(result.logits, parts: calls.count, axis: 0)
      outputs = splitLogits.map { LMOutput(logits: $0) }
      evaluatedLogits = [result.logits]
      modelCalls = 1
      shared = true
    } else {
      // A cache layout outside the qualified full-attention path still makes correct progress, but
      // it does not count as a shared decode step.
      outputs = targetGraphLock.withLock {
        calls.map { base($0.input, cache: $0.cache, state: $0.state) }
      }
      evaluatedLogits = outputs.map { $0.logits }
      modelCalls = calls.count
      shared = false
    }
    let built = MLXDecodeBatchTrace.enabled ? MLXDecodeBatchTrace.now() : nil
    // The graph is complete while the base-model forward remains exclusively owned. Pipelined, its
    // evaluation is only scheduled: every row's cache and logits depend on it, so a row's later
    // reads (its sampled token, its next forward) wait for it on the GPU stream, and each request's
    // token loop synchronizes the stream before its cache and reservation are released.
    var results = evaluatedLogits
    for call in calls {
      guard let caches = call.cache else { continue }
      for cache in caches {
        let raw = cache.innerState()
        results.append(contentsOf: raw.isEmpty ? cache.state : raw)
      }
    }
    if Self.pipelinesDecode { asyncEval(results) } else { eval(results) }
    return (outputs, modelCalls, shared, built)
  }

  private static func hasSupportedCaches(_ caches: [KVCache]?) -> Bool {
    guard let caches, !caches.isEmpty else { return false }
    return caches.allSatisfy { MLXRowBatchCachePlan.isSupportedAttentionCache($0) }
  }

  private static func batchedCaches(_ calls: [Call], minimumRows: Int = 2) -> [KVCache]? {
    guard calls.count >= minimumRows, let first = calls.first?.cache, !first.isEmpty,
      calls.allSatisfy({ $0.cache?.count == first.count && hasSupportedCaches($0.cache) }) else { return nil }
    let layers = first.indices.map { layer in calls.compactMap { $0.cache?[layer] } }
    // Every layer of a row normally sits at the same position: one offsets array then serves all
    // layers instead of one host array per layer and step.
    let positions = layers.first?.map(\.offset) ?? []
    let shared = layers.allSatisfy { $0.map(\.offset) == positions } ? MLXArray(positions.map { Int32($0) }) : nil
    return layers.map { MLXDecodeBatchKVCache(caches: $0, batchOffset: shared) }
  }
}

/// A short-lived view over one layer's independent request caches. Each row writes its new key and
/// value into its own cache and attends over that cache alone, with its own RoPE position. No row
/// is padded, copied into a shared tensor, or visible to another row.
private final class MLXDecodeBatchKVCache: BatchPositionedKVCache, KVCacheAttentionProtocol {
  private let caches: [any KVCache]
  private let sharedOffsets: MLXArray?

  init(caches: [any KVCache], batchOffset: MLXArray? = nil) {
    self.caches = caches
    sharedOffsets = batchOffset
  }

  var offset: Int { caches.map(\.offset).max() ?? 0 }
  var maxSize: Int? { nil }
  var batchOffset: MLXArray { sharedOffsets ?? MLXArray(caches.map { Int32($0.offset) }) }
  var ropeOffset: RoPEOffset { .batch(batchOffset) }
  var state: [MLXArray] {
    get { [] }
    set { /* The temporary batched view is never restored from serialized state. */ }
  }
  var metaState: [String] {
    get { [""] }
    set { /* This temporary view has no serialized metadata. */ }
  }
  var isTrimmable: Bool { false }

  func innerState() -> [MLXArray] { [] }
  func isTrimmable(after positions: Int) -> Bool { false }
  @discardableResult func trim(_ count: Int) -> Int { 0 }
  func prepare(lengths: [Int]?) {}
  func prepare(lengths: MLXArray?) {}
  func finalize() {}

  /// One query per row attends to every key of its own cache, so no mask is needed.
  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    precondition(n == 1, "The MLX decode batch view carries one token per request row.")
    return .none
  }

  func updateAndAttend(queries: MLXArray, keys: MLXArray, values: MLXArray, scale: Float,
    mask: MLXFast.ScaledDotProductAttentionMaskMode) -> MLXArray {
    precondition(queries.dim(0) == caches.count && keys.dim(0) == caches.count && values.dim(0) == caches.count
      && queries.dim(2) == 1 && keys.dim(2) == 1 && values.dim(2) == 1,
      "The MLX decode batch view attends one token per request row.")
    let qRows = caches.count > 1 ? MLX.split(queries, parts: caches.count, axis: 0) : [queries]
    let kRows = caches.count > 1 ? MLX.split(keys, parts: caches.count, axis: 0) : [keys]
    let vRows = caches.count > 1 ? MLX.split(values, parts: caches.count, axis: 0) : [values]
    var outputs: [MLXArray] = []
    outputs.reserveCapacity(caches.count)
    for (index, cache) in caches.enumerated() {
      let rowQ = qRows[index], rowK = kRows[index], rowV = vRows[index]
      if let attnCache = cache as? any KVCacheAttentionProtocol {
        outputs.append(attnCache.updateAndAttend(
          queries: rowQ, keys: rowK, values: rowV, scale: scale, mask: .none))
      } else if cache is any QuantizedKVCacheProtocol {
        outputs.append(attentionWithCacheUpdate(
          queries: rowQ, keys: rowK, values: rowV, cache: cache, scale: scale, mask: .none))
      } else {
        let (rowKeys, rowValues) = cache.update(keys: rowK, values: rowV)
        outputs.append(MLXFast.scaledDotProductAttention(queries: rowQ, keys: rowKeys,
          values: rowValues, scale: scale, mask: .none))
      }
    }
    return concatenated(outputs, axis: 0)
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    preconditionFailure("MLX decode batch rows attend through their own caches; qualification refuses dense updates.")
  }

  func copy() -> any KVCache { MLXDecodeBatchKVCache(caches: caches.map { $0.copy() }, batchOffset: sharedOffsets) }
}

/// Stands in for every layer's cache while qualification traces one two-row decode graph. It
/// records how the model used it and never allocates cache storage.
private final class MLXDecodeBatchRouteProbe: BatchPositionedKVCache, KVCacheAttentionProtocol {
  private let rows: Int
  private var readBatchPositions = false
  private var attendedThroughCache = 0
  private var usedDenseUpdate = false

  init(rows: Int) { self.rows = rows }

  var provesRowLocalAttention: Bool { readBatchPositions && attendedThroughCache == 1 && !usedDenseUpdate }

  var offset: Int { 0 }
  var maxSize: Int? { nil }
  var batchOffset: MLXArray {
    readBatchPositions = true
    return MLXArray.zeros([rows], dtype: .int32)
  }
  var state: [MLXArray] {
    get { [] }
    set { /* A probe has no state. */ }
  }
  var metaState: [String] {
    get { [""] }
    set { /* A probe has no metadata. */ }
  }
  var isTrimmable: Bool { false }

  func innerState() -> [MLXArray] { [] }
  func isTrimmable(after positions: Int) -> Bool { false }
  @discardableResult func trim(_ count: Int) -> Int { 0 }
  func prepare(lengths: [Int]?) {}
  func prepare(lengths: MLXArray?) {}
  func finalize() {}
  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode { .none }

  func updateAndAttend(queries: MLXArray, keys: MLXArray, values: MLXArray, scale: Float,
    mask: MLXFast.ScaledDotProductAttentionMaskMode) -> MLXArray {
    attendedThroughCache += 1
    return queries
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    usedDenseUpdate = true
    return (keys, values)
  }

  func copy() -> any KVCache { MLXDecodeBatchRouteProbe(rows: rows) }
}

/// The batch view is the model an MTP iterator sees. Forwarding the target's native speculative
/// rewind depth keeps the hybrid verify path (in-place recurrent checkpoints) selected exactly as
/// on the unwrapped target; the coordinator splits those checkpoints back per row.
extension MLXDecodeBatchModel: SpeculativeCacheRewindModel {
  var maximumNativeTargetCacheRewind: Int { nativeTargetCacheRewind }
}

/// A draft head reads the trained target's embedding and output head through the view.
extension MLXDecodeBatchModel: OrvletRowBatchTarget {
  var orvletUnwrappedTarget: any LanguageModel { base }
}
