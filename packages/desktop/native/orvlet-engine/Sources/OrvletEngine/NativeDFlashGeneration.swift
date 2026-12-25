// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXVLM
import MLXLMCommon
import MLXNN

/// The capture sink of one DFlash 2 target forward. Task-local, so the shared target model behaves
/// exactly as before for every other caller.
final class NativeDFlashCaptureSink: @unchecked Sendable {
  var values: [Int: MLXArray] = [:]
}

enum NativeDFlashCapture {
  @TaskLocal static var sink: NativeDFlashCaptureSink?
}

/// A target layer's input norm that also records its input, which is the previous layer's output
/// (the residual stream a DFlash 2 draft reads). Outside a DFlash forward it is the same RMSNorm.
final class NativeDFlashCaptureNorm: RMSNorm {
  /// The target layer whose output this norm sees.
  let capturedLayer: Int

  init(replacing norm: RMSNorm, capturedLayer: Int) {
    self.capturedLayer = capturedLayer
    super.init(dimensions: norm.weight.dim(0), eps: norm.eps)
    update(parameters: ModuleParameters.unflattened(["weight": norm.weight]))
  }

  override func callAsFunction(_ x: MLXArray) -> MLXArray {
    NativeDFlashCapture.sink?.values[capturedLayer] = x
    return super.callAsFunction(x)
  }
}

/// A Qwen-family or dense Llama (Nanbeige) MLX target as a DFlash 2 verifier: trimmable 16-bit
/// attention caches, the draft's `target_layer_ids` captured at the next layers' input norms, and
/// the shared embedding and head. Qwen3.5/3.6 hybrid targets also hold Gated-DeltaNet `MambaCache` state, which cannot be trimmed:
/// each forward keeps a zero-copy snapshot of it, and a partial acceptance restores the snapshot and
/// replays only the kept rows. With a Gated DeltaNet replay installed (Prism Hadamard Qwen3.5 packs,
/// `NativeGDNRecurrentReplay`) only each GDN layer's conv and recurrence are replayed for the kept
/// rows and the attention caches keep their verified rows; otherwise the whole target re-runs them.
/// Other recurrent, rotating or quantized caches and families are refused.
final class NativeDFlashMLXTarget: NativeDFlashTarget {
  private struct Snapshot {
    let tokens: [Int]
    /// Per recurrent layer: its state arrays and offset before the forward.
    let recurrent: [(state: [MLXArray], offset: Int)]
    /// The Gated DeltaNet inputs this forward recorded for a replay-only rollback, if any.
    let recorded: NativeGDNCaptureSink?
    let modelState: LMOutput.State?
  }

  /// The largest forward whose Gated DeltaNet inputs are recorded: verify blocks, never prompt chunks.
  static let replayRecordLimit = 16

  private let model: any LanguageModel
  /// Row 2205: a Flint target verifies per row (specs/dflash2-speculation.md); the adapter holds
  /// the model directly so it can suspend the resident kernel for its lifetime and resume it after.
  private let flintModel: NativeFlintModel?
  let cache: [KVCache]
  private let layerIDs: [Int]
  private let streamsPerLayer: Int
  private let embedding: any UnaryLayer
  private let lmHead: (any UnaryLayer)?
  private let attentionLayers: [Int]
  private let recurrentLayers: [Int]
  private let recurrentReplay: NativeGDNRecurrentReplay?
  private var last: Snapshot?
  private var modelState: LMOutput.State?
  private var visionPrefillLengths: [Int]?
  private var padShortPrefill = false
  private let usesRowExactVerify: Bool
  private let usesSinglePassFlintVerify: Bool
  private var visionTarget: Bool { model is MLXVLM.Qwen35 }
  /// Whether rollbacks replay only the Gated DeltaNet recurrence (false: the whole target re-runs).
  var replaysRecurrenceOnly: Bool { recurrentReplay != nil }

  private final class WeakModelBox {
    weak var model: AnyObject?
    init(_ model: AnyObject) { self.model = model }
  }
  private final class FlintVerifyProbeBox {
    weak var model: AnyObject?
    let exact: Bool
    init(_ model: AnyObject, exact: Bool) { self.model = model; self.exact = exact }
  }
  private static let denseLlamaRowExactLock = NSLock()
  nonisolated(unsafe) private static var denseLlamaRowExactAttempted: [ObjectIdentifier: WeakModelBox] = [:]
  nonisolated(unsafe) private static var flintSinglePassProbed: [ObjectIdentifier: FlintVerifyProbeBox] = [:]

  /// Ensures dense Llama and Flint targets have `MLXRowExactQuantizedMatvec` installed once per loaded
  /// model before `namedModules()` binds `lmHead`, so both multi-row verify and the draft's `target.head`
  /// share the single-weight-read kernel even on hot-attach reloads or direct container tests.
  private static func ensureRowExact(model: any LanguageModel) {
    guard (model is LlamaModel || model is NativeFlintModel), rowExactVerifyEnabled,
      MLXRowExactQuantizedMatvec.enabled, Device.defaultDevice().deviceType == .gpu,
      MLXRowExactQuantizedMatvec.qualifiedMaximumRows(on: model) < MLXRowExactQuantizedMatvec.maximumRows
    else { return }
    let object = model as AnyObject
    let id = ObjectIdentifier(object)
    let shouldAttempt = denseLlamaRowExactLock.withLock { () -> Bool in
      if let box = denseLlamaRowExactAttempted[id], box.model === object { return false }
      denseLlamaRowExactAttempted[id] = WeakModelBox(object)
      return true
    }
    guard shouldAttempt else { return }
    _ = try? MLXRowExactQuantizedMatvec.install(on: model, rows: MLXRowExactQuantizedMatvec.maximumRows,
      maximumRows: 32)
  }

