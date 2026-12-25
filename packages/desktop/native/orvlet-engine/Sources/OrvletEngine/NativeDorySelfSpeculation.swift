// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Generalized loop-model speculative drafting policy (`specs/glm54-loop-hybrid-kv-and-dsa.md`,
/// `specs/orvlet-engine-dory-self-speculation-row-2265.md`).
///
/// - `selfSpecExact`: Permits reduced-depth (1-loop) self-speculation verified against the
///   full-loop target. Requires `kvMode == .perLoop` so one-loop KV state is never overwritten.
/// - `promptLookupOnly`: Permits prompt n-gram lookup drafting only and refuses reduced-depth
///   loop drafting. Gated 2-pass looped models such as GLM-5.4 default to `.promptLookupOnly`
///   until real checkpoint acceptance rates and verify parity are qualified.
/// - `disabled`: Disables all speculative drafting (plain target decoding only) and refuses
///   reduced-depth self-speculation.
enum LoopSpeculationPolicy: String, Sendable, Equatable, CaseIterable {
  case selfSpecExact = "self_spec_exact"
  case promptLookupOnly = "prompt_lookup_only"
  case disabled = "disabled"

  /// Default policy for gated 2-pass hybrid-KV looped models (such as GLM-5.4) until real
  /// checkpoint acceptance and batched-verify parity are qualified.
  static let gatedTwoPassDefault: Self = .promptLookupOnly
}

/// Dory self-speculation: a one-loop draft and a full-loop verify (row 2265,
/// specs/orvlet-engine-dory-self-speculation-row-2265.md), generalized with `LoopSpeculationPolicy`
/// (`specs/glm54-loop-hybrid-kv-and-dsa.md`).
///
/// Dory's recurrent block is the same at every loop, so a one-loop pass is a cheap approximation of
/// the four-loop answer. With per-loop key/value caches the cheap pass has its own exact state and
/// the full-loop pass verifies it; with the single-cache `lastLoop` layout the one-loop state has
/// already been overwritten, so reduced-depth drafting would not be exact and is refused here.
/// Gated 2-pass models (such as GLM-5.4) default to `.promptLookupOnly` until real checkpoint
/// acceptance and exact verify parity are qualified.
///
/// Drafts come from prompt lookup (an n-gram in the prompt that continues the current suffix) and,
/// only when `policy == .selfSpecExact` with `kvMode == .perLoop`, from the model's own one-loop
/// pass. The verifier only ever emits tokens the full-loop target produced, which is what makes
/// the reply token-identical to plain decoding by construction.
enum NativeDorySelfSpeculation {
  typealias Policy = LoopSpeculationPolicy

  struct Configuration: Sendable, Equatable {
    /// The loop count the request asked for (the verify depth).
    let verifyLoops: Int
    /// The draft always runs one loop when `policy == .selfSpecExact`.
    let draftLoops = 1
    let maximumDraft: Int
    let promptLookupMinimum: Int
    let kvMode: NativeDory.KVMode
    let policy: LoopSpeculationPolicy

    static let maximumDraftLimit = 8

    init(
      verifyLoops: Int,
      maximumDraft: Int,
      promptLookupMinimum: Int,
      kvMode: NativeDory.KVMode,
      policy: LoopSpeculationPolicy = .selfSpecExact
    ) throws {
      guard verifyLoops >= 1, verifyLoops <= 8 else {
        throw refusal("verifyLoops \(verifyLoops) is outside 1...8")
      }
      guard maximumDraft >= 1, maximumDraft <= Self.maximumDraftLimit else {
        throw refusal("maximumDraft \(maximumDraft) is outside 1...\(Self.maximumDraftLimit)")
      }
      guard promptLookupMinimum >= 2, promptLookupMinimum <= maximumDraft + 1 else {
        throw refusal("promptLookupMinimum \(promptLookupMinimum) must be 2...\(maximumDraft + 1)")
      }
      if policy == .selfSpecExact {
        guard kvMode == .perLoop else {
          throw refusal(
            "Dory self-speculation needs per-loop key/value caches; the last-loop layout overwrites the one-loop state before it can be verified")
        }
      }
      self.verifyLoops = verifyLoops
      self.maximumDraft = maximumDraft
      self.promptLookupMinimum = promptLookupMinimum
      self.kvMode = kvMode
      self.policy = policy
    }

    /// True iff this configuration admits reduced-depth (1-loop) self-speculation.
    var permitsReducedDepthSelfSpeculation: Bool {
      policy == .selfSpecExact && kvMode == .perLoop
    }

