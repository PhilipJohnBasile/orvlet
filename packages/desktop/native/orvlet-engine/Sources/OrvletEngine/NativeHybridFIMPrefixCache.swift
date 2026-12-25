// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// One hybrid Gated DeltaNet + full-attention prefix anchor (`specs/orvlet-engine-wisp2-mtp.md`).
/// Stores the exact prefix token IDs alongside compacted row-major recurrent states so stale-branch
/// pairing with rewritten full-attention KV entries is impossible.
struct NativeHybridFIMPrefixAnchor {
  var tokenIDs: ArraySlice<Int>
  let position: Int
  let recurrent: NativeRecurrentCheckpoints.Checkpoint
  var pinned: Bool
  var lastUsed: UInt64

  var bytes: UInt64 { recurrent.bytes }
}

/// Dedicated multi-anchor hybrid FIM prefix cache (`specs/orvlet-engine-wisp2-mtp.md`).
///
/// Completely isolated from chat `NativePromptReuse` so editor ghost-text completions never evict
/// an agent's conversation cache. Holds ONE live append-only hybrid cache (`MambaCache` + full-
/// attention `KVCacheSimple` / `NativeHalfPrecisionKVCache`), the cached prompt tokens, optional
/// lease-bounded target hidden rows `[1, L, H]` for MTP priming, and up to `maxAnchors` compacted
/// recurrent snapshots recorded every `anchorStride` (default 64) tokens plus an optional pinned
/// structural FIM/repo boundary.
final class NativeHybridFIMPrefixCache: @unchecked Sendable {
  static let defaultMaxAnchors = 16
  static let defaultAnchorStride = 64

  struct Admission: Sendable {
    fileprivate let startedAt: UInt64
  }

  struct Taken {
    let cache: [KVCache]
    let recurrentLayers: [Int]
    let reusedTokens: Int
    let retainedHidden: MLXArray?
    let inheritedAnchors: [NativeHybridFIMPrefixAnchor]
  }

  struct Stats: Sendable, Equatable {
    let retainedTokens: Int
    let anchorCount: Int
    let requests: Int
    let hits: Int
    let misses: Int
    let reusedTokens: Int
    let promptTokens: Int
    let lastReusedTokens: Int
  }

  private struct Entry {
    let key: String
    let tokens: [Int]
    let cache: [KVCache]
    let recurrentLayers: [Int]
    var anchors: [NativeHybridFIMPrefixAnchor]
    let retainedHidden: MLXArray?
    let lease: NativeMemoryLease
    var interiorLease: NativeMemoryLease?
  }

  private struct Staged {
    let key: String
    let tokens: [Int]
    let cache: [KVCache]
    let recurrentLayers: [Int]
    let anchors: [NativeHybridFIMPrefixAnchor]
    let retainedHidden: MLXArray?
    let overheadBytes: UInt64
  }

  let maxAnchors: Int
  let anchorStride: Int

  private let lock = NSLock()
  private var entry: Entry?
  private var staged: Staged?
  private var pendingAdmission: Admission?
  private var generation: UInt64 = 0
  private var clearedAt: UInt64 = 0
  private var accessClock: UInt64 = 0
  private var requests = 0
  private var hits = 0
  private var misses = 0
  private var reusedTokensTotal = 0
  private var promptTokensTotal = 0
  private var lastReused = 0

  init(maxAnchors: Int = defaultMaxAnchors, anchorStride: Int = defaultAnchorStride) {
    self.maxAnchors = max(2, maxAnchors)
    self.anchorStride = max(1, anchorStride)
  }

  var stats: Stats {
    lock.withLock {
      Stats(
        retainedTokens: entry?.tokens.count ?? 0,
        anchorCount: entry?.anchors.count ?? 0,
        requests: requests,
        hits: hits,
        misses: misses,
        reusedTokens: reusedTokensTotal,
        promptTokens: promptTokensTotal,
        lastReusedTokens: lastReused
      )
    }
  }

