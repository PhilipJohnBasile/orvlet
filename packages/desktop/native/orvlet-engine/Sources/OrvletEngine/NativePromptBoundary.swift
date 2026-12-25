// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import MLXVLM

/// One independent raw row; processors and sampled tokens never enter the retained cache.
struct NativePromptBoundaryRow {
  static let maximumBytes = 8 << 20
  static let stateKey = LMOutput.Key<MLXArray>("orvlet.prompt-boundary.raw-logits.v2")
  let logits: MLXArray
  let schedule: NativePromptSchedule?
  var bytes: UInt64 { UInt64(logits.nbytes) }
  var vocabularySize: Int { logits.dim(2) }

  init?(_ logits: MLXArray, vocabularySize: Int? = nil, schedule: NativePromptSchedule? = nil) {
    guard logits.ndim == 3, logits.dim(0) == 1, logits.dim(1) == 1, logits.dim(2) > 0,
      logits.nbytes <= Self.maximumBytes, [.float16, .bfloat16, .float32].contains(logits.dtype),
      vocabularySize == nil || logits.dim(2) == vocabularySize,
      all(isFinite(logits)).item(Bool.self) else { return nil }
    // A view would retain the full prompt logits and its lazy computation graph.
    self.logits = MLXArray(data: logits.asData(access: .copy))
    self.schedule = schedule
  }

  var snapshotState: LMOutput.State {
    var state = LMOutput.State()
    state[Self.stateKey] = logits
    return state
  }
}

/// The existing iterator still owns sampling and cache-plan application. This adapter only
/// completes a canonical prompt and exposes its raw final row through public LanguageModel APIs.
final class NativePromptBoundary: Module, LanguageModel {
  /// Fixed-position chunk boundaries (specs/native-sampling-cache-qualification.md): a chunk edge
  /// depends only on its absolute position and the step size, so prompts of different lengths share
  /// every complete chunk of their common prefix and a warm resume equals the cold schedule.
  static let policy = "fixed-boundary-v4"
  /// The policy before v4, whose chunk sizes followed the total prompt length.
  static let previousPolicies: Set<String> = ["balanced-boundary-v3"]
  /// The prefill of this request: the loaded model's chunk setting (`EnginePrefillChunk`), bounded
  /// by any active cooperative `fimSidecar` ceiling (`<= 512`), else the runtime's default, in
  /// fixed-position (`remainder`) chunks.
  static var prefill: PrefillParameters {
    let step = EnginePrefillChunk.effective()
    return .init(stepSize: NativePrefillCacheLineAlignment.enabled
        ? NativePrefillCacheLineAlignment.aligned(step, neuralAccelerators: ChipProfile.current.hasGPUTensorOps) : step,
      chunking: .remainder)
  }

  private let base: any LanguageModel
  private let replay: NativePromptBoundaryRow?
  private let enabled: Bool
  private let schedule: NativePromptSchedule?
  private let reusedPositions: Int
  /// The kept cache's own schedule when the reuse point is its prompt end (row 2143).
  private let resumedSchedule: NativePromptSchedule?
  /// Records a qualified hybrid cache's recurrent checkpoints on the boundary's own fixed-schedule
  /// paths (specs/native-sampling-cache-qualification.md, "Qualified hybrid prompt reuse"). With it,
  /// a cache that cannot be trimmed still yields a raw row once its prompt end is recorded.
  private let recurrent: NativeRecurrentCheckpointRecorder?
  /// Universal typed leaf-checkpoint recorder for any model with bounded/recurrent `.snapshot`
  /// leaves (`RotatingKVCache`, `Inkling2SlidingKVCache`, `Inkling2ConvStreamCache`, `NativeDeepseekV4Cache`,
  /// windowed `NativeNaiveN05Cache`, composite `CacheList`, etc.).
  private let universal: NativeUniversalCheckpointRecorder?
  /// Row 2978: forwards run with the model's hidden-state emission on, so the prompt's hidden
  /// rows can be kept for an MTP prime and a resumed turn can hand the iterator the full rows
  /// (retained prefix rows plus this turn's). `keepEmitting` leaves emission on in the returned
  /// state for the MTP iterator's verify rounds; a plain turn turns it back off after capturing.
  private let emitHidden: Bool
  private let keepEmitting: Bool
  private let requiresSharedKV: Bool
  private let retainedHidden: MLXArray?
  private(set) var captured: NativePromptBoundaryRow?
  /// The whole prompt's hidden rows after an emitting prepare, `[1, tokens, hidden]`.
  private(set) var capturedHidden: MLXArray?
  private(set) var promptForwardedTokens = 0

