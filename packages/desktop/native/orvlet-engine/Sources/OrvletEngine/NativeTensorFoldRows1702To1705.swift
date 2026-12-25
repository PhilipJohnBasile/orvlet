// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

// Native Orvlet Engine implementation of TensorFold row 1703
// (specs/orvlet-engine-tensorfold-rows-1702-1706.md): thinking token budget, answer-token reserve and
// 32-gram verbatim loop guard. Row 1702 lives in NativeRecallRow1702.swift, row 1704 in
// NativeKernelContractRow1704.swift and row 1705 in NativeLoRAFoldRow1705.swift.

// MARK: - Row 1703: Thinking Budget, Reserve & Verbatim Loop Guard

final class NativeReasoningLongLoopIndexRow1703 {
  static let gram = 32
  static let minPeriod = 9
  static let minRepeat = 1024
  static let shortPeriodMax = 8
  static let shortCycleRepeats = 4

  private var lastByHash: [UInt64: Int] = [:]
  private var prevEnd: [Int] = []
  private var indexedUpTo = 0

  private static func hashGram(_ tokens: [Int], endExclusive: Int) -> UInt64 {
    var h: UInt64 = 0x6c6f_6f70_cbf2_9ce4
    for i in (endExclusive - gram)..<endExclusive {
      let v = UInt64(bitPattern: Int64(tokens[i]))
      h = (h ^ v) &* 0x100_0000_01b3
    }
    return h
  }

  static func checkShortCycle(_ tokens: [Int], n: Int) -> Int? {
    guard n >= shortCycleRepeats else { return nil }
    for p in 1...shortPeriodMax {
      let total = shortCycleRepeats * p
      guard n >= total else { continue }
      var matches = true
      for k in 1...((shortCycleRepeats - 1) * p) where tokens[n - k] != tokens[n - k - p] {
        matches = false
        break
      }
      if matches { return p }
    }
    return nil
  }

  func observeAndCheck(_ tokens: [Int], endExclusive: Int) -> Int? {
    while indexedUpTo < endExclusive - 1 {
      indexPosition(tokens, endExclusive: indexedUpTo + 1)
    }
    if let shortPeriod = Self.checkShortCycle(tokens, n: endExclusive) {
      indexPosition(tokens, endExclusive: endExclusive)
      return shortPeriod
    }
    let period = checkAt(tokens, n: endExclusive)
    indexPosition(tokens, endExclusive: endExclusive)
    return period
  }

  private func indexPosition(_ tokens: [Int], endExclusive: Int) {
    while indexedUpTo < endExclusive {
      indexedUpTo += 1
      if indexedUpTo < Self.gram {
        prevEnd.append(0)
        continue
      }
      let key = Self.hashGram(tokens, endExclusive: indexedUpTo)
      prevEnd.append(lastByHash[key] ?? 0)
      lastByHash[key] = indexedUpTo
    }
  }

  private func checkAt(_ tokens: [Int], n: Int) -> Int? {
    guard n >= Self.gram + Self.minPeriod else { return nil }
    let key = Self.hashGram(tokens, endExclusive: n)
    var q = lastByHash[key] ?? 0
    while q > 0 && q + Self.minPeriod > n {
      q = prevEnd[q - 1]
    }
    guard q > 0 else { return nil }
    let period = n - q
    let need = max(period, Self.minRepeat)
    guard n >= need + period else { return nil }
    for k in 1...need where tokens[n - k] != tokens[n - k - period] {
      return nil
    }
    return period
  }
}

/// MLX `LogitProcessor` enforcing `--thinking-budget` and `--loop-guard` inside `<think>...</think>`
/// by forcing the closing delimiter tokens once the budget or loop detector triggers (row 1703).
final class NativeReasoningBudgetLoopProcessorRow1703: LogitProcessor, @unchecked Sendable {
  /// The budget in force for one request (row 3085): a per-request budget always wins; the
  /// engine-wide default applies only when the request starts in thinking mode and states none.
  /// A stated reserve still caps thinking as before, so it combines with the default by minimum.
  static func effectiveBudget(requestBudget: Int?, reserveBudget: Int?,
    startsInsideThinking: Bool, defaultBudget: Int?) -> Int? {
    if let requestBudget {
      return reserveBudget.map { min(requestBudget, $0) } ?? requestBudget
    }
    let fallback = startsInsideThinking ? defaultBudget : nil
    switch (reserveBudget, fallback) {
    case (let reserve?, let fallback?): return min(reserve, fallback)
    case (let reserve?, nil): return reserve
    case (nil, let fallback?): return fallback
    case (nil, nil): return nil
    }
  }

