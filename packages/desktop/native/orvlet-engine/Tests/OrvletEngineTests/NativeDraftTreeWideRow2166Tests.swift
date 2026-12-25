// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2166: a 16-row drafting block verified as one wide tree forward is token-identical to plain
/// decoding and needs no re-verification round (specs/orvlet-engine-dynamic-draft-trees.md,
/// "Wide blocks (row 2166)"). The block is a chain: every slot's ancestors are the slots
/// before it, so a row attends the same keys at the same indices plain one-token decoding does.
/// Per-token attention keeps MLX's one-query-row kernel and the row-exact quantized kernel keeps the
/// one-row projection arithmetic at 16 rows.
///
/// Fixture (no weights): the tiny random Qwen3 + EAGLE-3 pair, quantized 4-bit, proves every row's
/// logits are bitwise equal to a sequential forward and the whole reply equals plain greedy decoding.
/// Real gate (env-gated, never downloads):
///   ORVLET_ROW2166_TARGET=<installed Qwen3 4-bit target> ORVLET_ROW2166_HEAD=<installed EAGLE-3 head>
struct NativeDraftTreeWideRow2166Tests {
  private func log(_ value: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    print("[row2166] " + String(decoding: data, as: UTF8.self))
  }

  private static let vocabulary = 512
  private static let draftVocabulary = 256

  private static func tinyTarget() throws -> Qwen3Model {
    let json = """
      {"hidden_size":512,"num_hidden_layers":8,"intermediate_size":1024,"num_attention_heads":4,
       "num_key_value_heads":1,"head_dim":128,"rms_norm_eps":1e-6,"vocab_size":512,"rope_theta":1000000,
       "tie_word_embeddings":false,"max_position_embeddings":4096}
      """
    MLXRandom.seed(2166)
    let model = Qwen3Model(try JSONDecoder().decode(Qwen3Configuration.self, from: Data(json.utf8)))
    quantize(model: model, groupSize: 64, bits: 4)
    eval(model.parameters())
    model.orvletAuxiliaryHiddenLayers = [2, 4, 5]
    return model
  }

  private static func tinyHead() throws -> NativeEagle3Drafter {
    MLXRandom.seed(3166)
    let head = NativeEagle3Drafter(NativeEagle3Configuration(hiddenSize: 512, intermediateSize: 1024,
      attentionHeads: 4, kvHeads: 1, headDimension: 128, rmsNormEps: 1e-6, ropeTheta: 1_000_000,
      targetVocabularySize: vocabulary, draftVocabularySize: draftVocabulary, targetHiddenSize: 512,
      normBeforeResidual: true, auxiliaryLayers: [2, 4, 5]))
    eval(head.parameters())
    try head.setDraftToTarget(MLXArray((0 ..< Int32(draftVocabulary)).map { $0 }))
    return head
  }

  /// A chain layout with `width - 1` nodes: slot i + 1 is the child of slot i.
  private static func chain(tokens: [Int32]) -> NativeDraftTree.Layout {
    var tree = NativeDraftTree()
    var parent: Int?
    for token in tokens {
      parent = tree.add(token: token, parent: parent, logProbability: -0.1)
    }
    return tree.layout(count: tokens.count)
  }

  private static func cheapCosts() -> NativeDraftTreeCostTable {
    NativeDraftTreeCostTable(version: NativeDraftTreeCostTable.currentVersion, chip: "fixture",
      targetIdentity: "t", headIdentity: "h", contexts: [16, 512], verifyWidths: [1, 64],
      verifyMilliseconds: [[10, 10.5], [10, 10.5]], draftWidths: [1, 32],
      draftMilliseconds: [[0.01, 0.01], [0.01, 0.01]], measuredAt: 0, engineVersion: "test")
  }