  init(_ base: any LanguageModel, replay: NativePromptBoundaryRow? = nil, enabled: Bool = true,
    schedule: NativePromptSchedule? = nil, reusedPositions: Int = 0,
    recurrent: NativeRecurrentCheckpointRecorder? = nil,
    universal: NativeUniversalCheckpointRecorder? = nil,
    resumedSchedule: NativePromptSchedule? = nil,
    emitHidden: Bool = false, keepEmitting: Bool = false, requiresSharedKV: Bool = true,
    retainedHidden: MLXArray? = nil) {
    self.base = base; self.replay = replay; self.enabled = enabled
    self.schedule = schedule; self.reusedPositions = reusedPositions
    self.recurrent = recurrent; self.universal = universal; self.resumedSchedule = resumedSchedule
    self.emitHidden = emitHidden; self.keepEmitting = keepEmitting
    self.requiresSharedKV = requiresSharedKV; self.retainedHidden = retainedHidden
    super.init()
  }

  /// The Flint model behind the fused-decode and cache-precision wrappers, or nil for any other model.
  static func flintModel(_ model: any LanguageModel) -> NativeFlintModel? {
    if let flint = model as? NativeFlintModel { return flint }
    if let fused = model as? MegakernelDecodeModel { return flintModel(fused.base) }
    if let paged = model as? LabPagedKVModelAdapter { return flintModel(paged.base) }
    if let half = model as? NativeHalfPrecisionKVModelAdapter { return flintModel(half.base) }
    return nil
  }

