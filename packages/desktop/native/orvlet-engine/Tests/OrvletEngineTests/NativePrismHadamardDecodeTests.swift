// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// The engine's own one-token decode step for Prism Hadamard Qwen3.5 packs
/// (specs/orvlet-engine-prism-hadamard-qwen35.md, "Decode step"), on the synthetic pack of
/// `NativePrismHadamardTests`: the step must compute exactly what the pinned compiled decode computes,
/// and must hand every case it does not own back to that decode. No real model is needed.
@Suite(.serialized) struct NativePrismHadamardDecodeTests {
  init() { MetalLibraryAnchor.register }

  static let prompt: [Int32] = [3, 17, 250, 9, 101, 42, 7, 300]

  struct Run {
    let logits: [MLXArray]
    let states: [MLXArray]
    let engineSteps: Int
  }

  /// The synthetic pack through the engine's load steps, in evaluation mode as a `ModelContext` sets it.
  static func load(_ geometry: NativePrismHadamardTests.Geometry = NativePrismHadamardTests.tiny) async throws
    -> (NativePrismHadamardQwen35Model, URL) {
    let pack = try NativePrismHadamardTests.syntheticPack(geometry, dense: false)
    let model = try await NativePrismHadamardTests.load(pack.directory)
    model.train(false)
    return (model, pack.directory)
  }

  /// Prefills `prompt` (the stock multi-token path), then feeds `tokens` one at a time.
  static func run(_ model: NativePrismHadamardQwen35Model, _ options: NativePrismHadamardDecodeOptions,
    tokens: [Int32]) throws -> Run {
    try model.decoder.use(options, model: model)
    let before = model.decoder.engineStepCount
    let cache = try model.newCache(parameters: nil)
    eval(model(MLXArray(prompt)[.newAxis, .ellipsis], cache: cache))
    var logits: [MLXArray] = []
    for token in tokens {
      let row = model(MLXArray([token])[.newAxis, .ellipsis], cache: cache)[0, -1].asType(.float32)
      eval(row)
      logits.append(row)
    }
    let states = cache.flatMap(\.state)
    eval(states)
    return Run(logits: logits, states: states, engineSteps: model.decoder.engineStepCount - before)
  }

  /// Greedy tokens of the stock decode, to teacher-force every variant along one sequence.
  static func greedy(_ model: NativePrismHadamardQwen35Model, steps: Int) throws -> [Int32] {
    try model.decoder.use(.init(mode: .stock), model: model)
    let cache = try model.newCache(parameters: nil)
    var logits = model(MLXArray(prompt)[.newAxis, .ellipsis], cache: cache)
    var tokens: [Int32] = []
    for _ in 0..<steps {
      let next = argMax(logits[0, -1]).item(Int32.self)
      tokens.append(next)
      logits = model(MLXArray([next])[.newAxis, .ellipsis], cache: cache)
    }
    return tokens
  }

  static func maximumDifference(_ a: [MLXArray], _ b: [MLXArray]) -> Float {
    zip(a, b).map { abs($0.asType(.float32) - $1.asType(.float32)).max().item(Float.self) }.max() ?? 0
  }

  /// How far a step that does not round like the pinned decode's compiled traces may sit from it.
  ///
  /// Since MLX 0.32.3 a compiled trace's fused kernels do not round exactly like the same operations
  /// run one primitive at a time: on this synthetic pack the stock decode itself, compiled versus
  /// eager (`MLX.compile(enable: false)`), differs by at most 5.4e-6 in logits and 4.3e-6 in cache
  /// states (measured 2026-10-24 on an M5 Max, MLX_ENABLE_TF32 on and off). The engine step traced
  /// like the stock decode stays bit-identical to it; the uncompiled step and the fused GDN step
  /// (whose kernel reproduces the eager operation chain) are bit-identical to the *eager* stock
  /// decode instead (`eagerVariantsAreBitIdenticalToTheEagerPinnedDecode`, opt-in because the
  /// switch is process-wide), so against the compiled decode they may differ by that gap. The bound
  /// is about four times the measured gap.
  static let compiledRoundingBound: Float = 2e-5

  /// Whether `options` rounds like the pinned decode's compiled traces.
  static func roundsLikeTheCompiledDecode(_ options: NativePrismHadamardDecodeOptions) -> Bool {
    options.compiled && !options.fusions.contains(.gdnStep)
  }

