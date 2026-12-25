// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Whether a loaded DFlash 2 draft has earned the right to serve requests, decided by a startup
/// microbenchmark on this target and this Mac (specs/dflash2-speculation.md, "Startup gate").
///
/// The rule is deliberately conservative: the draft must beat plain decoding by `requiredGain` on
/// the median of `runs` alternating measurements of the same token count. A tie, a loss, too few
/// samples or a failed run disables speculation; the request then takes the ordinary decode path.
/// The decision never throws, because a slow or incompatible benchmark must not make a target
/// unloadable.
struct NativeDFlashStartupGate: Codable, Sendable, Equatable {
  enum Verdict: String, Codable, Sendable {
    case enabled
    case disabled
  }

  /// Alternating timings of one path: seconds per run and the tokens every run emitted.
  struct Samples: Sendable, Equatable {
    let seconds: [Double]
    let tokens: Int

    func isValid(minimumRuns: Int) -> Bool {
      seconds.count >= minimumRuns && seconds.count <= 16 && tokens > 0
        && seconds.allSatisfy { $0.isFinite && $0 > 0 }
    }
  }

  /// A draft must be this much faster than plain decoding before it is used. A 5% margin keeps a
  /// warmed but noisy tie from disabling plain decoding or enabling a draft that does not pay for
  /// its verify forward.
  static let requiredGain = 1.05
  static let minimumRuns = 2
  static let minimumTokens = 8

  let verdict: Verdict
  let reason: String
  let plainMedianSeconds: Double?
  let speculativeMedianSeconds: Double?
  let plainTokensPerSecond: Double?
  let speculativeTokensPerSecond: Double?
  let generatedTokens: Int
  let runs: Int

  var isEnabled: Bool { verdict == .enabled }

  static func disabled(_ reason: String) -> Self {
    Self(verdict: .disabled, reason: reason, plainMedianSeconds: nil, speculativeMedianSeconds: nil,
      plainTokensPerSecond: nil, speculativeTokensPerSecond: nil, generatedTokens: 0, runs: 0)
  }

  /// The gate rule. Invalid or incomplete samples are a refusal, never an assumption.
  static func decide(plain: Samples, speculative: Samples) -> Self {
    guard plain.isValid(minimumRuns: minimumRuns), speculative.isValid(minimumRuns: minimumRuns) else {
      return .disabled("the startup benchmark produced too few valid timing samples")
    }
    guard plain.tokens == speculative.tokens, plain.tokens >= minimumTokens else {
      return .disabled(
        "the startup benchmark compared \(plain.tokens) plain and \(speculative.tokens) drafted tokens; at least \(minimumTokens) of each are required")
    }
    let plainSeconds = median(plain.seconds)
    let speculativeSeconds = median(speculative.seconds)
    let plainRate = Double(plain.tokens) / plainSeconds
    let speculativeRate = Double(speculative.tokens) / speculativeSeconds
    let runs = min(plain.seconds.count, speculative.seconds.count)
    let win = speculativeSeconds * requiredGain <= plainSeconds
    return Self(verdict: win ? .enabled : .disabled,
      reason: win
        ? "drafted decoding is \(String(format: "%.2f", speculativeRate / plainRate))x plain decoding"
        : "drafted decoding is only \(String(format: "%.2f", speculativeRate / plainRate))x plain decoding; \(requiredGain)x is required",
      plainMedianSeconds: plainSeconds, speculativeMedianSeconds: speculativeSeconds,
      plainTokensPerSecond: plainRate, speculativeTokensPerSecond: speculativeRate,
      generatedTokens: plain.tokens, runs: runs)
  }

  private static func median(_ values: [Double]) -> Double {
    values.sorted()[values.count / 2]
  }
}

/// The startup measurement itself: plain greedy decoding and the DFlash 2 iterator over the same
/// prompt and token count, alternating timed runs on fresh caches. Both paths run the real loaded
/// target, and the draft factory is injectable so a test can prove a losing draft is refused.
enum NativeDFlashStartupBenchmark {
  static let promptTokens = 16
  static let generatedTokens = 24
  static let runs = 3