  /// Whether the cache's prompt can be kept: an ordinary trimmable cache, or a checkpointed cache
  /// whose prompt end the recorder holds.
  private func keepable(_ cache: [KVCache]) -> Bool {
    (canTrimPromptCache(cache) && !cache.contains(where: { $0 is NativeQwen4ExpPLECache }))
      || recurrent?.end != nil || universal?.end != nil
  }

  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters) throws -> PrepareResult {
    let targetTokens = input.text.tokens.size
    let preallocEnabled = ProcessInfo.processInfo.environment["ORVLET_ENGINE_DISABLE_KV_PREALLOC"] == nil
    let savedSteps: [(KVCacheSimple, Int)] = preallocEnabled && targetTokens >= 2048
      ? cache.compactMap { entry in
          guard type(of: entry) == KVCacheSimple.self, let simple = entry as? KVCacheSimple,
            simple.offset == 0
          else { return nil }
          let prev = simple.step
          let aligned = ((targetTokens + 255) / 256) * 256
          guard aligned > prev else { return nil }
          simple.step = aligned
          return (simple, prev)
        }
      : []
    defer {
      for (simple, prev) in savedSteps { simple.step = prev }
    }
    return try MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
      let strictPrismPrefill = targetTokens > 8
        && (base is NativePrismHadamardQwen35Model
          || (base is MLXVLM.Qwen35 && NativePrismHadamard.containsRotatedProjections(base)))
      return try NativePrismHadamardQwen35Model.withStrictPrefillGatedDelta(
        sequenceLength: strictPrismPrefill ? targetTokens : 0
      ) {
        try preparePrompt(input, cache: cache, state: state, prefill: prefill)
      }
    }
  }

  private func preparePrompt(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters) throws -> PrepareResult {
    // Row 2214: the Flint megakernel decode session appends to its own banks and never updates
    // the cache objects, so a kept cache's offsets cannot describe it. Every request prepares
    // through here (an exact hit replays the boundary row without forwarding), so drop the
    // session: the first decode step re-adopts the rewound cache instead of continuing the
    // previous request's decode where its reasoning was cut off.
    Self.flintModel(base)?.disableMegakernel()
    if let replay {
      guard enabled, input.text.tokens.size == 0, state == nil else {
        throw CoreFailure(code: "provider_failure", message: "Prompt boundary does not match the admitted cache.")
      }
      captured = replay
      if emitHidden { capturedHidden = retainedHidden }
      // The replayed cache holds the prompt's end: record it so the request can keep the prompt again.
      recurrent?.promptEnded(cache: cache)
      universal?.promptEnded(cache: cache)
      return .logits(LMOutput(logits: replay.logits))
    }
    guard enabled else {
      if !emitHidden {
        if let prepared = try NativeLayerMajorPrefillGroups.prepareTextOnly(
          model: base, input: input, cache: cache, state: state, prefill: prefill)
        {
          return prepared
        }
        if input.image == nil, input.video == nil, input.audio == nil, state == nil,
          let expected = NativePromptSchedule.forModel(
            base, tokens: input.text.tokens.size, prefill: prefill),
          expected.tokens == input.text.tokens.size,
          let grouped = try NativeLayerMajorPrefillGroups.resumeChunks(
            model: base, input: input, cache: cache, chunks: expected.chunks, prefill: prefill)
        {
          return .logits(grouped)
        }
      }
      return try base.prepare(input, cache: cache, state: state, prefill: prefill)
    }
    // Row 2437: a media suffix carries pixels for the images the kept prefix does not cover; the
    // model's own prepare encodes and scatters them, so the generic text chunk loop below (which
    // slices tokens only) must not run over it.
    // Row 2530: a warm image turn whose images the kept prefix covers feeds text only; a model that
    // has no text prefill schedule (Gemma 4) forwards that suffix through its own prepare as well.
    if input.image != nil || input.video != nil || input.audio != nil
      || (reusedPositions > 0 && schedule == nil && (!NativePromptSchedule.preparesItself(base) || base is Gemma4)) {
      let prepared = try (!emitHidden
        ? NativeLayerMajorPrefillGroups.prepareTextOnly(
          model: base, input: input, cache: cache, state: state, prefill: prefill)
        : nil)
        ?? base.prepare(input, cache: cache, state: state, prefill: prefill)
      let result: LMOutput
      switch prepared {
      case .logits(let output): result = output
      case .tokens(let tokens):
        result = withPreparedCache(cache, lengths: tokens.sequenceLengths) {
          base(tokens[text: .newAxis], cache: cache.isEmpty ? nil : cache, state: state)
        }
        prefill.progress?(input.text.tokens.size, input.text.tokens.size)
      }
      promptForwardedTokens = input.text.tokens.size
      if emitHidden || (result.state == nil && state == nil) {
        recurrent?.promptEnded(cache: cache)
        universal?.promptEnded(cache: cache)
      }
      if emitHidden || (result.state == nil && state == nil), keepable(cache), result.logits.ndim == 3 {
        captured = NativePromptBoundaryRow(result.logits[0..., (-1)..., 0...], schedule: schedule)
      }
      try Task.checkCancellation()
      return .logits(emissionSettled(result))
    }
    try Task.checkCancellation()
    let expected = schedule ?? NativePromptSchedule.forModel(base, tokens: input.text.tokens.size, prefill: prefill)
    if reusedPositions > 0 {
      // Row 2978: the MTP iterator hands prepare the whole prompt, not the suffix the plain
      // path feeds; an emitting resume slices it here so both forward the same shapes.
      var fed = input
      if emitHidden, let schedule, input.text.tokens.size == schedule.tokens {
        fed = LMInput(tokens: input.text.tokens[reusedPositions...])
      }
      // Row 2143: a resume at a restored cache's prompt end is not a chunk edge of this prompt's own
      // schedule; the schedule is then the kept one plus a tail plan for the rest.
      var expected = schedule
      // Row 2978: an emitting prepare comes from the MTP iterator, which forces an unchunked
      // prefill; the boundary forwards its own fixed schedule, so the tail plan uses that.
      let tailPrefill = emitHidden ? Self.prefill : prefill
      if let kept = resumedSchedule, kept.tokens == reusedPositions,
        schedule?.ends.contains(reusedPositions) != true,
        let extended = Self.appending(kept: kept, remaining: fed.text.tokens.size, prefill: tailPrefill) {
        expected = extended
      }
      guard let expected, let remaining = expected.remaining(after: reusedPositions),
        remaining.reduce(0, +) == fed.text.tokens.size else {
        throw CoreFailure(code: "provider_failure", message: "Prompt schedule does not match the admitted cache.")
      }
      // Row 2181: a short cached follow-up reads its first token through the verify shape, so the
      // head runs over one row instead of every row of the pass (row 2155 proves the rows agree).
      let chunks = NativeShortFollowUpVerify.split(remaining, cache: cache) ?? remaining
      // The kept boundary records the shapes actually forwarded, so a later turn can reuse them.
      let schedule = chunks == remaining ? expected : expected.extended(at: reusedPositions, by: chunks)
      let result = try resume(fed, cache: cache, state: state, chunks: chunks, prefill: prefill,
        startingAt: reusedPositions)
      promptForwardedTokens = fed.text.tokens.size
      if emitHidden || (result.state == nil && state == nil) {
        recurrent?.promptEnded(cache: cache)
        universal?.promptEnded(cache: cache)
      }
      if emitHidden || (result.state == nil && state == nil), keepable(cache) {
        captured = NativePromptBoundaryRow(result.logits[0..., (-1)..., 0...], schedule: schedule)
      }
      return .logits(emissionSettled(result))
    }
    // A generic text model's cold prompt follows the same fixed schedule a warm resume uses, so a
    // cold run and any later partial reuse forward identical shapes (fixed-boundary-v4).
    // Served Flint turns with a universal recorder now route through `NativePromptReuse` (SWA-only
    // checkpoints, partition isolation, wipe coverage, exact `cachedPromptTokens`); direct model
    // callers without a universal recorder keep row 2161's fallback.
    let flintCheckpointing = universal == nil
      && (Self.flintModel(base).map { $0.checkpoints.enabled && input.text.tokens.size > $0.checkpoints.interval } ?? false)
    if !flintCheckpointing, let expected, NativePromptSchedule.preparesItself(base), expected.tokens == input.text.tokens.size {
      let result = try resume(input, cache: cache, state: state, chunks: expected.chunks, prefill: prefill)
      promptForwardedTokens = input.text.tokens.size
      if emitHidden || (result.state == nil && state == nil) {
        recurrent?.promptEnded(cache: cache)
        universal?.promptEnded(cache: cache)
      }
      if emitHidden || (result.state == nil && state == nil), keepable(cache), result.logits.ndim == 3 {
        captured = NativePromptBoundaryRow(result.logits[0..., (-1)..., 0...], schedule: expected)
      }
      try Task.checkCancellation()
      return .logits(emissionSettled(result))
    }
    let observation = NativePromptScheduleObservation()
    var observed = prefill
    observed.progress = { done, total in observation.record(done); prefill.progress?(done, total) }
    let prepared = try (!emitHidden
      ? NativeLayerMajorPrefillGroups.prepareTextOnly(
        model: base, input: input, cache: cache, state: state, prefill: observed)
      : nil)
      ?? base.prepare(input, cache: cache, state: state, prefill: observed)
    let result: LMOutput
    switch prepared {
    case .logits(let output): result = output
    case .tokens(let tokens):
      result = withPreparedCache(cache, lengths: tokens.sequenceLengths) {
        base(tokens[text: .newAxis], cache: cache.isEmpty ? nil : cache, state: state)
      }
      observation.record(input.text.tokens.size)
      prefill.progress?(input.text.tokens.size, input.text.tokens.size)
    }
    promptForwardedTokens = input.text.tokens.size
    if result.state == nil, state == nil, canTrimPromptCache(cache),
      !cache.contains(where: { $0 is NativeQwen4ExpPLECache }), result.logits.ndim == 3 {
      let proved = expected.flatMap { observation.matches($0) ? $0 : nil }
      captured = NativePromptBoundaryRow(result.logits[0..., (-1)..., 0...], schedule: proved)
    }
    try Task.checkCancellation()
    return .logits(result)
  }

  /// The kept schedule plus a fixed-boundary tail for `remaining` tokens: the flushed tail ends at a
  /// full chunk when it is longer than one, exactly as a cold prompt of that tail would.
  static func appending(kept: NativePromptSchedule, remaining: Int, prefill: PrefillParameters) -> NativePromptSchedule? {
    guard remaining > 0, NativePromptSchedule(kept.chunks) != nil else { return nil }
    guard let tail = NativePromptSchedule.standard(tokens: remaining, prefill: prefill, reservesFinalToken: true) else {
      return nil
    }
    return NativePromptSchedule(kept.chunks + tail.chunks)
  }

  /// After an emitting prefill: a plain turn stops emitting and drops the rows from the state
  /// it threads into decoding (the boundary keeps them in `capturedHidden`); an MTP turn
  /// (`keepEmitting`) returns both untouched for its verify rounds, and for a private-cache drafter
  /// (`!requiresSharedKV`, e.g. Nemotron-H or Qwen4-Exp) seeds empty shared-KV dictionaries so the
  /// iterator does not run a 1-token re-prime forward that overwrites the full prompt hidden rows.
  private func emissionSettled(_ result: LMOutput) -> LMOutput {
    guard emitHidden else { return result }
    if !keepEmitting {
      guard var state = result.state else { return result }
      state[mtpEmitFlagKey] = false
      state[mtpLastHiddenStatesKey] = nil
      state[mtpSharedKVStatesKey] = nil
      state[mtpSharedKVSourceIndicesKey] = nil
      return LMOutput(logits: result.logits, state: state)
    }
    guard !requiresSharedKV, var state = result.state,
      state[mtpLastHiddenStatesKey] != nil, state[mtpSharedKVStatesKey] == nil else {
      return result
    }
    state[mtpSharedKVStatesKey] = [:]
    state[mtpSharedKVSourceIndicesKey] = [:]
    return LMOutput(logits: result.logits, state: state)
  }

  /// `startingAt`: the absolute prompt position of the input's first token (the reused prefix).
  private func resume(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    chunks: [Int], prefill: PrefillParameters, startingAt start: Int = 0) throws -> LMOutput {
    if !emitHidden, state == nil, recurrent == nil, universal == nil,
      EnginePrefillChunk.cooperativeCeiling == nil,
      let grouped = try NativeLayerMajorPrefillGroups.resumeChunks(
        model: base, input: input, cache: cache, chunks: chunks, prefill: prefill) {
      return grouped
    }
    var position = 0, carried = state
    if emitHidden {
      var seeded = carried ?? LMOutput.State()
      seeded[mtpEmitFlagKey] = true
      carried = seeded
    }
    // Hidden rows per forwarded chunk, behind the retained prefix rows (row 2978). The model
    // emits only each forward's own rows, so the full prompt's rows are assembled here.
    var hiddenParts: [MLXArray] = []
    var hiddenComplete = emitHidden
    if emitHidden {
      if start == 0 {
        if retainedHidden != nil { hiddenComplete = false }
      } else if let retainedHidden, retainedHidden.ndim == 3, retainedHidden.dim(1) == start {
        hiddenParts.append(retainedHidden)
      } else {
        hiddenComplete = false
      }
    }
    func collectHidden(_ result: LMOutput, count: Int) {
      guard emitHidden else { return }
      guard let rows = result.state?[mtpLastHiddenStatesKey], rows.ndim == 3, rows.dim(1) >= count else {
        hiddenComplete = false
        return
      }
      hiddenParts.append(rows[0..., 0 ..< count, 0...])
    }
    try withPreparedCache(cache, lengths: input.text.sequenceLengths) {
      for count in chunks.dropLast() {
        try Task.checkCancellation()
        try autoreleasepool {
          // Row 2155: a piece below the shape-stable floor is forwarded padded and trimmed, so its
          // rows do not move with the split (specs/orvlet-engine-short-prefill-exactness-row-2155.md).
          let padding = NativeShortPrefillPad.padding(for: count, cache: cache)
          let piece = NativeShortPrefillPad.padded(input.text[text: .newAxis, position..<(position + count)],
            padding: padding)
          let result = base(piece, cache: cache.isEmpty ? nil : cache, state: carried)
          carried = result.state
          collectHidden(result, count: count)
          try NativeShortPrefillPad.trim(padding, cache: cache)
          asyncEval(cache)
        }
        position += count
        if carried == nil || emitHidden {
          recurrent?.chunkEnded(at: start + position, cache: cache)
          universal?.chunkEnded(at: start + position, cache: cache)
        }
        prefill.progress?(position, input.text.tokens.size)
        if EnginePrefillChunk.shouldFlushChunkBoundary?() == true {
          // Row 3360: flush Metal command queue at the `<= 512`-token boundary and yield so a
          // waiting interactive FIM sidecar request can execute without waiting for the full prompt.
          eval(cache)
          EnginePrefillChunk.onChunkBoundary?(position, input.text.tokens.size)
          sched_yield()
        } else if let onChunkBoundary = EnginePrefillChunk.onChunkBoundary {
          onChunkBoundary(position, input.text.tokens.size)
        }
      }
      if position > 0 { eval(cache) }
    }
    try Task.checkCancellation()
    let last = input.text[position...]
    let lastCount = input.text.tokens.size - position
    let padding = NativeShortPrefillPad.padding(for: lastCount, cache: cache)
    let piece = NativeShortPrefillPad.padded(last[text: .newAxis], padding: padding)
    let result = withPreparedCache(cache, lengths: padding > 0 ? [lastCount + padding] : last.sequenceLengths) {
      base(piece, cache: cache.isEmpty ? nil : cache, state: carried)
    }
    try NativeShortPrefillPad.trim(padding, cache: cache)
    prefill.progress?(input.text.tokens.size, input.text.tokens.size)
    collectHidden(result, count: lastCount)
    // Only the real rows leave this forward; the padded rows were trimmed from the cache.
    var logits = result.logits
    if padding > 0, result.logits.ndim == 3, result.logits.dim(1) == lastCount + padding {
      logits = result.logits[0..., 0..<lastCount, 0...]
    }
    guard emitHidden else { return LMOutput(logits: logits, state: result.state) }
    let total = start + input.text.tokens.size
    if hiddenComplete, hiddenParts.reduce(0, { $0 + $1.dim(1) }) == total {
      let full = hiddenParts.count == 1 ? hiddenParts[0] : concatenated(hiddenParts, axis: 1)
      capturedHidden = full
      var outState = result.state ?? LMOutput.State()
      outState[mtpEmitFlagKey] = true
      outState[mtpLastHiddenStatesKey] = full
      return LMOutput(logits: logits, state: outState)
    }
    return LMOutput(logits: logits, state: result.state)
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    base(input, cache: cache, state: state)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] { try base.newCache(parameters: parameters) }

  static func requirePreparedLogitsFix() {
    // Missing member: run node packages/desktop/scripts/run-orvlet-engine-swift.mjs build -c release.
    precondition(SpeculativeTokenIterator.orvletPreparedLogitsRevision == 2)
  }
}

