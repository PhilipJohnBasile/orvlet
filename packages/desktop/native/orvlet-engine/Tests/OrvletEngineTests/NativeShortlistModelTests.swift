// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Real-model gate for rows 1688–1690 (specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md):
/// an installed Qwen3 MLX target and an Orvlet-trained shortlist drafter. It checks that the Engine
/// computes the candidates training computed (probe agreement), times the shortlist head against
/// the dense head, then decodes held-out prompts plain, as a chain (depth 3) and as a calibrated
/// tree. Greedy chain and tree output must equal plain decoding; a first divergence passes only
/// where plain decoding records a near-tie (top-2 margin at most one bf16 ULP), the row 1633 rule.
/// Never downloads:
///   ORVLET_SHORTLIST_TARGET=<target folder> ORVLET_SHORTLIST_HEAD=<drafter folder>
///   [ORVLET_SHORTLIST_DENSE=<dense drafter folder>] [ORVLET_SHORTLIST_PROMPTS=<held-out.json>]
///   [ORVLET_SHORTLIST_TOKENS=128]
/// Measurements (no prompt or answer text) are printed as `[shortlist]` JSON lines.
@Suite(.serialized)
struct NativeShortlistModelTests {
  static let generalPrompts = NativeDraftTreeModelTests.prompts

  private func log(_ value: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print("[shortlist] " + String(decoding: data, as: UTF8.self))
  }

  private static func seconds(_ duration: Duration) -> Double {
    let parts = duration.components
    return Double(parts.seconds) + Double(parts.attoseconds) / 1e18
  }

  struct PlainRun {
    var tokens: [Int32] = []
    var margins: [Float] = []
    var leaders: [Float] = []
    var decodeSeconds = 0.0
  }