  /// Row 2205: once per loaded `NativeFlintModel`, verifies whether single-pass row-exact verify
  /// (`NativeFlintModel.$rowExactVerify = true`) is bit-identical to sequential one-token forwards
  /// on this checkpoint's own weights. If bit-identical, verify blocks execute in one shared-weight
  /// forward instead of `block_size` serial forwards; otherwise the adapter falls back to `verifiesPerRow`.
  private static func probeFlintSinglePassRowExact(_ flint: NativeFlintModel) -> Bool {
    guard rowExactVerifyEnabled, ProcessInfo.processInfo.environment["ORVLET_FLINT_DFLASH_PER_ROW"] != "1" else {
      return false
    }
    let id = ObjectIdentifier(flint)
    if let cached = denseLlamaRowExactLock.withLock({ () -> Bool? in
      guard let box = flintSinglePassProbed[id], box.model === flint else { return nil }
      return box.exact
    }) {
      return cached
    }
    flint.suspendMegakernel()
    defer { flint.resumeMegakernel() }
    let exact: Bool = {
      guard let singleCache = try? flint.newCache(parameters: nil),
        let seqCache = try? flint.newCache(parameters: nil) else { return false }
      let vocab = Int32(max(8, flint.vocabularySize))
      let prompt: [Int32] = [1 % vocab, 2 % vocab]
      let verify: [Int32] = [3 % vocab, 4 % vocab, 5 % vocab, 6 % vocab]
      guard verify.count * flint.configuration.topK < 64 else { return false }
      _ = MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
        flint(MLXArray(prompt)[.newAxis, .ellipsis], cache: singleCache)
      }
      _ = MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
        flint(MLXArray(prompt)[.newAxis, .ellipsis], cache: seqCache)
      }
      let singleLogits = NativeFlintModel.$rowExactVerify.withValue(true) {
        flint(MLXArray(verify)[.newAxis, .ellipsis], cache: singleCache)[0]
      }
      var seqRows: [MLXArray] = []
      seqRows.reserveCapacity(verify.count)
      for token in verify {
        seqRows.append(flint(MLXArray([token])[.newAxis, .ellipsis], cache: seqCache)[0, 0])
      }
      let seqLogits = stacked(seqRows, axis: 0)
      eval(singleLogits, seqLogits)
      return singleLogits.shape == seqLogits.shape
        && MLX.all(singleLogits .== seqLogits).item(Bool.self)
    }()
    denseLlamaRowExactLock.withLock {
      flintSinglePassProbed[id] = FlintVerifyProbeBox(flint, exact: exact)
    }
    return exact
  }

  /// The draft reads the target's final post-norm hidden rows (an MTP head) instead of `layerIDs`.
  private let finalHidden: Bool

  /// Row 2225: a multi-row verify forward attends each row over exactly the cache a one-token decode would see, so wide blocks stay on
  /// MLX's one-query-row attention kernel and every row equals plain decoding's. `ORVLET_DFLASH_ROW_EXACT=0` keeps the stock
  /// multi-row attention (measurement only). Only verify blocks (2 to `replayRecordLimit` rows) are wrapped by default: a prompt chunk keeps the stock
  /// attention, which is what plain decoding's prefill uses and is far cheaper than one attention call per prompt row. Recurrent
  /// (Gated-DeltaNet) caches and non-plain caches pass through untouched.
  static let rowExactVerifyEnabled = ProcessInfo.processInfo.environment["ORVLET_DFLASH_ROW_EXACT"] != "0"
  /// The diagnostic `all` mode extends row-exact attention to long verification blocks.
  /// Prompt prefill always keeps the ordinary target arithmetic and schedule.
  private let rowExactAllVerify = ProcessInfo.processInfo.environment["ORVLET_DFLASH_ROW_EXACT"] == "all"
  private let rowExactVerify = NativeDFlashMLXTarget.rowExactVerifyEnabled

  /// `recurrentReplay`: nil installs the Gated DeltaNet replay for any hybrid Qwen3.5/3.6/3.8 target
  /// whose Gated DeltaNet layers expose their conv and gate projections, quantized or not (unless the
  /// diagnostic `ORVLET_DFLASH_RECURRENT_REPLAY=0` is set, which keeps the whole-model replay for A/B
  /// measurement); true or false forces it on (where the model's layout allows it) or off.
  /// `finalHidden`: expose the final post-norm hidden rows (what a Qwen3.5-family MTP head reads) as
  /// the features; `layerIDs` must then be empty.
  init(model: any LanguageModel, cache: [KVCache], layerIDs: [Int], recurrentReplay: Bool? = nil,
    finalHidden: Bool = false) throws {
    // A Prism Hadamard pack's model holds the stock Qwen3.5 text model under `language_model`, like
    // `Qwen35Model`; its own decode step declines once capture hooks replace modules.
    if let vision = model as? MLXVLM.Qwen35, vision.config.textConfiguration.numExperts > 0 {
      throw CoreFailure(code: "unavailable_capability", message: "DFlash vision-target verification is qualified only for dense Qwen35 models.")
    }
    let hybrid = model is MLXVLM.Qwen35 || model is Qwen35TextModel || model is Qwen35Model
      || model is NativePrismHadamardQwen35Model || model is RaonNativeModel
    guard !finalHidden || (layerIDs.isEmpty && hybrid && !(model is RaonNativeModel)) else {
      throw CoreFailure(code: "unavailable_capability", message: "MTP head drafting needs a Qwen3.5-family target.")
    }
    guard hybrid || model is Qwen3Model || model is Qwen3MoEModel || model is Qwen2Model
      || model is LlamaModel || model is NativeFlintModel
    else {
      throw CoreFailure(code: "unavailable_capability",
        message: "DFlash 2 needs a Qwen2, Qwen3, Qwen3-MoE, Qwen3.5/3.6 hybrid, dense Llama (Nanbeige), Flint or Raon-1 MLX target.")
    }
    // Flint keeps its own trimmable caches: the mixed 8-bit key/value cache on full-attention layers
    // (the same cache plain decoding uses) and the pinned rotating cache on sliding layers. Every
    // other family must hold KVCacheSimple attention caches (specs/dflash2-speculation.md,
    // "Refusals"): MLX also reports rotating and quantized caches as trimmable, but a trim past a
    // rotating cache's window cannot rewind a verify round exactly, so `isTrimmable` alone must
    // not admit them here.
    let flint = model is NativeFlintModel
    let attention = cache.indices.filter {
      flint ? cache[$0].isTrimmable
        : (cache[$0] is KVCacheSimple || cache[$0] is NativeAsymmetricKVCache || cache[$0] is NativeSnapMLACache)
    }
    let recurrent = hybrid ? cache.indices.filter { type(of: cache[$0]) == MambaCache.self } : []
    guard let first = attention.first, attention.count + recurrent.count == cache.count,
      attention.allSatisfy({ cache[$0].offset == cache[first].offset }),
      recurrent.allSatisfy({ cache[$0].state.count == (cache[first].offset == 0 ? 0 : 2) }) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "DFlash 2 needs the target's trimmable key/value cache (and, for a hybrid target, aligned Gated-DeltaNet state).")
    }
    // Install row-exact quantized projections on dense Llama and Flint BEFORE inspecting
    // `namedModules()` so `lmHead` binds the installed `MLXRowExactQuantizedLinear` for both
    // target verify and draft head.
    Self.ensureRowExact(model: model)
    let prefix = model is MLXVLM.Qwen35 || model is Qwen35Model || model is NativePrismHadamardQwen35Model ? "language_model." : ""
    let modules = Dictionary(model.namedModules(), uniquingKeysWith: { first, _ in first })
    guard let embedding = modules[prefix + "model.embed_tokens"] as? any UnaryLayer else {
      throw CoreFailure(code: "unavailable_capability", message: "The DFlash 2 target has no token embedding to share with the draft.")
    }
    let head = modules[prefix + "lm_head"] as? any UnaryLayer
    guard head != nil || embedding is Embedding else {
      throw CoreFailure(code: "unavailable_capability",
        message: "The DFlash 2 target has no output head and no embeddable head to share with the draft.")
    }
    var replaced = false
    if !(model is RaonNativeModel) {
      for id in layerIDs {
        let block = prefix + "model.layers.\(id + 1)"
        guard let layer = modules[block], let norm = modules[block + ".input_layernorm"] as? RMSNorm else {
          throw CoreFailure(code: "unavailable_capability", message: "The DFlash 2 target has no layer \(id + 1) input norm to capture layer \(id) from.")
        }
        if !(model is Qwen35TextModel || model is Qwen35Model),
          (norm as? NativeDFlashCaptureNorm)?.capturedLayer != id {
          try layer.update(modules: ModuleChildren.unflattened(
            [("input_layernorm", NativeDFlashCaptureNorm(replacing: norm, capturedLayer: id))]), verify: .none)
          replaced = true
        }
      }
    } else if let raon = model as? RaonNativeModel {
      guard layerIDs.allSatisfy({ (0 ..< (raon.configuration.layers - 1)).contains($0) }) else {
        throw CoreFailure(code: "unavailable_capability", message: "The DFlash 2 Raon target layer IDs are out of range.")
      }
    }
    var replay: NativeGDNRecurrentReplay?
    if hybrid, !(model is RaonNativeModel), !recurrent.isEmpty,
      recurrentReplay ?? (ProcessInfo.processInfo.environment["ORVLET_DFLASH_RECURRENT_REPLAY"] != "0"),
      let installed = try NativeGDNRecurrentReplay.install(model: model) {
      replay = installed.replay
      replaced = replaced || installed.replaced
    }
    // Compiled decode traces are built from the modules present when they first ran.
    if replaced, let module = model as? Module { module.invalidateCompiledTraces() }
    let hasQuantizedLinear = modules.values.contains { $0 is QuantizedLinear }
    let rowExactActive = MLXRowExactQuantizedMatvec.qualifiedMaximumRows(on: model) >= 2
      || (hasQuantizedLinear && modules.values.contains { $0 is MLXRowExactQuantizedLinear })
    self.usesRowExactVerify = (model is LlamaModel) && (rowExactActive || !hasQuantizedLinear)
    self.model = model; self.cache = cache; self.layerIDs = layerIDs
    self.streamsPerLayer = (model as? RaonNativeModel)?.configuration.streams ?? 1; self.embedding = embedding
    self.finalHidden = finalHidden
    attentionLayers = attention; recurrentLayers = recurrent; self.recurrentReplay = replay
    lmHead = head
    // Suspended only after every throwing check above: an adapter that failed to build must not
    // leave the shared model suspended (its deinit never runs).
    let flintRef = model as? NativeFlintModel
    flintModel = flintRef
    flintRef?.suspendMegakernel()
    usesSinglePassFlintVerify = flintRef.map { Self.probeFlintSinglePassRowExact($0) } ?? false
  }

  deinit { flintModel?.resumeMegakernel() }

  /// Row 2205: Flint verify blocks use single-pass row-exact verification when the loaded weights
  /// passed `probeFlintSinglePassRowExact` (and `tokens.count * topK < 64` so `SwitchGLU` stays
  /// unsorted); otherwise they fall back to sequential one-token forwards. All prompt chunks retain
  /// ordinary prefill math, including chunks within the verify bound.
  private func verifiesPerRow(tokenCount: Int) -> Bool {
    guard let flintModel, recurrentLayers.isEmpty, !finalHidden else { return false }
    if usesSinglePassFlintVerify, tokenCount * flintModel.configuration.topK < 64 {
      return false
    }
    return true
  }

  var offset: Int { cache[attentionLayers[0]].offset }

  /// Row 2978: only a hybrid target (recurrent layers beside trimmable attention) keeps its
  /// prompt; its checkpoints come from the same capture the plain path qualifies.
  var isHybridTarget: Bool { !recurrentLayers.isEmpty }
  var recurrentLayerIndices: [Int]? { NativeRecurrentCheckpoints.recurrentLayers(cache) }
  func recurrentCheckpoint() -> NativeRecurrentCheckpoints.Checkpoint? {
    guard let layers = recurrentLayerIndices,
      let position = NativeRecurrentCheckpoints.attentionPosition(cache, layers: layers) else { return nil }
    return NativeRecurrentCheckpoints.capture(cache, layers: layers, position: position)
  }

  /// Row 2614 / 2156: a dense Llama target (Nanbeige) without row-exact batched projections
  /// verifies extra rows on MLX's one-row quantized kernel (`.denseLlama`), whereas with
  /// `MLXRowExactQuantizedMatvec` and fused multi-query SDPA active (or unquantized dense Llama)
  /// all verify rows share one weight read (`.denseLlamaRowExact`). Hybrid Gated DeltaNet targets
  /// (Qwen3.5/3.6/3.8) keep `.denseLlama` (row 2436). `ORVLET_DFLASH_FIXED_DEPTH=1` restores the
  /// fixed depth for A/B measurement.
  var depthPolicy: NativeDFlashDepthPolicy? {
    guard ProcessInfo.processInfo.environment["ORVLET_DFLASH_FIXED_DEPTH"] != "1" else { return nil }
    if model is LlamaModel {
      return usesRowExactVerify ? .denseLlamaRowExact : .denseLlama
    }
    return !recurrentLayers.isEmpty ? .denseLlama : nil
  }

  func forward(_ tokens: [Int]) throws -> (logits: MLXArray, features: MLXArray?) {
    let (logits, features, statePending) = try forwardLazy(tokens, isPrefill: false)
    eval([logits] + statePending)
    return (logits, features)
  }

  func forwardLazy(_ tokens: [Int]) throws -> (logits: MLXArray, features: MLXArray?, statePending: [MLXArray]) {
    try forwardLazy(tokens, isPrefill: false)
  }

  func configurePrefill(_ input: LMInput.Text, parameters: PrefillParameters) throws {
    if !visionTarget {
      // Match `NativePromptBoundary.resume`'s short-prefill padding (`< 33` rows) for generic
      // trimmable LLM targets (including dense Llama / Nanbeige) so production plain and DFlash
      // prefill chunks execute identical quantized-matmul shapes.
      padShortPrefill = NativePromptSchedule.preparesItself(model) && canTrimPromptCache(cache)
      return
    }
    guard input.tokens.ndim == 1 || (input.tokens.ndim == 2 && input.tokens.dim(0) == 1),
      input.mask == nil || input.mask!.all().item(Bool.self) else {
      throw CoreFailure(code: "unavailable_capability", message: "DFlash requires one unpadded text sequence.")
    }
    // Qwen35.prepare uses prepared caches only for its cold single-pass route. Its windowed
    // continuation deliberately does not; preserve that distinction, including an all-ones mask.
    visionPrefillLengths = input.tokens.dim(-1) <= parameters.resolvedStepSize()
      ? input.sequenceLengths : nil
  }

  func prefill(_ tokens: [Int]) throws -> (logits: MLXArray, features: MLXArray?) {
    defer { visionPrefillLengths = nil }
    return try MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
      let padding = padShortPrefill ? NativeShortPrefillPad.padding(for: tokens.count, cache: cache) : 0
      let fedTokens = padding > 0 && !tokens.isEmpty
        ? tokens + Array(repeating: tokens.last!, count: padding) : tokens
      let lengths = padding > 0 ? [fedTokens.count] : visionPrefillLengths
      let isPrismTarget = model is NativePrismHadamardQwen35Model
        || (visionTarget && NativePrismHadamard.containsRotatedProjections(model))
      let (logits, features, statePending) = try withPreparedCache(cache, lengths: lengths) {
        try NativePrismHadamardQwen35Model.withStrictPrefillGatedDelta(
          sequenceLength: isPrismTarget ? fedTokens.count : 0
        ) {
          try forwardLazy(fedTokens, isPrefill: true)
        }
      }
      eval([logits] + statePending)
      if padding > 0 {
        try NativeShortPrefillPad.trim(padding, cache: cache)
        last = nil
        return (logits[0 ..< tokens.count], features?[0 ..< tokens.count])
      }
      return (logits, features)
    }
  }

  private func forwardLazy(_ tokens: [Int], isPrefill: Bool) throws
    -> (logits: MLXArray, features: MLXArray?, statePending: [MLXArray])
  {
    // Final hidden rows come from the model's own MTP state emission, which any forward supports.
    let capturing = isPrefill || finalHidden || recurrentLayers.isEmpty || tokens.count > 1
    let publicCapture = model is Qwen35TextModel || model is Qwen35Model
    let raonCapture = model is RaonNativeModel
    let sink = capturing && !finalHidden ? NativeDFlashCaptureSink() : nil
    func capturedForward(_ tokens: [Int], cache: [KVCache], state: LMOutput.State?) -> LMOutput {
      if publicCapture, let sink {
        let capture = Qwen35LayerCapture(layerIDs: layerIDs)
        let output = Qwen35LayerCapture.$current.withValue(capture) {
          model(Self.input(tokens), cache: cache, state: state)
        }
        sink.values = capture.values
        return output
      }
      if raonCapture, let sink {
        let capture = RaonLayerCapture(layerIDs: layerIDs)
        let output = RaonLayerCapture.$current.withValue(capture) {
          model(Self.input(tokens), cache: cache, state: state)
        }
        sink.values = capture.values
        return output
      }
      return NativeDFlashCapture.$sink.withValue(sink) {
        model(Self.input(tokens), cache: cache, state: state)
      }
    }
    var emit: LMOutput.State? = visionTarget ? modelState : nil
    if finalHidden {
      var next = emit ?? LMOutput.State()
      next[mtpEmitFlagKey] = true
      emit = next
    }
    let recording = !isPrefill && recurrentReplay != nil && tokens.count > 1 && tokens.count <= Self.replayRecordLimit
      ? NativeGDNCaptureSink() : nil
    let snapshot = Snapshot(tokens: tokens, recurrent: recurrentLayers.map { (cache[$0].state, cache[$0].offset) },
      recorded: recording, modelState: modelState)
    let perRow = !isPrefill && verifiesPerRow(tokenCount: tokens.count) && tokens.count > 1 && tokens.count <= Self.replayRecordLimit
    let flintRowExactSinglePass = !isPrefill && !perRow && flintModel != nil && usesSinglePassFlintVerify
      && tokens.count > 1 && tokens.count <= Self.replayRecordLimit
    let logits: MLXArray
    let captured: [MLXArray]
    if perRow {
      // Row 2205 fallback: each row is its own one-token forward over the same caches, exactly the
      // plain decode step; the capture sink is read after every row because the next row overwrites it.
      var rows: [MLXArray] = []
      var perLayer: [[MLXArray]] = layerIDs.map { _ in [] }
      for token in tokens {
        let output = NativeDFlashCapture.$sink.withValue(sink) {
          capturedForward([token], cache: cache, state: nil)
        }
        guard output.state == nil else {
          throw CoreFailure(code: "provider_failure", message: "The DFlash 2 target did not expose the draft's hidden states.")
        }
        rows.append(output.logits[0])
        for (index, id) in layerIDs.enumerated() {
          guard let value = sink?.values[id] else {
            throw CoreFailure(code: "provider_failure", message: "The DFlash 2 target did not expose the draft's hidden states.")
          }
          perLayer[index].append(value)
        }
      }
      logits = concatenated(rows, axis: 0)
      captured = perLayer.map { concatenated($0, axis: 1) }
    } else {
      // Row 2166: a verify block's Gated-DeltaNet recurrence runs one step at a time, as plain
      // decoding does; past eight rows the fused primitive would otherwise take its chunked form,
      // which rounds differently. Prompt chunks stay prefill.
      let verifyBlock = !isPrefill && rowExactVerify && (2 ... Self.replayRecordLimit).contains(tokens.count)
      let output = NativeFlintModel.$rowExactVerify.withValue(flintRowExactSinglePass) {
        OrvletGatedDeltaKernel.$sequentialSteps.withValue(verifyBlock ? true : nil) {
          NativeGDNCapture.$sink.withValue(recording) {
            NativeDFlashCapture.$sink.withValue(sink) {
              capturedForward(tokens, cache: !isPrefill && rowExactVerify && !flintRowExactSinglePass && (2 ... (rowExactAllVerify ? Int.max : Self.replayRecordLimit)).contains(tokens.count) ? NativeRowExactAttentionCache.wrapping(cache) : cache, state: emit)
            }
          }
        }
      }
      captured = finalHidden
        ? [output.state?[mtpLastHiddenStatesKey]].compactMap { $0 } : layerIDs.compactMap { sink?.values[$0] }
      guard finalHidden || visionTarget || output.state == nil else {
        throw CoreFailure(code: "provider_failure", message: "The DFlash 2 target did not expose the draft's hidden states.")
      }
      if visionTarget { modelState = output.state }
      logits = output.logits[0]
    }
    let features: MLXArray?
    if capturing {
      guard captured.count == (finalHidden ? 1 : layerIDs.count) else {
        throw CoreFailure(code: "provider_failure", message: "The DFlash 2 target did not expose the draft's hidden states.")
      }
      let activeStreams = finalHidden ? 1 : streamsPerLayer
      features = try NativeDFlashDraftRuntime.packTargetFeatures(
        captured, streamsPerLayer: activeStreams, tokenCount: tokens.count)
    } else {
      features = nil
    }
    let cacheArrays = cache.flatMap { entry -> [MLXArray] in
      let raw = entry.innerState()
      return raw.isEmpty ? entry.state : raw
    }
    let statePending = (features.map { [$0] } ?? []) + cacheArrays
    last = snapshot
    return (logits, features, statePending)
  }

  func rollback(keeping kept: Int) throws {
    guard let snapshot = last, kept >= 0, kept <= snapshot.tokens.count else {
      throw CoreFailure(code: "provider_failure", message: "The DFlash 2 target has no verify block to roll back.")
    }
    last = nil
    let dropped = snapshot.tokens.count - kept
    guard dropped > 0 else { return }
    guard !recurrentLayers.isEmpty else { return try trimAttention(dropped) }
    // Recurrent state cannot be trimmed: restore it to before the block, drop the whole block from
    // the attention caches and replay only the kept rows.
    guard snapshot.recurrent.allSatisfy({ $0.state.count == 2 }) else {
      throw CoreFailure(code: "provider_failure", message: "The DFlash 2 target cannot roll back recurrent state it never held.")
    }
    // A single kept row is not replayed: its inputs were captured from a multi-row forward, whose
    // matmul and general-body rounding differ from the single-row compiled decode a whole-model
    // re-run takes by ~1e-3, so no replay from those inputs can match it. The whole-model re-run
    // below is exact for one row and cheap; multi-row kept prefixes replay, where the re-run can
    // be made shape-identical to the verify forward (see below).
    if kept > 1, let replay = recurrentReplay, let recorded = snapshot.recorded,
      replay.complete(recorded, rows: snapshot.tokens.count) {
      // The attention caches keep the verified rows; only the recurrence is rebuilt for them.
      try trimAttention(dropped)
      var before: [Int: MLXArray] = [:], offsets: [Int: Int] = [:]
      for (index, saved) in zip(recurrentLayers, snapshot.recurrent) {
        before[index] = saved.state[1]
        offsets[index] = saved.offset
      }
      try replay.replay(recorded, kept: kept, recurrentBefore: before, cache: cache, offsetBefore: offsets)
      eval(cache.flatMap { $0.state })
      return
    }
    try trimAttention(snapshot.tokens.count)
    for (index, saved) in zip(recurrentLayers, snapshot.recurrent) {
      guard let layer = cache[index] as? MambaCache else { continue }
      layer.state = saved.state
      layer.offset = saved.offset
    }
    modelState = snapshot.modelState
    guard kept > 0 else { return }
    // Only the cache update is evaluated; the replay's logits are never computed. The re-run
    // mirrors the verify forward's row-exact settings (rows 2166/2225): a multi-row re-run attends
    // each kept row over exactly the cache a one-token decode would see and runs the Gated
    // DeltaNet recurrence one step at a time past the fused limit, so the kept rows are
    // recomputed with the same kernel shapes the verify forward used for them.
    let sequential = rowExactVerify && (2 ... Self.replayRecordLimit).contains(kept)
    let replayed = OrvletGatedDeltaKernel.$sequentialSteps.withValue(sequential ? true : nil) {
      NativeDFlashCapture.$sink.withValue(nil) {
        model(Self.input(Array(snapshot.tokens.prefix(kept))),
          cache: rowExactVerify && (2 ... (rowExactAllVerify ? Int.max : Self.replayRecordLimit)).contains(kept)
            ? NativeRowExactAttentionCache.wrapping(cache) : cache, state: modelState)
      }
    }
    if visionTarget { modelState = replayed.state }
    eval(cache.flatMap { $0.state })
  }

  private func trimAttention(_ count: Int) throws {
    for index in attentionLayers {
      // A rotating cache can only undo writes exactly before its ring wraps; a silent inexact trim
      // would let a rejected block change later logits, so refuse instead.
      guard cache[index].isTrimmable(after: 0) else {
        throw CoreFailure(code: "provider_failure",
          message: "The DFlash 2 target cache cannot roll back a rejected block exactly past its window.")
      }
      if cache[index].trim(count) != count {
        throw CoreFailure(code: "provider_failure", message: "The DFlash 2 target cache could not roll back rejected tokens.")
      }
    }
  }

  private static func input(_ tokens: [Int]) -> LMInput.Text {
    LMInput.Text(tokens: MLXArray(tokens.map(Int32.init), [1, tokens.count]))
  }

  func embed(_ tokens: MLXArray) -> MLXArray { embedding(tokens) }

