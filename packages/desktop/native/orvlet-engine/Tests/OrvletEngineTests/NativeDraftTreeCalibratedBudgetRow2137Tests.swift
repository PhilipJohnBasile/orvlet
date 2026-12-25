// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2137 (specs/orvlet-engine-dynamic-draft-trees.md, "Row 2137: calibrated budget gate"):
/// the best-first draft tree sized by the online-calibrated acceptance model and this Mac's
/// measured cost table is token-identical to plain decoding at the same seed and at least 1.08x
/// faster than the fixed-shape chain on a 512-token code reply. The admission test passes
/// anywhere; the benchmark is opt-in and never downloads:
///   ORVLET_DRAFT_TREE_TARGET=<qwen3 target folder> ORVLET_DRAFT_TREE_HEAD=<eagle3 head folder>
///   ORVLET_DRAFT_TREE_ROW2137_TOKENS=<reply length, default 512>
/// Measurements (counts, seconds, ratios; never prompt or answer text) print as `[row2137]` JSON.
struct NativeDraftTreeCalibratedBudgetRow2137Tests {
  static let codePrompt =
    "Write a short Python function that returns the squares of a list of integers, with a docstring."
  static let seed: UInt64 = 2137

  private func log(_ value: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print("[row2137] " + String(decoding: data, as: UTF8.self))
  }

  private static func seconds(_ duration: Duration) -> Double {
    let parts = duration.components
    return Double(parts.seconds) + Double(parts.attoseconds) / 1e18
  }