  /// Exact for a step that rounds like the compiled decode, within `compiledRoundingBound` otherwise.
  static func expectMatchesThePinnedDecode(_ options: NativePrismHadamardDecodeOptions, logits: Float, states: Float,
    sourceLocation: SourceLocation = #_sourceLocation) {
    if roundsLikeTheCompiledDecode(options) {
      #expect(logits == 0 && states == 0, "\(options): logits differ by \(logits), caches by \(states)", sourceLocation: sourceLocation)
    } else {
      #expect(logits <= compiledRoundingBound && states <= compiledRoundingBound,
        "\(options): logits differ by \(logits), caches by \(states) (bound \(compiledRoundingBound))", sourceLocation: sourceLocation)
    }
  }

  @Test func engineStepIsBitIdenticalToThePinnedDecode() async throws {
    let (model, directory) = try await Self.load()
    defer { try? FileManager.default.removeItem(at: directory) }
    #expect(model.decoder.isPrepared, "\(model.decoder.refusal ?? "")")
    let tokens = try Self.greedy(model, steps: 12)
    let stock = try Self.run(model, .init(mode: .stock), tokens: tokens)
    #expect(stock.engineSteps == 0)
    let variants: [NativePrismHadamardDecodeOptions] = [
      .init(), .init(compiled: false), .init(precast: false), .init(concatenate: true),
      .init(compiled: false, precast: false, concatenate: true),
    ]
    for options in variants {
      let engine = try Self.run(model, options, tokens: tokens)
      #expect(engine.engineSteps == tokens.count, "\(options): the engine step ran \(engine.engineSteps) of \(tokens.count) steps")
      let logits = Self.maximumDifference(stock.logits, engine.logits)
      let states = Self.maximumDifference(stock.states, engine.states)
      print("[prism-decode] \(options): max |logit| difference \(logits), max |state| difference \(states)")
      Self.expectMatchesThePinnedDecode(options, logits: logits, states: states)
      #expect(stock.states.count == engine.states.count)
    }
  }

  /// At the reviewed pack's block and head widths the fused kernels run; with every fusion on, and
  /// each alone, the step must still equal the pinned decode bit for bit.
  @Test func fusedKernelsKeepTheStepBitIdentical() async throws {
    let (model, directory) = try await Self.load(NativePrismHadamardTests.wide)
    defer { try? FileManager.default.removeItem(at: directory) }
    let plan = try NativePrismHadamardDecoder.plan(model: model, options: .init())
    #expect(plan.kernels != nil, "the wide geometry must take the fused kernels")
    let tokens = try Self.greedy(model, steps: 10)
    let stock = try Self.run(model, .init(mode: .stock), tokens: tokens)
    let all = Set(NativePrismHadamardDecodeOptions.Fusion.allCases)
    var variants: [NativePrismHadamardDecodeOptions] = [
      .init(fusions: all), .init(concatenate: true, fusions: all), .init(compiled: false, fusions: all),
    ]
    for fusion in NativePrismHadamardDecodeOptions.Fusion.allCases { variants.append(.init(fusions: [fusion])) }
    for options in variants {
      let engine = try Self.run(model, options, tokens: tokens)
      #expect(engine.engineSteps == tokens.count, "\(options)")
      let logits = Self.maximumDifference(stock.logits, engine.logits)
      let states = Self.maximumDifference(stock.states, engine.states)
      print("[prism-decode] wide \(options): max |logit| difference \(logits), max |state| difference \(states)")
      Self.expectMatchesThePinnedDecode(options, logits: logits, states: states)
    }
  }

  /// The variants that do not round like the compiled traces, against the stock decode with MLX
  /// compilation switched off: bit for bit. `MLX.compile(enable:)` is process-wide, so this runs only
  /// when asked (`ORVLET_ENGINE_TEST_COMPILE_SWITCH=1`, with `--filter` selecting this suite alone):
  /// other suites running beside it would trace eagerly while it holds the switch.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_COMPILE_SWITCH"] == "1"))
  func eagerVariantsAreBitIdenticalToTheEagerPinnedDecode() async throws {
    for geometry in [NativePrismHadamardTests.tiny, NativePrismHadamardTests.wide] {
      let (model, directory) = try await Self.load(geometry)
      defer { try? FileManager.default.removeItem(at: directory) }
      let tokens = try Self.greedy(model, steps: 10)
      var variants: [NativePrismHadamardDecodeOptions] = [
        .init(compiled: false), .init(compiled: false, precast: false, concatenate: true),
      ]
      if geometry.block == 1024 {
        variants += [.init(fusions: [.gdnStep]), .init(compiled: false, fusions: Set(NativePrismHadamardDecodeOptions.Fusion.allCases))]
      }
      MLX.compile(enable: false)
      defer { MLX.compile(enable: true) }
      let stock = try Self.run(model, .init(mode: .stock), tokens: tokens)
      for options in variants {
        let engine = try Self.run(model, options, tokens: tokens)
        let logits = Self.maximumDifference(stock.logits, engine.logits)
        let states = Self.maximumDifference(stock.states, engine.states)
        print("[prism-decode] eager block \(geometry.block) \(options): max |logit| difference \(logits), max |state| difference \(states)")
        #expect(engine.engineSteps == tokens.count, "\(options)")
        #expect(logits == 0 && states == 0, "\(options): logits differ by \(logits), caches by \(states)")
      }
    }
  }

  @Test func casesTheStepDoesNotOwnTakeThePinnedDecode() async throws {
    let (model, directory) = try await Self.load()
    defer { try? FileManager.default.removeItem(at: directory) }
    try model.decoder.use(.init(), model: model)
    let token = MLXArray([Int32(5)])[.newAxis, .ellipsis]

    // A quantized key/value cache: the cache owns its attention.
    var cache = try model.newCache(parameters: nil)
    eval(model(MLXArray(Self.prompt)[.newAxis, .ellipsis], cache: cache))
    let attentionIndex = try #require(model.geometry.fullAttention.firstIndex(of: true))
    cache[attentionIndex] = try #require(cache[attentionIndex] as? KVCacheSimple).toQuantized(groupSize: 64, bits: 8)
    var count = model.decoder.engineStepCount
    eval(model(token, cache: cache))
    #expect(model.decoder.engineStepCount == count, "a quantized cache must take the pinned decode")

    // Model state (MTP emission and similar) and multi-token inputs.
    cache = try model.newCache(parameters: nil)
    eval(model(MLXArray(Self.prompt)[.newAxis, .ellipsis], cache: cache))
    count = model.decoder.engineStepCount
    var state = LMOutput.State()
    state[LMOutput.Key<Bool>("orvlet.test.state")] = true
    eval(model(LMInput.Text(tokens: token), cache: cache, state: state).logits)
    eval(model(MLXArray([Int32(5), 6])[.newAxis, .ellipsis], cache: cache))
    #expect(model.decoder.engineStepCount == count)

    // A plain step runs the engine step; replacing modules (and invalidating traces) turns it off
    // until the model is prepared again.
    eval(model(token, cache: cache))
    #expect(model.decoder.engineStepCount == count + 1)
    model.invalidateCompiledTraces()
    #expect(!model.decoder.isPrepared && model.decoder.refusal != nil)
    eval(model(token, cache: cache))
    #expect(model.decoder.engineStepCount == count + 1)
    try model.prepare()
    #expect(model.decoder.isPrepared)
    eval(model(token, cache: cache))
    #expect(model.decoder.engineStepCount == count + 2)

    // A model in training mode (no ModelContext around it) keeps the stock path.
    model.train(true)
    eval(model(token, cache: cache))
    #expect(model.decoder.engineStepCount == count + 2)
    model.train(false)

    // The rollback switch.
    #expect(NativePrismHadamardDecodeOptions.fromEnvironment(["ORVLET_ENGINE_PRISM_DECODE": "stock"]).mode == .stock)
    #expect(NativePrismHadamardDecodeOptions.fromEnvironment([:]).mode == .engine)
    try model.decoder.use(.init(mode: .stock), model: model)
    #expect(!model.decoder.isPrepared)
    eval(model(token, cache: cache))
    #expect(model.decoder.engineStepCount == count + 2)
  }

  @Test func theModelKeepsTheStockConventionsAndAdapterRefusal() async throws {
    let (model, directory) = try await Self.load()
    defer { try? FileManager.default.removeItem(at: directory) }
    #expect(model.toolCallFormat == .qwen35)
    #expect(model.loraLayers.count == NativePrismHadamardTests.tiny.layers)
    #expect(model.maximumNativeTargetCacheRewind == 1)
    #expect(NativePrismHadamard.containsRotatedProjections(model))
    let caches = try model.newCache(parameters: nil)
    #expect(caches.count == NativePrismHadamardTests.tiny.layers)
    #expect(caches.prefix(3).allSatisfy { $0 is MambaCache } && caches[3] is KVCacheSimple)
  }
}