extension NativePromptBoundary: OrvletRowBatchTarget {
  /// Row 2010: lets MTP drafters (such as `NemotronHMTPDraftModel`) unwrap through the prompt
  /// boundary to borrow the target's embedding and output head without trapping.
  var orvletUnwrappedTarget: any LanguageModel { base }
}

extension NativeHalfPrecisionKVModelAdapter: OrvletRowBatchTarget {
  var orvletUnwrappedTarget: any LanguageModel { base }
}

extension MegakernelDecodeModel: OrvletRowBatchTarget {
  var orvletUnwrappedTarget: any LanguageModel { base }
}

extension LabPagedKVModelAdapter: OrvletRowBatchTarget {
  var orvletUnwrappedTarget: any LanguageModel { base }
}

extension NativePromptBoundary: OrvletMTPQwenTargetSource {
  /// Row 2978: the MTP draft head scores with the wrapped target's embedding and output head.
  func orvletMTPEmbeddingAndHead() -> (Embedding, Linear?)? {
    (base as? any OrvletMTPQwenTargetSource)?.orvletMTPEmbeddingAndHead()
  }
}

extension NativePromptBoundary: SpeculativeCacheRewindModel {
  /// Row 2978: as the MTP iterator's main model, the boundary forwards the wrapped model's
  /// native hybrid rewind depth, so the iterator keeps its in-place round path.
  var maximumNativeTargetCacheRewind: Int {
    (base as? any SpeculativeCacheRewindModel)?.maximumNativeTargetCacheRewind ?? 0
  }
}

