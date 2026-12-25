// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Stable tree address of a non-composite cache leaf inside `[KVCache]`, descending recursively
/// through `CacheList` in pre-order traversal (`specs/native-sampling-cache-qualification.md`,
/// "Universal Bit-Exact Prefix Checkpointing (Phase 1)").
struct CachePath: Hashable, Comparable, Sendable {
  let layer: Int
  let leaf: Int

  static func < (lhs: CachePath, rhs: CachePath) -> Bool {
    lhs.layer != rhs.layer ? lhs.layer < rhs.layer : lhs.leaf < rhs.leaf
  }

  /// Enumerates every non-composite leaf in `cache` in deterministic pre-order DFS without calling
  /// `.state` or `.metaState` on composite `CacheList` nodes.
  static func leaves(in cache: [KVCache]) -> [(path: CachePath, cache: KVCache)] {
    var result: [(CachePath, KVCache)] = []
    result.reserveCapacity(cache.count)
    for (layerIndex, entry) in cache.enumerated() {
      if let list = entry as? CacheList {
        var leafIndex = 0
        list.mapChildren { child in
          result.append((CachePath(layer: layerIndex, leaf: leafIndex), child))
          leafIndex += 1
          return child
        }
      } else {
        result.append((CachePath(layer: layerIndex, leaf: 0), entry))
      }
    }
    return result
  }

  /// Resolves every `CachePath` in `cache` into a dictionary for atomic O(1) lookup.
  static func map(_ cache: [KVCache]) -> [CachePath: KVCache] {
    Dictionary(uniqueKeysWithValues: leaves(in: cache).map { ($0.path, $0.cache) })
  }
}

/// Exact rewind classification for a concrete `KVCache` leaf.
enum NativePromptLeafKind: Sendable, Equatable {
  /// Unbounded attention leaf rewound in O(1) via exact `trim`; never copied into interior checkpoints.
  case appendOnly
  /// Bounded window or recurrent state leaf captured as an independent contiguous snapshot pre-decode.
  case snapshot
}

/// Detached, typed, layout-preserving snapshot of one bounded/recurrent `KVCache` leaf at a prompt boundary.
enum ExactLeafSnapshot {
  case rotating(keys: MLXArray?, values: MLXArray?, metaState: [String])
  case inklingSliding(keys: MLXArray?, values: MLXArray?, windowSize: Int, rollbackSlack: Int, offset: Int)
  case inklingConv(slots: [MLXArray?], kernelSize: Int, offset: Int)
  case mamba(states: [MLXArray], offset: Int)
  case recurrentArrays(slots: [MLXArray?], slotCount: Int, offset: Int)
  case qwen4PLE(states: [MLXArray], offset: Int)
  case naiveWindowed(rows: [MLXArray], identifier: String, offset: Int)
  case deepseekV4(
    localKeys: MLXArray?,
    localValues: MLXArray?,
    localMetaState: [String],
    rowDType: DType,
    compPool: MLXArray?,
    compBufferKV: MLXArray?,
    compBufferGate: MLXArray?,
    idxPool: MLXArray?,
    idxBufferKV: MLXArray?,
    idxBufferGate: MLXArray?,
    compressRatio: Int,
    slidingWindow: Int
  )

  /// All retained tensors inside this leaf snapshot (for byte accounting and wipe zeroization).
  var arrays: [MLXArray] {
    switch self {
    case .rotating(let keys, let values, _):
      return [keys, values].compactMap { $0 }
    case .inklingSliding(let keys, let values, _, _, _):
      return [keys, values].compactMap { $0 }
    case .inklingConv(let slots, _, _):
      return slots.compactMap { $0 }
    case .mamba(let states, _):
      return states
    case .recurrentArrays(let slots, _, _):
      return slots.compactMap { $0 }
    case .qwen4PLE(let states, _):
      return states
    case .naiveWindowed(let rows, _, _):
      return rows
    case .deepseekV4(let lk, let lv, _, _, let cp, let cbk, let cbg, let ip, let ibk, let ibg, _, _):
      return [lk, lv, cp, cbk, cbg, ip, ibk, ibg].compactMap { $0 }
    }
  }

  var bytes: UInt64 {
    arrays.reduce(0) { $0 + UInt64($1.nbytes) }
  }

  /// Produces a snapshot whose every `MLXArray` owns an independent row-major contiguous buffer so
  /// decode writes never alias it and `NativeKVZeroizer` can zero and verify it in place.
  func detached() -> ExactLeafSnapshot {
    func copy(_ array: MLXArray) -> MLXArray {
      Self.independentContiguous(array)
    }
    func copyOpt(_ array: MLXArray?) -> MLXArray? {
      array.map(copy)
    }
    switch self {
    case .rotating(let k, let v, let meta):
      return .rotating(keys: copyOpt(k), values: copyOpt(v), metaState: meta)
    case .inklingSliding(let k, let v, let win, let slack, let off):
      return .inklingSliding(keys: copyOpt(k), values: copyOpt(v), windowSize: win, rollbackSlack: slack, offset: off)
    case .inklingConv(let slots, let kernel, let off):
      return .inklingConv(slots: slots.map(copyOpt), kernelSize: kernel, offset: off)
    case .mamba(let states, let off):
      return .mamba(states: states.map(copy), offset: off)
    case .recurrentArrays(let slots, let count, let off):
      return .recurrentArrays(slots: slots.map(copyOpt), slotCount: count, offset: off)
    case .qwen4PLE(let states, let off):
      return .qwen4PLE(states: states.map(copy), offset: off)
    case .naiveWindowed(let rows, let id, let off):
      return .naiveWindowed(rows: rows.map(copy), identifier: id, offset: off)
    case .deepseekV4(let lk, let lv, let meta, let dt, let cp, let cbk, let cbg, let ip, let ibk, let ibg, let cr, let sw):
      return .deepseekV4(
        localKeys: copyOpt(lk), localValues: copyOpt(lv), localMetaState: meta, rowDType: dt,
        compPool: copyOpt(cp), compBufferKV: copyOpt(cbk), compBufferGate: copyOpt(cbg),
        idxPool: copyOpt(ip), idxBufferKV: copyOpt(ibk), idxBufferGate: copyOpt(ibg),
        compressRatio: cr, slidingWindow: sw)
    }
  }

  /// Independent contiguous buffer copy (avoids shared ellipsis views pinning larger ring buffers)
  /// using raw-byte bitwise identity (`uint8 | 0`) so IEEE-754 `-0.0` sign bits and NaN payloads
  /// are preserved bit-for-bit without floating-point arithmetic.
  static func independentContiguous(_ array: MLXArray) -> MLXArray {
    if array.size == 0 {
      return MLXArray.zeros(array.shape, dtype: array.dtype)
    }
    let flatBytes = MLX.contiguous(array).reshaped([-1]).view(dtype: .uint8)
    let detachedBytes = flatBytes | MLXArray(UInt8(0))
    return detachedBytes.view(dtype: array.dtype).reshaped(array.shape)
  }
}

