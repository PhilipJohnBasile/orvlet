// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Exact 48-visit speculative rollback carrier for Thinking Machines Inkling-2-Mini
// (`specs/orvlet-engine-inkling-family.md`):
// - 40 sliding-window KV caches (`Inkling2SlidingKVCache`) sized at `windowSize + rollbackSlack`
//   so rewinding `r = M - 1 - a` rejected draft tokens never loses previously evicted window entries,
//   while emitting exact per-slot token positions `kPos` even after ring wrap and rollback.
// - 8 global KV caches (`KVCacheSimple`) trimmed by `r`.
// - 192 short-convolution streams (`Inkling2ConvStreamCache`, 48 visits x 4 streams) that stash
//   their `(kernelSize - 1 + M)`-token verify window `xp` and re-slice
//   `xp[:, (a + 1) ..< (a + 1 + kernelSize - 1), :]` on commit/rollback.
// - `AttnRes` boundary invariant verification (depth blocks are purely intra-position).

import Foundation
import MLX
import MLXLMCommon

// MARK: - Sliding-Window Ring KV Cache with Rollback Slack

/// Periodic-shift chronological sliding-window KV cache for Inkling-2 SWA layers.
///
/// Retains up to `ringCapacity = windowSize + rollbackSlack` entries inside a chronological
/// buffer of capacity `ringCapacity + shiftStep`, compacting once every `shiftStep` tokens.
/// Rewinding up to `rollbackSlack` rejected draft tokens steps `tail` and `offset` backward in
/// `O(1)` without losing any entry within the active `windowSize` horizon.
///
/// Every `update(keys:values:)` returns a single contiguous chronological slice (`isRing == false`,
/// length `<= windowSize` for `L == 1` and `<= windowSize + L - 1` for `L > 1`), keeping all 40
/// SWA layers on zero-K5 Fast Path A at every context length (1K–1M), while `var state` returns
/// chronological `[keys, values]` in `O(1)` without per-token wrap concatenation.
final class Inkling2SlidingKVCache: KVCache, CustomDebugStringConvertible {
  let windowSize: Int
  let rollbackSlack: Int
  var ringCapacity: Int { windowSize + rollbackSlack }
  var offset: Int = 0

  private struct VerifyRestorePoint {
    let keys: MLXArray?
    let values: MLXArray?
    let head: Int
    let tail: Int
    let offset: Int
    let lastReturnedLength: Int
  }

  private let allocStep: Int
  private let shiftStep: Int
  private var maxBufferCapacity: Int { ringCapacity + shiftStep }
  private var keys: MLXArray?
  private var values: MLXArray?
  private var head: Int = 0
  private var tail: Int = 0
  private var lastReturnedLength: Int = 0
  private var verifyRestorePoint: VerifyRestorePoint?

  var hasPendingVerifyRestorePoint: Bool { verifyRestorePoint != nil }

  func beginVerifyRestorePoint() {
    verifyRestorePoint = VerifyRestorePoint(
      keys: keys,
      values: values,
      head: head,
      tail: tail,
      offset: offset,
      lastReturnedLength: lastReturnedLength)
  }

  func clearVerifyRestorePoint() {
    verifyRestorePoint = nil
  }

  /// Losslessly restores the exact pre-verify buffer/cursor state when a speculative verify block
  /// is aborted, even if periodic shift compaction ran during the verify forward.
  func abortVerifyToRestorePoint(fallbackPreVerifyOffset: Int? = nil) {
    if let saved = verifyRestorePoint {
      self.keys = saved.keys
      self.values = saved.values
      self.head = saved.head
      self.tail = saved.tail
      self.offset = saved.offset
      self.lastReturnedLength = saved.lastReturnedLength
      self.verifyRestorePoint = nil
      return
    }
    if let pre = fallbackPreVerifyOffset, offset > pre {
      _ = trim(offset - pre)
    }
  }

  init(windowSize: Int, rollbackSlack: Int = 32, step: Int = 256) {
    precondition(windowSize > 0, "Inkling2SlidingKVCache requires windowSize > 0")
    precondition(rollbackSlack >= 0, "Inkling2SlidingKVCache requires rollbackSlack >= 0")
    self.windowSize = windowSize
    self.rollbackSlack = rollbackSlack
    self.allocStep = max(1, step)
    self.shiftStep = max(64, min(256, windowSize))
  }

  var maxSize: Int? { windowSize }

  func innerState() -> [MLXArray] {
    [keys, values].compactMap { $0 }
  }

  var isTrimmable: Bool {
    offset <= rollbackSlack
  }

  func isTrimmable(after positions: Int) -> Bool {
    positions <= rollbackSlack
  }

  /// Captures the exact chronological live window (`<= ringCapacity`) and absolute logical `offset`
  /// for universal prefix checkpointing (never resets `offset` to local window length).
  func capturePromptWindowSnapshot() -> (keys: MLXArray?, values: MLXArray?, offset: Int) {
    guard let (k, v) = chronologicalKeysValues() else {
      return (nil, nil, offset)
    }
    return (k, v, offset)
  }

