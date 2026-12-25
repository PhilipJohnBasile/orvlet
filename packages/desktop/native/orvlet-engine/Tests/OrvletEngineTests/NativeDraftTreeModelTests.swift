// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Real-model gate for dynamic draft trees (specs/orvlet-engine-dynamic-draft-trees.md, "Correctness
/// gate"): an installed Qwen3 MLX target and EAGLE-3 head, calibrated on this Mac. Greedy tree output
/// must equal plain greedy decoding; a first divergence passes only where the plain reference records
/// a near-tie (top-2 logit margin at most one bf16 ULP), the row 1633 owner rule. It also times plain,
/// chain (depth 3) and tree decoding at concurrency 1. Never downloads:
///   ORVLET_DRAFT_TREE_TARGET=<target folder> ORVLET_DRAFT_TREE_HEAD=<head folder>
/// Measurements (no prompt or answer text) are printed as `[draft-tree]` JSON lines.
@Suite(.serialized)
struct NativeDraftTreeModelTests {
  static let prompts = [
    "Explain in five sentences how a refrigerator keeps food cold.",
    "Write a short Python function that returns the squares of a list of integers, with a docstring.",
    "List the planets of the solar system in order, with one sentence about each.",
    "Describe how to make a cup of tea, step by step.",
    "What is the difference between a list and a tuple in Python?",
    "Summarize the water cycle for a ten-year-old.",
    "Write a haiku about autumn leaves, then explain its imagery.",
    "Give three tips for writing clear technical documentation.",
    "Explain what a hash table is and why lookups are fast on average.",
    "Translate 'Good morning, how are you today?' into French, Spanish and German.",
    "Write a SQL query that finds the ten most recent orders per customer.",
    "Explain why the sky is blue in plain English.",
    // The process benchmark's remaining greedy prompt, verbatim (the others are above).
    "Write a SQL query that finds the ten most recent orders per customer, and explain it.",
  ]

  struct PlainRun {
    var tokens: [Int32] = []
    var margins: [Float] = []
    var leaders: [Float] = []
    var decodeSeconds = 0.0
    var cache: [KVCache] = []
  }

  private func log(_ value: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print("[draft-tree] " + String(decoding: data, as: UTF8.self))
  }

  private static func seconds(_ duration: Duration) -> Double {
    let parts = duration.components
    return Double(parts.seconds) + Double(parts.attoseconds) / 1e18
  }

  /// One bf16 unit in the last place at the magnitude of `value`.
  static func bf16ULP(_ value: Float) -> Float {
    let magnitude = max(abs(value), Float.leastNormalMagnitude)
    return Float(sign: .plus, exponent: magnitude.exponent - 7, significand: 1)
  }

  private func plain(_ model: any LanguageModel, _ prompt: MLXArray, maxTokens: Int) throws -> PlainRun {
    let cache = try model.newCache(parameters: nil)
    var logits = model(LMInput.Text(tokens: prompt), cache: cache, state: nil).logits[0, -1].asType(.float32)
    var run = PlainRun()
    var started: ContinuousClock.Instant?
    for _ in 0 ..< maxTokens {
      let top = sorted(logits)[(-2)...]
      let token = argMax(logits, axis: -1).asType(.int32)
      eval(top, token)
      let values = top.asArray(Float.self)
      run.margins.append(values[1] - values[0])
      run.leaders.append(values[1])
      run.tokens.append(token.item(Int32.self))
      if started == nil { started = .now }
      logits = model(LMInput.Text(tokens: token.reshaped(1, 1)), cache: cache, state: nil).logits[0, -1].asType(.float32)
    }
    run.decodeSeconds = Self.seconds(started!.duration(to: .now))
    run.cache = cache
    return run
  }

  private func drain<T: TokenIteratorProtocol>(_ iterator: inout T) -> (tokens: [Int32], decodeSeconds: Double) {
    var tokens: [Int32] = []
    var started: ContinuousClock.Instant?
    while let token = iterator.next() {
      tokens.append(Int32(token))
      if started == nil { started = .now }
    }
    return (tokens, Self.seconds(started!.duration(to: .now)))
  }