  /// Measures the loaded target with the package's own weights and probe count. `tokens` and
  /// `sampleCount` let a row receipt measure a longer window than the startup gate's default; the
  /// decision rule is unchanged. When `tokenizer` is provided, a deterministic built-in code probe
  /// (never user text) is tokenized so trained drafters are measured on in-distribution tokens.
  static func measure(model: any LanguageModel, weights: NativeDFlashDraftWeights,
    configuration: NativeDFlashDraftConfiguration, proposals: Int, tokens: Int = generatedTokens,
    sampleCount: Int = runs, tokenizer: (any Tokenizer)? = nil) -> NativeDFlashStartupGate {
    measure(model: model, configuration: configuration, proposals: proposals, tokens: tokens,
      sampleCount: sampleCount, tokenizer: tokenizer) {
      NativeDFlashDraftRuntime(weights: weights)
    }
  }

  /// `drafter` makes one fresh request state per run; the default builds it from the package.
  static func measure(model: any LanguageModel, configuration: NativeDFlashDraftConfiguration,
    proposals: Int, tokens: Int = generatedTokens, sampleCount: Int = runs,
    tokenizer: (any Tokenizer)? = nil,
    drafter: () -> any NativeDFlashDrafter) -> NativeDFlashStartupGate {
    do {
      let alwaysReasons = model.reasoningConfig?.promptStrategy == .alwaysOn
      let prompt = probeTokens(vocabularySize: configuration.vocabularySize, tokenizer: tokenizer,
        alwaysReasons: alwaysReasons)
      // A warm-up of each path installs the capture norms and compiles the kernels used by both
      // timings; without it the first measured run would charge compilation to one path.
      _ = try plainRun(model: model, prompt: prompt, tokens: tokens)
      _ = try speculativeRun(model: model, configuration: configuration, proposals: proposals,
        prompt: prompt, tokens: tokens, drafter: drafter)
      var plain: [Double] = [], speculative: [Double] = []
      for _ in 0 ..< sampleCount {
        plain.append(try plainRun(model: model, prompt: prompt, tokens: tokens).seconds)
        speculative.append(try speculativeRun(model: model, configuration: configuration,
          proposals: proposals, prompt: prompt, tokens: tokens, drafter: drafter).seconds)
      }
      return .decide(plain: .init(seconds: plain, tokens: tokens),
        speculative: .init(seconds: speculative, tokens: tokens))
    } catch {
      return .disabled("the startup benchmark could not run: \(error)")
    }
  }

  /// One timed plain greedy run: prefill and first-token emission are synchronized before the
  /// decode clock starts, then `tokens - 1` single-token decode forwards are timed so both paths
  /// measure steady-state token generation over the exact same `tokens` emitted tokens without
  /// prefill-schedule or adapter-reflection asymmetry.
  private static func plainRun(model: any LanguageModel, prompt: [Int], tokens: Int) throws
    -> (seconds: Double, tokens: Int)
  {
    let cache = try model.newCache(parameters: nil)
    var output = MLXRowExactQuantizedMatvec.$isPrefill.withValue(true) {
      model(LMInput.Text(tokens: MLXArray(prompt.map(Int32.init), [1, prompt.count])), cache: cache, state: nil)
    }
    var token = argMax(output.logits[0, -1], axis: -1).item(Int.self)
    var emitted = tokens > 0 ? 1 : 0
    Stream.gpu.synchronize()
    let started = Date.timeIntervalSinceReferenceDate
    while emitted < tokens {
      output = model(LMInput.Text(tokens: MLXArray([Int32(token)], [1, 1])), cache: cache, state: output.state)
      token = argMax(output.logits[0, -1], axis: -1).item(Int.self)
      emitted += 1
    }
    Stream.gpu.synchronize()
    return (Date.timeIntervalSinceReferenceDate - started, emitted)
  }