  /// Detects a structural FIM/repo pin position inside `promptTokens` (immediately after the
  /// structural boundary token) so the immutable repo/file prefix stays pinned against LRU
  /// eviction while cursor-adjacent 64-token anchors slide.
  static func detectPinnedBoundary(promptTokens: [Int], tokenizer: any Tokenizer) -> Int? {
    guard promptTokens.count >= 2 else { return nil }
    // In Wisp-2 SPM prompts (`<|repo_name|>...<|file_sep|>...<|fim_suffix|>...<|fim_prefix|>...<|fim_middle|>`),
    // `<|fim_prefix|>` marks the end of the shared repo + suffix prefix; in PSM repo-context prompts,
    // the last `<|file_sep|>` marks the end of the shared repo context.
    if let fimPrefixID = tokenizer.convertTokenToId("<|fim_prefix|>"),
      let index = promptTokens.lastIndex(of: fimPrefixID),
      index > 0, index + 1 < promptTokens.count
    {
      return index + 1
    }
    if let fileSepID = tokenizer.convertTokenToId("<|file_sep|>"),
      let index = promptTokens.lastIndex(of: fileSepID),
      index > 0, index + 1 < promptTokens.count
    {
      return index + 1
    }
    if let fimSuffixID = tokenizer.convertTokenToId("<|fim_suffix|>"),
      let index = promptTokens.lastIndex(of: fimSuffixID),
      index > 0, index + 1 < promptTokens.count
    {
      return index + 1
    }
    return nil
  }

  func begin() -> Admission {
    lock.withLock {
      generation &+= 1
      let admission = Admission(startedAt: generation)
      pendingAdmission = admission
      staged = nil
      lastReused = 0
      return admission
    }
  }

  /// Claims the live hybrid cache rewound to the deepest verified matching anchor strictly shorter
  /// than `promptTokens.count`, leaving at least one suffix token for boundary evaluation and MTP
  /// verify-state emission. Drops all descendant anchors past the matched anchor.
  func take(
    admission: Admission,
    key: String,
    promptTokens: [Int],
    requireHidden: Bool,
    hiddenLeaseBytes: Int = NativeMTPPromptReusePlan.leaseBytes()
  ) -> Taken? {
    lock.withLock {
      guard pendingAdmission?.startedAt == admission.startedAt, !promptTokens.isEmpty else { return nil }
      let current = entry
      entry = nil
      requests += 1
      promptTokensTotal += promptTokens.count

      guard let current, current.key == key, !current.cache.isEmpty, !current.tokens.isEmpty,
        let layers = NativeRecurrentCheckpoints.recurrentLayers(current.cache),
        layers == current.recurrentLayers,
        let faOffset = NativeRecurrentCheckpoints.attentionPosition(current.cache, layers: layers)
      else {
        misses += 1
        return nil
      }

      let lcp = Self.longestCommonPrefix(current.tokens, promptTokens)
      let maxAllowedPosition = min(lcp, min(faOffset, promptTokens.count - 1))
      guard maxAllowedPosition > 0 else {
        misses += 1
        return nil
      }

      if !requireHidden, !current.anchors.contains(where: { $0.position == maxAllowedPosition }),
        let experiment = NativeHybridReuseExperiment.current,
        experiment.replay(current.cache, layers: layers, tokens: promptTokens, position: maxAllowedPosition) {
        hits += 1
        reusedTokensTotal += maxAllowedPosition
        lastReused = maxAllowedPosition
        return Taken(cache: current.cache, recurrentLayers: layers, reusedTokens: maxAllowedPosition,
          retainedHidden: nil, inheritedAnchors: current.anchors.filter { $0.position < maxAllowedPosition })
      }

      // Search deepest-first with strict token-identity validation.
      var matchedIndex: Int?
      for index in current.anchors.indices.reversed() {
        let anchor = current.anchors[index]
        guard anchor.position > 0, anchor.position <= maxAllowedPosition else { continue }
        guard anchor.tokenIDs.count == anchor.position,
          anchor.tokenIDs.elementsEqual(promptTokens.prefix(anchor.position))
        else { continue }
        if requireHidden {
          guard let hidden = current.retainedHidden,
            hidden.ndim == 3, hidden.dim(0) == 1, hidden.dim(1) >= anchor.position, hidden.dim(2) > 0
          else { continue }
          let totalElements = max(1, hidden.dim(0) * hidden.dim(1) * hidden.dim(2))
          let elementBytes = max(1, hidden.nbytes / totalElements)
          let (needed, overflow) = anchor.position.multipliedReportingOverflow(by: hidden.dim(2) * elementBytes)
          if overflow || needed > hiddenLeaseBytes { continue }
        }
        matchedIndex = index
        break
      }

      guard let matchedIndex else {
        misses += 1
        return nil
      }

      let anchor = current.anchors[matchedIndex]
      guard NativeRecurrentCheckpoints.restore(current.cache, layers: layers, to: anchor.recurrent),
        current.cache.allSatisfy({ $0.offset == anchor.position })
      else {
        misses += 1
        return nil
      }

      // Invalidate every descendant anchor strictly past anchor.position before writing new tokens.
      var inherited = current.anchors.filter { $0.position <= anchor.position }
      accessClock &+= 1
      if let lastIndex = inherited.lastIndex(where: { $0.position == anchor.position }) {
        inherited[lastIndex].lastUsed = accessClock
      }

      let slicedHidden: MLXArray? = current.retainedHidden.flatMap { hidden in
        guard hidden.ndim == 3, hidden.dim(0) == 1, hidden.dim(1) >= anchor.position else { return nil }
        return hidden[0..., 0 ..< anchor.position, 0...]
      }

      hits += 1
      reusedTokensTotal += anchor.position
      lastReused = anchor.position
      return Taken(
        cache: current.cache,
        recurrentLayers: layers,
        reusedTokens: anchor.position,
        retainedHidden: slicedHidden,
        inheritedAnchors: inherited
      )
    }
  }