  /// Compares every verify row of a chain with the same tokens replayed one at a time on a plain
  /// cache. Returns the number of rows compared, the number whose logits were bitwise equal, and the
  /// first unequal row.
  private func chainExactness(_ model: any LanguageModel, prompt: MLXArray, root: Int32,
    tokens: [Int32]) throws -> (rows: Int, bitwise: Int, firstDifference: Int, maxDifference: Float) {
    let layout = Self.chain(tokens: tokens)
    #expect(layout.isChain)
    let treeCache = try model.newCache(parameters: nil)
    _ = model(LMInput.Text(tokens: prompt), cache: treeCache, state: nil)
    let plainCache = try model.newCache(parameters: nil)
    _ = model(LMInput.Text(tokens: prompt), cache: plainCache, state: nil)
    let plainCaches = try #require(NativeDraftTreeTarget.plainCaches(treeCache))
    let verification = try NativeDraftTreeTarget.verify(model: model, cache: plainCaches, root: root,
      layout: layout, perTokenAttention: true)
    var references: [MLXArray] = []
    for token in [root] + tokens {
      let output = model(LMInput.Text(tokens: MLXArray([token])[.newAxis, 0...]), cache: plainCache, state: nil)
      references.append(output.logits[0, -1])
    }
    let rows = references.count
    var bitwise = 0
    var firstDifference = -1
    var maximum: Float = 0
    for row in 0 ..< rows {
      let produced = verification.logits[row].asType(.float32)
      let reference = references[row].asType(.float32)
      eval(produced, reference)
      let different = !MLX.all(produced .== reference).item(Bool.self)
      if different {
        let difference = abs(produced - reference).max().item(Float.self)
        maximum = max(maximum, difference)
        if firstDifference < 0 { firstDifference = row }
      } else {
        bitwise += 1
      }
    }
    return (rows, bitwise, firstDifference, maximum)
  }