/// Concrete cache-leaf capability contract replacing model-family allowlists.
protocol NativePromptCheckpointLeaf: AnyObject, KVCache {
  var promptCheckpointKind: NativePromptLeafKind { get }
  func capturePromptSnapshot(at position: Int) -> ExactLeafSnapshot?
  func restorePromptSnapshot(_ snapshot: ExactLeafSnapshot, at position: Int) -> Bool
  func exactTrimToPromptPosition(_ position: Int) -> Bool
}

extension NativePromptCheckpointLeaf {
  func capturePromptSnapshot(at position: Int) -> ExactLeafSnapshot? { nil }
  func restorePromptSnapshot(_ snapshot: ExactLeafSnapshot, at position: Int) -> Bool { false }

  func exactTrimToPromptPosition(_ position: Int) -> Bool {
    guard promptCheckpointKind == .appendOnly, position >= 0, offset >= position else { return false }
    let drop = offset - position
    if drop > 0 {
      guard isTrimmable, trim(drop) == drop else { return false }
    }
    return offset == position
  }
}

// MARK: - Append-Only Unbounded Attention Leaves (O(1) Trim, 0 Bytes Copied)

extension KVCacheSimple: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .appendOnly }
}

extension NativeHalfPrecisionKVCache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .appendOnly }
}

extension NativeQwen4ExpQSACache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .appendOnly }
}

extension NativeAsymmetricKVCache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .appendOnly }
}

extension NativeFlintMixedKVCache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .appendOnly }
}

extension NativeSnapMLACache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .appendOnly }
}

extension NativeGlm5NextIndexedCache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .appendOnly }

  func prepareRestore(_ snapshot: ExactLeafSnapshot?, at position: Int) -> PreparedLeafRestore? {
    guard snapshot == nil, position >= 0, offset >= position else { return nil }
    if offset > position {
      guard isTrimmable else { return nil }
    }
    if position > 0 {
      let s = state
      guard s.count == 3, s[0].dim(2) >= position, s[2].dim(1) >= position else { return nil }
    }
    return PreparedLeafRestore(
      targetPosition: position,
      leaf: self,
      kind: .appendOnly,
      apply: { [weak self] in
        guard let self else { return false }
        return self.exactTrimToPromptPosition(position)
      })
  }

  func exactTrimToPromptPosition(_ position: Int) -> Bool {
    guard position >= 0, offset >= position else { return false }
    let drop = offset - position
    if drop > 0 {
      guard isTrimmable, trim(drop) == drop else { return false }
    }
    guard offset == position else { return false }
    if position == 0 { return state.isEmpty }
    let s = state
    return s.count == 3 && s[0].dim(2) == position && s[2].dim(1) == position
  }
}

extension NativeErnie55DSACache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .appendOnly }

  func prepareRestore(_ snapshot: ExactLeafSnapshot?, at position: Int) -> PreparedLeafRestore? {
    guard snapshot == nil, position >= 0, offset >= position else { return nil }
    if offset > position {
      guard isTrimmable else { return nil }
    }
    if position > 0 {
      let s = state
      guard s.count == 3, s[0].dim(2) >= position, s[1].dim(2) >= position, s[2].dim(1) >= position else {
        return nil
      }
    }
    return PreparedLeafRestore(
      targetPosition: position,
      leaf: self,
      kind: .appendOnly,
      apply: { [weak self] in
        guard let self else { return false }
        return self.exactTrimToPromptPosition(position)
      })
  }

  func exactTrimToPromptPosition(_ position: Int) -> Bool {
    guard position >= 0, offset >= position else { return false }
    let drop = offset - position
    if drop > 0 {
      guard isTrimmable, trim(drop) == drop else { return false }
    }
    guard offset == position else { return false }
    if position == 0 { return state.isEmpty }
    let s = state
    return s.count == 3 && s[0].dim(2) == position && s[1].dim(2) == position && s[2].dim(1) == position
  }
}

// MARK: - Bounded / Recurrent Snapshot Leaves

extension RotatingKVCache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .snapshot }

  func capturePromptSnapshot(at position: Int) -> ExactLeafSnapshot? {
    guard position >= 0, offset == position else { return nil }
    let current = state
    let meta = metaState
    guard current.isEmpty || current.count == 2 else { return nil }
    let keys = current.count == 2 ? ExactLeafSnapshot.independentContiguous(current[0]) : nil
    let values = current.count == 2 ? ExactLeafSnapshot.independentContiguous(current[1]) : nil
    return .rotating(keys: keys, values: values, metaState: meta)
  }

  func prepareRestore(_ snapshot: ExactLeafSnapshot?, at position: Int) -> PreparedLeafRestore? {
    guard case .rotating(let keys, let values, let meta) = snapshot,
      position >= 0,
      (5...7).contains(meta.count),
      Int(meta[3]) == position,
      let metaMax = Int(meta[1]),
      (maxSize == nil || metaMax == maxSize)
    else { return nil }
    let copiedPair: [MLXArray]?
    if let keys, let values {
      guard keys.ndim == 4, values.ndim == 4,
        keys.dim(0) == values.dim(0), keys.dim(1) == values.dim(1), keys.dim(2) == values.dim(2)
      else { return nil }
      copiedPair = [
        ExactLeafSnapshot.independentContiguous(keys),
        ExactLeafSnapshot.independentContiguous(values),
      ]
    } else if keys == nil && values == nil {
      guard position == 0 else { return nil }
      copiedPair = nil
    } else {
      return nil
    }
    return PreparedLeafRestore(
      targetPosition: position,
      leaf: self,
      kind: .snapshot,
      apply: { [weak self] in
        guard let self else { return false }
        if let copiedPair {
          self.state = copiedPair
        }
        self.metaState = meta
        return self.offset == position
      },
      arraysForEval: { [weak self] in self?.innerState() ?? [] })
  }

  func restorePromptSnapshot(_ snapshot: ExactLeafSnapshot, at position: Int) -> Bool {
    guard let prepared = prepareRestore(snapshot, at: position) else { return false }
    return commitRestore(prepared)
  }
}