// The MTP-head drafting path flags emission with the pinned runtime's own `mtpEmitFlagKey` and
// reads the final post-norm rows back from `mtpLastHiddenStatesKey` (MLXLMCommon). Keys match by
// name, so private copies with other names were never read by the Qwen3.5 target.

  func head(_ hidden: MLXArray) -> MLXArray {
    if let lmHead { return lmHead(hidden) }
    // Init refuses a target with neither an output head nor an `Embedding` to tie it to.
    return (embedding as! Embedding).asLinear(hidden)
  }
}

/// One API turn decoded with a DFlash 2 draft (specs/dflash2-speculation.md), or with another
/// checkpoint's MTP head drafting through the same loop (specs/orvlet-engine-bonsai-speculative-decoding.md,
/// "Borrowed MTP head"). Every emitted token passed lossless target verification. On a hybrid
/// target with a sliding-window draft a completed turn keeps its prompt for the next turn
/// (row 2978); every other shape prefills fresh target and draft states, so no rejected or
/// foreign state can be carried over.
enum NativeDFlashGeneration {
  static func targetPromptSchedule(_ model: any LanguageModel, tokens: Int,
    prefill: PrefillParameters) throws -> NativePromptSchedule? {
    if model is MLXVLM.Qwen35 {
      guard tokens > prefill.resolvedStepSize() else { return NativePromptSchedule([tokens]) }
      var chunks: [Int] = []
      var silent = prefill
      silent.progress = nil
      let consumed = try silent.forEachChunk(total: tokens) { chunks.append($0.count) }
      chunks.append(tokens - consumed)
      return NativePromptSchedule(chunks)
    }
    return NativePromptSchedule.forModel(model, tokens: tokens, prefill: prefill)
      ?? NativePromptSchedule.standard(tokens: tokens, prefill: prefill, reservesFinalToken: true)
  }