  let thinkingBudget: Int?
  let loopGuard: Bool
  /// Row 3454: `--strict-thinking` EOS guard bound into decoding.
  let strictThinking: Bool
  let eosTokenIDs: Set<Int>
  /// Row 3084: the opt-in fuzzy word-level loop guard, its text decoder and the output capacity left
  /// at the start of the request (used to decide whether the row 3083 control span still fits).
  let loopMode: ReasoningLoopMode
  private let decode: (([Int]) -> String)?
  private let outputCapacity: Int?
  /// Row 3083: tokens of the committed guidance text that precede the closing marker.
  let guidanceTokenCount: Int
  /// Row 3083: the budget was lowered (or left unenforced) so the control span fits; reported once.
  var budgetNote: String?
  /// Row 3084: one entry per firing (model thinking tokens, coverage).
  private var loopFirings: [(thinkingTokens: Int, coverage: Double)] = []
  var firings: [(thinkingTokens: Int, coverage: Double)] {
    lock.withLock {
      flushDeferredLocked()
      return loopFirings
    }
  }
  /// Row 3084 stop mode: the generation loop ends the request with the length finish reason.
  private var _stopRequested = false
  var stopRequested: Bool {
    lock.withLock {
      if !_stopRequested, loopMode != .off,
        (_modelThinkingTokens + 1) % FuzzyReasoningLoopDetectorRow3084.interval == 0
          || (reasoningTokens.count + 1) % FuzzyReasoningLoopDetectorRow3084.interval == 0
      {
        flushDeferredLocked()
      }
      return _stopRequested
    }
  }
  /// Row 3454: how many premature EOS candidates inside an open `<think>` span were blocked.
  private var _blockedPrematureEosCount = 0
  var blockedPrematureEosCount: Int {
    lock.withLock {
      flushDeferredLocked()
      return _blockedPrematureEosCount
    }
  }
  private var sampledCount = 0
  let startTokens: [Int]
  let endTokens: [Int]
  let forcedCloseTokens: [Int]
  private var activeForcedTokens: [Int]
  private let lock = NSLock()
  private var deferredToken: MLXArray?
  private var insideThinking: Bool
  private var strictThinkOpen: Bool
  private var preThinkTokens: [Int] = []
  private var strictPreThinkTokens: [Int] = []
  private var reasoningTokens: [Int] = []
  private var forcingIndex: Int?
  private var _closedBy: String?
  var closedBy: String? {
    lock.withLock {
      flushDeferredLocked()
      return _closedBy
    }
  }
  /// Model-origin thinking tokens (forced closing tokens and the closing delimiter excluded),
  /// counted on every thinking request with or without a budget (row 3085).
  private var _modelThinkingTokens = 0
  var modelThinkingTokens: Int {
    lock.withLock {
      flushDeferredLocked()
      return _modelThinkingTokens
    }
  }
  var hasDeferredToken: Bool {
    lock.withLock { deferredToken != nil }
  }
  private let longLoop = NativeReasoningLongLoopIndexRow1703()