  /// Restores a chronological live window snapshot while preserving the exact absolute `offset`
  /// and periodic-shift headroom layout so Fast Path A remains active immediately on resume.
  func restorePromptWindowSnapshot(keys newKeys: MLXArray?, values newValues: MLXArray?, offset targetOffset: Int) -> Bool {
    guard targetOffset >= 0 else { return false }
    if newKeys == nil && newValues == nil {
      guard targetOffset == 0 else { return false }
      self.keys = nil
      self.values = nil
      self.head = 0
      self.tail = 0
      self.offset = 0
      self.lastReturnedLength = 0
      self.verifyRestorePoint = nil
      return true
    }
    guard let k = newKeys, let v = newValues,
      k.ndim == 4, v.ndim == 4,
      k.dim(0) == v.dim(0), k.dim(1) == v.dim(1), k.dim(2) == v.dim(2) else { return false }
    let len = k.dim(2)
    guard len > 0, len <= ringCapacity, len <= targetOffset else { return false }
    self.keys = k
    self.values = v
    self.head = 0
    self.tail = len
    self.offset = targetOffset
    self.lastReturnedLength = len
    self.verifyRestorePoint = nil
    return true
  }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    let win = windowSize ?? self.windowSize
    if n > 1 {
      return .array(createCausalMask(n: n, offset: min(win - 1, liveEntryCount), windowSize: win))
    }
    return .none
  }

  /// Number of currently live cached token entries (`<= ringCapacity`).
  var liveEntryCount: Int { max(0, tail - head) }

  /// Returns all currently live cached `(keys, values)` in chronological order (oldest -> newest)
  /// as an `O(1)` slice with zero concatenation.
  func chronologicalKeysValues() -> (MLXArray, MLXArray)? {
    guard let keys, let values, tail > head else { return nil }
    return (
      keys[.ellipsis, head ..< tail, 0...],
      values[.ellipsis, head ..< tail, 0...]
    )
  }

  func update(keys newKeys: MLXArray, values newValues: MLXArray) -> (MLXArray, MLXArray) {
    let B = newKeys.dim(0)
    let H = newKeys.dim(1)
    let L = newKeys.dim(2)
    let Dk = newKeys.dim(3)
    let Dv = newValues.dim(3)
    let keepCapacity = ringCapacity

    // Large multi-token prefill chunk: return full chronological history + chunk for this forward,
    // and retain trailing `keepCapacity` entries plus `shiftStep` headroom for subsequent decode.
    if L >= keepCapacity {
      let fullK: MLXArray
      let fullV: MLXArray
      if let (prevK, prevV) = chronologicalKeysValues() {
        fullK = concatenated([prevK, newKeys], axis: 2)
        fullV = concatenated([prevV, newValues], axis: 2)
      } else {
        fullK = newKeys
        fullV = newValues
      }
      let total = fullK.dim(2)
      let keepLen = min(total, keepCapacity)
      let keptK = fullK[.ellipsis, (total - keepLen)..., 0...]
      let keptV = fullV[.ellipsis, (total - keepLen)..., 0...]
      self.keys = concatenated([keptK, MLXArray.zeros([B, H, shiftStep, Dk], dtype: newKeys.dtype)], axis: 2)
      self.values = concatenated([keptV, MLXArray.zeros([B, H, shiftStep, Dv], dtype: newValues.dtype)], axis: 2)
      self.head = 0
      self.tail = keepLen
      self.offset += L
      self.lastReturnedLength = total
      return (fullK, fullV)
    }

    // Ensure backing chronological buffer exists and can fit `tail + L`.
    if self.keys == nil {
      let targetCap = min(maxBufferCapacity, max(L, allocStep))
      self.keys = MLXArray.zeros([B, H, targetCap, Dk], dtype: newKeys.dtype)
      self.values = MLXArray.zeros([B, H, targetCap, Dv], dtype: newValues.dtype)
      self.head = 0
      self.tail = 0
    } else if let curK = self.keys, let curV = self.values {
      let cap = curK.dim(2)
      if tail + L > cap {
        if tail + L <= maxBufferCapacity {
          let needed = tail + L
          let grown = min(maxBufferCapacity, max(needed, ((needed + allocStep - 1) / allocStep) * allocStep))
          let padLen = grown - cap
          if padLen > 0 {
            self.keys = concatenated([curK, MLXArray.zeros([B, H, padLen, Dk], dtype: curK.dtype)], axis: 2)
            self.values = concatenated([curV, MLXArray.zeros([B, H, padLen, Dv], dtype: curV.dtype)], axis: 2)
          }
        } else {
          // Periodic shift (once per `shiftStep` tokens): compact trailing `keepCapacity` entries
          // to offset 0 and append fresh `max(shiftStep, L)` headroom.
          let keep = min(tail - head, keepCapacity)
          let headroom = max(shiftStep, L)
          if keep > 0 {
            let keptK = curK[.ellipsis, (tail - keep) ..< tail, 0...]
            let keptV = curV[.ellipsis, (tail - keep) ..< tail, 0...]
            self.keys = concatenated([keptK, MLXArray.zeros([B, H, headroom, Dk], dtype: curK.dtype)], axis: 2)
            self.values = concatenated([keptV, MLXArray.zeros([B, H, headroom, Dv], dtype: curV.dtype)], axis: 2)
          } else {
            let freshCap = max(maxBufferCapacity, L)
            self.keys = MLXArray.zeros([B, H, freshCap, Dk], dtype: curK.dtype)
            self.values = MLXArray.zeros([B, H, freshCap, Dv], dtype: curV.dtype)
          }
          self.head = 0
          self.tail = keep
        }
      }
    }

    self.keys![.ellipsis, tail ..< (tail + L), 0...] = newKeys
    self.values![.ellipsis, tail ..< (tail + L), 0...] = newValues
    tail += L
    offset += L
    head = max(head, tail - keepCapacity)

    // Return ONLY the active chronological visible window (`<= windowSize` for L==1,
    // `<= windowSize + L - 1` for L>1) so every SWA decode step hits Fast Path A (0 K5 launches).
    let visibleLimit = windowSize + L - 1
    let visStart = max(head, tail - visibleLimit)
    lastReturnedLength = tail - visStart
    return (
      self.keys![.ellipsis, visStart ..< tail, 0...],
      self.values![.ellipsis, visStart ..< tail, 0...]
    )
  }

  /// Exact logical token position for each key slot `0 ..< returnedLength` returned by the most
  /// recent `update(keys:values:)`. Always chronological (`kPos[j] = offset - returnedLength + j`).
  func keyPositions(forReturnedLength returnedLength: Int) -> MLXArray {
    MLXArray(0 ..< Int32(returnedLength)) + Int32(offset - returnedLength)
  }

  /// O(1) geometry descriptor for attention dispatch (`isRing` is always `false`).
  func ringMaskGeometry(forReturnedLength returnedLength: Int) -> (isRing: Bool, writeCursor: Int, validCount: Int) {
    (false, 0, returnedLength)
  }

  /// Advances `offset` without writing evicted prefix entries (used when pre-slicing long prompt
  /// histories to the trailing `windowSize` tokens before projecting SWA context KV rows).
  func advanceOffset(by skip: Int) {
    guard skip > 0 else { return }
    offset += skip
  }

  /// Rewinds the newest `n` speculative tokens in `O(1)` while keeping prior window entries intact
  /// inside the `windowSize + rollbackSlack` chronological horizon.
  @discardableResult
  func trim(_ n: Int) -> Int {
    let trimmed = min(max(0, n), liveEntryCount)
    guard trimmed > 0 else { return 0 }
    offset -= trimmed
    tail -= trimmed
    return trimmed
  }

  var state: [MLXArray] {
    get {
      guard let (k, v) = chronologicalKeysValues() else { return [] }
      return [k, v]
    }
    set {
      guard newValue.count == 2 else {
        fatalError("Inkling2SlidingKVCache state must have exactly 2 arrays (keys, values)")
      }
      let k = newValue[0]
      let v = newValue[1]
      let len = min(k.dim(2), ringCapacity)
      let start = k.dim(2) - len
      self.keys = start > 0 ? k[.ellipsis, start..., 0...] : k
      self.values = start > 0 ? v[.ellipsis, start..., 0...] : v
      self.head = 0
      self.tail = len
      self.offset = len
      self.lastReturnedLength = len
    }
  }

  var metaState: [String] {
    get {
      [String(windowSize), String(rollbackSlack), String(offset), String(tail), String(liveEntryCount)]
    }
    set {
      if newValue.count >= 5,
        let off = Int(newValue[2]), let cursor = Int(newValue[3]), let valid = Int(newValue[4])
      {
        self.offset = off
        let cap = self.keys?.dim(2) ?? cursor
        let clampedTail = min(max(0, cursor), cap)
        self.tail = clampedTail
        self.head = max(0, clampedTail - max(0, valid))
      }
    }
  }

  func copy() -> any KVCache {
    let cloned = Inkling2SlidingKVCache(windowSize: windowSize, rollbackSlack: rollbackSlack, step: allocStep)
    cloned.keys = keys.map { $0[.ellipsis] }
    cloned.values = values.map { $0[.ellipsis] }
    cloned.offset = offset
    cloned.head = head
    cloned.tail = tail
    cloned.lastReturnedLength = lastReturnedLength
    return cloned
  }

  var debugDescription: String {
    "Inkling2SlidingKVCache(window=\(windowSize), slack=\(rollbackSlack), offset=\(offset), valid=\(liveEntryCount), head=\(head), tail=\(tail))"
  }
}