  /// An identical hit executes no forward, so only its saved schedule describes the staged cache.
  static func identicalSchedule(prefixTokens: Int, promptTokens: Int,
    boundary: NativePromptBoundaryRow?) -> NativePromptSchedule? {
    guard prefixTokens == promptTokens, let schedule = boundary?.schedule,
      schedule.tokens == promptTokens else { return nil }
    return schedule
  }

  /// Greedy, temperature, top-p, top-k, min-p and repetition/presence/frequency penalties are all
  /// reproduced losslessly (`NativeDFlashSampling`); DRY, constraints and logprobs are not.
  static func accepts(_ request: LocalInferenceRequest, defaultThinkingBudget: Int? = nil) -> Bool {
    // Row 2144: a response format is admitted because run() applies the request's token mask to
    // the verify rows before acceptance (and refuses closed when no vocabulary can be built).
    if (NativeSpeculativeGeneration.accepts(request, allowResponseFormat: true)
      || NativeSpeculativeGeneration.acceptsPlainText(request, allowResponseFormat: true))
      && !EngineImageInput.hasImages(request) && !EngineImageInput.hasAudio(request) { return true }
    // Row 2205 + Phase 1 parity: plain-text and tool-protocol thinking requests whose reasoning
    // needs no in-loop forcing. The serve loop splits reasoning from the answer (and passes the
    // thinking state into `NativeGuardedToolStreamTask` for tool turns), while `ToolCallConstraint`
    // composes inside `NativeDFlashSampling` so `didSample` advances on every verify row and token.
    // Anything that would force the reasoning closed mid-stream (a request or engine-default budget,
    // a reserve, a reasoning loop or loop guard) or gate a structured mask on it stays plain.
    guard request.thinking == true, request.responseFormat == nil,
      request.thinkingBudget == nil, (request.thinkingReserve ?? 0) <= 0,
      request.reasoningLoop == .off, !request.loopGuard, !request.effectiveStrictThinking, defaultThinkingBudget == nil,
      !EngineImageInput.hasImages(request), !EngineImageInput.hasAudio(request) else { return false }
    return NativeSpeculativeGeneration.acceptsPlainText(request, allowResponseFormat: true, allowThinking: true)
      || NativeSpeculativeGeneration.accepts(request, allowResponseFormat: true, allowThinking: true)
  }