extension Inkling2SlidingKVCache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .snapshot }
  var verifyRollbackHorizon: LeafRollbackHorizon { .bounded(maxRejectedTokens: rollbackSlack) }

  func capturePromptSnapshot(at position: Int) -> ExactLeafSnapshot? {
    guard position >= 0, offset == position else { return nil }
    let captured = capturePromptWindowSnapshot()
    guard captured.offset == position else { return nil }
    return .inklingSliding(
      keys: captured.keys.map(ExactLeafSnapshot.independentContiguous),
      values: captured.values.map(ExactLeafSnapshot.independentContiguous),
      windowSize: windowSize,
      rollbackSlack: rollbackSlack,
      offset: position)
  }

  func prepareRestore(_ snapshot: ExactLeafSnapshot?, at position: Int) -> PreparedLeafRestore? {
    guard case .inklingSliding(let keys, let values, let win, let slack, let off) = snapshot,
      win == windowSize, slack == rollbackSlack, off == position, position >= 0
    else { return nil }
    let copiedK: MLXArray?
    let copiedV: MLXArray?
    if keys == nil && values == nil {
      guard position == 0 else { return nil }
      copiedK = nil
      copiedV = nil
    } else {
      guard let k = keys, let v = values,
        k.ndim == 4, v.ndim == 4,
        k.dim(0) == v.dim(0), k.dim(1) == v.dim(1), k.dim(2) == v.dim(2),
        k.dim(2) > 0, k.dim(2) <= ringCapacity, k.dim(2) <= position
      else { return nil }
      copiedK = ExactLeafSnapshot.independentContiguous(k)
      copiedV = ExactLeafSnapshot.independentContiguous(v)
    }
    return PreparedLeafRestore(
      targetPosition: position,
      leaf: self,
      kind: .snapshot,
      apply: { [weak self] in
        guard let self else { return false }
        return self.restorePromptWindowSnapshot(keys: copiedK, values: copiedV, offset: position)
      },
      arraysForEval: { [weak self] in self?.innerState() ?? [] })
  }

  func restorePromptSnapshot(_ snapshot: ExactLeafSnapshot, at position: Int) -> Bool {
    guard let prepared = prepareRestore(snapshot, at: position) else { return false }
    return commitRestore(prepared)
  }

  func beginVerifyTransaction(blockLength: Int) -> (any LeafVerifyTransaction)? {
    guard blockLength >= 1, blockLength - 1 <= rollbackSlack else { return nil }
    return Inkling2SlidingLeafVerifyTransaction(cache: self, blockLength: blockLength)
  }
}

extension Inkling2ConvStreamCache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .snapshot }
  var verifyRollbackHorizon: LeafRollbackHorizon { .stashedWindow(lagTokens: kernelSize - 1) }

  func capturePromptSnapshot(at position: Int) -> ExactLeafSnapshot? {
    guard position >= 0, offset == position, let slots = capturePromptConvSnapshot() else { return nil }
    let detached = slots.map { $0.map(ExactLeafSnapshot.independentContiguous) }
    return .inklingConv(slots: detached, kernelSize: kernelSize, offset: position)
  }

  func prepareRestore(_ snapshot: ExactLeafSnapshot?, at position: Int) -> PreparedLeafRestore? {
    guard case .inklingConv(let slots, let kernel, let off) = snapshot,
      kernel == kernelSize, off == position, position >= 0, slots.count == Self.streamCount
    else { return nil }
    let copies = slots.map { $0.map(ExactLeafSnapshot.independentContiguous) }
    return PreparedLeafRestore(
      targetPosition: position,
      leaf: self,
      kind: .snapshot,
      apply: { [weak self] in
        guard let self else { return false }
        return self.restorePromptConvSnapshot(copies, offset: position)
      },
      arraysForEval: { [weak self] in self?.innerState() ?? [] })
  }

  func restorePromptSnapshot(_ snapshot: ExactLeafSnapshot, at position: Int) -> Bool {
    guard let prepared = prepareRestore(snapshot, at: position) else { return false }
    return commitRestore(prepared)
  }

  func beginVerifyTransaction(blockLength: Int) -> (any LeafVerifyTransaction)? {
    guard blockLength >= 1, !hasPendingVerifyTransaction else { return nil }
    return Inkling2ConvLeafVerifyTransaction(cache: self, blockLength: blockLength)
  }
}

extension MambaCache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .snapshot }

  func capturePromptSnapshot(at position: Int) -> ExactLeafSnapshot? {
    guard position > 0, offset == position else { return nil }
    let current = state
    guard (1...4).contains(current.count) else { return nil }
    return .mamba(states: current.map(ExactLeafSnapshot.independentContiguous), offset: position)
  }

  func prepareRestore(_ snapshot: ExactLeafSnapshot?, at position: Int) -> PreparedLeafRestore? {
    guard case .mamba(let saved, let off) = snapshot,
      position > 0, off == position, (1...4).contains(saved.count)
    else { return nil }
    let copies = saved.map(ExactLeafSnapshot.independentContiguous)
    return PreparedLeafRestore(
      targetPosition: position,
      leaf: self,
      kind: .snapshot,
      apply: { [weak self] in
        guard let self else { return false }
        self.state = copies
        self.offset = position
        return self.offset == position
      },
      arraysForEval: { [weak self] in self?.innerState() ?? [] })
  }

  func restorePromptSnapshot(_ snapshot: ExactLeafSnapshot, at position: Int) -> Bool {
    guard let prepared = prepareRestore(snapshot, at: position) else { return false }
    return commitRestore(prepared)
  }
}

/// Fixed-slot recurrent/hybrid `KVCache` used by multi-slot native decoders
/// (`olmo_hybrid` 4-slot GatedDeltaNet + q/k/v conv, `rwkv7` 3-slot token-shift + WKV-7 state)
/// so `NativeUniversalPromptCheckpoints` captures and atomically restores every slot independently
/// without collapsing nil slots (`specs/orvlet-engine-row3339-recurrent-hybrid-decoders.md`).
final class NativeRecurrentArraysCache: KVCache {
  let fixedSlotCount: Int
  private var slots: [MLXArray?]
  private var leftPadding: MLXArray?
  private var lengths: MLXArray?
  var offset: Int = 0
  var maxSize: Int? { nil }
  var isTrimmable: Bool { false }

  init(size: Int, leftPadding: [Int]? = nil) {
    self.fixedSlotCount = size
    self.slots = Array(repeating: nil, count: size)
    self.leftPadding = leftPadding.map { MLXArray($0) }
  }

  subscript(index: Int) -> MLXArray? {
    get { slots[index] }
    set { slots[index] = newValue }
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    (keys, values)
  }

  var state: [MLXArray] {
    get { slots.compactMap { $0 } }
    set {
      slots = Array(repeating: nil, count: fixedSlotCount)
      for (idx, value) in newValue.prefix(fixedSlotCount).enumerated() {
        slots[idx] = value
      }
    }
  }

  var metaState: [String] {
    get {
      let present = slots.enumerated().compactMap { $0.element != nil ? String($0.offset) : nil }
        .joined(separator: ",")
      return ["native_recurrent_arrays_v1", String(fixedSlotCount), String(offset), present]
    }
    set {
      if newValue.count >= 3, newValue[0] == "native_recurrent_arrays_v1",
        let off = Int(newValue[2]) {
        offset = off
      }
    }
  }

  @discardableResult
  func trim(_ n: Int) -> Int { 0 }

  func innerState() -> [MLXArray] {
    slots.compactMap { $0 }
  }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    .none
  }

  func makeSSMMask(length: Int) -> MLXArray? {
    let positions = MLXArray(0..<length)
    if let leftPadding {
      return positions .>= leftPadding[0..., .newAxis]
    } else if let lengths {
      return positions .< lengths[0..., .newAxis]
    }
    return nil
  }

  func advance(_ n: Int) {
    if let currentLengths = lengths {
      lengths = currentLengths - n
    }
    if let currentLeftPadding = leftPadding {
      leftPadding = currentLeftPadding - n
    }
  }

  func copy() -> any KVCache {
    let dup = NativeRecurrentArraysCache(size: fixedSlotCount)
    for idx in 0..<fixedSlotCount {
      dup[idx] = slots[idx].map(ExactLeafSnapshot.independentContiguous)
    }
    dup.offset = offset
    dup.leftPadding = leftPadding
    dup.lengths = lengths
    return dup
  }
}