  init(
    thinkingBudget: Int?,
    loopGuard: Bool,
    forcedCloseTokens: [Int],
    startTokens: [Int] = [],
    endTokens: [Int] = [],
    startsInsideThinking: Bool = true,
    guidanceTokenCount: Int = 0,
    loopMode: ReasoningLoopMode = .off,
    outputCapacity: Int? = nil,
    decode: (([Int]) -> String)? = nil,
    strictThinking: Bool = false,
    eosTokenIDs: Set<Int> = [],
    promptOpensThink: Bool? = nil
  ) {
    self.thinkingBudget = thinkingBudget
    self.loopGuard = loopGuard
    self.strictThinking = strictThinking
    self.eosTokenIDs = eosTokenIDs
    self.guidanceTokenCount = guidanceTokenCount
    self.loopMode = loopMode
    self.outputCapacity = outputCapacity
    self.decode = decode
    self.forcedCloseTokens = forcedCloseTokens
    self.activeForcedTokens = forcedCloseTokens
    self.startTokens = startTokens
    self.endTokens = endTokens.isEmpty ? forcedCloseTokens : endTokens
    self.insideThinking = startsInsideThinking
    self.strictThinkOpen = promptOpensThink ?? startsInsideThinking
  }

  func prompt(_ prompt: MLXArray) {}

  func flushDeferred() {
    lock.withLock {
      flushDeferredLocked()
    }
  }

  private func flushDeferredLocked() {
    guard let pending = deferredToken else { return }
    deferredToken = nil
    consumeLocked(pending.reshaped(-1)[0].item(Int.self))
  }

  private static func forceToken(_ target: Int, in logits: MLXArray) -> MLXArray {
    let vocab = logits.dim(-1)
    guard target >= 0 && target < vocab else { return logits }
    var mask = [Float](repeating: -.infinity, count: vocab)
    mask[target] = 0
    return logits + MLXArray(mask).asType(logits.dtype)
  }

  func process(logits: MLXArray) -> MLXArray {
    lock.withLock {
      if deferredToken != nil {
        let shouldDrain =
          forcingIndex != nil
          || strictThinking
          || (thinkingBudget.map { max(_modelThinkingTokens, reasoningTokens.count) + 1 >= $0 } == true)
          || loopGuard
          || (loopMode != .off
            && ((_modelThinkingTokens + 1) % FuzzyReasoningLoopDetectorRow3084.interval == 0
              || (reasoningTokens.count + 1) % FuzzyReasoningLoopDetectorRow3084.interval == 0))
        if shouldDrain {
          flushDeferredLocked()
        }
      }
      if let idx = forcingIndex, idx < activeForcedTokens.count {
        return Self.forceToken(activeForcedTokens[idx], in: logits)
      }
      // Row 3454: `--strict-thinking` EOS guard blocks premature EOS while a `<think>` span is open,
      // forcing `</think>` on premature EOS candidates and masking EOS from stochastic tails.
      // Safe max-token termination: once outputCapacity is exhausted, stand down so decoding exits.
      if strictThinking, strictThinkOpen, !eosTokenIDs.isEmpty {
        if let cap = outputCapacity, sampledCount >= cap {
          return logits
        }
        let vocab = logits.dim(-1)
        let validEOS = eosTokenIDs.filter { $0 >= 0 && $0 < vocab }
        guard !validEOS.isEmpty else { return logits }
        let topCandidate = argMax(logits, axis: -1).reshaped(-1)[0].item(Int.self)
        let candidateIsEos = validEOS.contains(topCandidate)
        let verdict = StrictThinkingEosGuard.evaluate(StrictThinkingEosGuard.State(
          insideThinkBlock: strictThinkOpen,
          thinkingTokensGenerated: _modelThinkingTokens,
          maxThinkingTokens: thinkingBudget,
          candidateIsEos: candidateIsEos,
          strictThinking: strictThinking
        ))
        if verdict.forceCloseThinkTag, !endTokens.isEmpty {
          if verdict.suppressEos {
            _blockedPrematureEosCount += 1
          }
          if _closedBy == nil {
            _closedBy = candidateIsEos ? "strict_thinking_eos_guard" : "thinking_budget"
          }
          activeForcedTokens = candidateIsEos ? endTokens : forcedCloseTokens
          forcingIndex = 0
          return Self.forceToken(activeForcedTokens[0], in: logits)
        }
        // Mask EOS tokens from stochastic sampling while `<think>` remains open.
        let tailVerdict = StrictThinkingEosGuard.evaluate(StrictThinkingEosGuard.State(
          insideThinkBlock: strictThinkOpen,
          thinkingTokensGenerated: _modelThinkingTokens,
          maxThinkingTokens: thinkingBudget,
          candidateIsEos: true,
          strictThinking: strictThinking
        ))
        if tailVerdict.suppressEos, validEOS.count < vocab {
          var mask = [Float](repeating: 0, count: vocab)
          for eos in validEOS { mask[eos] = -.infinity }
          return logits + MLXArray(mask).asType(logits.dtype)
        }
      }
      return logits
    }
  }