  /// Rewinds `cache` back to `promptTokens.count` using `endAnchor` and stages the updated
  /// multi-anchor bundle for `commit(reserve:)`.
  @discardableResult
  func stage(
    admission: Admission,
    key: String,
    promptTokens: [Int],
    cache: [KVCache],
    recurrentLayers: [Int],
    anchors: [NativeHybridFIMPrefixAnchor],
    endAnchor: NativeHybridFIMPrefixAnchor,
    retainedHidden: MLXArray?
  ) -> Bool {
    lock.withLock {
      guard pendingAdmission?.startedAt == admission.startedAt,
        clearedAt <= admission.startedAt,
        !promptTokens.isEmpty,
        endAnchor.position == promptTokens.count,
        endAnchor.tokenIDs.elementsEqual(promptTokens),
        NativeRecurrentCheckpoints.restore(cache, layers: recurrentLayers, to: endAnchor.recurrent),
        cache.allSatisfy({ $0.offset == promptTokens.count })
      else {
        staged = nil
        return false
      }

      let normalizedAnchors = Self.normalizedAnchors(
        anchors + [endAnchor],
        maxAnchors: maxAnchors,
        promptLength: promptTokens.count,
        clock: &accessClock
      )
      let validHidden: MLXArray? = retainedHidden.flatMap { hidden in
        guard hidden.ndim == 3, hidden.dim(0) == 1, hidden.dim(1) == promptTokens.count else { return nil }
        return hidden
      }
      var overhead: UInt64 = 0
      for anchor in normalizedAnchors where anchor.position < promptTokens.count {
        overhead &+= anchor.bytes
      }
      if let validHidden {
        overhead &+= UInt64(validHidden.nbytes)
      }
      staged = Staged(
        key: key,
        tokens: promptTokens,
        cache: cache,
        recurrentLayers: recurrentLayers,
        anchors: normalizedAnchors,
        retainedHidden: validHidden,
        overheadBytes: overhead
      )
      return true
    }
  }

  /// Commits the staged multi-anchor cache under a governor memory lease. Drops cleanly if
  /// cleared mid-turn or if the governor refuses the lease.
  @discardableResult
  func commit(reserve: (Int, UInt64) throws -> NativeMemoryLease) -> Bool {
    lock.withLock {
      defer {
        staged = nil
        pendingAdmission = nil
      }
      guard let staged else { return false }
      if let pendingAdmission, clearedAt > pendingAdmission.startedAt {
        return false
      }
      let interiorBytes = staged.anchors.filter { !$0.pinned && $0.position < staged.tokens.count }
        .reduce(UInt64(0)) { $0 + $1.bytes }
      let lease: NativeMemoryLease
      let interiorLease: NativeMemoryLease?
      do {
        lease = try reserve(staged.tokens.count, staged.overheadBytes - interiorBytes)
        // A zero-token reservation charges only the evictable snapshots.
        interiorLease = interiorBytes > 0 ? try reserve(0, interiorBytes) : nil
      } catch {
        return false
      }
      entry = Entry(
        key: staged.key,
        tokens: staged.tokens,
        cache: staged.cache,
        recurrentLayers: staged.recurrentLayers,
        anchors: staged.anchors,
        retainedHidden: staged.retainedHidden,
        lease: lease,
        interiorLease: interiorLease
      )
      return true
    }
  }

  func discardRunning() {
    lock.withLock {
      staged = nil
      pendingAdmission = nil
    }
  }