extension NativeRecurrentArraysCache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .snapshot }

  func capturePromptSnapshot(at position: Int) -> ExactLeafSnapshot? {
    guard position >= 0, offset == position else { return nil }
    var detached: [MLXArray?] = []
    detached.reserveCapacity(fixedSlotCount)
    for idx in 0..<fixedSlotCount {
      detached.append(self[idx].map(ExactLeafSnapshot.independentContiguous))
    }
    return .recurrentArrays(slots: detached, slotCount: fixedSlotCount, offset: position)
  }

  func prepareRestore(_ snapshot: ExactLeafSnapshot?, at position: Int) -> PreparedLeafRestore? {
    guard case .recurrentArrays(let slots, let count, let off) = snapshot,
      position >= 0, off == position, count == fixedSlotCount, slots.count == fixedSlotCount
    else { return nil }
    let copies = slots.map { $0.map(ExactLeafSnapshot.independentContiguous) }
    return PreparedLeafRestore(
      targetPosition: position,
      leaf: self,
      kind: .snapshot,
      apply: { [weak self] in
        guard let self else { return false }
        for idx in 0..<count {
          self[idx] = copies[idx]
        }
        self.offset = position
        return self.offset == position
      },
      arraysForEval: { [weak self] in self?.innerState() ?? [] })
  }

  func restorePromptSnapshot(_ snapshot: ExactLeafSnapshot, at position: Int) -> Bool {
    guard let prepared = prepareRestore(snapshot, at: position) else { return false }
    return commitRestore(prepared)
  }
}

extension NativeQwen4ExpPLECache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .snapshot }

  func capturePromptSnapshot(at position: Int) -> ExactLeafSnapshot? {
    guard position > 0 else { return nil }
    let current = state
    guard (1...4).contains(current.count) else { return nil }
    return .qwen4PLE(states: current.map(ExactLeafSnapshot.independentContiguous), offset: position)
  }

  func prepareRestore(_ snapshot: ExactLeafSnapshot?, at position: Int) -> PreparedLeafRestore? {
    guard case .qwen4PLE(let saved, let off) = snapshot,
      position > 0, off == position, (1...4).contains(saved.count)
    else { return nil }
    let copies = saved.map(ExactLeafSnapshot.independentContiguous)
    return PreparedLeafRestore(
      targetPosition: position,
      leaf: self,
      kind: .snapshot,
      apply: { [weak self] in
        guard let self else { return false }
        self.state = copies
        self.offset = position
        return self.offset == position
      },
      arraysForEval: { [weak self] in self?.innerState() ?? [] })
  }

  func restorePromptSnapshot(_ snapshot: ExactLeafSnapshot, at position: Int) -> Bool {
    guard let prepared = prepareRestore(snapshot, at: position) else { return false }
    return commitRestore(prepared)
  }
}

extension NativeNaiveN05Cache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind {
    window == nil ? .appendOnly : .snapshot
  }

  func capturePromptSnapshot(at position: Int) -> ExactLeafSnapshot? {
    guard window != nil, position >= 0, offset == position else { return nil }
    return .naiveWindowed(
      rows: state.map(ExactLeafSnapshot.independentContiguous),
      identifier: diskCacheStateIdentifier,
      offset: position)
  }

  func prepareRestore(_ snapshot: ExactLeafSnapshot?, at position: Int) -> PreparedLeafRestore? {
    if window == nil {
      guard snapshot == nil, position >= 0, offset >= position else { return nil }
      if offset > position { guard isTrimmable else { return nil } }
      return PreparedLeafRestore(
        targetPosition: position,
        leaf: self,
        kind: .appendOnly,
        apply: { [weak self] in
          guard let self else { return false }
          return self.exactTrimToPromptPosition(position)
        })
    }
    guard let window,
      case .naiveWindowed(let rows, let id, let off) = snapshot,
      position >= 0, off == position, id == diskCacheStateIdentifier
    else { return nil }
    if position == 0 && rows.isEmpty {
      return PreparedLeafRestore(
        targetPosition: 0,
        leaf: self,
        kind: .snapshot,
        apply: { [weak self] in
          guard let self else { return false }
          return self.restorePromptWindowSnapshot(rows: [], identifier: id, offset: 0)
        },
        arraysForEval: { [weak self] in self?.innerState() ?? [] })
    }
    guard rows.count == (requiresIndexer ? 3 : 2),
      rows.allSatisfy({ $0.ndim == 4 }),
      let key = rows.first,
      key.dim(2) <= position,
      key.dim(2) == min(position, window - 1),
      rows[1].dim(0) == key.dim(0),
      rows[1].dim(1) == key.dim(1),
      rows[1].dim(2) == key.dim(2)
    else { return nil }
    if requiresIndexer {
      let index = rows[2]
      guard index.dim(0) == key.dim(0), index.dim(1) == 1,
        index.dim(2) == key.dim(2), index.dtype == .float32
      else { return nil }
    }
    let copiedRows = rows.map(ExactLeafSnapshot.independentContiguous)
    return PreparedLeafRestore(
      targetPosition: position,
      leaf: self,
      kind: .snapshot,
      apply: { [weak self] in
        guard let self else { return false }
        return self.restorePromptWindowSnapshot(rows: copiedRows, identifier: id, offset: position)
      },
      arraysForEval: { [weak self] in self?.innerState() ?? [] })
  }

  func restorePromptSnapshot(_ snapshot: ExactLeafSnapshot, at position: Int) -> Bool {
    guard let prepared = prepareRestore(snapshot, at: position) else { return false }
    return commitRestore(prepared)
  }
}

extension NativeDeepseekV4Cache: TransactionalPromptLeaf {
  var promptCheckpointKind: NativePromptLeafKind { .snapshot }

  func capturePromptSnapshot(at position: Int) -> ExactLeafSnapshot? {
    guard position >= 0, offset == position else { return nil }
    return capturePromptDeepseekSnapshot()
  }

  func prepareRestore(_ snapshot: ExactLeafSnapshot?, at position: Int) -> PreparedLeafRestore? {
    guard case .deepseekV4(
      let lk, let lv, let localMeta, let dt,
      let cp, let cbk, let cbg, let ip, let ibk, let ibg,
      let cr, let sw) = snapshot,
      position >= 0,
      cr == compressRatio, sw == slidingWindow,
      (5...7).contains(localMeta.count), Int(localMeta[3]) == position,
      (lk == nil) == (lv == nil)
    else { return nil }
    if let lk, let lv {
      guard lk.ndim == 4, lv.ndim == 4,
        lk.dim(0) == lv.dim(0), lk.dim(1) == lv.dim(1), lk.dim(2) == lv.dim(2)
      else { return nil }
    }
    let detached = ExactLeafSnapshot.deepseekV4(
      localKeys: lk.map(ExactLeafSnapshot.independentContiguous),
      localValues: lv.map(ExactLeafSnapshot.independentContiguous),
      localMetaState: localMeta,
      rowDType: dt,
      compPool: cp.map(ExactLeafSnapshot.independentContiguous),
      compBufferKV: cbk.map(ExactLeafSnapshot.independentContiguous),
      compBufferGate: cbg.map(ExactLeafSnapshot.independentContiguous),
      idxPool: ip.map(ExactLeafSnapshot.independentContiguous),
      idxBufferKV: ibk.map(ExactLeafSnapshot.independentContiguous),
      idxBufferGate: ibg.map(ExactLeafSnapshot.independentContiguous),
      compressRatio: cr,
      slidingWindow: sw)
    return PreparedLeafRestore(
      targetPosition: position,
      leaf: self,
      kind: .snapshot,
      apply: { [weak self] in
        guard let self else { return false }
        return self.restorePromptDeepseekSnapshot(detached, at: position)
      },
      arraysForEval: { [weak self] in self?.innerState() ?? [] })
  }