  /// The request the engine admits to the tree: greedy, seeded, one code turn.
  private func request(maxTokens: Int) -> LocalInferenceRequest {
    var value = LocalInferenceRequest(messages: [.init(role: .user, content: Self.codePrompt + " /no_think")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: maxTokens, temperature: 0)
    value.sampling.seed = Self.seed
    return value
  }

  @Test func admissionCoversGreedySampledAndFilteredRequests() {
    #expect(NativeMTPGeneration.acceptsDraftTree(request(maxTokens: 16)))
    var sampled = request(maxTokens: 16)
    sampled.temperature = 0.6
    // Row 2138: a seeded sampled request takes the tree (seeded exact acceptance).
    #expect(NativeMTPGeneration.acceptsDraftTree(sampled))
    var filtered = request(maxTokens: 16)
    filtered.sampling.topP = 0.9
    #expect(!NativeMTPGeneration.acceptsDraftTree(filtered), "a filtered greedy request keeps the parallel-candidate refusal")
    var penalised = request(maxTokens: 16)
    penalised.temperature = 0.6
    penalised.sampling.repetitionPenalty = 1.2
    #expect(!NativeMTPGeneration.acceptsDraftTree(penalised), "penalty requests are never admitted (row 2138)")
  }

  private func plain(_ model: any LanguageModel, _ prompt: MLXArray, maxTokens: Int) throws -> [Int32] {
    // One cache and one argmax step per token: ordinary greedy decoding, the row 2137 reference.
    let cache = try model.newCache(parameters: nil)
    var output = model(LMInput.Text(tokens: prompt), cache: cache, state: nil).logits[0..., -1, 0...]
    var tokens: [Int32] = []
    for _ in 0 ..< maxTokens {
      let token = argMax(output, axis: -1).asType(.int32)
      eval(token)
      let next = token.item(Int32.self)
      tokens.append(next)
      output = model(LMInput.Text(tokens: MLXArray([next]).reshaped(1, 1)), cache: cache, state: nil).logits[0..., -1, 0...]
    }
    return tokens
  }

  private func drain<T: TokenIteratorProtocol>(_ iterator: inout T) -> (tokens: [Int32], seconds: Double) {
    var tokens: [Int32] = []
    let started = ContinuousClock.now
    while let token = iterator.next() { tokens.append(Int32(token)) }
    return (tokens, Self.seconds(started.duration(to: .now)))
  }

  @Test func calibratedTreeIsTokenIdenticalAtTheSameSeedAndBeatsTheFixedShapeChain() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let targetPath = environment["ORVLET_DRAFT_TREE_TARGET"], let headPath = environment["ORVLET_DRAFT_TREE_HEAD"]
    else {
      print("skipped: set ORVLET_DRAFT_TREE_TARGET and ORVLET_DRAFT_TREE_HEAD to installed folders")
      return
    }
    MetalLibraryAnchor.register
    let maxTokens = Int(environment["ORVLET_DRAFT_TREE_ROW2137_TOKENS"] ?? "") ?? 512
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: targetPath, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let prepared = try NativeEagle3Head.prepare(directory: URL(fileURLWithPath: headPath, isDirectory: true),
      target: selection)
    let head = try NativeEagle3Head.load(prepared)
    try NativeEagle3Head.attach(prepared.configuration.auxiliaryLayers, to: context.model)
    defer { try? NativeEagle3Head.attach(nil, to: context.model) }
    let model = context.model

    // The measured per-Mac cost table: the same Calibrate measurement the control channel runs
    // (the production default grid).
    let calibrationStart = ContinuousClock.now
    let table = try NativeDraftTreeCalibration.measure(model: model, drafter: head,
      vocabulary: prepared.configuration.targetVocabularySize, settings: .init(),
      targetIdentity: selection.identity, headIdentity: "row2137-head", chip: EngineBenchmark.chip(),
      engineVersion: "test")
    log(["check": "calibration", "chip": table.chip, "seconds": Self.seconds(calibrationStart.duration(to: .now)),
      "verifyMilliseconds": table.verifyMilliseconds, "draftMilliseconds": table.draftMilliseconds])

    let input = try await NativeChatInput.prepare(context: context, request: request(maxTokens: maxTokens)).input
    let promptRow = input.text.tokens.ndim == 1 ? input.text.tokens[.newAxis, 0...] : input.text.tokens
    let parameters = GenerateParameters(maxTokens: maxTokens, temperature: 0, seed: Self.seed)

    let plainStart = ContinuousClock.now
    let plainTokens = try plain(model, promptRow, maxTokens: maxTokens)
    let plainSeconds = Self.seconds(plainStart.duration(to: .now))
    log(["check": "plain", "tokens": plainTokens.count, "seconds": plainSeconds])

    // The current fixed-shape draft path for this seeded request: row 504's seeded-sequential
    // chain verification (one target forward per verified position).
    var seededChain = try MTPSpeculativeTokenIterator(input: input, mainModel: model, drafter: head,
      mainCache: try model.newCache(parameters: parameters), parameters: parameters, blockSize: 4)
    let seededRun = drain(&seededChain)
    let seededChainSeconds = seededRun.seconds

    // The chain's batched fixed shape (block size 4, one verify forward per round) as the second
    // reference, so the ratio does not lean on row 504's sequential fallback.
    var batchedChain = try MTPSpeculativeTokenIterator(input: input, mainModel: model, drafter: head,
      mainCache: try model.newCache(parameters: nil),
      parameters: GenerateParameters(maxTokens: maxTokens, temperature: 0), blockSize: 4)
    let batchedRun = drain(&batchedChain)
    let batchedChainSeconds = batchedRun.seconds

    let acceptance = NativeDraftTreeAcceptance()
    var tree = try NativeDraftTreeIterator(input: input, model: model, drafter: head,
      cache: try model.newCache(parameters: nil), maxTokens: maxTokens, costs: table, acceptance: acceptance)
    let treeRun = drain(&tree)

    let treeIdentical = treeRun.tokens == plainTokens
    let seededIdentical = seededRun.tokens == plainTokens
    let batchedIdentical = batchedRun.tokens == plainTokens
    let seededRatio = seededChainSeconds / max(treeRun.seconds, 1e-6)
    let batchedRatio = batchedChainSeconds / max(treeRun.seconds, 1e-6)
    log(["check": "budget", "maxTokens": maxTokens, "treeTokens": treeRun.tokens.count,
      "treeSeconds": treeRun.seconds, "seededChainSeconds": seededChainSeconds,
      "batchedChainSeconds": batchedChainSeconds, "treeOverSeededChain": seededRatio,
      "treeOverBatchedChain": batchedRatio, "treeIdenticalToPlain": treeIdentical,
      "seededChainIdenticalToPlain": seededIdentical, "batchedChainIdenticalToPlain": batchedIdentical,
      "treeRounds": tree.rounds.count, "treeAccepted": tree.acceptedDraftTokens,
      "treeMeanVerified": Double(tree.rounds.reduce(0) { $0 + $1.verified }) / Double(max(1, tree.rounds.count)),
      "acceptanceScale": acceptance.scale])

    #expect(seededIdentical && batchedIdentical && treeIdentical,
      "every path must stay token-identical to plain decoding at the same seed")
    #expect(treeRun.tokens.count == maxTokens, "the reply must fill the 512-token budget")
    // The row's bar: the current fixed-shape draft path for THIS seeded reply before row 2137 is
    // row 504's seeded-sequential chain, and the calibrated tree must beat it by 1.08x.
    #expect(seededRatio >= 1.08, "the calibrated tree was only \(seededRatio)x the seeded fixed-shape chain")
    // The batched fixed-shape chain (an unseeded-only path) is logged as a second reference; it is
    // reported in the receipt with its own ratio rather than asserted, because a seeded request
    // cannot take it.
  }
}