  @discardableResult
  func clear() -> (cleared: Int, tokens: Int) {
    lock.withLock {
      generation &+= 1
      clearedAt = generation
      staged = nil
      guard let current = entry else { return (0, 0) }
      entry = nil
      return (1, current.tokens.count)
    }
  }

  func takeForWipe() -> (cleared: Int, tokens: Int, removed: [[KVCache]], inUse: Bool) {
    lock.withLock {
      generation &+= 1
      clearedAt = generation
      staged = nil
      let inUse = pendingAdmission != nil
      guard let current = entry else { return (0, 0, [], false) }
      entry = nil
      var carriers: [[KVCache]] = [current.cache]
      for anchor in current.anchors {
        carriers.append(anchor.recurrent.storedStates.map { state -> KVCache in
          let carrier = ArraysCache(size: state.count)
          carrier.state = state
          return carrier
        })
      }
      if let hidden = current.retainedHidden {
        let carrier = ArraysCache(size: 1)
        carrier.state = [hidden]
        carriers.append([carrier])
      }
      return (1, current.tokens.count, carriers, inUse)
    }
  }

  @discardableResult
  func releaseForMemoryPressure(level: EngineMemoryPressureLevel) -> (cleared: Int, bytes: UInt64) {
    lock.withLock {
      switch level {
      case .normal:
        return (0, 0)
      case .warning:
        guard let freed = entry?.interiorLease?.bytes, let end = entry?.tokens.count else { return (0, 0) }
        entry?.anchors.removeAll { !$0.pinned && $0.position < end }
        entry?.interiorLease = nil
        return (0, freed)
      case .critical:
        generation &+= 1
        clearedAt = generation
        staged = nil
        guard let current = entry else { return (0, 0) }
        let bytes = current.lease.bytes + (current.interiorLease?.bytes ?? 0)
        entry = nil
        return (1, bytes)
      }
    }
  }

  private static func longestCommonPrefix(_ lhs: [Int], _ rhs: [Int]) -> Int {
    let limit = min(lhs.count, rhs.count)
    var index = 0
    while index < limit && lhs[index] == rhs[index] {
      index += 1
    }
    return index
  }

  private static func normalizedAnchors(
    _ raw: [NativeHybridFIMPrefixAnchor],
    maxAnchors: Int,
    promptLength: Int,
    clock: inout UInt64
  ) -> [NativeHybridFIMPrefixAnchor] {
    var byPosition: [Int: NativeHybridFIMPrefixAnchor] = [:]
    var latestPinnedPosition: Int?
    for var anchor in raw {
      guard anchor.position > 0, anchor.position <= promptLength else { continue }
      clock = max(clock, anchor.lastUsed)
      if anchor.lastUsed == 0 {
        clock &+= 1
        anchor.lastUsed = clock
      }
      if anchor.pinned {
        latestPinnedPosition = anchor.position
      }
      byPosition[anchor.position] = anchor
    }
    // Keep only the latest single structural pin so stale pins never starve active anchors.
    if let pinnedPos = latestPinnedPosition {
      for pos in byPosition.keys {
        byPosition[pos]?.pinned = (pos == pinnedPos)
      }
    }
    var sorted = byPosition.values.sorted { $0.position < $1.position }
    while sorted.count > maxAnchors {
      guard let victimIndex = sorted.enumerated()
        .filter({ !$0.element.pinned && $0.element.position != promptLength })
        .min(by: { $0.element.lastUsed < $1.element.lastUsed })?.offset
      else { break }
      sorted.remove(at: victimIndex)
    }
    return sorted
  }
}