  func restorePromptSnapshot(_ snapshot: ExactLeafSnapshot, at position: Int) -> Bool {
    guard let prepared = prepareRestore(snapshot, at: position) else { return false }
    return commitRestore(prepared)
  }
}

// MARK: - Budget-Aware Structural + Geometric Sparse Ladder Policy

/// Placement policy for complete-grid interior checkpoints (`specs/native-sampling-cache-qualification.md`,
/// "Universal Bit-Exact Prefix Checkpointing (Phase 1)"):
/// - Tail-1 (`N_grid`) and Tail-2 (`N_grid - step`) cover normal Turn 1 -> Turn 2 `gen_prompt` appends.
/// - `structuralPin` preserves the stable `sys+tools` preamble on retries, thinking strips, and sibling forks.
/// - Reverse geometric interior anchors (`N_grid - 2^k * step` for `k >= 2`, i.e. `4S, 8S, 16S, 32S, ...`)
///   cover mid-conversation tool retries/edits with O(log T) checkpoints.
struct NativePromptCheckpointPolicy: Sendable, Equatable {
  static let defaultMaxCheckpoints = 8

  let maxCheckpoints: Int
  let structuralPin: Int?

  init(maxCheckpoints: Int = NativePromptCheckpointPolicy.defaultMaxCheckpoints, structuralPin: Int? = nil) {
    self.maxCheckpoints = max(2, maxCheckpoints)
    self.structuralPin = structuralPin
  }

  /// Dynamic checkpoint count cap sized from Mac usable memory headroom and per-checkpoint footprint:
  /// - 24 GiB tight budgets (`<= 1.5 GiB` spare): 2–3 checkpoints (`sys+tools` + tail-2)
  /// - 64–128 GiB Macs: up to 8–12 structural + geometric checkpoints
  static func recommendedMaxCheckpoints(perCheckpointBytes: UInt64, availableHeadroomBytes: UInt64) -> Int {
    guard perCheckpointBytes > 0 else { return defaultMaxCheckpoints }
    // Allow at most 12.5% of spare headroom (capped at 4 GiB) for one partition's interior ladder.
    let budget = min(UInt64(4) << 30, availableHeadroomBytes / 8)
    let affordable = Int(budget / perCheckpointBytes)
    return max(2, min(12, affordable))
  }

  /// Legal complete-grid positions from `schedule` selected by this ladder policy, sorted ascending.
  func wantedPositions(schedule: NativePromptSchedule, step: Int) -> [Int] {
    guard step > 0 else { return [] }
    var position = 0
    var complete: [Int] = []
    for chunk in schedule.chunks {
      position += chunk
      if chunk == step, position < schedule.tokens {
        complete.append(position)
      }
    }
    return wantedPositions(fromCompleteGrid: complete, step: step)
  }

  /// Selects ladder positions from an ascending array of complete grid ends.
  func wantedPositions(fromCompleteGrid complete: [Int], step: Int) -> [Int] {
    guard !complete.isEmpty, step > 0 else { return [] }
    let completeSet = Set(complete)
    let tail1 = complete[complete.count - 1]
    var selected: Set<Int> = [tail1]
    if complete.count >= 2 {
      selected.insert(complete[complete.count - 2])
    }
    if let pin = resolvedStructuralPin(in: complete), selected.count < maxCheckpoints || pin < tail1 {
      selected.insert(pin)
    }
    var strideChunks = 4 // k = 2 -> 4 * step, then 8, 16, 32, 64...
    while selected.count < maxCheckpoints {
      let delta = strideChunks * step
      guard delta < tail1 else { break }
      let candidate = tail1 - delta
      if completeSet.contains(candidate) {
        selected.insert(candidate)
      }
      if strideChunks > Int.max / 2 { break }
      strideChunks *= 2
    }
    return selected.sorted()
  }

  /// Highest complete grid boundary `<= structuralPin` strictly before `tail1`.
  func resolvedStructuralPin(in complete: [Int]) -> Int? {
    guard let pin = structuralPin, let tail1 = complete.last, pin > 0 else { return nil }
    return complete.last { $0 <= pin && $0 < tail1 }
  }
}

/// Detects the immutable `sys+tools` preamble boundary in rendered chat tokens so the checkpoint
/// ladder can pin its grid edge without an extra template render.
enum NativePromptStructuralBoundary {
  /// End-of-message boundary markers across shipped chat templates (Inkling, Qwen/ChatML, Gemma,
  /// Llama, Harmony, DeepSeek).
  static let candidateBoundaryTokens: [String] = [
    "<|end_message|>",
    "<|im_end|>",
    "<end_of_turn>",
    "<|eot_id|>",
    "<|end|>",
    "<|return|>",
    "<｜end▁of▁sentence｜>",
  ]

  static func detect(
    promptTokens: [Int],
    request: LocalInferenceRequest,
    tokenizer: any Tokenizer,
    step: Int
  ) -> Int? {
    guard step > 0, promptTokens.count > step * 2 else { return nil }
    let hasSystemOrTools = request.messages.first?.role == .system || !request.enabledTools.isEmpty
    guard hasSystemOrTools else { return nil }
    var boundaryIDs = Set<Int>()
    for marker in candidateBoundaryTokens {
      if let id = tokenizer.convertTokenToId(marker) {
        boundaryIDs.insert(id)
      }
    }
    guard !boundaryIDs.isEmpty else { return nil }
    return detect(promptTokens: promptTokens, boundaryTokenIDs: boundaryIDs, step: step)
  }

  /// Pure token-ID boundary detector (unit-testable without a tokenizer).
  static func detect(promptTokens: [Int], boundaryTokenIDs: Set<Int>, step: Int) -> Int? {
    guard step > 0, promptTokens.count > step * 2, !boundaryTokenIDs.isEmpty else { return nil }
    for (index, token) in promptTokens.enumerated() where boundaryTokenIDs.contains(token) {
      let after = index + 1
      guard after >= step, after < promptTokens.count - step else { continue }
      let aligned = (after / step) * step
      return aligned >= step ? aligned : nil
    }
    return nil
  }
}

// MARK: - Universal Leaf-Checkpoint Bundle & Recorder

/// Retained exact checkpoints for any model whose cache tree contains one or more bounded/recurrent
/// `.snapshot` leaves (SWA rings, `sconv4`, `RotatingKVCache`, `MambaCache`, `PLE`, `DeepSeek V4`,
/// windowed `Naive N0.5`, composite `CacheList`) alongside zero or more `.appendOnly` full-attention
/// leaves that rewind in O(1) for zero extra bytes.
struct NativeUniversalPromptCheckpoints {
  struct Plan: Equatable, Sendable {
    let appendOnlyPaths: [CachePath]
    let snapshotPaths: [CachePath]
    let allLeafPaths: [CachePath]