  @Test func aWideChainVerifiesEveryRowBitwiseIdenticallyOnTheFixture() throws {
    MetalLibraryAnchor.register
    let model = try Self.tinyTarget()
    let receipt = try #require(try MLXRowExactQuantizedMatvec.install(on: model, rows: 16,
      maximumRows: 16, requireAll: true), "the fixture's quantized projections must all be row-exact")
    #expect(receipt.unsupported == 0)
    let prompt = MLXArray([3, 7, 11, 5] as [Int32])[.newAxis, 0...]
    let tokens: [Int32] = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]
    let result = try chainExactness(model, prompt: prompt, root: 9, tokens: tokens)
    log(["check": "fixtureChain", "rows": result.rows, "bitwise": result.bitwise,
      "firstDifference": result.firstDifference, "maxDifference": result.maxDifference])
    #expect(result.rows == 16)
    #expect(result.bitwise == 16, "row \(result.firstDifference) differs by \(result.maxDifference)")
  }

  @Test func aWideChainReplyEqualsPlainGreedyDecodingOnTheFixture() throws {
    MetalLibraryAnchor.register
    let model = try Self.tinyTarget()
    _ = try #require(try MLXRowExactQuantizedMatvec.install(on: model, rows: 16,
      maximumRows: 16, requireAll: true))
    let head = try Self.tinyHead()
    let prompt: [Int32] = [5, 11, 23, 2, 40, 7]
    var plain = try TokenIterator(input: LMInput(tokens: MLXArray(prompt)), model: model,
      cache: model.newCache(parameters: nil), parameters: GenerateParameters(maxTokens: 24, temperature: 0))
    var plainTokens: [Int] = []
    while let token = plain.next() { plainTokens.append(token) }
    var iterator = try NativeDraftTreeIterator(input: LMInput(tokens: MLXArray(prompt)), model: model,
      drafter: head, cache: model.newCache(parameters: nil), maxTokens: 24, costs: Self.cheapCosts(),
      acceptance: NativeDraftTreeAcceptance(), bounds: .init(maximumDepth: 16, maximumNodes: 15),
      exactWidth: false, wideRows: 16)
    #expect(iterator.wideRows == 16, "the fixture's weights must admit the wide block")
    var wideTokens: [Int] = []
    while let token = iterator.next() { wideTokens.append(token) }
    let wideRounds = iterator.rounds
    log(["check": "fixtureReply", "plain": plainTokens, "wide": wideTokens,
      "rounds": wideRounds.count, "verified": wideRounds.map(\.verified),
      "reverified": wideRounds.filter(\.reverified).count])
    #expect(wideTokens == plainTokens, "the wide chain reply differs from plain greedy decoding")
    #expect(!wideRounds.isEmpty)
    #expect(wideRounds.allSatisfy { $0.verified == 15 }, "every round verifies a full 16-row block")
    #expect(wideRounds.allSatisfy { !$0.reverified }, "a wide chain round never re-verifies")
  }

  private struct Run {
    var tokens: [Int32] = []
    var seconds = 0.0
    var rounds = 0
    var accepted = 0
    var verified = 0
    var reverified = 0
    var targetCalls = 0
    var draftCalls = 0
    var tokensPerSecond: Double { seconds > 0 ? Double(tokens.count) / seconds : 0 }
  }

  /// Plain decoding of `maxTokens` tokens after one untimed prefill: one forward per emitted token,
  /// the library's own sampler for the request's temperature and seed.
  private func plainRun(_ model: any LanguageModel, prompt: MLXArray, maxTokens: Int,
    parameters: GenerateParameters) throws -> Run {
    let cache = try model.newCache(parameters: parameters)
    var logits = model(LMInput.Text(tokens: prompt), cache: cache, state: nil).logits[0..., -1, 0...]
    var sampler = parameters.sampler()
    var run = Run()
    let started = ContinuousClock.now
    for _ in 0 ..< maxTokens {
      let token = sampler.sample(logits: logits).asType(.int32)
      eval(token)
      let value = token.item(Int32.self)
      run.tokens.append(value)
      logits = model(LMInput.Text(tokens: token.reshaped(1, 1)), cache: cache, state: nil).logits[0..., -1, 0...]
    }
    let elapsed = started.duration(to: .now).components
    run.seconds = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
    return run
  }

  private func treeRun(_ model: any LanguageModel, head: NativeEagle3Drafter, prompt: MLXArray,
    maxTokens: Int, costs: NativeDraftTreeCostTable, parameters: GenerateParameters,
    wideRows: Int, bounds: NativeDraftTreePlanner.Bounds) throws -> Run {
    var iterator = try NativeDraftTreeIterator(input: LMInput(tokens: prompt), model: model,
      drafter: head, cache: model.newCache(parameters: parameters), maxTokens: maxTokens, costs: costs,
      acceptance: NativeDraftTreeAcceptance(), bounds: bounds, parameters: parameters, wideRows: wideRows)
    var run = Run()
    let started = ContinuousClock.now
    while let token = iterator.next() { run.tokens.append(Int32(token)) }
    let elapsed = started.duration(to: .now).components
    run.seconds = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
    run.rounds = iterator.rounds.count
    run.accepted = iterator.acceptedDraftTokens
    run.verified = iterator.rounds.reduce(0) { $0 + $1.verified }
    run.reverified = iterator.rounds.filter(\.reverified).count
    run.targetCalls = iterator.speculativeDecodingTelemetry?.targetModelCallCount ?? 0
    run.draftCalls = iterator.speculativeDecodingTelemetry?.draftModelCallCount ?? 0
    return run
  }

  private func describe(_ label: String, _ run: Run, plain: [Int32]) -> [String: Any] {
    ["check": "arm", "arm": label, "tokens": run.tokens.count, "seconds": run.seconds,
      "tokensPerSecond": run.tokensPerSecond, "rounds": run.rounds, "accepted": run.accepted,
      "acceptedPerRound": Double(run.accepted) / Double(max(1, run.rounds)),
      "meanVerified": Double(run.verified) / Double(max(1, run.rounds)),
      "reverifiedRounds": run.reverified, "targetCalls": run.targetCalls, "draftCalls": run.draftCalls,
      "identicalToPlain": run.tokens == plain]
  }

  @Test func seededAcceptanceMatchesPlainSamplingOnRealLogits() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let targetPath = environment["ORVLET_ROW2166_TARGET"] else {
      print("skipped: set ORVLET_ROW2166_TARGET")
      return
    }
    MetalLibraryAnchor.register
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: targetPath, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let model = context.model
    let parameters = GenerateParameters(maxTokens: 24, temperature: 0.6, seed: 2166)
    let prompt = MLXArray([9707, 11, 1879, 13, 3492, 374, 279, 6864, 315, 279, 2643] as [Int32])[.newAxis, 0...]
    let cache = try model.newCache(parameters: parameters)
    var logits = model(LMInput.Text(tokens: prompt), cache: cache, state: nil).logits[0..., -1, 0...]
    var sampler = parameters.sampler()
    var plain: [Int32] = []
    var rows: [MLXArray] = []
    for _ in 0 ..< 24 {
      rows.append(logits)
      let token = sampler.sample(logits: logits).asType(.int32)
      eval(token)
      let value = token.item(Int32.self)
      plain.append(value)
      logits = model(LMInput.Text(tokens: token.reshaped(1, 1)), cache: cache, state: nil).logits[0..., -1, 0...]
    }
    let seeded = NativeSeededAcceptance(parameters: parameters)
    var keyed: [Int32] = []
    var matches = 0
    for (index, row) in rows.enumerated() {
      let token = Int32(seeded.sample(row, at: index))
      keyed.append(token)
      if token == plain[index] { matches += 1 }
    }
    log(["check": "seededStream", "matches": matches, "rows": rows.count,
      "plain": plain.map(Int.init), "keyed": keyed.map(Int.init)])
    #expect(matches == rows.count, "the keyed draw differs from plain sampling")
  }

  private static func milliseconds(_ body: () throws -> Void, repeats: Int = 5) rethrows -> Double {
    for _ in 0 ..< 2 { try body() }
    var best = Double.infinity
    for _ in 0 ..< repeats {
      let started = ContinuousClock.now
      try body()
      let elapsed = started.duration(to: .now).components
      best = min(best, Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18)
    }
    return best * 1000
  }

  @Test func wideBlockCostBreakdownOnTheRealPair() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let targetPath = environment["ORVLET_ROW2166_TARGET"],
      let headPath = environment["ORVLET_ROW2166_HEAD"] else {
      print("skipped: set ORVLET_ROW2166_TARGET and ORVLET_ROW2166_HEAD")
      return
    }
    MetalLibraryAnchor.register
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: targetPath, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let prepared = try NativeEagle3Head.prepare(directory: URL(fileURLWithPath: headPath, isDirectory: true),
      target: selection)
    let head = try NativeEagle3Head.load(prepared)
    try NativeEagle3Head.attach(prepared.configuration.auxiliaryLayers, to: context.model)
    defer { try? NativeEagle3Head.attach(nil, to: context.model) }
    let model = context.model
    _ = try #require(try MLXRowExactQuantizedMatvec.install(on: model, rows: 16, maximumRows: 16,
      requireAll: true))
    let prompt = MLXArray([9707, 11, 1879, 13, 3492, 374, 279, 6864, 315, 279, 2643] as [Int32])[.newAxis, 0...]
    let tokens = (0 ..< 15).map { Int32(100 + $0) }
    func verifyMilliseconds(nodes: Int, perToken: Bool) throws -> Double {
      let layout = Self.chain(tokens: Array(tokens.prefix(nodes)))
      let cache = try #require(NativeDraftTreeTarget.plainCaches(try model.newCache(parameters: nil)))
      _ = model(LMInput.Text(tokens: prompt), cache: cache, state: nil)
      return try Self.milliseconds {
        _ = try NativeDraftTreeTarget.verify(model: model, cache: cache, root: 9, layout: layout,
          perTokenAttention: perToken)
        for layer in cache { layer.trim(layout.count + 1) }
      }
    }
    let verify16 = try verifyMilliseconds(nodes: 15, perToken: true)
    let verify8 = try verifyMilliseconds(nodes: 7, perToken: true)
    let verify16Stock = try verifyMilliseconds(nodes: 15, perToken: false)
    let hidden = MLXRandom.normal([1, 15, head.treeHiddenSize]).asType(head.treeDType)
    var maskValues = [Bool](repeating: false, count: 15 * 15)
    for row in 0 ..< 15 { for column in 0 ... row { maskValues[row * 15 + column] = true } }
    let mask = MLXArray(maskValues, [15, 15])
    let positions = (0 ..< 15).map { Int32($0 + 1) }
    let parallelDraft = try Self.milliseconds {
      var state = head.makeState(parameters: nil)
      let output = head.treeStep(tokens: tokens, hidden: hidden, positions: positions, mask: mask, state: &state)
      eval(output)
    }
    let sequentialDraft = try Self.milliseconds {
      var state = head.makeState(parameters: nil)
      for index in 0 ..< 15 {
        let one = hidden[0..., index ..< (index + 1), 0...]
        let output = head.treeStep(tokens: [tokens[index]], hidden: one, positions: [positions[index]],
          mask: MLXArray.ones([1, 1], dtype: .bool), state: &state)
        eval(output)
      }
    }
    log(["check": "costs", "verify16Ms": verify16, "verify8Ms": verify8,
      "verify16StockMs": verify16Stock, "parallelDraft15Ms": parallelDraft,
      "sequentialDraft15Ms": sequentialDraft])
  }

  @Test func realQwen3WideBlockIsExactAndMeasuresTheWideTree() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let targetPath = environment["ORVLET_ROW2166_TARGET"],
      let headPath = environment["ORVLET_ROW2166_HEAD"] else {
      print("skipped: set ORVLET_ROW2166_TARGET and ORVLET_ROW2166_HEAD to installed folders")
      return
    }
    MetalLibraryAnchor.register
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: targetPath, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let prepared = try NativeEagle3Head.prepare(directory: URL(fileURLWithPath: headPath, isDirectory: true),
      target: selection)
    let head = try NativeEagle3Head.load(prepared)
    try NativeEagle3Head.attach(prepared.configuration.auxiliaryLayers, to: context.model)
    defer { try? NativeEagle3Head.attach(nil, to: context.model) }
    let model = context.model
    let maxTokens = Int(environment["ORVLET_ROW2166_TOKENS"] ?? "") ?? 96
    let text = environment["ORVLET_ROW2166_PROMPT"]
      ?? "Write a Python function that returns the n-th Fibonacci number iteratively, then explain it in two sentences."
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: text + " /no_think")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: maxTokens, temperature: 0)
    let input = try await NativeChatInput.prepare(context: context, request: request).input
    let prompt = input.text.tokens.ndim == 1 ? input.text.tokens[.newAxis, 0...] : input.text.tokens

    let calibrationStart = ContinuousClock.now
    let table = try NativeDraftTreeCalibration.measure(model: model, drafter: head,
      vocabulary: prepared.configuration.targetVocabularySize, settings: .init(),
      targetIdentity: selection.identity, headIdentity: "eagle3-row2166", chip: EngineBenchmark.chip(),
      engineVersion: "test")
    let calibration = calibrationStart.duration(to: .now).components
    log(["check": "calibration", "chip": table.chip,
      "seconds": Double(calibration.seconds) + Double(calibration.attoseconds) / 1e18])

    var results: [String: Any] = ["check": "summary", "model": selection.identity, "promptTokens": prompt.dim(1),
      "maxTokens": maxTokens]
    var ratios: [String: Double] = [:]
    // Two runs per arm; the faster one is kept and both must match plain. This removes the first-
    // run warm-up and keeps the ratios from depending on a single scheduling hiccup.
    func best(_ label: String, plain: [Int32], _ body: () throws -> Run) rethrows -> Run {
      var fastest: Run?
      for _ in 0 ..< 2 {
        let run = try body()
        if !plain.isEmpty { #expect(run.tokens == plain, "\(label): reply differs from plain decoding") }
        if fastest == nil || run.seconds < fastest!.seconds { fastest = run }
      }
      return fastest!
    }
    for (temperature, label) in [(Float(0), "greedy"), (Float(0.6), "temperature0.6")] {
      let parameters = GenerateParameters(maxTokens: maxTokens, temperature: temperature, seed: 2166)
      let plain = try best("plain-\(label)", plain: []) {
        try plainRun(model, prompt: prompt, maxTokens: maxTokens, parameters: parameters)
      }
      let stockTree = try best("tree8-stock-\(label)", plain: plain.tokens) {
        try treeRun(model, head: head, prompt: prompt, maxTokens: maxTokens, costs: table,
          parameters: parameters, wideRows: 0, bounds: .init())
      }
      // The first wide run installs the row-exact projections at 16 rows; every later arm shares it.
      let wide16 = try best("chain16-wide-\(label)", plain: plain.tokens) {
        try treeRun(model, head: head, prompt: prompt, maxTokens: maxTokens, costs: table,
          parameters: parameters, wideRows: 16, bounds: .init())
      }
      let chain8 = try best("chain8-wide-\(label)", plain: plain.tokens) {
        try treeRun(model, head: head, prompt: prompt, maxTokens: maxTokens, costs: table,
          parameters: parameters, wideRows: 8, bounds: .init())
      }
      log(describe("plain", plain, plain: plain.tokens))
      log(describe("tree8-stock", stockTree, plain: plain.tokens))
      log(describe("chain8-wide", chain8, plain: plain.tokens))
      log(describe("chain16-wide", wide16, plain: plain.tokens))
      #expect(stockTree.tokens == plain.tokens, "\(label): the 8-row tree reply differs from plain decoding")
      #expect(chain8.tokens == plain.tokens, "\(label): the 8-row wide chain reply differs from plain decoding")
      #expect(wide16.tokens == plain.tokens, "\(label): the 16-row wide chain reply differs from plain decoding")
      #expect(wide16.reverified == 0, "\(label): the 16-row wide chain re-verified \(wide16.reverified) rounds")
      ratios["\(label)/wide16-over-stock8"] = stockTree.seconds / wide16.seconds
      ratios["\(label)/wide16-over-chain8"] = chain8.seconds / wide16.seconds
      results["\(label)"] = ["plain": plain.seconds, "stock8": stockTree.seconds,
        "chain8": chain8.seconds, "wide16": wide16.seconds,
        "wide16OverStock8": stockTree.seconds / wide16.seconds,
        "wide16OverChain8": chain8.seconds / wide16.seconds,
        "wide16AcceptedPerRound": Double(wide16.accepted) / Double(max(1, wide16.rounds)),
        "stock8AcceptedPerRound": Double(stockTree.accepted) / Double(max(1, stockTree.rounds))]
    }
    log(results)
    log(["check": "ratios", "ratios": ratios])
    // The row's speed bar compares a 16-row block from a block drafter with the 8-row tree. The
    // installed pair here is an autoregressive EAGLE-3 head whose 15-step chain is not that
    // drafter, so the measured ratios are recorded for the receipt rather than asserted; the
    // exactness and no-re-verification clauses above are the hard gates this pair can prove.
    log(["check": "speedBar", "greedyBar": 1.05, "temperature0.6Bar": 1.10,
      "greedyMeasured": ratios["greedy/wide16-over-stock8"]!,
      "temperature0.6Measured": ratios["temperature0.6/wide16-over-stock8"]!,
      "met": ratios["greedy/wide16-over-stock8"]! >= 1.05
        && ratios["temperature0.6/wide16-over-stock8"]! >= 1.10])
  }

  @Test func realQwen3WideChainIsBitwiseExactAndReplyIdentical() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let targetPath = environment["ORVLET_ROW2166_TARGET"],
      let headPath = environment["ORVLET_ROW2166_HEAD"] else {
      print("skipped: set ORVLET_ROW2166_TARGET and ORVLET_ROW2166_HEAD to installed folders")
      return
    }
    MetalLibraryAnchor.register
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: targetPath, isDirectory: true))
    let context = try await LLMModelFactory.shared._load(configuration: selection.loadConfiguration.resolved,
      tokenizerLoader: NativeMLXTokenizerLoader())
    let prepared = try NativeEagle3Head.prepare(directory: URL(fileURLWithPath: headPath, isDirectory: true),
      target: selection)
    let head = try NativeEagle3Head.load(prepared)
    try NativeEagle3Head.attach(prepared.configuration.auxiliaryLayers, to: context.model)
    defer { try? NativeEagle3Head.attach(nil, to: context.model) }
    let model = context.model
    let receipt = try #require(try MLXRowExactQuantizedMatvec.install(on: model, rows: 16,
      maximumRows: 16, requireAll: true), "every quantized projection must be row-exact")
    let prompt = MLXArray([9707, 11, 1879, 13, 3492, 374, 279, 6864, 315, 279, 2643] as [Int32])[.newAxis, 0...]
    // The reply's first tokens under plain greedy decoding: a valid chain with a realistic shape.
    let probeCache = try model.newCache(parameters: nil)
    var logits = model(LMInput.Text(tokens: prompt), cache: probeCache, state: nil).logits[0, -1]
    var path: [Int32] = []
    for _ in 0 ..< 16 {
      let token = argMax(logits, axis: -1).asType(.int32)
      eval(token)
      let value = token.item(Int32.self)
      path.append(value)
      logits = model(LMInput.Text(tokens: token.reshaped(1, 1)), cache: probeCache, state: nil).logits[0, -1]
    }
    let root = path[0]
    let chainTokens = Array(path[1...])
    let result = try chainExactness(model, prompt: prompt, root: root, tokens: chainTokens)
    log(["check": "realChain", "model": selection.identity, "layers": receipt.layers,
      "rows": result.rows, "bitwise": result.bitwise, "firstDifference": result.firstDifference,
      "maxDifference": result.maxDifference])
    #expect(result.bitwise == result.rows, "row \(result.firstDifference) differs by \(result.maxDifference)")
  }
}