/// Multi-anchor hybrid FIM prefill boundary (`specs/orvlet-engine-wisp2-mtp.md`).
///
/// Walks uncached delta tokens in `anchorStride` (default 64) segments (splitting at any detected
/// structural pin boundary), captures compacted `MambaCache` anchors at each stride/pin/prompt-end
/// position, assembles full `[1, prompt.count, H]` hidden rows for MTP priming, and keeps cold and
/// warm chunk edges aligned to the same 64-token grid.
final class NativeHybridFIMPrefillBoundary:
  Module, LanguageModel, OrvletRowBatchTarget, OrvletMTPQwenTargetSource,
  SpeculativeCacheRewindModel, OrvletMTPPromptHiddenOnAnySchedule
{
  private let base: any LanguageModel
  let promptTokens: [Int]
  let recurrentLayers: [Int]
  let reusedPositions: Int
  let anchorStride: Int
  let pinnedPosition: Int?
  private let emitHidden: Bool
  private let keepEmitting: Bool
  private let requiresSharedKV: Bool
  private let retainedHidden: MLXArray?
  private let inheritedAnchors: [NativeHybridFIMPrefixAnchor]
  private let capturePositions: Set<Int>
  private let compression: [Int: NativeHybridReuseExperiment.HeadSelection]

  private(set) var capturedAnchors: [NativeHybridFIMPrefixAnchor] = []
  private(set) var endAnchor: NativeHybridFIMPrefixAnchor?
  private(set) var capturedHidden: MLXArray?
  private(set) var promptForwardedTokens = 0

  var orvletUnwrappedTarget: any LanguageModel { base }
  var orvletEmitsPromptHiddenOnAnySchedule: Bool { true }

  init(
    _ base: any LanguageModel,
    promptTokens: [Int],
    recurrentLayers: [Int],
    reusedPositions: Int,
    anchorStride: Int = NativeHybridFIMPrefixCache.defaultAnchorStride,
    maxAnchors: Int = NativeHybridFIMPrefixCache.defaultMaxAnchors,
    pinnedPosition: Int? = nil,
    inheritedAnchors: [NativeHybridFIMPrefixAnchor] = [],
    emitHidden: Bool = false,
    keepEmitting: Bool = false,
    requiresSharedKV: Bool = false,
    retainedHidden: MLXArray? = nil
  ) {
    self.base = base
    compression = NativeHybridReuseExperiment.current?.compression
      ?? NativeHybridReuseExperiment(model: base, policy: .exactCheckpoint)?.compression ?? [:]
    self.promptTokens = promptTokens
    self.recurrentLayers = recurrentLayers
    self.reusedPositions = reusedPositions
    self.anchorStride = max(1, anchorStride)
    self.pinnedPosition = pinnedPosition
    // Decide which snapshots survive before copying any recurrent state.
    let end = promptTokens.count
    var positions: Set<Int> = [end]
    let inherited = inheritedAnchors.filter { $0.position <= reusedPositions }
    let pin = pinnedPosition ?? inherited.last(where: { $0.pinned })?.position
    if let pin, pin > reusedPositions || inherited.contains(where: { $0.position == pin }) {
      positions.insert(pin)
    }
    let limit = max(2, maxAnchors)
    let stride = max(1, anchorStride)
    var position = (max(0, end - 1) / stride) * stride
    while position > reusedPositions && positions.count < limit {
      positions.insert(position)
      position -= stride
    }
    for anchor in inherited.sorted(by: { $0.lastUsed > $1.lastUsed }) where positions.count < limit {
      positions.insert(anchor.position)
    }
    self.capturePositions = positions
    self.inheritedAnchors = inherited.filter { positions.contains($0.position) }.map { prior in
      var anchor = prior
      anchor.pinned = anchor.position == pin
      anchor.tokenIDs = promptTokens.prefix(anchor.position)
      return anchor
    }
    self.emitHidden = emitHidden
    self.keepEmitting = keepEmitting
    self.requiresSharedKV = requiresSharedKV
    self.retainedHidden = retainedHidden
    super.init()
  }

  func prepare(
    _ input: LMInput,
    cache: [KVCache],
    state: LMOutput.State?,
    prefill: PrefillParameters
  ) throws -> PrepareResult {
    try MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
      try prepareMultiAnchor(input, cache: cache, state: state, prefill: prefill)
    }
  }

  private func prepareMultiAnchor(
    _ input: LMInput,
    cache: [KVCache],
    state: LMOutput.State?,
    prefill: PrefillParameters
  ) throws -> PrepareResult {
    let total = promptTokens.count
    guard total > 0, reusedPositions >= 0, reusedPositions < total else {
      throw CoreFailure(code: "provider_failure", message: "Invalid hybrid FIM prefix boundary range.")
    }
    let deltaTokens: LMInput.Text
    if input.text.tokens.size == total {
      deltaTokens = reusedPositions > 0 ? input.text[reusedPositions...] : input.text
    } else if input.text.tokens.size == total - reusedPositions {
      deltaTokens = input.text
    } else {
      throw CoreFailure(code: "provider_failure", message: "Hybrid FIM prefix input length does not match prompt.")
    }

    var carried = state
    if emitHidden {
      var seeded = carried ?? LMOutput.State()
      seeded[mtpEmitFlagKey] = true
      carried = seeded
    }

    var hiddenParts: [MLXArray] = []
    var hiddenComplete = emitHidden
    if emitHidden {
      if reusedPositions == 0 {
        if retainedHidden != nil { hiddenComplete = false }
      } else if let retainedHidden, retainedHidden.ndim == 3, retainedHidden.dim(1) == reusedPositions {
        hiddenParts.append(retainedHidden)
      } else {
        hiddenComplete = false
      }
    }

    var anchors = inheritedAnchors
    var lastLogits: MLXArray?
    var cursor = reusedPositions
    var deltaOffset = 0
    var localClock = anchors.map(\.lastUsed).max() ?? 0

    try withPreparedCache(cache, lengths: deltaTokens.sequenceLengths) {
      while cursor < total {
        try Task.checkCancellation()
        var next = min(total, ((cursor / anchorStride) + 1) * anchorStride)
        if let pin = pinnedPosition, cursor < pin, pin < next {
          next = pin
        }
        let count = next - cursor
        let piece = deltaTokens[text: .newAxis, deltaOffset ..< (deltaOffset + count)]
        let result = base(piece, cache: cache.isEmpty ? nil : cache, state: carried)
        carried = result.state
        lastLogits = result.logits

        if emitHidden {
          if let rows = result.state?[mtpLastHiddenStatesKey], rows.ndim == 3, rows.dim(1) >= count {
            hiddenParts.append(rows[0..., 0 ..< count, 0...])
          } else {
            hiddenComplete = false
          }
        }

        cursor = next
        deltaOffset += count

        let isPin = pinnedPosition == cursor
        let isEnd = cursor == total
        if capturePositions.contains(cursor) {
          if let rawCheckpoint = NativeRecurrentCheckpoints.capture(cache, layers: recurrentLayers, position: cursor) {
            let compacted = NativeRecurrentCheckpoints.compacted(rawCheckpoint)
            localClock &+= 1
            let anchor = NativeHybridFIMPrefixAnchor(
              tokenIDs: promptTokens.prefix(cursor),
              position: cursor,
              recurrent: isEnd ? compacted : NativeRecurrentCheckpoints.compress(
                compacted, layers: recurrentLayers, selections: compression),
              pinned: isPin,
              lastUsed: localClock
            )
            anchors.removeAll { $0.position == cursor }
            anchors.append(anchor)
            if isEnd {
              endAnchor = anchor
            }
          }
        }
        prefill.progress?(deltaOffset, total - reusedPositions)
      }
    }

    promptForwardedTokens = deltaOffset
    capturedAnchors = anchors

    guard let logits = lastLogits else {
      throw CoreFailure(code: "provider_failure", message: "Hybrid FIM prefill produced no logits.")
    }

    var outState = carried
    if emitHidden, hiddenComplete, hiddenParts.reduce(0, { $0 + $1.dim(1) }) == total {
      let full = hiddenParts.count == 1 ? hiddenParts[0] : concatenated(hiddenParts, axis: 1)
      capturedHidden = full
      if keepEmitting {
        var nextState = outState ?? LMOutput.State()
        nextState[mtpEmitFlagKey] = true
        nextState[mtpLastHiddenStatesKey] = full
        if !requiresSharedKV, nextState[mtpSharedKVStatesKey] == nil {
          nextState[mtpSharedKVStatesKey] = [:]
          nextState[mtpSharedKVSourceIndicesKey] = [:]
        }
        outState = nextState
      } else if var settled = outState {
        settled[mtpEmitFlagKey] = false
        settled[mtpLastHiddenStatesKey] = nil
        settled[mtpSharedKVStatesKey] = nil
        settled[mtpSharedKVSourceIndicesKey] = nil
        outState = settled
      }
    } else if emitHidden && !keepEmitting, var settled = outState {
      settled[mtpEmitFlagKey] = false
      settled[mtpLastHiddenStatesKey] = nil
      settled[mtpSharedKVStatesKey] = nil
      settled[mtpSharedKVSourceIndicesKey] = nil
      outState = settled
    }

    return .logits(LMOutput(logits: logits, state: outState))
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    base(input, cache: cache, state: state)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try base.newCache(parameters: parameters)
  }

  func orvletMTPEmbeddingAndHead() -> (Embedding, Linear?)? {
    (base as? any OrvletMTPQwenTargetSource)?.orvletMTPEmbeddingAndHead()
  }

  var maximumNativeTargetCacheRewind: Int {
    (base as? any SpeculativeCacheRewindModel)?.maximumNativeTargetCacheRewind ?? 0
  }
}