    /// Inspects a concrete cache tree. Returns `nil` when:
    /// - the cache is empty,
    /// - any leaf does not conform to `NativePromptCheckpointLeaf`, or
    /// - there are no `.snapshot` leaves (pure full-attention models keep the zero-overhead ordinary trim path).
    static func inspect(_ cache: [KVCache]) -> Plan? {
      let leaves = CachePath.leaves(in: cache)
      guard !leaves.isEmpty else { return nil }
      var appendOnly: [CachePath] = []
      var snapshot: [CachePath] = []
      var all: [CachePath] = []
      all.reserveCapacity(leaves.count)
      for (path, leaf) in leaves {
        guard let typed = leaf as? NativePromptCheckpointLeaf else { return nil }
        all.append(path)
        switch typed.promptCheckpointKind {
        case .appendOnly: appendOnly.append(path)
        case .snapshot: snapshot.append(path)
        }
      }
      guard !snapshot.isEmpty else { return nil }
      return Plan(appendOnlyPaths: appendOnly, snapshotPaths: snapshot, allLeafPaths: all)
    }
  }

  struct Checkpoint {
    let position: Int
    let snapshots: [CachePath: ExactLeafSnapshot]
    let pinned: Bool

    var bytes: UInt64 {
      snapshots.values.reduce(0) { $0 + $1.bytes }
    }

    var arrays: [MLXArray] {
      snapshots.keys.sorted().flatMap { snapshots[$0]?.arrays ?? [] }
    }

    /// Cache carriers for `NativeKVZeroizer` session wipe.
    var carriers: [[KVCache]] {
      let flat = arrays
      guard !flat.isEmpty else { return [] }
      let carrier = ArraysCache(size: flat.count)
      carrier.state = flat
      return [[carrier]]
    }
  }

  let plan: Plan
  /// Interior complete-grid checkpoints sorted ascending by `position`.
  var chunks: [Checkpoint]
  /// Pre-decode prompt-end snapshot (used to rewind the live cache back to prompt end after decode).
  let end: Checkpoint
  /// Optional pinned `sys+tools` grid position protected from MARCONI eviction.
  let structuralPin: Int?

  /// Extra bytes held by interior checkpoints AND the independently detached pre-decode `end`
  /// snapshot beyond the live cache itself.
  var retainedBytes: UInt64 {
    chunks.reduce(0) { $0 + $1.bytes } + end.bytes
  }

  /// Carriers for every interior and end checkpoint array (for `NativeKVZeroizer`).
  var carriers: [[KVCache]] {
    (chunks + [end]).flatMap(\.carriers)
  }

  /// Captures detached, evaluated snapshots of every `.snapshot` leaf in `plan` at `position`.
  /// Unbounded `.appendOnly` leaves are verified at `position` and NEVER copied (0 bytes).
  static func capture(_ cache: [KVCache], plan: Plan, position: Int, pinned: Bool = false) -> Checkpoint? {
    guard position > 0 else { return nil }
    let leafMap = CachePath.map(cache)
    guard leafMap.count == plan.allLeafPaths.count else { return nil }
    for path in plan.appendOnlyPaths {
      guard let leaf = leafMap[path], leaf.offset == position else { return nil }
    }
    var captured: [CachePath: ExactLeafSnapshot] = [:]
    captured.reserveCapacity(plan.snapshotPaths.count)
    var toEval: [MLXArray] = []
    for path in plan.snapshotPaths {
      guard let leaf = leafMap[path] as? NativePromptCheckpointLeaf,
        let snap = leaf.capturePromptSnapshot(at: position) else { return nil }
      captured[path] = snap
      toEval.append(contentsOf: snap.arrays)
    }
    if !toEval.isEmpty { eval(toEval) }
    return Checkpoint(position: position, snapshots: captured, pinned: pinned)
  }

  /// Phase 1 of two-phase atomic restore: prepares and validates ALL bounded `.snapshot` leaf
  /// restorations and ALL `.appendOnly` trims BEFORE any leaf is mutated.
  static func prepareRestore(_ cache: [KVCache], plan: Plan, to checkpoint: Checkpoint) -> [PreparedLeafRestore]? {
    let leafMap = CachePath.map(cache)
    guard leafMap.count == plan.allLeafPaths.count,
      checkpoint.snapshots.count == plan.snapshotPaths.count else { return nil }
    var prepared: [PreparedLeafRestore] = []
    prepared.reserveCapacity(plan.allLeafPaths.count)
    // Validate and prepare every bounded/recurrent snapshot leaf FIRST before touching append-only leaves.
    for path in plan.snapshotPaths {
      guard let leaf = leafMap[path] as? any TransactionalPromptLeaf,
        leaf.promptCheckpointKind == .snapshot,
        let snap = checkpoint.snapshots[path],
        let item = leaf.prepareRestore(snap, at: checkpoint.position)
      else { return nil }
      prepared.append(item)
    }
    for path in plan.appendOnlyPaths {
      guard let leaf = leafMap[path] as? any TransactionalPromptLeaf,
        leaf.promptCheckpointKind == .appendOnly,
        let item = leaf.prepareRestore(nil, at: checkpoint.position)
      else { return nil }
      prepared.append(item)
    }
    return prepared
  }

  /// Phase 2 of two-phase atomic restore: commits every pre-validated `PreparedLeafRestore`,
  /// materializes restored snapshot arrays in one batched `eval`, and asserts leaf-level offset equality.
  static func commitPreparedRestore(
    _ prepared: [PreparedLeafRestore],
    cache: [KVCache],
    plan: Plan,
    targetPosition: Int
  ) -> Bool {
    guard prepared.count == plan.allLeafPaths.count else { return false }
    var restoredArrays: [MLXArray] = []
    for item in prepared {
      guard item.leaf.commitRestore(item) else { return false }
      if item.kind == .snapshot {
        restoredArrays.append(contentsOf: item.arraysForEval())
      }
    }
    if !restoredArrays.isEmpty { eval(restoredArrays) }
    let leafMap = CachePath.map(cache)
    return plan.allLeafPaths.allSatisfy { path in
      leafMap[path]?.offset == targetPosition
    }
  }

  /// Atomically restores every `.snapshot` leaf and exact-trims every `.appendOnly` leaf to `checkpoint.position`.
  static func restore(_ cache: [KVCache], plan: Plan, to checkpoint: Checkpoint) -> Bool {
    guard let prepared = prepareRestore(cache, plan: plan, to: checkpoint) else { return false }
    return commitPreparedRestore(prepared, cache: cache, plan: plan, targetPosition: checkpoint.position)
  }

  /// Rewinds a cache after decode back to the pre-decode prompt-end checkpoint.
  func rewindToEnd(_ cache: [KVCache]) -> Bool {
    Self.restore(cache, plan: plan, to: end)
  }