  private func plain(_ model: any LanguageModel, _ prompt: MLXArray, maxTokens: Int, stop: Set<Int32>) throws -> PlainRun {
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
      if stop.contains(run.tokens.last!) { break }
      logits = model(LMInput.Text(tokens: token.reshaped(1, 1)), cache: cache, state: nil).logits[0, -1].asType(.float32)
    }
    run.decodeSeconds = Self.seconds(started!.duration(to: .now))
    return run
  }

  private func drain<T: TokenIteratorProtocol>(_ iterator: inout T, stop: Set<Int32>) -> (tokens: [Int32], seconds: Double) {
    var tokens: [Int32] = []
    var started: ContinuousClock.Instant?
    while let token = iterator.next() {
      tokens.append(Int32(token))
      if started == nil { started = .now }
      if stop.contains(Int32(token)) { break }
    }
    return (tokens, Self.seconds(started!.duration(to: .now)))
  }

  /// "identical", "near-tie" or "mismatch" against the plain run.
  private func classify(_ reference: PlainRun, _ tokens: [Int32]) -> (verdict: String, step: Int?) {
    guard let step = zip(reference.tokens, tokens).enumerated().first(where: { $0.element.0 != $0.element.1 })?.offset
    else { return (tokens.count == reference.tokens.count ? "identical" : "length", nil) }
    let margin = abs(reference.margins[step]), ulp = NativeDraftTreeModelTests.bf16ULP(reference.leaders[step])
    return (margin <= ulp ? "near-tie" : "mismatch", step)
  }

  /// Times `body` (after one warm-up) as the median of `repeats` runs, in milliseconds.
  private func time(_ repeats: Int = 20, _ body: () -> MLXArray) -> Double {
    eval(body())
    var samples: [Double] = []
    for _ in 0 ..< repeats {
      let start = ContinuousClock.now
      eval(body())
      samples.append(Self.seconds(start.duration(to: .now)) * 1_000)
    }
    return samples.sorted()[samples.count / 2]
  }

  @Test func shortlistDrafterOnARealQwen3Target() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let targetPath = environment["ORVLET_SHORTLIST_TARGET"], let headPath = environment["ORVLET_SHORTLIST_HEAD"]
    else {
      print("skipped: set ORVLET_SHORTLIST_TARGET and ORVLET_SHORTLIST_HEAD to installed folders")
      return
    }
    MetalLibraryAnchor.register
    let maxTokens = Int(environment["ORVLET_SHORTLIST_TOKENS"] ?? "") ?? 128
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: targetPath, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let headURL = URL(fileURLWithPath: headPath, isDirectory: true)
    let prepared = try NativeShortlistHead.prepare(directory: headURL, target: selection)
    let head = try NativeShortlistHead.load(prepared)
    try NativeEagle3Head.attach(prepared.configuration.featureLayers, to: context.model)
    defer { try? NativeEagle3Head.attach(nil, to: context.model) }
    let model = context.model
    let stop = Set(context.configuration.eosTokenIds.map { Int32($0) } + [context.tokenizer.eosTokenId].compactMap { $0.map(Int32.init) })

    // 1. Probe agreement: the Engine's step-0 candidates over the training probe row.
    let probeURL = headURL.appendingPathComponent("orvlet-drafter-probe.json")
    if let data = try? Data(contentsOf: probeURL),
      let probe = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      let tokens = probe["tokens"] as? [Int], let expected = probe["candidates"] as? [Int] {
      var emit = LMOutput.State()
      emit[mtpEmitFlagKey] = true
      let row = MLXArray(tokens.map(Int32.init))[.newAxis, 0...]
      let features = try #require(model(LMInput.Text(tokens: row), cache: nil, state: emit).state?[mtpLastHiddenStatesKey])
      var state = head.makeState(parameters: nil)
      let entries = row[0..., 1...]
      let hidden = head.fused(features[0..., ..<(tokens.count - 1), 0...])
      let output = head.layer(embeddings: head.embed(entries), hidden: hidden, cache: state.cache[0],
        treeMask: NativeShortlistDrafter.windowMask(start: 0, count: tokens.count - 1, window: prepared.configuration.window))
      let (ids, logits) = head.scored(head.norm(output[0]))
      let best = takeAlong(ids, argMax(logits, axis: -1, keepDims: true), axis: -1).reshaped(-1).asArray(Int32.self)
      let agree = zip(best, expected).filter { Int($0) == $1 }.count
      log(["check": "probe", "positions": expected.count, "agree": agree])
      #expect(Double(agree) >= 0.9 * Double(expected.count), "the Engine drafter computes what training computed")
      _ = state
    }

    // 2. Head timing at one row: shortlist (preview + K-row rescoring) against the dense head.
    MLXRandom.seed(5)
    let probeHidden = head.norm(MLXRandom.normal([1, prepared.configuration.hiddenSize]).asType(head.treeDType))
    let shortlistMilliseconds = time { head.scored(probeHidden).logits }
    let denseMilliseconds = time { head.output(probeHidden) }
    let denseArgmaxMilliseconds = time { argMax(head.output(probeHidden), axis: -1) }
    log(["check": "headTiming", "rank": prepared.configuration.rank ?? 0, "candidates": prepared.configuration.candidates ?? 0,
      "shortlistMilliseconds": shortlistMilliseconds, "denseLogitsMilliseconds": denseMilliseconds,
      "denseArgmaxMilliseconds": denseArgmaxMilliseconds])

    // 3. Calibrate on this Mac.
    let calibrationStart = ContinuousClock.now
    let table = try NativeDraftTreeCalibration.measure(model: model, drafter: head,
      vocabulary: prepared.configuration.vocabularySize, settings: .init(), targetIdentity: selection.identity,
      headIdentity: "test-head", chip: EngineBenchmark.chip(), engineVersion: "test")
    log(["check": "calibration", "chip": table.chip, "seconds": Self.seconds(calibrationStart.duration(to: .now)),
      "contexts": table.contexts, "verifyWidths": table.verifyWidths, "verifyMilliseconds": table.verifyMilliseconds,
      "draftWidths": table.draftWidths, "draftMilliseconds": table.draftMilliseconds])

    // 4. Held-out prompts: plain, chain (depth 3) and tree.
    var texts = Self.generalPrompts
    if let path = environment["ORVLET_SHORTLIST_PROMPTS"],
      let extra = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String] {
      texts = extra + texts
    }
    let acceptance = NativeDraftTreeAcceptance()
    var verdicts: [String: [String: Int]] = ["chain": [:], "tree": [:]]
    var failures: [String] = []
    var totals = ["plain": (0, 0.0), "chain": (0, 0.0), "tree": (0, 0.0)]
    var chainAccepted = 0, chainRounds = 0, treeAccepted = 0, treeRounds = 0
    var depthCounts: [Int: Int] = [:], widthCounts: [Int: Int] = [:], branchCounts: [Int: Int] = [:]
    for (index, text) in texts.enumerated() {
      let input = try await context.processor.prepare(input: UserInput(chat: [.user(text + " /no_think")]))
      let promptRow = input.text.tokens.ndim == 1 ? input.text.tokens[.newAxis, 0...] : input.text.tokens
      let reference = try plain(model, promptRow, maxTokens: maxTokens, stop: stop)

      var chain = try MTPSpeculativeTokenIterator(input: input, mainModel: model, drafter: head,
        mainCache: try model.newCache(parameters: nil), parameters: GenerateParameters(maxTokens: maxTokens, temperature: 0),
        blockSize: 4)
      let chainRun = drain(&chain, stop: stop)
      let chainTelemetry = chain.speculativeDecodingTelemetry

      var tree = try NativeDraftTreeIterator(input: input, model: model, drafter: head,
        cache: try model.newCache(parameters: nil), maxTokens: maxTokens, costs: table, acceptance: acceptance)
      let treeRun = drain(&tree, stop: stop)

      var record: [String: Any] = ["check": "prompt", "prompt": index]
      for (arm, tokens) in [("chain", chainRun.tokens), ("tree", treeRun.tokens)] {
        let (verdict, step) = classify(reference, tokens)
        verdicts[arm]![verdict, default: 0] += 1
        if verdict == "mismatch" || verdict == "length" { failures.append("\(arm) \(index)") }
        record[arm + "Verdict"] = verdict
        if let step { record[arm + "DivergenceStep"] = step }
      }
      totals["plain"]!.0 += reference.tokens.count - 1; totals["plain"]!.1 += reference.decodeSeconds
      totals["chain"]!.0 += chainRun.tokens.count - 1; totals["chain"]!.1 += chainRun.seconds
      totals["tree"]!.0 += treeRun.tokens.count - 1; totals["tree"]!.1 += treeRun.seconds
      chainAccepted += chainTelemetry?.acceptedDraftTokenCount ?? 0; chainRounds += chainTelemetry?.roundCount ?? 0
      treeAccepted += tree.acceptedDraftTokens; treeRounds += tree.rounds.count
      for round in tree.rounds {
        depthCounts[round.depth, default: 0] += 1
        widthCounts[round.verified, default: 0] += 1
        branchCounts[round.branching, default: 0] += 1
      }
      record["plainTokensPerSecond"] = Double(reference.tokens.count - 1) / reference.decodeSeconds
      record["chainTokensPerSecond"] = Double(chainRun.tokens.count - 1) / chainRun.seconds
      record["treeTokensPerSecond"] = Double(treeRun.tokens.count - 1) / treeRun.seconds
      record["chainAcceptedPerRound"] = Double(chainTelemetry?.acceptedDraftTokenCount ?? 0)
        / Double(max(1, chainTelemetry?.roundCount ?? 0))
      record["treeAcceptedPerRound"] = Double(tree.acceptedDraftTokens) / Double(max(1, tree.rounds.count))
      log(record)
    }
    func rate(_ arm: String) -> Double { Double(totals[arm]!.0) / max(1e-9, totals[arm]!.1) }
    func keyed(_ counts: [Int: Int]) -> [String: Int] { Dictionary(uniqueKeysWithValues: counts.map { (String($0), $1) }) }
    log(["check": "summary", "prompts": texts.count, "maxTokens": maxTokens, "verdicts": verdicts, "failures": failures,
      "plainTokensPerSecond": rate("plain"), "chainTokensPerSecond": rate("chain"), "treeTokensPerSecond": rate("tree"),
      "chainAcceptedPerRound": Double(chainAccepted) / Double(max(1, chainRounds)),
      "treeAcceptedPerRound": Double(treeAccepted) / Double(max(1, treeRounds)),
      "treeDepths": keyed(depthCounts), "treeVerifiedWidths": keyed(widthCounts), "treeBranching": keyed(branchCounts),
      "acceptanceScale": acceptance.scale])
    #expect(failures.isEmpty, "output diverged from plain decoding off a near-tie: \(failures)")
  }
}