// MARK: - Per-Visit 4-Stream Short-Convolution Rollback Cache

/// Holds the 4 `sconv4` rolling states (`k`, `v`, `post_attention`, `post_mlp`) for one virtual
/// layer visit, with zero-drift stashed-window rollback during speculative verification.
///
/// During a verify forward of `M` tokens (`[anchor] + drafts`), each convolution computes
/// `xp = concat([past (K - 1), current (M)], axis: 1)` of length `(K - 1) + M` and stashes `xp`.
/// When verification accepts `a` drafts (`a + 1` tokens kept), `commitVerify(keptTokens: a + 1)`
/// slices `xp[:, (a + 1) ..< (a + 1 + K - 1), :]`, restoring the exact convolution state without
/// replaying the layer.
final class Inkling2ConvStreamCache: KVCache {
  static let streamCount = 4

  let kernelSize: Int
  var offset: Int = 0
  var maxSize: Int? { nil }
  var isTrimmable: Bool { false }
  var metaState: [String] {
    get { [String(kernelSize)] }
    set {}
  }
  var states: [MLXArray?]
  private(set) var stashedWindows: [MLXArray?]
  var stashVerifyWindow: Bool = false
  private var preVerifyStates: [MLXArray?]?
  private var preVerifyOffset: Int?
  private var pendingVerifyBlockLength: Int?

