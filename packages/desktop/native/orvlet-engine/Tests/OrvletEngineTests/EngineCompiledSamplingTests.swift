// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 1111: the compiled penalty stage keeps the pinned mlx-swift-lm processor's logits and tokens exactly.
@Suite(.serialized) struct EngineCompiledSamplingTests {
  init() { MetalLibraryAnchor.register }

  static let owner = EngineCompiledGraphCache.Owner(model: "fixture/sampling", load: UUID())
  static let vocabulary = 1_031

  /// Deterministic logits rows with a long tail of near-ties.
  static func logits(step: Int, dtype: DType) -> MLXArray {
    let values = (0 ..< vocabulary).map { index -> Float in
      let a = Float((index * 37 + step * 101) % 211) / 23
      let b = Float((index * index + step * 7) % 97) / 61
      return a - b - (index % 5 == 0 ? 3 : 0)
    }
    return MLXArray(values).reshaped([1, vocabulary]).asType(dtype)
  }

  /// Runs `steps` sampling steps with each mode (compiled with an owner, reference without).
  static func compare(_ parameters: GenerateParameters, prompt: [Int], steps: Int, dtype: DType, owned: Bool) -> (upstream: [Int], ours: [Int]) {
    var upstreamProcessor = parameters.processor()
    let upstreamSampler = parameters.sampler()
    upstreamProcessor?.prompt(MLXArray(prompt))
    let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: prompt, compiledChain: true)
    var chain = pipeline.components.logitProcessor(parameters: pipeline.parameters)
    let iteratorSampler = pipeline.parameters.sampler()
    chain?.prompt(MLXArray(prompt.suffix(3)))
    var upstream: [Int] = []
    var ours: [Int] = []
    func run() {
      for step in 0 ..< steps {
        let logits = logits(step: step, dtype: dtype)
        let processed = upstreamProcessor?.process(logits: logits) ?? logits
        let a = upstreamSampler.sample(logits: processed)
        upstreamProcessor?.didSample(token: a)
        let b = iteratorSampler.sample(logits: chain?.process(logits: logits) ?? logits)
        chain?.didSample(token: b)
        upstream.append(a.item(Int.self))
        ours.append(b.item(Int.self))
      }
    }
    if owned { EngineCompiledGraphCache.$owner.withValue(owner) { run() } } else { run() }
    return (upstream, ours)
  }

  static let settings: [(String, GenerateParameters)] = [
    ("greedy", GenerateParameters(temperature: 0)),
    ("greedy+penalties", GenerateParameters(temperature: 0, repetitionPenalty: 1.3, presencePenalty: 0.7, frequencyPenalty: 0.4)),
    ("categorical", GenerateParameters(temperature: 0.8, seed: 11)),
    ("top-p", GenerateParameters(temperature: 0.7, topP: 0.9, seed: 12)),
    ("top-k+min-p", GenerateParameters(temperature: 1.1, topK: 40, minP: 0.05, seed: 13)),
    ("presence", GenerateParameters(temperature: 0.8, presencePenalty: 0.6, seed: 15)),
    ("all", GenerateParameters(temperature: 0.9, topP: 0.85, topK: 50, minP: 0.02, repetitionPenalty: 1.2,
      presencePenalty: 0.3, frequencyPenalty: 0.2, seed: 14)),
  ]

  @Test func compiledAndReferenceChainsSelectTheUpstreamTokens() {
    #expect(Device.defaultDevice().deviceType == .gpu)
    EngineCompiledGraphCache.shared.resetForTesting()
    defer { EngineCompiledGraphCache.shared.resetForTesting() }
    // Short prompt (ring not full) and long prompt (ring wraps).
    let prompts = [[5, 9, 5, 200], Array((0 ..< 90).map { ($0 * 13) % 700 })]
    for (label, parameters) in Self.settings {
      for dtype in [DType.float32, .float16, .bfloat16] {
        for prompt in prompts {
          for owned in [true, false] {
            let result = Self.compare(parameters, prompt: prompt, steps: 24, dtype: dtype, owned: owned)
            #expect(result.upstream == result.ours, "\(label) \(dtype) prompt \(prompt.count) owned \(owned)")
          }
        }
      }
    }
    let entries = EngineCompiledGraphCache.shared.snapshot().entries.filter { $0.model == Self.owner.model }
    Self.expectQualification(entries)
    #expect(entries.reduce(0) { $0 + $1.hits } > entries.count)
    #expect(Set(entries.map(\.dtypes[0])) == ["float32", "float16", "bfloat16"])
  }

  @Test func penaltyStageMatchesUpstreamLogitsExactly() {
    EngineCompiledGraphCache.shared.resetForTesting()
    defer { EngineCompiledGraphCache.shared.resetForTesting() }
    let parameters = GenerateParameters(repetitionPenalty: 1.25, presencePenalty: 0.5, frequencyPenalty: 0.3)
    for dtype in [DType.float32, .float16, .bfloat16] {
      var upstream = parameters.processor()!
      upstream.prompt(MLXArray([3, 3, 8, 1000, 3]))
      var stage = EngineCompiledPenaltyStage(settings: .init(parameters), promptTokens: [3, 3, 8, 1000, 3])
      stage.prompt(MLXArray([3]))
      EngineCompiledGraphCache.$owner.withValue(Self.owner) {
        for step in 0 ..< 30 {
          let logits = Self.logits(step: step, dtype: dtype)
          let expected = upstream.process(logits: logits)
          let actual = stage.process(logits: logits)
          eval(expected, actual)
          #expect(actual.dtype == expected.dtype && actual.shape == expected.shape)
          #expect(actual.allClose(expected, rtol: 0, atol: 0, equalNaN: true).item(Bool.self), "\(dtype) step \(step)")
          let token = MLXArray([Int32((step * 31) % 40)])
          upstream.didSample(token: token)
          stage.didSample(token: token)
        }
      }
    }
    Self.expectQualification(EngineCompiledGraphCache.shared.snapshot().entries.filter { $0.model == Self.owner.model })
  }

  /// Only fusion-exact graphs reach the shared cache, and every one of them qualifies in all precisions.
  static func expectQualification(_ entries: [EngineCompiledGraphCache.EntryView]) {
    #expect(!entries.isEmpty)
    for entry in entries {
      #expect(EngineCompiledGraphCache.isFusionExact(entry.graph), "\(entry)")
      #expect(entry.state == "qualified", "\(entry)")
    }
  }

  @Test func logitBiasProcessorRunsThroughTheSharedCache() {
    let shared = EngineCompiledGraphCache.shared
    shared.resetForTesting()
    defer { shared.resetForTesting() }
    for dtype in [DType.float32, .float16, .bfloat16] {
      let width = 257
      let logits = MLXArray((0 ..< width).map { Float($0 % 31) / 7 }).reshaped([1, width]).asType(dtype)
      var dense = [Float](repeating: 0, count: width)
      dense[0] = 5; dense[3] = -2.5; dense[2] = -.infinity
      let expected = logits + MLXArray(dense).asType(dtype)
      // Outside a compiled-graph model's generation the processor keeps the plain sum.
      let plain = EngineLogitRulesProcessor(bias: [0: 5, 3: -2.5, 2: -100]).process(logits: logits)
      #expect(plain.allClose(expected, rtol: 0, atol: 0, equalNaN: true).item(Bool.self))
      EngineCompiledGraphCache.$owner.withValue(Self.owner) {
        let processor = EngineLogitRulesProcessor(bias: [0: 5, 3: -2.5, 2: -100])
        for _ in 0 ..< 3 {
          let actual = processor.process(logits: logits)
          eval(actual, expected)
          #expect(actual.dtype == dtype)
          #expect(actual.allClose(expected, rtol: 0, atol: 0, equalNaN: true).item(Bool.self))
          #expect(actual[0, 2].item(Float.self) == -.infinity)
        }
      }
    }
    let entries = shared.snapshot().entries.filter { $0.model == Self.owner.model }
    #expect(entries.count == 3 && entries.allSatisfy { $0.graph == EngineLogitRulesProcessor.biasGraph && $0.state == "qualified" && $0.hits == 2 },
      "\(entries)")
    // Unloading the model leaves nothing behind.
    #expect(shared.release(owner: Self.owner) == 3)
    #expect(shared.snapshot().entries.allSatisfy { $0.model != Self.owner.model })
  }

  @Test func onlyFusionExactGraphsAreCompiledAndTheSamplerStaysPinned() {
    for parameters in [GenerateParameters(temperature: 0.6, topP: 0.9, repetitionPenalty: 1.1), GenerateParameters(temperature: 0)] {
      let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: [1], compiledChain: true)
      #expect(pipeline.parameters.temperature == parameters.temperature && pipeline.parameters.topP == parameters.topP)
      #expect(type(of: pipeline.parameters.sampler()) == type(of: parameters.sampler()))
    }
    #expect(EngineCompiledGraphCache.isFusionExact(EngineLogitRulesProcessor.biasGraph))
    #expect(EngineCompiledGraphCache.isFusionExact("sampling.penalties.presence.p3f000000"))
    for graph in ["sampling.penalties.r3f8ccccd", "sampling.select.categorical.t3f333333", "test.gelu"] {
      #expect(!EngineCompiledGraphCache.isFusionExact(graph))
    }
    let refused = EngineCompiledGraphCache.$owner.withValue(Self.owner) {
      EngineCompiledGraphCache.shared.run("sampling.select.categorical.t3f333333", inputs: [Self.logits(step: 0, dtype: .float32)]) { $0 }
    }
    #expect(refused.outcome == .fallback && refused.reason == "This graph is not fusion-exact, so it is not compiled.")
  }
}