  /// One timed DFlash 2 run through the real iterator, fresh target and draft state per run.
  /// Prefill, capture-hook setup and the initial prompt token complete before the decode clock
  /// starts, and trailing async draft commits synchronize before the clock stops.
  private static func speculativeRun(model: any LanguageModel, configuration: NativeDFlashDraftConfiguration,
    proposals: Int, prompt: [Int], tokens: Int, drafter: () -> any NativeDFlashDrafter) throws
    -> (seconds: Double, tokens: Int)
  {
    let cache = try model.newCache(parameters: nil)
    let target = try NativeDFlashMLXTarget(model: model, cache: cache, layerIDs: configuration.targetLayerIDs)
    var iterator = try NativeDFlashIterator(prompt: prompt, target: target, drafter: drafter(),
      temperature: 0, seed: 1, maxTokens: tokens, maximumProposals: proposals, depthPolicy: target.depthPolicy)
    var emitted = iterator.next() != nil ? 1 : 0
    Stream.gpu.synchronize()
    let started = Date.timeIntervalSinceReferenceDate
    while iterator.next() != nil { emitted += 1 }
    Stream.gpu.synchronize()
    return (Date.timeIntervalSinceReferenceDate - started, emitted)
  }

  private static let startupProbeText = """
    def merge_sorted(left, right):
        result = []
        i = 0
        j = 0
        while i < len(left) and j < len(right):
            if left[i] <= right[j]:
                result.append(left[i])
                i += 1
            else:
                result.append(right[j])
                j += 1
        result.extend(left[i:])
        result.extend(right[j:])
        return result

    def merge_sort(items):
        if len(items) <= 1:
            return list(items)
        mid = len(items) // 2
        return merge_sorted(
    """

  private static let reasoningStartupPrompt =
    "Write a Python function merge_sorted(left, right) that merges two sorted lists in O(n) time, then three short tests."

  /// Deterministic probe tokens inside the target vocabulary: when a tokenizer is available,
  /// encodes a fixed built-in code snippet (no user text) so trained drafters run in distribution;
  /// for always-reasoning models (e.g., Flint), renders through the thinking chat template when
  /// supported so the drafter is measured inside its trained reasoning distribution.
  static func probeTokens(vocabularySize: Int, tokenizer: (any Tokenizer)?, alwaysReasons: Bool = false) -> [Int] {
    if let tokenizer {
      if alwaysReasons,
        let templated = try? tokenizer.applyChatTemplate(
          messages: [["role": "user", "content": reasoningStartupPrompt]],
          tools: nil,
          additionalContext: ["enable_thinking": true]
        ),
        templated.count >= promptTokens,
        templated.allSatisfy({ (0 ..< vocabularySize).contains($0) })
      {
        return Array(templated.prefix(96))
      }
      let encoded = tokenizer.encode(text: startupProbeText, addSpecialTokens: true)
      if encoded.count >= promptTokens, encoded.allSatisfy({ (0 ..< vocabularySize).contains($0) }) {
        return Array(encoded.prefix(96))
      }
    }
    return probe(vocabularySize)
  }

  /// Deterministic probe ids inside the target vocabulary; they need no tokenizer and carry no
  /// user text. The same ids are used for both paths.
  private static func probe(_ vocabularySize: Int) -> [Int] {
    let bound = max(2, min(vocabularySize, 1 << 20) - 1)
    return (0 ..< promptTokens).map { ($0 * 41 + 7) % bound }
  }
}

/// The one routing condition for a loaded DFlash 2 package. A package with no gate (not measured)
/// is never used, so loading cannot silently enable speculation that the startup benchmark did not
/// approve.
enum NativeDFlashAdmission {
  static func serves(gate: NativeDFlashStartupGate?, harmony: Bool, returnProgress: Bool,
    request: LocalInferenceRequest, defaultThinkingBudget: Int? = nil) -> Bool {
    // Diagnostic (row 2205): a draft loaded beside its target can be bypassed for one process so the
    // same target, capture hooks and caches produce the plain reference the draft must match.
    guard ProcessInfo.processInfo.environment["ORVLET_DFLASH_FORCE_PLAIN"] != "1" else { return false }
    // Diagnostic (row 2205): serve a draft the startup gate measured as slower, to characterize its
    // acceptance on real prompts. Never set by the app; a throughput verdict is not a quality proof.
    let forced = ProcessInfo.processInfo.environment["ORVLET_DFLASH_FORCE_ENABLE"] == "1"
    guard !harmony, !returnProgress, gate?.isEnabled == true || forced else { return false }
    return NativeDFlashGeneration.accepts(request, defaultThinkingBudget: defaultThinkingBudget)
  }
}