  @Test func treeGreedyOutputMatchesPlainDecodingOnARealQwen3Pair() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let targetPath = environment["ORVLET_DRAFT_TREE_TARGET"], let headPath = environment["ORVLET_DRAFT_TREE_HEAD"]
    else {
      print("skipped: set ORVLET_DRAFT_TREE_TARGET and ORVLET_DRAFT_TREE_HEAD to installed folders")
      return
    }
    MetalLibraryAnchor.register
    let maxTokens = Int(environment["ORVLET_DRAFT_TREE_TOKENS"] ?? "") ?? 192
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: targetPath, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let prepared = try NativeEagle3Head.prepare(directory: URL(fileURLWithPath: headPath, isDirectory: true), target: selection)
    let head = try NativeEagle3Head.load(prepared)
    try NativeEagle3Head.attach(prepared.configuration.auxiliaryLayers, to: context.model)
    defer { try? NativeEagle3Head.attach(nil, to: context.model) }
    let model = context.model

    let calibrationStart = ContinuousClock.now
    let table = try NativeDraftTreeCalibration.measure(model: model, drafter: head,
      vocabulary: prepared.configuration.targetVocabularySize, settings: .init(), targetIdentity: selection.identity,
      headIdentity: "fixture-head", chip: EngineBenchmark.chip(), engineVersion: "test")
    log(["check": "calibration", "chip": table.chip, "seconds": Self.seconds(calibrationStart.duration(to: .now)),
      "contexts": table.contexts, "verifyWidths": table.verifyWidths, "verifyMilliseconds": table.verifyMilliseconds,
      "draftWidths": table.draftWidths, "draftMilliseconds": table.draftMilliseconds])