  var hasPendingVerifyTransaction: Bool {
    pendingVerifyBlockLength != nil || stashVerifyWindow
  }

  init(kernelSize: Int = 4) {
    precondition(kernelSize >= 2, "Inkling2ConvStreamCache requires kernelSize >= 2")
    self.kernelSize = kernelSize
    self.states = Array(repeating: nil, count: Self.streamCount)
    self.stashedWindows = Array(repeating: nil, count: Self.streamCount)
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    (keys, values)
  }

  @discardableResult
  func trim(_ n: Int) -> Int { 0 }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    .none
  }

  subscript(index: Int) -> MLXArray? {
    get { states[index] }
    set { states[index] = newValue }
  }

  /// Captures pre-verify convolution states and offset, then arms stashed-window recording for a
  /// speculative verify block of `blockLength` tokens.
  func beginVerify(blockLength: Int) {
    preVerifyStates = states
    preVerifyOffset = offset
    pendingVerifyBlockLength = blockLength
    for idx in 0 ..< Self.streamCount {
      stashedWindows[idx] = nil
    }
    stashVerifyWindow = true
  }

  /// Records the `(K - 1 + M)`-token verify window `xp` when speculative verify stashing is armed.
  /// If called across sequential `L == 1` CPU row-exact verify steps within a single `beginVerify`
  /// transaction, stitches each step's new token slice onto the existing `[B, lag + k, C]` window.
  func recordVerifyWindow(_ window: MLXArray, stream index: Int) {
    guard stashVerifyWindow, index >= 0, index < Self.streamCount else { return }
    if let existing = stashedWindows[index], existing.ndim == 3, window.ndim == 3 {
      let lag = kernelSize - 1
      if window.dim(1) > lag {
        stashedWindows[index] = concatenated([existing, window[0..., lag..., 0...]], axis: 1)
        return
      }
    }
    stashedWindows[index] = window
  }

  /// Non-mutating pre-validation that `commitVerify(keptTokens:)` will succeed across all streams.
  func canCommitVerify(keptTokens: Int) -> Bool {
    let lagCount = kernelSize - 1
    guard keptTokens >= 1 else { return false }
    if let pendingBlock = pendingVerifyBlockLength, let preOff = preVerifyOffset {
      guard keptTokens <= pendingBlock, offset == preOff + pendingBlock else { return false }
    } else if !(stashVerifyWindow || stashedWindows.contains(where: { $0 != nil })) {
      return false
    }
    for idx in 0 ..< Self.streamCount {
      if let xp = stashedWindows[idx] {
        guard xp.ndim == 3, keptTokens + lagCount <= xp.dim(1) else { return false }
      }
    }
    return true
  }

  /// Re-slices every stashed verify window `xp` to `xp[:, keptTokens ..< keptTokens + (K - 1), :]`,
  /// rewinds `offset` to the kept boundary, and releases the verify transaction state. Fails closed
  /// when no verify transaction is armed.
  func commitVerify(keptTokens: Int) throws {
    let lagCount = kernelSize - 1
    guard keptTokens >= 1 else {
      throw CoreFailure(code: "invalid_input", message: "Inkling2ConvStreamCache requires keptTokens >= 1.")
    }

    if let pendingBlock = pendingVerifyBlockLength, let preOff = preVerifyOffset {
      guard keptTokens <= pendingBlock else {
        throw CoreFailure(
          code: "invalid_input",
          message: "Inkling2ConvStreamCache keptTokens \(keptTokens) exceeds pending verify block \(pendingBlock).")
      }
      guard offset == preOff + pendingBlock else {
        throw CoreFailure(
          code: "provider_failure",
          message: "Inkling2ConvStreamCache offset \(offset) does not match preVerifyOffset \(preOff) + blockLength \(pendingBlock).")
      }
      var nextStates = states
      for idx in 0 ..< Self.streamCount {
        if let xp = stashedWindows[idx] {
          let end = keptTokens + lagCount
          guard xp.ndim == 3, end <= xp.dim(1) else {
            throw CoreFailure(
              code: "provider_failure",
              message: "Inkling2ConvStreamCache stashed window len \(xp.dim(1)) cannot satisfy keptTokens=\(keptTokens), lag=\(lagCount).")
          }
          nextStates[idx] = xp[0..., keptTokens ..< end, 0...]
        }
      }
      states = nextStates
      offset = preOff + keptTokens
      clearStashedWindows()
      return
    }

    guard stashVerifyWindow || stashedWindows.contains(where: { $0 != nil }) else {
      throw CoreFailure(
        code: "provider_failure",
        message: "Inkling2ConvStreamCache.commitVerify called with no active verify transaction.")
    }

    var nextStates = states
    var inferredBlockLen: Int?
    for idx in 0 ..< Self.streamCount {
      if let xp = stashedWindows[idx] {
        let end = keptTokens + lagCount
        guard xp.ndim == 3, end <= xp.dim(1) else {
          throw CoreFailure(
            code: "provider_failure",
            message: "Inkling2ConvStreamCache stashed window len \(xp.dim(1)) cannot satisfy keptTokens=\(keptTokens), lag=\(lagCount).")
        }
        inferredBlockLen = inferredBlockLen ?? (xp.dim(1) - lagCount)
        nextStates[idx] = xp[0..., keptTokens ..< end, 0...]
      }
    }
    states = nextStates
    if let blockLen = inferredBlockLen, blockLen >= keptTokens, offset >= blockLen {
      offset -= (blockLen - keptTokens)
    }
    clearStashedWindows()
  }

  /// Aborts an in-flight verify transaction, restoring exact pre-verify states and offset.
  func cancelVerify() {
    if let savedStates = preVerifyStates {
      states = savedStates
    } else {
      let lagCount = kernelSize - 1
      for idx in 0 ..< Self.streamCount {
        if let xp = stashedWindows[idx], xp.ndim == 3, xp.dim(1) >= lagCount {
          states[idx] = xp[0..., 0 ..< lagCount, 0...]
        }
      }
    }
    if let preOff = preVerifyOffset {
      offset = preOff
    }
    clearStashedWindows()
  }

  func clearStashedWindows() {
    for idx in 0 ..< Self.streamCount {
      stashedWindows[idx] = nil
    }
    preVerifyStates = nil
    preVerifyOffset = nil
    pendingVerifyBlockLength = nil
    stashVerifyWindow = false
  }

  func innerState() -> [MLXArray] {
    states.compactMap { $0 }
  }

  var state: [MLXArray] {
    get { states.compactMap { $0 } }
    set {
      for idx in 0 ..< min(Self.streamCount, newValue.count) {
        states[idx] = newValue[idx]
      }
    }
  }

  /// Captures all 4 optional short-convolution stream slots at a committed prefill boundary.
  /// Refuses capture if speculative verify stashing is armed or any uncommitted window remains.
  func capturePromptConvSnapshot() -> [MLXArray?]? {
    guard !stashVerifyWindow, pendingVerifyBlockLength == nil, stashedWindows.allSatisfy({ $0 == nil }) else {
      return nil
    }
    return states
  }

  /// Restores all 4 optional short-convolution slots verbatim (preserving `nil` slots) plus `offset`.
  func restorePromptConvSnapshot(_ saved: [MLXArray?], offset targetOffset: Int) -> Bool {
    guard saved.count == Self.streamCount, targetOffset >= 0 else { return false }
    clearStashedWindows()
    states = saved
    offset = targetOffset
    return true
  }

  func copy() -> any KVCache {
    let cloned = Inkling2ConvStreamCache(kernelSize: kernelSize)
    cloned.states = states.map { $0.map { $0[.ellipsis] } }
    cloned.offset = offset
    return cloned
  }
}

