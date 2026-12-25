// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

private struct PairedBoundaryRun: Codable {
  let tokens: [Int]
  let mainOffset: Int
  let draftOffset: Int
  let accepted: Int
  let proposed: Int
  let milliseconds: Double
}
private struct PairedBoundaryCase: Codable {
  let promptCount: Int
  let frequency: Float
  let reusedTokens: Int
  let cold: PairedBoundaryRun
  let repeated: PairedBoundaryRun
  let warm: PairedBoundaryRun
  var coldRepeatEqual: Bool { cold.tokens == repeated.tokens }
  var coldWarmEqual: Bool { cold.tokens == warm.tokens }
}

@Suite(.serialized) struct SamplingPairedBoundaryTests {
  @Test func distinctModelsAtCompletePrefillBoundaries() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let mainPath = env["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"],
      let draftPath = env["ORVLET_ENGINE_TEST_DRAFT_FOLDER"],
      let receipt = env["ORVLET_ENGINE_PAIRED_BOUNDARY_RECEIPT"] else {
      print("skipped: paired boundary diagnostic requires main, draft and receipt paths")
      return
    }
    MetalLibraryAnchor.register
    let mainSelection = try await LocalMLXModel.inspect(URL(fileURLWithPath: mainPath))
    let draftSelection = try await LocalMLXModel.inspect(URL(fileURLWithPath: draftPath))
    try #require(mainSelection.identity != draftSelection.identity)
    try #require(mainSelection.weightsBytes <= 1 << 30 && draftSelection.weightsBytes <= 1 << 30)
    let main = try await EngineVisionLoader.load(mainSelection, loader: .language)
    let draft = try await EngineVisionLoader.load(draftSelection, loader: .language)
    let cases = try await main.perform { mainContext in
      let box = NativeUncheckedBox(value: mainContext)
      return try await draft.perform { draftContext in
        let context = box.value
        let prose = context.tokenizer.encode(text: "The careful engineer measured the cache and recorded every result. ")
        let tail = context.tokenizer.encode(text: " A different ending changes this request.")
        try #require(prose == draftContext.tokenizer.encode(text: "The careful engineer measured the cache and recorded every result. "))
        try #require(!prose.isEmpty && !tail.isEmpty)
        var results: [PairedBoundaryCase] = []
        for count in [33, 511, 512, 513, 1024, 1025] {
          let prompt = (0..<count).map { prose[$0 % prose.count] }
          for frequency: Float in [0, 2] {
            let parameters = GenerateParameters(maxTokens: 16, temperature: 0,
              repetitionPenalty: 1, presencePenalty: 0, frequencyPenalty: frequency,
              prefill: .init(stepSize: 512, chunking: .remainder), seed: 42)
            let cold = try Self.run(context, draftContext, prompt: prompt, fed: prompt,
              mainCache: context.model.newCache(parameters: parameters),
              draftCache: draftContext.model.newCache(parameters: parameters), parameters: parameters)
            let repeated = try Self.run(context, draftContext, prompt: prompt, fed: prompt,
              mainCache: context.model.newCache(parameters: parameters),
              draftCache: draftContext.model.newCache(parameters: parameters), parameters: parameters)
            let reused = ((count - 1) / 512) * 512
            let previous = Array(prompt.prefix(reused)) + (0..<(count - reused + 17)).map { tail[$0 % tail.count] }
            let mainCache = try context.model.newCache(parameters: parameters)
            let draftCache = try draftContext.model.newCache(parameters: parameters)
            if reused > 0 {
              for (model, cache) in [(context.model, mainCache), (draftContext.model, draftCache)] {
                _ = try model.prepare(LMInput(tokens: MLXArray(previous.map(Int32.init))), cache: cache,
                  state: nil, prefill: parameters.prefill)
                eval(cache.flatMap { $0.state })
                let offset = try #require(cache.first?.offset)
                try #require(offset >= reused)
                if offset > reused { try #require(trimPromptCache(cache, numTokens: offset - reused) == offset - reused) }
              }
            }
            let warm = try Self.run(context, draftContext, prompt: prompt, fed: Array(prompt.dropFirst(reused)),
              mainCache: mainCache, draftCache: draftCache, parameters: parameters)
            results.append(.init(promptCount: count, frequency: frequency, reusedTokens: reused,
              cold: cold, repeated: repeated, warm: warm))
          }
        }
        return results
      }
    }
    let encoder = JSONEncoder(); encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let payload: [String: Any] = ["cases": try JSONSerialization.jsonObject(with: encoder.encode(cases)),
      "comparisons": cases.map { ["promptCount": $0.promptCount, "frequency": $0.frequency,
        "coldRepeatEqual": $0.coldRepeatEqual, "coldWarmEqual": $0.coldWarmEqual] as [String: Any] },
      "allColdRepeatEqual": cases.allSatisfy(\.coldRepeatEqual),
      "allColdWarmEqual": cases.allSatisfy(\.coldWarmEqual),
      "main": mainSelection.identity, "draft": draftSelection.identity,
      "scope": "Diagnostic only: real distinct models, deterministic tokens, paired remainder512 blocks; no production qualification"]
    try JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys])
      .write(to: URL(fileURLWithPath: receipt))
    let repeatable = cases.allSatisfy { $0.coldRepeatEqual }
    #expect(repeatable)
    print("Paired boundary diagnostic receipt: \(receipt)")
  }

  private static func run(_ main: ModelContext, _ draft: ModelContext, prompt: [Int], fed: [Int],
    mainCache: [KVCache], draftCache: [KVCache], parameters: GenerateParameters) throws -> PairedBoundaryRun {
    let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: prompt)
    let started = ContinuousClock.now
    var iterator = try SpeculativeTokenIterator(input: LMInput(tokens: MLXArray(fed.map(Int32.init))),
      mainModel: main.model, draftModel: draft.model, mainCache: mainCache, draftCache: draftCache,
      parameters: pipeline.parameters, numDraftTokens: 3, components: pipeline.components)
    let mainOffset = try #require(mainCache.first?.offset), draftOffset = try #require(draftCache.first?.offset)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    eval(mainCache.flatMap { $0.state } + draftCache.flatMap { $0.state })
    let elapsed = started.duration(to: .now).components
    return .init(tokens: tokens, mainOffset: mainOffset, draftOffset: draftOffset,
      accepted: iterator.speculativeDecodingTelemetry?.acceptedDraftTokenCount ?? 0,
      proposed: iterator.speculativeDecodingTelemetry?.draftTokenCount ?? 0,
      milliseconds: Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15)
  }
}