    /// Fail-closed admission check for reduced-depth loop self-speculation.
    /// Refuses whenever `policy != .selfSpecExact` or `kvMode != .perLoop`.
    func validateReducedDepthSelfSpeculation() throws {
      guard policy == .selfSpecExact else {
        throw refusal(
          "Reduced-depth loop self-speculation is refused under policy `\(policy.rawValue)`; only `self_spec_exact` is admitted (gated 2-pass models such as GLM-5.4 default to `prompt_lookup_only` until live checkpoint acceptance and verify parity are qualified)")
      }
      guard kvMode == .perLoop else {
        throw refusal(
          "Reduced-depth loop self-speculation needs per-loop key/value caches; `\(kvMode.rawValue)` overwrites the one-loop state before it can be verified")
      }
    }

    /// A configuration for a request's reasoning effort, from the Dory model config.
    static func make(
      dory: NativeDory.Configuration, effort: String, kvMode: NativeDory.KVMode,
      maximumDraft: Int = 4, policy: LoopSpeculationPolicy = .selfSpecExact
    ) throws -> Self {
      try Self(
        verifyLoops: dory.loops(forEffort: effort), maximumDraft: maximumDraft,
        promptLookupMinimum: 2, kvMode: kvMode, policy: policy)
    }

    /// Default configuration for gated 2-pass looped models (such as GLM-5.4), defaulting to
    /// `.promptLookupOnly` until real checkpoint acceptance and parity are qualified.
    static func forGatedTwoPassLoop(
      verifyLoops: Int = 2,
      maximumDraft: Int = 4,
      promptLookupMinimum: Int = 2,
      kvMode: NativeDory.KVMode = .lastLoop,
      policy: LoopSpeculationPolicy = .gatedTwoPassDefault
    ) throws -> Self {
      try Self(
        verifyLoops: verifyLoops,
        maximumDraft: maximumDraft,
        promptLookupMinimum: promptLookupMinimum,
        kvMode: kvMode,
        policy: policy
      )
    }
  }

  enum Source: String, Sendable, Equatable {
    case promptLookup = "prompt_lookup"
    case oneLoop = "one_loop"
    case disabled = "disabled"
  }

  struct Draft: Sendable, Equatable {
    let tokens: [Int]
    let source: Source
  }

  /// The longest suffix of `history` that also occurs earlier in `prompt`, extended by the tokens
  /// that followed it there. The match must start before the suffix itself, so a repeated tail
  /// cannot draft from its own occurrence.
  static func promptLookup(
    prompt: [Int], history: [Int], minimum: Int, maximum: Int
  ) -> [Int] {
    guard minimum >= 1, maximum >= 1, history.count >= minimum, prompt.count > minimum else { return [] }
    var best: [Int] = []
    for length in stride(from: min(history.count, prompt.count - 1), through: minimum, by: -1) {
      let suffix = Array(history.suffix(length))
      for start in 0 ... (prompt.count - length - 1) {
        guard Array(prompt[start ..< start + length]) == suffix else { continue }
        let continuation = Array(prompt[(start + length)...].prefix(maximum))
        if continuation.count > best.count { best = continuation }
      }
      if !best.isEmpty { break }
    }
    return best
  }

  /// Explicit fail-closed reduced-depth (1-loop) drafting entry point.
  /// Throws `CoreFailure(code: "unavailable_capability", ...)` whenever `policy != .selfSpecExact`
  /// or `kvMode != .perLoop`.
  static func draftReducedDepth(
    history: [Int], configuration: Configuration,
    oneLoop: ([Int]) -> Int
  ) throws -> Draft {
    try configuration.validateReducedDepthSelfSpeculation()
    var tokens: [Int] = []
    var context = history
    for _ in 0 ..< configuration.maximumDraft {
      let token = oneLoop(context)
      tokens.append(token)
      context.append(token)
    }
    return Draft(tokens: tokens, source: .oneLoop)
  }