// MARK: - Transactional Leaf Verify Transactions (Inkling Sliding KV & Short-Conv)

/// Speculative verification transaction for `Inkling2SlidingKVCache` backed by its rollback slack
/// (`prepareKeep`) and lossless pre-verify restore point (`prepareAbort`).
final class Inkling2SlidingLeafVerifyTransaction: LeafVerifyTransaction {
  let cache: Inkling2SlidingKVCache
  var leaf: any TransactionalPromptLeaf { cache }
  let preVerifyOffset: Int
  let blockLength: Int
  var rollbackHorizon: LeafRollbackHorizon { .bounded(maxRejectedTokens: cache.rollbackSlack) }
  private(set) var isFinalized: Bool = false

  init(cache: Inkling2SlidingKVCache, blockLength: Int) {
    self.cache = cache
    self.preVerifyOffset = cache.offset
    self.blockLength = blockLength
    cache.beginVerifyRestorePoint()
  }

  func prepareKeep(count: Int) -> PreparedVerifyDisposition? {
    guard !isFinalized, count >= 1, count <= blockLength else { return nil }
    guard cache.offset == preVerifyOffset + blockLength else { return nil }
    let rejected = blockLength - count
    guard rollbackHorizon.canCommit(rejectedTokens: rejected), cache.liveEntryCount >= rejected else {
      return nil
    }
    let targetOffset = preVerifyOffset + count
    return PreparedVerifyDisposition(leaf: cache, targetOffset: targetOffset) { [weak self] in
      guard let self, !self.isFinalized else { return false }
      if rejected > 0 {
        let trimmed = self.cache.trim(rejected)
        guard trimmed == rejected else { return false }
      }
      self.cache.clearVerifyRestorePoint()
      self.isFinalized = true
      return self.cache.offset == targetOffset
    }
  }