  /// Phase 1 rewind helper: validates and prepares the deepest interior checkpoint `<= position`
  /// (`< end.position`) WITHOUT mutating `cache`, so paired callers (e.g. DSpark) can validate both
  /// target and draft before committing either.
  func prepareRewind(
    _ cache: [KVCache],
    toAtMost position: Int
  ) -> (position: Int, prepared: [PreparedLeafRestore], inherited: [Checkpoint])? {
    guard let index = chunks.lastIndex(where: { $0.position <= position && $0.position < end.position }),
      let prepared = Self.prepareRestore(cache, plan: plan, to: chunks[index]) else { return nil }
    return (chunks[index].position, prepared, Array(chunks[...index]))
  }

  /// Rewinds `cache` to the deepest interior checkpoint `<= position` (`< end.position`).
  func rewind(_ cache: [KVCache], toAtMost position: Int) -> (position: Int, inherited: [Checkpoint])? {
    guard let prep = prepareRewind(cache, toAtMost: position),
      Self.commitPreparedRestore(prep.prepared, cache: cache, plan: plan, targetPosition: prep.position)
    else { return nil }
    return (prep.position, prep.inherited)
  }

  /// MARCONI marginal-utility eviction (`gapTokens / jointCheckpointBytes`): drops the lowest-utility
  /// interior checkpoint first, protecting Tail-1 and `pinned` (`sys+tools`) until no unprotected
  /// interior checkpoints remain. `additionalBytesByPosition` adds paired draft checkpoint bytes
  /// into the denominator so joint target+draft bundles evict by true marginal utility.
  @discardableResult
  mutating func evictLowestUtilityCheckpoint(additionalBytesByPosition: [Int: UInt64] = [:]) -> UInt64? {
    guard !chunks.isEmpty else { return nil }
    let tailIndex = chunks.count - 1
    // Tier 1: non-pinned interior checkpoints (excluding Tail-1).
    let unprotected = chunks.indices.filter { $0 != tailIndex && !chunks[$0].pinned }
    let candidateIndices: [Int]
    if !unprotected.isEmpty {
      candidateIndices = unprotected
    } else if chunks.count > 1 {
      // Tier 2: pinned structural checkpoint before dropping Tail-1.
      candidateIndices = chunks.indices.filter { $0 != tailIndex }
    } else {
      // Tier 3: only Tail-1 left.
      candidateIndices = [tailIndex]
    }
    guard let victim = candidateIndices.min(by: { lhs, rhs in
      let lhsPrev = lhs > 0 ? chunks[lhs - 1].position : 0
      let rhsPrev = rhs > 0 ? chunks[rhs - 1].position : 0
      let lhsBytes = chunks[lhs].bytes &+ (additionalBytesByPosition[chunks[lhs].position] ?? 0)
      let rhsBytes = chunks[rhs].bytes &+ (additionalBytesByPosition[chunks[rhs].position] ?? 0)
      let lhsUtil = Double(max(1, chunks[lhs].position - lhsPrev)) / Double(max(1, lhsBytes))
      let rhsUtil = Double(max(1, chunks[rhs].position - rhsPrev)) / Double(max(1, rhsBytes))
      if lhsUtil != rhsUtil { return lhsUtil < rhsUtil }
      return chunks[lhs].position < chunks[rhs].position
    }) else { return nil }
    let victimPos = chunks[victim].position
    let freed = chunks[victim].bytes &+ (additionalBytesByPosition[victimPos] ?? 0)
    chunks.remove(at: victim)
    return freed
  }

  /// Sheds all unprotected interior checkpoints under `.warning` memory pressure (keeping at most
  /// `structuralPin` and Tail-1) and returns total freed bytes.
  @discardableResult
  mutating func trimUnprotectedForMemoryPressure() -> UInt64 {
    guard chunks.count > 1 else { return 0 }
    let tailPosition = chunks.last?.position
    var freed: UInt64 = 0
    chunks.removeAll { checkpoint in
      let keep = checkpoint.pinned || checkpoint.position == tailPosition
      if !keep { freed += checkpoint.bytes }
      return !keep
    }
    return freed
  }
}

/// Pre-decode universal checkpoint recorder driven by `NativePromptBoundary` on the fixed cold grid.
final class NativeUniversalCheckpointRecorder {
  let plan: NativeUniversalPromptCheckpoints.Plan
  let promptTokens: Int
  let policy: NativePromptCheckpointPolicy
  private let wanted: Set<Int>
  private let resolvedPin: Int?
  private var inherited: [NativeUniversalPromptCheckpoints.Checkpoint]
  private var captured: [NativeUniversalPromptCheckpoints.Checkpoint] = []
  private(set) var end: NativeUniversalPromptCheckpoints.Checkpoint?

  init(
    plan: NativeUniversalPromptCheckpoints.Plan,
    schedule: NativePromptSchedule,
    step: Int,
    policy: NativePromptCheckpointPolicy = NativePromptCheckpointPolicy(),
    inherited: [NativeUniversalPromptCheckpoints.Checkpoint] = []
  ) {
    self.plan = plan
    self.promptTokens = schedule.tokens
    self.policy = policy
    var pos = 0
    var complete: [Int] = []
    for chunk in schedule.chunks {
      pos += chunk
      if chunk == step, pos < schedule.tokens { complete.append(pos) }
    }
    self.resolvedPin = policy.resolvedStructuralPin(in: complete)
    self.wanted = Set(policy.wantedPositions(fromCompleteGrid: complete, step: step))
    self.inherited = inherited
  }

  /// Captures a detached snapshot immediately after a completed prefill chunk at `position`.
  func chunkEnded(at position: Int, cache: [KVCache]) {
    guard wanted.contains(position),
      !captured.contains(where: { $0.position == position }),
      !inherited.contains(where: { $0.position == position }),
      let checkpoint = NativeUniversalPromptCheckpoints.capture(
        cache, plan: plan, position: position, pinned: position == resolvedPin) else { return }
    captured.append(checkpoint)
  }

  /// Captures the pre-decode prompt-end snapshot immediately after prefill finishes.
  func promptEnded(cache: [KVCache]) {
    end = NativeUniversalPromptCheckpoints.capture(cache, plan: plan, position: promptTokens, pinned: false)
  }

  var checkpoints: NativeUniversalPromptCheckpoints? {
    guard let end else { return nil }
    var byPosition: [Int: NativeUniversalPromptCheckpoints.Checkpoint] = [:]
    for item in inherited where item.position < end.position {
      let pinned = item.pinned || item.position == resolvedPin
      byPosition[item.position] = NativeUniversalPromptCheckpoints.Checkpoint(
        position: item.position, snapshots: item.snapshots, pinned: pinned)
    }
    for item in captured where item.position < end.position {
      byPosition[item.position] = item
    }
    var merged = byPosition.values.sorted { $0.position < $1.position }
    // Keep only up to `policy.maxCheckpoints`, shedding lowest-utility unprotected checkpoints first.
    var bundle = NativeUniversalPromptCheckpoints(
      plan: plan, chunks: merged, end: end, structuralPin: resolvedPin)
    while bundle.chunks.count > policy.maxCheckpoints {
      if bundle.evictLowestUtilityCheckpoint() == nil { break }
    }
    merged = bundle.chunks
    return NativeUniversalPromptCheckpoints(
      plan: plan, chunks: merged, end: end, structuralPin: resolvedPin)
  }
}