    let acceptance = NativeDraftTreeAcceptance()
    var identical = 0, nearTies = 0, failures: [Int] = []
    var plainTokens = 0, chainTokens = 0, treeTokens = 0
    var plainSeconds = 0.0, chainSeconds = 0.0, treeSeconds = 0.0
    var treeAccepted = 0, treeRounds = 0, chainAccepted = 0, chainRounds = 0
    for (index, text) in Self.prompts.enumerated() {
      // The engine's own request preparation, so token inputs match the served path.
      let request = LocalInferenceRequest(messages: [.init(role: .user, content: text + " /no_think")], tools: [],
        toolChoice: .none, parallelTools: false, maxTokens: maxTokens, temperature: 0)
      let input = try await NativeChatInput.prepare(context: context, request: request).input
      let promptRow = input.text.tokens.ndim == 1 ? input.text.tokens[.newAxis, 0...] : input.text.tokens
      let reference = try plain(model, promptRow, maxTokens: maxTokens)

      var chain = try MTPSpeculativeTokenIterator(input: input, mainModel: model, drafter: head,
        mainCache: try model.newCache(parameters: nil), parameters: GenerateParameters(maxTokens: maxTokens, temperature: 0),
        blockSize: 4)
      let chainRun = drain(&chain)
      let chainTelemetry = chain.speculativeDecodingTelemetry

      var tree = try NativeDraftTreeIterator(input: input, model: model, drafter: head,
        cache: try model.newCache(parameters: nil), maxTokens: maxTokens, costs: table, acceptance: acceptance)
      let treeRun = drain(&tree)

      let divergence = zip(reference.tokens, treeRun.tokens).enumerated().first { $0.element.0 != $0.element.1 }?.offset
      var verdict = "identical"
      if let divergence {
        let margin = abs(reference.margins[divergence]), ulp = Self.bf16ULP(reference.leaders[divergence])
        if margin <= ulp { verdict = "near-tie"; nearTies += 1 } else { verdict = "mismatch"; failures.append(index) }
        if verdict == "mismatch" {
          // Kernel-shape probe: score the divergent position with the shared prefix's last k tokens in one
          // forward. k = 1 is plain decoding; a flip at k > 1 is forward-shape rounding, not tree logic.
          let prefix = reference.tokens[..<divergence].map { $0 }
          var shapes: [String: Any] = [:]
          for k in 1 ... min(4, prefix.count) {
            let cache = try model.newCache(parameters: nil)
            _ = model(LMInput.Text(tokens: promptRow), cache: cache, state: nil).logits
            for token in prefix.dropLast(k) {
              let step = model(LMInput.Text(tokens: MLXArray([token]).reshaped(1, 1)), cache: cache, state: nil).logits
              eval(step)
            }
            let tail = model(LMInput.Text(tokens: MLXArray(Array(prefix.suffix(k))).reshaped(1, k)), cache: cache, state: nil)
              .logits[0, -1].asType(.float32)
            let top = sorted(tail)[(-2)...]
            let choice = argMax(tail, axis: -1).asType(.int32)
            eval(top, choice)
            let values = top.asArray(Float.self)
            shapes["k\(k)"] = ["token": Int(choice.item(Int32.self)), "margin": values[1] - values[0]]
          }
          // Cache probe: where the tree's committed keys first differ from plain decoding's.
          let promptLength = promptRow.dim(1)
          var firstDifference: [String: Any] = [:]
          for layer in [0, tree.targetCache.count / 2, tree.targetCache.count - 1] {
            let treeKeys = tree.targetCache[layer].state[0], plainKeys = reference.cache[layer].state[0]
            let shared = promptLength + divergence
            let perPosition = abs(treeKeys[0..., 0..., ..<shared, 0...].asType(.float32)
              - plainKeys[0..., 0..., ..<shared, 0...].asType(.float32)).max(axes: [0, 1, 3])
            eval(perPosition)
            let values = perPosition.asArray(Float.self)
            let first = values.firstIndex { $0 > 0 }
            firstDifference["layer\(layer)"] = ["firstPosition": first.map { $0 - promptLength } ?? -1,
              "differingPositions": values.filter { $0 > 0 }.count, "maximum": values.max() ?? 0]
          }
          let rounds = tree.rounds.map { "\($0.context - promptLength):v\($0.verified)a\($0.accepted)\($0.gathered ? "g" : "")" }
          log(["check": "cacheProbe", "prompt": index, "step": divergence, "layers": firstDifference,
            "rounds": rounds.joined(separator: " ")])
          log(["check": "kernelShape", "prompt": index, "step": divergence, "plainToken": Int(reference.tokens[divergence]),
            "treeToken": Int(treeRun.tokens[divergence]), "shapes": shapes])
        }
        log(["check": "divergence", "prompt": index, "step": divergence, "margin": margin, "bf16ULP": ulp, "verdict": verdict])
      } else if treeRun.tokens.count != reference.tokens.count {
        verdict = "length"; failures.append(index)
      } else { identical += 1 }
      let chainIdentical = chainRun.tokens == reference.tokens
      plainTokens += reference.tokens.count - 1; plainSeconds += reference.decodeSeconds
      chainTokens += chainRun.tokens.count - 1; chainSeconds += chainRun.decodeSeconds
      treeTokens += treeRun.tokens.count - 1; treeSeconds += treeRun.decodeSeconds
      treeAccepted += tree.acceptedDraftTokens; treeRounds += tree.rounds.count
      chainAccepted += chainTelemetry?.acceptedDraftTokenCount ?? 0; chainRounds += chainTelemetry?.roundCount ?? 0
      log(["check": "prompt", "prompt": index, "verdict": verdict, "chainIdenticalToPlain": chainIdentical,
        "plainTokensPerSecond": Double(reference.tokens.count - 1) / reference.decodeSeconds,
        "chainTokensPerSecond": Double(chainRun.tokens.count - 1) / chainRun.decodeSeconds,
        "treeTokensPerSecond": Double(treeRun.tokens.count - 1) / treeRun.decodeSeconds,
        "treeRounds": tree.rounds.count, "treeAccepted": tree.acceptedDraftTokens,
        "treeMeanVerified": Double(tree.rounds.reduce(0) { $0 + $1.verified }) / Double(max(1, tree.rounds.count)),
        "treeMeanDepth": Double(tree.rounds.reduce(0) { $0 + $1.depth }) / Double(max(1, tree.rounds.count)),
        "treeGatheredRounds": tree.rounds.filter(\.gathered).count,
        "chainRounds": chainTelemetry?.roundCount ?? 0, "chainAccepted": chainTelemetry?.acceptedDraftTokenCount ?? 0,
        "acceptanceScale": acceptance.scale])
    }
    log(["check": "summary", "prompts": Self.prompts.count, "maxTokens": maxTokens, "identical": identical,
      "nearTies": nearTies, "failures": failures,
      "plainTokensPerSecond": Double(plainTokens) / plainSeconds,
      "chainTokensPerSecond": Double(chainTokens) / chainSeconds,
      "treeTokensPerSecond": Double(treeTokens) / treeSeconds,
      "treeAcceptedPerRound": Double(treeAccepted) / Double(max(1, treeRounds)),
      "chainAcceptedPerRound": Double(chainAccepted) / Double(max(1, chainRounds))])
    #expect(failures.isEmpty, "tree output diverged from plain decoding off a near-tie on prompts \(failures)")
  }
}