  func prepareAbort() -> PreparedVerifyDisposition? {
    guard !isFinalized, cache.offset >= preVerifyOffset else { return nil }
    let written = cache.offset - preVerifyOffset
    guard cache.hasPendingVerifyRestorePoint || cache.liveEntryCount >= written else { return nil }
    let targetOffset = preVerifyOffset
    return PreparedVerifyDisposition(leaf: cache, targetOffset: targetOffset) { [weak self] in
      guard let self, !self.isFinalized else { return false }
      self.cache.abortVerifyToRestorePoint(fallbackPreVerifyOffset: targetOffset)
      self.isFinalized = true
      return self.cache.offset == targetOffset
    }
  }
}

/// Speculative verification transaction for `Inkling2ConvStreamCache` backed by its stashed
/// `(kernelSize - 1 + blockLength)` verify window (`prepareKeep`) and captured pre-verify states
/// (`prepareAbort`).
final class Inkling2ConvLeafVerifyTransaction: LeafVerifyTransaction {
  let cache: Inkling2ConvStreamCache
  var leaf: any TransactionalPromptLeaf { cache }
  let preVerifyOffset: Int
  let blockLength: Int
  var rollbackHorizon: LeafRollbackHorizon { .stashedWindow(lagTokens: cache.kernelSize - 1) }
  private(set) var isFinalized: Bool = false

  init(cache: Inkling2ConvStreamCache, blockLength: Int) {
    self.cache = cache
    self.preVerifyOffset = cache.offset
    self.blockLength = blockLength
    cache.beginVerify(blockLength: blockLength)
  }

  func prepareKeep(count: Int) -> PreparedVerifyDisposition? {
    guard !isFinalized, count >= 1, count <= blockLength else { return nil }
    guard cache.offset == preVerifyOffset + blockLength, cache.canCommitVerify(keptTokens: count) else {
      return nil
    }
    let targetOffset = preVerifyOffset + count
    return PreparedVerifyDisposition(leaf: cache, targetOffset: targetOffset) { [weak self] in
      guard let self, !self.isFinalized else { return false }
      do {
        try self.cache.commitVerify(keptTokens: count)
      } catch {
        return false
      }
      self.isFinalized = true
      return self.cache.offset == targetOffset
    }
  }

  func prepareAbort() -> PreparedVerifyDisposition? {
    guard !isFinalized, cache.hasPendingVerifyTransaction else { return nil }
    let targetOffset = preVerifyOffset
    return PreparedVerifyDisposition(leaf: cache, targetOffset: targetOffset) { [weak self] in
      guard let self, !self.isFinalized else { return false }
      self.cache.cancelVerify()
      self.isFinalized = true
      return self.cache.offset == targetOffset
    }
  }
}

// MARK: - Complete 48-Visit Target Rollback Carrier

/// Single owner of speculative rollback across all virtual layer visits of an `InklingModel`
/// (48 visits for Inkling-2-Mini: 40 SWA KV rings with rollback slack, 8 full KV caches, and
/// 192 `sconv4` streams).
///
/// `AttnRes` depth blocks are computed strictly intra-position along the depth axis during each
/// forward pass and carry no cross-step recurrent state, so rewinding KV + `sconv4` restores the
/// complete target state with zero drift.
final class Inkling2RollbackCarrier {
  let configuration: InklingConfiguration
  let rollbackSlack: Int
  let caches: [KVCache]
  let isSlidingVisit: [Bool]

  private var pendingVerifyBlockLength: Int?
  private var pendingPreVerifyOffset: Int?

  var hasPendingVerify: Bool {
    pendingVerifyBlockLength != nil || pendingPreVerifyOffset != nil
  }

  var visitCount: Int { caches.count }
  var slidingVisitCount: Int { isSlidingVisit.filter { $0 }.count }
  var fullVisitCount: Int { isSlidingVisit.filter { !$0 }.count }
  var totalConvStreams: Int { caches.count * Inkling2ConvStreamCache.streamCount }

  var offset: Int {
    guard let first = caches.first as? CacheList else { return 0 }
    return first[0].offset
  }

  init(configuration: InklingConfiguration, rollbackSlack: Int = 32, overridePasses: Int? = nil) {
    self.configuration = configuration
    self.rollbackSlack = max(8, rollbackSlack)
    let visits = configuration.layerVisitIndices(overridePasses: overridePasses)
    self.isSlidingVisit = visits.map { configuration.localLayerIDs.contains($0) }
    self.caches = visits.map { physicalIdx in
      let kv: KVCache = configuration.localLayerIDs.contains(physicalIdx)
        ? Inkling2SlidingKVCache(windowSize: configuration.slidingWindowSize, rollbackSlack: max(8, rollbackSlack))
        : KVCacheSimple()
      let conv = Inkling2ConvStreamCache(kernelSize: configuration.sconvKernelSize)
      return CacheList(kv, conv)
    }
  }