  /// A draft governed by `configuration.policy`:
  /// - `.disabled`: returns an empty draft without calling prompt lookup or `oneLoop`.
  /// - `.promptLookupOnly`: uses prompt lookup when it matches, otherwise returns an empty draft
  ///   (never calls `oneLoop`).
  /// - `.selfSpecExact`: prefers prompt lookup and falls back to the one-loop pass's greedy
  ///   continuation for at most `maximumDraft` tokens.
  static func draft(
    prompt: [Int], history: [Int], configuration: Configuration,
    oneLoop: ([Int]) -> Int
  ) -> Draft {
    switch configuration.policy {
    case .disabled:
      return Draft(tokens: [], source: .disabled)
    case .promptLookupOnly:
      let lookup = promptLookup(
        prompt: prompt, history: history,
        minimum: configuration.promptLookupMinimum, maximum: configuration.maximumDraft)
      return Draft(tokens: lookup, source: .promptLookup)
    case .selfSpecExact:
      let lookup = promptLookup(
        prompt: prompt, history: history,
        minimum: configuration.promptLookupMinimum, maximum: configuration.maximumDraft)
      if !lookup.isEmpty { return Draft(tokens: lookup, source: .promptLookup) }
      guard configuration.permitsReducedDepthSelfSpeculation else {
        return Draft(tokens: [], source: .disabled)
      }
      var tokens: [Int] = []
      var context = history
      for _ in 0 ..< configuration.maximumDraft {
        let token = oneLoop(context)
        tokens.append(token)
        context.append(token)
      }
      return Draft(tokens: tokens, source: .oneLoop)
    }
  }

  struct Verification: Sendable, Equatable {
    let accepted: Int
    /// The tokens this verify step emits: the accepted draft prefix plus one full-loop token.
    let emitted: [Int]
    let source: Source
  }

  /// Verifies a draft against the full-loop target. The target is called once per draft position
  /// until the first mismatch; the token it produces at that position is emitted too.
  static func verify(
    draft: Draft, history: [Int], target: ([Int]) -> Int, maximum: Int
  ) -> Verification {
    let cap = max(0, min(maximum, draft.tokens.count))
    var accepted = 0
    var context = history
    for token in draft.tokens.prefix(cap) {
      let expected = target(context)
      if expected == token {
        context.append(token)
        accepted += 1
      } else {
        return Verification(accepted: accepted, emitted: Array(draft.tokens.prefix(accepted)) + [expected], source: draft.source)
      }
    }
    let next = target(context)
    return Verification(
      accepted: accepted, emitted: Array(draft.tokens.prefix(accepted)) + [next], source: draft.source)
  }

  /// A generation session that proves the exactness property on a scripted model: it emits only
  /// full-loop target tokens, and counts the full-loop passes it needed.
  struct Session: Sendable {
    let configuration: Configuration
    let prompt: [Int]
    let target: @Sendable ([Int]) -> Int
    let oneLoop: @Sendable ([Int]) -> Int
    private(set) var history: [Int]
    private(set) var verifyPasses = 0
    private(set) var draftedTokens = 0
    private(set) var acceptedTokens = 0
    private(set) var emittedTokens = 0

    init(
      configuration: Configuration, prompt: [Int], history: [Int],
      target: @escaping @Sendable ([Int]) -> Int, oneLoop: @escaping @Sendable ([Int]) -> Int
    ) {
      self.configuration = configuration
      self.prompt = prompt
      self.history = history
      self.target = target
      self.oneLoop = oneLoop
    }

    /// Generates `count` tokens. Every token appended is a full-loop target token.
    mutating func generate(_ count: Int) -> [Int] {
      var output: [Int] = []
      while output.count < count {
        let draft = NativeDorySelfSpeculation.draft(
          prompt: prompt, history: history, configuration: configuration, oneLoop: oneLoop)
        let result = NativeDorySelfSpeculation.verify(
          draft: draft, history: history, target: target,
          maximum: min(configuration.maximumDraft, count - output.count))
        verifyPasses += 1
        draftedTokens += draft.tokens.count
        acceptedTokens += result.accepted
        let take = result.emitted.prefix(count - output.count)
        output.append(contentsOf: take)
        history.append(contentsOf: take)
        emittedTokens += take.count
      }
      return output
    }

    /// Tokens emitted per full-loop verify pass; plain decoding needs one pass per token.
    var tokensPerVerifyPass: Double {
      verifyPasses > 0 ? Double(emittedTokens) / Double(verifyPasses) : 0
    }
  }

  /// Plain greedy decoding with the full-loop target, the comparison baseline.
  static func plain(
    history: [Int], count: Int, target: ([Int]) -> Int
  ) -> [Int] {
    var context = history
    var output: [Int] = []
    for _ in 0 ..< count {
      let token = target(context)
      output.append(token)
      context.append(token)
    }
    return output
  }

  private static func refusal(_ message: String) -> CoreFailure {
    CoreFailure(code: "unavailable_capability", message: message)
  }
}