/// The loaded model's prefill chunk for the request being served (specs/orvlet-engine-runtime-parity.md,
/// "Prefill chunk") and cooperative Metal preemption ceiling while a pinned `fimSidecar` is
/// co-resident (row 3360, specs/orvlet-engine.md, "FIM sidecar slot").
enum EnginePrefillChunk {
  @TaskLocal static var current: Int?
  /// Cooperative Metal preemption cap (`<= 512` tokens) enforced while a `fimSidecar` is co-resident.
  @TaskLocal static var cooperativeCeiling: Int?
  /// Lock-free check indicating whether an interactive FIM sidecar step is pending or active.
  @TaskLocal static var shouldFlushChunkBoundary: (@Sendable () -> Bool)?
  /// Optional chunk-boundary hook `(completedTokens, totalTokens)` invoked after each prefill chunk.
  @TaskLocal static var onChunkBoundary: (@Sendable (Int, Int) -> Void)?

  /// Effective prefill chunk after applying any active cooperative `fimSidecar` ceiling (`<= 512`).
  static func effective(_ requested: Int? = current) -> Int? {
    guard let ceiling = cooperativeCeiling else { return requested }
    let capped = min(requested ?? ceiling, ceiling)
    return EngineFIMSidecarSlot.preemptionChunk(requested: capped)
  }
}