  /// Adopts an existing validated `[KVCache]` tree restored from `NativePromptReuse` (same visit
  /// layout and rollback slack) for warm DSpark resume without re-allocating caches.
  init?(configuration: InklingConfiguration, rollbackSlack: Int = 32, adopting existingCaches: [KVCache], overridePasses: Int? = nil) {
    let visits = configuration.layerVisitIndices(overridePasses: overridePasses)
    guard existingCaches.count == visits.count else { return nil }
    let slidingFlags = visits.map { configuration.localLayerIDs.contains($0) }
    for (idx, entry) in existingCaches.enumerated() {
      guard let list = entry as? CacheList, let conv = list[1] as? Inkling2ConvStreamCache,
        conv.kernelSize == configuration.sconvKernelSize else { return nil }
      if slidingFlags[idx] {
        guard let swa = list[0] as? Inkling2SlidingKVCache,
          swa.windowSize == configuration.slidingWindowSize,
          swa.rollbackSlack >= max(8, rollbackSlack) else { return nil }
      } else {
        guard list[0] is KVCacheSimple else { return nil }
      }
    }
    self.configuration = configuration
    self.rollbackSlack = max(8, rollbackSlack)
    self.isSlidingVisit = slidingFlags
    self.caches = existingCaches
  }

  /// Arms transactional verify recording across all sliding KV caches and all `48 x 4 = 192`
  /// convolution streams before a target verify forward of `blockLength` tokens (`[anchor] + drafts`).
  func beginVerify(blockLength: Int) throws {
    guard !hasPendingVerify else {
      throw CoreFailure(
        code: "provider_failure",
        message: "Inkling2RollbackCarrier.beginVerify called while a verify transaction is already active.")
    }
    guard blockLength >= 1 else {
      throw CoreFailure(code: "invalid_input", message: "Verify block length must be >= 1.")
    }
    guard blockLength - 1 <= rollbackSlack else {
      throw CoreFailure(
        code: "invalid_input",
        message: "Verify block length \(blockLength) exceeds SWA rollback slack \(rollbackSlack).")
    }

    // Validate full layout & uniform offset across every visit BEFORE arming any leaf.
    let preOffset = offset
    for (idx, entry) in caches.enumerated() {
      guard let list = entry as? CacheList, let conv = list[1] as? Inkling2ConvStreamCache else {
        throw CoreFailure(code: "provider_failure", message: "Inkling2RollbackCarrier cache layout corrupted at visit \(idx).")
      }
      guard list[0].offset == preOffset else {
        throw CoreFailure(
          code: "provider_failure",
          message: "Inkling2RollbackCarrier visit \(idx) KV offset \(list[0].offset) diverged from \(preOffset) before verify.")
      }
      guard conv.offset == preOffset else {
        throw CoreFailure(
          code: "provider_failure",
          message: "Inkling2RollbackCarrier visit \(idx) conv offset \(conv.offset) diverged from \(preOffset) before verify.")
      }
    }

    pendingVerifyBlockLength = blockLength
    pendingPreVerifyOffset = preOffset
    for entry in caches {
      guard let list = entry as? CacheList, let conv = list[1] as? Inkling2ConvStreamCache else { continue }
      (list[0] as? Inkling2SlidingKVCache)?.beginVerifyRestorePoint()
      conv.beginVerify(blockLength: blockLength)
    }
  }