  /// Row 2978: whether the target keeps its prompt between turns on this route. A vision container's
  /// `MLXVLM.Qwen35` has no prompt schedule and drops reuse; the paired text container (the language
  /// loader, reached through `MLXEngine`'s `pairedTextContainer` routing) keeps it. Exposed as a pure
  /// helper so the paired-text routing is unit-testable.
  static func reuse(for model: any LanguageModel, reuse: NativePromptReuse?) -> NativePromptReuse? {
    model is MLXVLM.Qwen35 ? nil : reuse
  }

  static func generate(main: ModelContainer, draft: NativeDFlashDraftPackage, request: LocalInferenceRequest,
    contextLimit: Int, targetIdentity: String = "", vocabulary: StructuredOutputVocabulary? = nil,
    reuse: NativePromptReuse? = nil, reuseKey: String = "",
    automaticCache: NativeAutomaticPromptCache.Context? = nil,
    onReasoning: (@Sendable (String) async -> Void)? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void) async throws -> LocalChatCompletion {
    try await main.perform { context in
      let raonAlpha = try RaonSteeringSelection.resolveAlpha(for: context.model, request: request)
      let effectiveReuseKey = reuseKey + RaonSteeringSelection.keySuffix(alpha: raonAlpha)
      return try await RaonSteeringSelection.$alpha.withValue(raonAlpha) {
        try await run(context: context, id: draft.id, telemetry: draft.telemetry, proposals: draft.proposals,
          label: "dflash", targetIdentity: targetIdentity, gateSource: "dflash",
          request: request, contextLimit: contextLimit, vocabulary: vocabulary,
          reuse: Self.reuse(for: context.model, reuse: reuse), reuseKey: effectiveReuseKey,
          automaticCache: automaticCache, onReasoning: onReasoning,
          onSnapshot: onSnapshot,
          target: { model, cache in
            // Row 2166: blocks wider than 12 rows also need every quantized projection on the row-exact kernel (the attention view alone is
            // exact up to 12 rows on a 27B hybrid target). The install probes bit equality on the loaded weights and declines otherwise.
            if model is MLXVLM.Qwen35, draft.configuration.blockSize > 12 {
              throw CoreFailure(code: "unavailable_capability", message: "The vision target's DFlash verification supports blocks of at most 12 rows.")
            }
            if draft.configuration.blockSize > 12, NativeDFlashMLXTarget.rowExactVerifyEnabled {
              _ = try? MLXRowExactQuantizedMatvec.install(on: model, rows: draft.configuration.blockSize, maximumRows: draft.configuration.blockSize)
            }
            return try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: draft.configuration.targetLayerIDs)
          },
          drafter: { _ in NativeDFlashDraftRuntime(weights: draft.weights) })
      }
    }
  }

  /// One turn drafted by another checkpoint's MTP head (NativeMTPHeadDraft.swift): the same loop,
  /// target verification and acceptance, with the head's greedy chain as each round's proposals.
  static func generate(main: ModelContainer, mtpHead: NativeMTPHeadDraft, request: LocalInferenceRequest,
    contextLimit: Int, targetIdentity: String = "", vocabulary: StructuredOutputVocabulary? = nil,
    reuse: NativePromptReuse? = nil, reuseKey: String = "",
    onReasoning: (@Sendable (String) async -> Void)? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void) async throws -> LocalChatCompletion {
    let headContainer = mtpHead.container
    return try await main.perform { context in
      let owned = NativeUncheckedBox(value: context)
      return try await headContainer.perform { headContext in
        guard let head = headContext.model as? any StatefulMTPDrafterModel else {
          throw CoreFailure(code: "unavailable_capability", message: "The loaded MTP head cannot keep its own draft state.")
        }
        let box = NativeUncheckedBox(value: head)
        return try await run(context: owned.value, id: mtpHead.id, telemetry: mtpHead.telemetry,
          proposals: mtpHead.proposals, label: "mtp-head", targetIdentity: targetIdentity, gateSource: "mtp",
          request: request, contextLimit: contextLimit,
          vocabulary: vocabulary, reuse: reuse, reuseKey: reuseKey, onReasoning: onReasoning, onSnapshot: onSnapshot,
          target: { model, cache in
            try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: [], finalHidden: true)
          },
          drafter: { model in NativeMTPChainDrafter(head: box.value, target: model, proposals: mtpHead.proposals) })
      }
    }
  }

  private static func run(context: ModelContext, id: String, telemetry: NativeDraftTelemetry, proposals: Int,
    label: String, targetIdentity: String, gateSource: String,
    request: LocalInferenceRequest, contextLimit: Int,
    vocabulary: StructuredOutputVocabulary?,
    reuse: NativePromptReuse? = nil, reuseKey: String = "",
    automaticCache: NativeAutomaticPromptCache.Context? = nil,
    onReasoning: (@Sendable (String) async -> Void)? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void,
    target makeTarget: (any LanguageModel, [KVCache]) throws -> NativeDFlashMLXTarget,
    drafter makeDrafter: (any LanguageModel) -> NativeDFlashDrafter) async throws -> LocalChatCompletion {
    let gateStart = ContinuousClock.now
    let (input, tools) = try await NativeChatInput.prepare(context: context, request: request)
    guard input.image == nil, input.video == nil, input.audio == nil else {
      throw CoreFailure(code: "unavailable_capability", message: "The speculative draft path supports text input only.")
    }
    let promptTokens = input.text.tokens.asArray(Int.self)
    let maximumTokens = try LocalAPIRequest.outputTokens(requested: request.maxTokens,
      promptTokens: promptTokens.count, contextTokens: contextLimit)
    let sampling = request.sampling
    let parameters = GenerateParameters(maxTokens: maximumTokens, temperature: Float(request.temperature ?? 0.7),
      topP: Float(sampling.topP ?? 1), topK: sampling.topK ?? 0, minP: Float(sampling.minP ?? 0),
      repetitionPenalty: sampling.repetitionPenalty.map { Float($0) },
      presencePenalty: sampling.presencePenalty.map { Float($0) },
      frequencyPenalty: sampling.frequencyPenalty.map { Float($0) },
      prefill: NativePromptBoundary.prefill, seed: sampling.seed)
    // Row 2978: prompt reuse on hybrid targets. The take runs under this route's own key; a
    // kept entry is usable only when the draft can resume from its retained feature tail and
    // the resume point is the identical prompt or a chunk end of this prompt's schedule.
    // Anything else (a dense target, a full-attention draft, a short first prompt with no
    // interior checkpoint) runs cold on a fresh cache, exactly as before.
    let fixedSchedule = try Self.targetPromptSchedule(context.model, tokens: promptTokens.count,
      prefill: parameters.prefill)
    let drafter = makeDrafter(context.model)
    let copyDrafter = drafter as? NativeDFlashDraftRuntime
    copyDrafter?.configureCopyProposals(prompt: promptTokens,
      enabled: request.copyProposalInjection ?? (ProcessInfo.processInfo.environment["ORVLET_DFLASH_COPYRO"] == "1"))
    let partition = request.cachePartition
    let admission = reuse != nil && request.rawPrompt == nil ? reuse?.begin(partition: partition) : nil
    var retainedSchedule: NativePromptSchedule?
    var resumed: NativeDFlashResume?
    var inherited: [NativeRecurrentCheckpoints.Checkpoint] = []
    var takenCache: [KVCache]?
    // Row 2143: with no kept entry of its own, the route reads its own cold snapshot (target KV,
    // recurrent carriers and the persisted feature tail), so a restarted engine resumes the drafter
    // ring exactly as a hot entry would.
    if let reuse, let admission, let automaticCache, drafter.reuseWindow != nil,
      reuse.retained(partition)?.key != reuseKey {
      await NativeAutomaticPromptCache.restore(context: automaticCache, role: .main, partition: partition,
        admission: admission, prompt: promptTokens, schedule: fixedSchedule,
        reuse: reuse)
    }
    if let reuse, let admission, let window = drafter.reuseWindow {
      let chunks = fixedSchedule?.chunks ?? []
      if let prefix = reuse.take(admission: admission, key: reuseKey, partition: partition,
          prompt: promptTokens, schedule: NativePromptSchedule(chunks)),
        let kept = prefix.dflash {
        let ends = chunks.reduce(into: [Int]()) { $0.append(($0.last ?? 0) + $1) }
        let identicalSchedule = Self.identicalSchedule(prefixTokens: prefix.tokens,
          promptTokens: promptTokens.count, boundary: prefix.boundary)
        let identical = identicalSchedule != nil
        let tailStart = Swift.max(kept.featureStart, prefix.tokens - (window - 1))
        if (identical || ends.contains(prefix.tokens)),
          kept.featureStart <= tailStart, prefix.tokens <= kept.featureStart + kept.features.dim(0) {
          resumed = NativeDFlashResume(prefixTokens: prefix.tokens,
            tailFeatures: kept.features[(tailStart - kept.featureStart) ..< (prefix.tokens - kept.featureStart)],
            tailStart: tailStart,
            boundaryRow: prefix.boundary.map { $0.logits.reshaped(1, $0.logits.dim(2)) })
          retainedSchedule = identicalSchedule
          inherited = prefix.recurrent
          takenCache = prefix.cache
        }
      }
    }
    let stage = admission != nil ? NativeDFlashPromptStage() : nil
    var target: NativeDFlashMLXTarget
    if let takenCache {
      do {
        target = try makeTarget(context.model, takenCache)
        if !target.isHybridTarget { throw CoreFailure(code: "unavailable_capability", message: "The kept prompt's target is not hybrid.") }
      } catch {
        resumed = nil
        retainedSchedule = nil
        inherited = []
        target = try makeTarget(context.model, try context.model.newCache(parameters: parameters))
      }
    } else {
      target = try makeTarget(context.model, try context.model.newCache(parameters: parameters))
    }
    try target.configurePrefill(input.text, parameters: parameters.prefill)
    let failure = NativeDFlashFailure()
    let profile = NativeSpeculationProfile.make()
    // Seeded exact acceptance (row 2138): with a seed, sampled temperature and no penalty
    // processor, every emitted token is the target's own keyed sample (byte-identical to plain
    // decoding of that seed). Penalty-free also matches the tree path's admission; penalties keep
    // the lossless sampled rule. Seeded blocks stay inside the exact-row window so every verify
    // row is bit-identical to plain decoding's one-row forward.
    let penaltiesFree = parameters.repetitionPenalty == nil && parameters.presencePenalty == nil
      && parameters.frequencyPenalty == nil
    let seeded = parameters.seed != nil && parameters.temperature > 0 && penaltiesFree
      ? NativeSeededAcceptance(parameters: parameters) : nil
    let boundedProposals = seeded != nil ? Swift.min(proposals, NativeDraftTreeExactness.exactRows() - 1) : proposals
    // Row 2205: a thinking request splits its reasoning in the serve loop, as the plain path
    // does (admission already refused every shape that needs in-loop forcing). The dedicated
    // end-of-reasoning token is counted from the iterator's emitted tokens, so an end delimiter
    // spelled with ordinary tokens stays reasoning (row 1694). The stop-thinking control is
    // begun unarmed: this route carries no processor that could force the reasoning closed.
    let control = EngineReasoningControl.current
    var splitter: ReasoningTextSplitter?
    var endCounter: DedicatedMarkerCounter?
    if request.thinking == true, let reasoning = context.configuration.reasoningConfig {
      let inside = ReasoningControlProcessor.make(reasoning: reasoning, tokenizer: context.tokenizer,
        promptTokens: promptTokens, control: nil)?.inside ?? false
      splitter = ReasoningTextSplitter(start: reasoning.startDelimiter, end: reasoning.endDelimiter,
        startsInside: inside)
      if let dedicated = DedicatedMarkerCounter.dedicatedID(reasoning.endDelimiter, tokenizer: context.tokenizer) {
        let counter = DedicatedMarkerCounter(id: dedicated)
        endCounter = counter
        splitter?.sampledEnds = { counter.count }
      }
      control?.begin(thinking: true, armed: false)
    }
    // Row 2144 + Phase 1 parity: power pacing runs once per verify forward; stateful processors
    // (penalties, structured-output token mask, and constrained tool-call grammar) compose inside
    // `NativeDFlashSampling` in the exact plain-path order (`NativeAPIGeneration`), so every verify
    // row clones and advances them across `draft[0 ..< r]` and every emitted token calls `didSample`.
    let mask = try NativeAPIGeneration.tokenProcessor(context: context, request: request, vocabulary: vocabulary,
      promptTokens: promptTokens)
    let toolConstraint = ToolCallConstraint.makeReporting(context: context, request: request,
      vocabulary: vocabulary, promptTokens: promptTokens, control: control).processor
    let pacing: any LogitProcessor = EnginePowerPacingProcessor()
    var statefulProcessors: [any LogitProcessor] = []
    if let penalty = parameters.processor() { statefulProcessors.append(penalty) }
    if let mask { statefulProcessors.append(mask) }
    if let toolConstraint { statefulProcessors.append(toolConstraint) }
    let composedProcessor: (any LogitProcessor)? = statefulProcessors.isEmpty
      ? nil
      : (statefulProcessors.count == 1 ? statefulProcessors[0] : ChainedLogitProcessor(processors: statefulProcessors))
    let reusedTokens = resumed?.prefixTokens ?? 0
    let widths = NativeDraftWidthSink()
    var tokenObserver: (@Sendable (Int) -> Void)?
    if let endCounter {
      tokenObserver = { token in endCounter.didSample(token: MLXArray(Int32(token))) }
    }
    let promptSchedule = retainedSchedule ?? NativePromptSchedule.prefill(fixedSchedule, model: context.model,
      tokens: promptTokens.count, parameters: parameters.prefill, reused: resumed != nil,
      preservesFixedGrid: target.isHybridTarget)
    let iterator = try NativeDFlashIterator(prompt: promptTokens, target: target,
      drafter: drafter, sampling: NativeDFlashSampling(parameters: parameters, processor: composedProcessor),
      seed: sampling.seed, maxTokens: maximumTokens, pacing: pacing, failure: failure,
      prefillChunk: parameters.prefill.resolvedStepSize(), promptSchedule: promptSchedule,
      maximumProposals: boundedProposals, profile: profile, seeded: seeded, depthPolicy: target.depthPolicy,
      resumed: resumed, stage: stage, widthSink: widths, onToken: tokenObserver)
    let completion = try await serve(iterator: iterator, context: context, request: request, tools: tools,
      promptTokens: promptTokens, cachedPromptTokens: reusedTokens, id: id, telemetry: telemetry, widths: widths,
      failure: failure, splitter: splitter, reasoningControl: splitter != nil ? control : nil,
      onReasoning: onReasoning, onSnapshot: onSnapshot) { _ in
      profile?.report("\(label) proposals=\(proposals) replay=\(target.replaysRecurrenceOnly)")
      if let copy = copyDrafter?.copyStatistics {
        let report = "[orvlet-engine] dflash copyProposedTokens=\(copy.copyProposedTokens)"
          + " copyProposalLookupMs=\(copy.copyProposalLookupMs) copyProposalHits=\(copy.copyProposalHits)\n"
        try? FileHandle.standardError.write(contentsOf: Data(report.utf8))
      }
    }
    // Row 2978: only a completed turn stages its prompt, rewound to the prompt's end with
    // the checkpoints and feature rows the prefill recorded (inherited ones included).
    if let reuse, let admission, let stage, let layers = stage.layers, let end = stage.end,
      let features = stage.features, let row = stage.boundaryRow {
      let chunks = Array((inherited + stage.chunks).suffix(NativeRecurrentCheckpoints.retainedChunkCheckpoints))
      let checkpoints = NativeRecurrentCheckpoints(layers: layers, chunks: chunks, end: end)
      if checkpoints.rewindToEnd(target.cache),
        let boundary = NativePromptBoundaryRow(row.reshaped(1, 1, row.dim(1)),
          schedule: NativePromptSchedule(stage.schedule)) {
        _ = reuse.stage(admission: admission, key: reuseKey, partition: partition, prompt: promptTokens,
          cache: target.cache, boundary: boundary, recurrent: checkpoints,
          dflash: .init(features: features, featureStart: stage.featureStart))
      }
    }
    if !targetIdentity.isEmpty {
      let gateDuration = gateStart.duration(to: ContinuousClock.now).components
      let accepted = completion.draftUsage?.acceptedTokens ?? 0
      let proposed = accepted + (completion.draftUsage?.rejectedTokens ?? 0)
      NativeDraftSpeedGateRegistry.shared.recordDrafted(modelIdentity: targetIdentity, source: gateSource,
        outputTokens: completion.outputTokens,
        milliseconds: (Double(gateDuration.seconds) + Double(gateDuration.attoseconds) / 1e18) * 1_000,
        proposed: proposed, accepted: accepted)
      try? FileHandle.standardError.write(contentsOf: Data(
        ("[orvlet-engine] " + NativeDraftSpeedGateRegistry.shared.summary(modelIdentity: targetIdentity, source: gateSource) + "\n").utf8))
    }
    return completion
  }

  /// Streams one speculative iterator's tokens into a completion: tool protocol or raw text, stop
  /// sequences, the response bound and the draft usage. `finished` runs after the last token.
  /// Row 2205: with a `splitter`, chunk text is split into reasoning and answer exactly as the
  /// plain path splits it; reasoning streams through `onReasoning` and lands on the completion.
  static func serve<I: TokenIteratorProtocol>(iterator: consuming I, context: ModelContext, request: LocalInferenceRequest,
    tools: [[String: any Sendable]], promptTokens: [Int], cachedPromptTokens: Int = 0, id: String, telemetry: NativeDraftTelemetry,
    widths: NativeDraftWidthSink? = nil, failure: NativeDFlashFailure,
    splitter: ReasoningTextSplitter? = nil, reasoningControl: EngineReasoningControl? = nil,
    onReasoning: (@Sendable (String) async -> Void)? = nil,
    onSnapshot: @escaping @Sendable (String) async -> Void,
    finished: (inout LocalChatCompletion) -> Void) async throws -> LocalChatCompletion {
    let stream: (events: AsyncStream<Generation>, producer: Task<Void, Never>)
    if request.needsToolProtocol {
      stream = NativeGuardedToolStreamTask.make(promptTokenCount: promptTokens.count, modelConfiguration: context.configuration,
        tokenizer: context.tokenizer, iterator: iterator, tools: tools,
        startsInsideThinking: splitter?.mode == .reasoning, trackThinkingTags: splitter != nil)
    } else {
      stream = NativeSpeculativeRawTextTask.make(promptTokenCount: promptTokens.count, context: context, iterator: iterator)
    }
    let (events, producer) = stream
    let modelStops = request.needsToolProtocol ? [] : DedicatedMarkerCounter.textOnlyModelStopStrings(
      modelConfiguration: context.configuration, tokenizer: context.tokenizer
    ).sorted().filter { !request.stop.contains($0) }
    let stops = LocalStopSequences(request.stop + modelStops)
    return try await withTaskCancellationHandler {
      do {
        var text = "", reasoningText = "", splitter = splitter
        var calls: [LocalToolCall] = [], info: GenerateCompletionInfo?, stopped: String?
        for await event in events {
          try Task.checkCancellation()
          try NativeForwardFailureLatch.checkCurrent()
          if stopped != nil, case .info(let value) = event { info = value }
          guard stopped == nil else { continue }
          switch event {
          case .chunk(let delta):
            let answer: String
            if splitter != nil {
              let parts = splitter!.append(delta)
              if !parts.reasoning.isEmpty {
                reasoningText += parts.reasoning
                guard reasoningText.utf8.count <= LocalAPIRequest.maximumResponseBytes else { throw outputError("The model reasoning exceeds 4 MiB.") }
                await onReasoning?(reasoningText)
              }
              if splitter!.mode == .answer { reasoningControl?.finishReasoning() }
              answer = parts.content
            } else { answer = delta }
            text += answer
            if let match = stops.firstMatch(in: text) { text = match.prefix; stopped = match.sequence; producer.cancel() }
            guard text.utf8.count <= LocalAPIRequest.maximumResponseBytes else { throw outputError("The model response exceeds 4 MiB.") }
            await onSnapshot(stopped == nil ? stops.publishable(text) : text)
          case .toolCall(let call):
            guard calls.count < 64 else { throw outputError("The model proposed more than 64 tool calls.") }
            let data = try QwenXMLToolCallNormalizer.encodedArguments(for: call, format: context.configuration.toolCallFormat)
            guard let arguments = try? LocalAPIRequest.arguments(String(decoding: data, as: UTF8.self)) else {
              throw outputError("The model produced invalid tool arguments.")
            }
            calls.append(.init(id: call.id ?? "call_" + UUID().uuidString.replacingOccurrences(of: "-", with: ""),
              name: call.function.name, arguments: arguments))
          case .rejectedToolCall:
            throw outputError("The model produced an incomplete or malformed tool call. No tool from this turn was dispatched.")
          case .info(let value): info = value
          }
        }
        await producer.value
        try Task.checkCancellation()
        try NativeForwardFailureLatch.checkCurrent()
        if let error = failure.error { throw error }
        guard let info, info.stopReason != .cancelled || stopped != nil else { throw CancellationError() }
        guard calls.isEmpty || info.stopReason == .stop || stopped != nil else {
          throw outputError("Generation reached its limit before completing the tool turn. No tool was dispatched.")
        }
        telemetry.record(info.speculativeDecodingTelemetry)
        // Row 2979: a drafted turn logs the same one request line as every other generation path
        // (counts only; never prompt or response content).
        let counts = info.speculativeDecodingTelemetry
        try? FileHandle.standardError.write(contentsOf: Data(("[orvlet-engine] request: \(promptTokens.count) prompt tokens"
          + " (\(cachedPromptTokens) reused), draft accepted \(counts?.acceptedDraftTokenCount ?? 0)"
          + " of \(counts?.draftTokenCount ?? 0), \(info.generationTokenCount) output tokens\n").utf8))
        // A reasoning block still open at the end of the turn keeps its held text as reasoning.
        if splitter != nil, stopped == nil {
          let rest = splitter!.finish()
          reasoningText += rest.reasoning
          if !rest.reasoning.isEmpty { await onReasoning?(reasoningText) }
          if !rest.content.isEmpty {
            text += rest.content
            if let match = stops.firstMatch(in: text) { text = match.prefix; stopped = match.sequence }
            await onSnapshot(text)
          }
        }
        let finish = !calls.isEmpty ? "tool_calls" : stopped != nil ? "stop" : info.stopReason == .length ? "length" : "stop"
        var completion = LocalChatCompletion(text: text, promptTokens: promptTokens.count,
          outputTokens: info.generationTokenCount, finishReason: finish, toolCalls: calls,
          stopSequence: calls.isEmpty ? stopped.flatMap { request.stop.contains($0) ? $0 : nil } : nil,
          cachedPromptTokens: cachedPromptTokens)
        if !reasoningText.isEmpty { completion.reasoning = reasoningText }
        if let counts = info.speculativeDecodingTelemetry {
          completion.draftUsage = LocalDraftUsage(modelID: id,
            acceptedTokens: counts.acceptedDraftTokenCount, rejectedTokens: counts.rejectedDraftTokenCount,
            draftWidths: widths?.histogram ?? [:])
        }
        finished(&completion)
        try request.validateCompletion(completion)
        return completion
      } catch {
        producer.cancel(); await producer.value
        throw error
      }
    } onCancel: { producer.cancel() }
  }

  private static func outputError(_ message: String) -> CoreFailure { .init(code: "provider_failure", message: message) }
}