  func didSample(token: MLXArray) {
    lock.withLock {
      if let previous = deferredToken {
        deferredToken = nil
        consumeLocked(previous.reshaped(-1)[0].item(Int.self))
      }
      deferredToken = token
    }
  }

  func observe(_ id: Int) {
    lock.withLock {
      flushDeferredLocked()
      consumeLocked(id)
    }
  }

  private func consumeLocked(_ id: Int) {
    sampledCount += 1
    if let idx = forcingIndex {
      if idx + 1 >= activeForcedTokens.count {
        forcingIndex = nil
        insideThinking = false
        strictThinkOpen = false
        strictPreThinkTokens.removeAll()
      } else {
        forcingIndex = idx + 1
      }
      return
    }
    if !strictThinkOpen, !startTokens.isEmpty {
      strictPreThinkTokens.append(id)
      if strictPreThinkTokens.count >= startTokens.count,
         Array(strictPreThinkTokens.suffix(startTokens.count)) == startTokens {
        strictThinkOpen = true
        strictPreThinkTokens.removeAll()
      }
    }
    if !insideThinking {
      guard !startTokens.isEmpty else { return }
      preThinkTokens.append(id)
      if preThinkTokens.count >= startTokens.count,
         Array(preThinkTokens.suffix(startTokens.count)) == startTokens {
        insideThinking = true
        strictThinkOpen = true
        preThinkTokens.removeAll()
        strictPreThinkTokens.removeAll()
      }
      return
    }
    if reasoningTokens.isEmpty && !startTokens.isEmpty && startTokens.count == 1 && id == startTokens[0] {
      // Ignore a leading <think> token if the model emits it at the start of an already-open thinking span.
      strictThinkOpen = true
      strictPreThinkTokens.removeAll()
      return
    }
    reasoningTokens.append(id)
    if !endTokens.isEmpty, reasoningTokens.count >= endTokens.count,
       Array(reasoningTokens.suffix(endTokens.count)) == endTokens {
      _modelThinkingTokens = max(0, reasoningTokens.count - endTokens.count)
      insideThinking = false
      strictThinkOpen = false
      strictPreThinkTokens.removeAll()
      return
    }
    _modelThinkingTokens = reasoningTokens.count
    if let budget = thinkingBudget, _modelThinkingTokens >= budget {
      _closedBy = "thinking_budget"
      activeForcedTokens = forcedCloseTokens
      forcingIndex = 0
      return
    }
    if loopGuard, longLoop.observeAndCheck(reasoningTokens, endExclusive: reasoningTokens.count) != nil {
      _closedBy = "loop_guard"
      activeForcedTokens = forcedCloseTokens
      forcingIndex = 0
      return
    }
    // Row 3084: the fuzzy word-level guard runs every 512 model-origin thinking tokens.
    if loopMode != .off, let decode, _modelThinkingTokens % FuzzyReasoningLoopDetectorRow3084.interval == 0,
       let finding = FuzzyReasoningLoopDetectorRow3084.check(decode(reasoningTokens)) {
      loopFirings.append((_modelThinkingTokens, finding.coverage))
      _closedBy = "reasoning_loop"
      // Conclude commits the control span only while it still fits (guidance, close, one answer token).
      let required = forcedCloseTokens.count + 1
      let remaining = outputCapacity.map { $0 - sampledCount }
      if loopMode == .conclude, remaining.map({ $0 > required }) ?? true {
        activeForcedTokens = forcedCloseTokens
        forcingIndex = 0
      } else {
        _stopRequested = true
      }
    }
  }
}