  /// Commits `acceptedDrafts` verified draft tokens (keeping `acceptedDrafts + 1` tokens total,
  /// including the anchor) and rewinds `rejected = blockLength - 1 - acceptedDrafts` tokens across
  /// all SWA rings, full KV caches, and short-convolution streams. Fails closed if no verify
  /// transaction is armed, and pre-validates every visit before mutating any leaf.
  func commitVerify(acceptedDrafts: Int, blockLength: Int) throws {
    guard let pendingBlock = pendingVerifyBlockLength, let preOffset = pendingPreVerifyOffset else {
      throw CoreFailure(
        code: "provider_failure",
        message: "Inkling2RollbackCarrier.commitVerify called with no active verify transaction.")
    }
    guard pendingBlock == blockLength else {
      throw CoreFailure(
        code: "provider_failure",
        message: "Mismatched commitVerify blockLength \(blockLength) (expected \(pendingBlock)).")
    }
    guard acceptedDrafts >= 0, acceptedDrafts < blockLength else {
      throw CoreFailure(
        code: "invalid_input",
        message: "acceptedDrafts \(acceptedDrafts) out of range for blockLength \(blockLength).")
    }
    let keptTokens = acceptedDrafts + 1
    let rejected = blockLength - keptTokens
    let expectedPostForwardOffset = preOffset + blockLength

    // Phase 1: pre-validate every visit before mutating any KV or convolution leaf.
    for (idx, entry) in caches.enumerated() {
      guard let list = entry as? CacheList, let conv = list[1] as? Inkling2ConvStreamCache else {
        throw CoreFailure(code: "provider_failure", message: "Inkling2RollbackCarrier cache layout corrupted at visit \(idx).")
      }
      guard list[0].offset == expectedPostForwardOffset else {
        throw CoreFailure(
          code: "provider_failure",
          message: "Inkling2RollbackCarrier visit \(idx) KV offset \(list[0].offset) != expected \(expectedPostForwardOffset).")
      }
      guard conv.offset == expectedPostForwardOffset else {
        throw CoreFailure(
          code: "provider_failure",
          message: "Inkling2RollbackCarrier visit \(idx) conv offset \(conv.offset) != expected \(expectedPostForwardOffset).")
      }
      if rejected > 0 {
        if let swa = list[0] as? Inkling2SlidingKVCache {
          guard rejected <= swa.rollbackSlack, swa.liveEntryCount >= rejected else {
            throw CoreFailure(
              code: "provider_failure",
              message: "Inkling2RollbackCarrier visit \(idx) sliding KV cannot trim \(rejected) tokens.")
          }
        } else {
          guard list[0].isTrimmable, list[0].offset >= rejected else {
            throw CoreFailure(
              code: "provider_failure",
              message: "Inkling2RollbackCarrier visit \(idx) full KV cannot trim \(rejected) tokens.")
          }
        }
      }
      guard conv.canCommitVerify(keptTokens: keptTokens) else {
        throw CoreFailure(
          code: "provider_failure",
          message: "Inkling2RollbackCarrier visit \(idx) conv verify window cannot satisfy keptTokens=\(keptTokens).")
      }
    }

    // Phase 2: apply validated commits across all visits.
    for entry in caches {
      guard let list = entry as? CacheList, let conv = list[1] as? Inkling2ConvStreamCache else { continue }
      if rejected > 0 {
        let trimmed = list[0].trim(rejected)
        guard trimmed == rejected else {
          throw CoreFailure(
            code: "provider_failure",
            message: "Inkling2RollbackCarrier KV trim mismatch: expected \(rejected), trimmed \(trimmed).")
        }
      }
      (list[0] as? Inkling2SlidingKVCache)?.clearVerifyRestorePoint()
      try conv.commitVerify(keptTokens: keptTokens)
    }
    pendingVerifyBlockLength = nil
    pendingPreVerifyOffset = nil
  }

  /// Aborts a pending verify transaction and rolls back BOTH KV caches (sliding + full) and
  /// short-convolution states/offsets across every visit back to the exact pre-verify state.
  func cancelVerify() {
    if let preOffset = pendingPreVerifyOffset {
      for entry in caches {
        guard let list = entry as? CacheList else { continue }
        if let swa = list[0] as? Inkling2SlidingKVCache {
          swa.abortVerifyToRestorePoint(fallbackPreVerifyOffset: preOffset)
        } else {
          let written = list[0].offset - preOffset
          if written > 0 {
            _ = list[0].trim(written)
          }
        }
        if let conv = list[1] as? Inkling2ConvStreamCache {
          conv.cancelVerify()
        }
      }
    } else {
      for entry in caches {
        guard let list = entry as? CacheList else { continue }
        (list[0] as? Inkling2SlidingKVCache)?.clearVerifyRestorePoint()
        if let conv = list[1] as? Inkling2ConvStreamCache {
          conv.clearStashedWindows()
        }
      }
    }
    pendingVerifyBlockLength = nil
    pendingPreVerifyOffset = nil
  }

  /// Verifies that no verify transaction is pending and that every virtual layer visit shares the
  /// exact same logical `offset` across both its KV cache and its 4-stream convolution cache.
  func assertConsistent() throws {
    guard !hasPendingVerify else {
      throw CoreFailure(
        code: "provider_failure",
        message: "Inkling2RollbackCarrier still has an uncommitted verify transaction.")
    }
    let expected = offset
    for (idx, entry) in caches.enumerated() {
      guard let list = entry as? CacheList, let conv = list[1] as? Inkling2ConvStreamCache else {
        throw CoreFailure(code: "provider_failure", message: "Visit \(idx) missing CacheList(kv, conv).")
      }
      guard list[0].offset == expected else {
        throw CoreFailure(
          code: "provider_failure",
          message: "Visit \(idx) KV offset \(list[0].offset) diverged from visit 0 offset \(expected).")
      }
      guard conv.offset == expected else {
        throw CoreFailure(
          code: "provider_failure",
          message: "Visit \(idx) conv offset \(conv.offset) diverged from KV offset \(expected).")
      }
      if let swa = list[0] as? Inkling2SlidingKVCache, swa.hasPendingVerifyRestorePoint {
        throw CoreFailure(code: "provider_failure", message: "Visit \(idx) retained pending sliding verify restore point.")
      }
      guard !conv.hasPendingVerifyTransaction, conv.stashedWindows.allSatisfy({ $0 == nil }) else {
        throw CoreFailure(code: "provider_failure", message: "Visit \(idx) retained uncommitted verify stash.")
      }
    }
  }
}