// MARK: - Atomic Inkling-2 DSpark Continuation

/// Retained DSpark draft context state paired atomically with an `InklingModel` target checkpoint
/// entry inside `NativePromptReuse` (`specs/orvlet-engine-inkling-family.md`):
/// - `draftCaches[0, 2]` (`Inkling2SlidingKVCache`) are snapshotted at each checkpoint (`+8 MiB` BF16).
/// - `draftCaches[1]` (`KVCacheSimple`) is NEVER copied into interior checkpoints — it trims in O(1) (`0 B`).
/// - `fRnn` (`4.5 KiB`) and `firstToken` (`4 B`) serve exact prompt repeats in 0 target/draft forwards.
struct NativeInkling2DSparkKept {
  struct DraftCheckpoint {
    let position: Int
    /// Snapshots for bounded local draft context layers (layers 0 and 2).
    let localSnapshots: [Int: ExactLeafSnapshot]

    var bytes: UInt64 {
      localSnapshots.values.reduce(0) { $0 + $1.bytes }
    }

    var arrays: [MLXArray] {
      localSnapshots.keys.sorted().flatMap { localSnapshots[$0]?.arrays ?? [] }
    }

    var carriers: [[KVCache]] {
      let flat = arrays
      guard !flat.isEmpty else { return [] }
      let carrier = ArraysCache(size: flat.count)
      carrier.state = flat
      return [[carrier]]
    }
  }

  let draftCaches: [KVCache]
  var draftChunks: [DraftCheckpoint]
  let draftEnd: DraftCheckpoint
  let fRnn: MLXArray
  let firstToken: Int

  /// Extra bytes held by the DSpark continuation (live draft caches + draft chunk snapshots +
  /// independently retained `draftEnd` snapshot + `fRnn`).
  var retainedBytes: UInt64 {
    let liveDraftBytes = draftCaches.flatMap { $0.innerState() }.reduce(UInt64(0)) { $0 + UInt64($1.nbytes) }
    let chunkBytes = draftChunks.reduce(UInt64(0)) { $0 + $1.bytes }
    return liveDraftBytes + chunkBytes + draftEnd.bytes + UInt64(fRnn.nbytes)
  }

  var carriers: [[KVCache]] {
    var result: [[KVCache]] = [draftCaches]
    result += (draftChunks + [draftEnd]).flatMap(\.carriers)
    let rnnCarrier = ArraysCache(size: 1)
    rnnCarrier.state = [fRnn]
    result.append([rnnCarrier])
    return result
  }

  static func captureDraftCheckpoint(_ draftCaches: [KVCache], position: Int) -> DraftCheckpoint? {
    guard position > 0, !draftCaches.isEmpty else { return nil }
    var locals: [Int: ExactLeafSnapshot] = [:]
    var toEval: [MLXArray] = []
    for (idx, layer) in draftCaches.enumerated() {
      guard let typed = layer as? NativePromptCheckpointLeaf, layer.offset == position else { return nil }
      if typed.promptCheckpointKind == .snapshot {
        guard let snap = typed.capturePromptSnapshot(at: position) else { return nil }
        locals[idx] = snap
        toEval.append(contentsOf: snap.arrays)
      }
    }
    if !toEval.isEmpty { eval(toEval) }
    return DraftCheckpoint(position: position, localSnapshots: locals)
  }

  /// Phase 1 of two-phase atomic draft restore: validates and prepares every draft layer BEFORE
  /// mutating any draft cache.
  static func prepareRestoreDraftCaches(
    _ draftCaches: [KVCache],
    to checkpoint: DraftCheckpoint
  ) -> [PreparedLeafRestore]? {
    guard !draftCaches.isEmpty else { return nil }
    var snapshotIndices: [Int] = []
    var appendIndices: [Int] = []
    for (idx, layer) in draftCaches.enumerated() {
      guard let typed = layer as? any TransactionalPromptLeaf else { return nil }
      switch typed.promptCheckpointKind {
      case .snapshot: snapshotIndices.append(idx)
      case .appendOnly: appendIndices.append(idx)
      }
    }
    guard checkpoint.localSnapshots.count == snapshotIndices.count else { return nil }
    var prepared: [PreparedLeafRestore] = []
    prepared.reserveCapacity(draftCaches.count)
    for idx in snapshotIndices {
      guard let typed = draftCaches[idx] as? any TransactionalPromptLeaf,
        let snap = checkpoint.localSnapshots[idx],
        let item = typed.prepareRestore(snap, at: checkpoint.position)
      else { return nil }
      prepared.append(item)
    }
    for idx in appendIndices {
      guard let typed = draftCaches[idx] as? any TransactionalPromptLeaf,
        let item = typed.prepareRestore(nil, at: checkpoint.position)
      else { return nil }
      prepared.append(item)
    }
    return prepared
  }

  /// Phase 2 of two-phase atomic draft restore.
  static func commitPreparedDraftRestore(
    _ prepared: [PreparedLeafRestore],
    draftCaches: [KVCache],
    targetPosition: Int
  ) -> Bool {
    guard prepared.count == draftCaches.count else { return false }
    var restoredArrays: [MLXArray] = []
    for item in prepared {
      guard item.leaf.commitRestore(item) else { return false }
      if item.kind == .snapshot {
        restoredArrays.append(contentsOf: item.arraysForEval())
      }
    }
    if !restoredArrays.isEmpty { eval(restoredArrays) }
    return draftCaches.allSatisfy { $0.offset == targetPosition }
  }

  static func restoreDraftCaches(_ draftCaches: [KVCache], to checkpoint: DraftCheckpoint) -> Bool {
    guard let prepared = prepareRestoreDraftCaches(draftCaches, to: checkpoint) else { return false }
    return commitPreparedDraftRestore(prepared, draftCaches: draftCaches, targetPosition: checkpoint.position)
  }

  func rewindToEnd() -> Bool {
    Self.restoreDraftCaches(draftCaches, to: draftEnd)
  }

  /// Phase 1 draft rewind: validates and prepares the draft checkpoint at `position` WITHOUT
  /// mutating `draftCaches`.
  func prepareRewind(
    to position: Int
  ) -> (prepared: [PreparedLeafRestore], inherited: [DraftCheckpoint])? {
    guard let idx = draftChunks.lastIndex(where: { $0.position == position }),
      let prepared = Self.prepareRestoreDraftCaches(draftCaches, to: draftChunks[idx]) else { return nil }
    return (prepared, Array(draftChunks[...idx]))
  }

  func rewind(to position: Int) -> [DraftCheckpoint]? {
    guard let prep = prepareRewind(to: position),
      Self.commitPreparedDraftRestore(prep.prepared, draftCaches: draftCaches, targetPosition: position)
    else { return nil }
    return prep.inherited
  }

  /// Drops draft checkpoints whose positions were evicted from the paired target ladder.
  mutating func syncPositions(with keptPositions: Set<Int>) {
    draftChunks.removeAll { !keptPositions.contains($0.position) }
  }
}
