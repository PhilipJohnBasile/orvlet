// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

private struct ProductionBoundaryRun: Codable {
  let tokens: [Int]
  let cachedTokens: Int
  let forwardedPromptTokens: Int
  let rawBoundarySHA256: String
  let rawBoundaryBytes: UInt64
  let proposed: Int
  let accepted: Int
  let prefillMilliseconds: Double
  let elapsedMilliseconds: Double
}

private struct ProductionBoundaryCase: Codable {
  let count: Int
  let frequency: Float
  let temperature: Float
  let speculative: Bool
  let baselineTokens: [Int]
  let cold: ProductionBoundaryRun
  let exact: ProductionBoundaryRun
  let partial: ProductionBoundaryRun
}

@Suite(.serialized) struct SamplingProductionBoundaryTests {
  @Test func actualOrdinaryAndPairedCachesUseProductionBoundaries() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let mainPath = env["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"], let draftPath = env["ORVLET_ENGINE_TEST_DRAFT_FOLDER"],
      let receipt = env["ORVLET_ENGINE_PRODUCTION_BOUNDARY_RECEIPT"] else {
      print("skipped: production boundary qualification requires explicit main, draft and receipt paths")
      return
    }
    MetalLibraryAnchor.register
    NativePromptBoundary.requirePreparedLogitsFix()
    let mainSelection = try await LocalMLXModel.inspect(URL(fileURLWithPath: mainPath))
    let draftSelection = try await LocalMLXModel.inspect(URL(fileURLWithPath: draftPath))
    try #require(mainSelection.identity != draftSelection.identity)
    try #require(mainSelection.weightsBytes <= 1 << 30 && draftSelection.weightsBytes <= 1 << 30)
    let main = try await EngineVisionLoader.load(mainSelection, loader: .language)
    let draft = try await EngineVisionLoader.load(draftSelection, loader: .language)
    let cases = try await main.perform { context in
      let owned = NativeUncheckedBox(value: context)
      return try await draft.perform { draftContext in
        let context = owned.value
        let seed = context.tokenizer.encode(text: "Continue repeating red only, with no explanation: red red red red red")
        try #require(seed == draftContext.tokenizer.encode(text: "Continue repeating red only, with no explanation: red red red red red"))
        let alternate = try #require(context.tokenizer.encode(text: " blue").first)
        var results: [ProductionBoundaryCase] = []
        for speculative in [false, true] {
          for count in [33, 511, 512, 513, 562, 1024, 1025] {
            for (frequency, temperature): (Float, Float) in [(0, 0), (2, 0), (0.5, 0.7)] {
              let prompt = (0..<count).map { seed[$0 % seed.count] }
              let previous = Array(prompt.dropLast()) + [prompt.last == alternate ? seed[0] : alternate]
              let parameters = GenerateParameters(maxTokens: 16, temperature: temperature, topP: temperature > 0 ? 0.9 : 1,
                topK: temperature > 0 ? 20 : 0, repetitionPenalty: temperature > 0 ? Float(1.1) : Float(1),
                presencePenalty: temperature > 0 ? Float(0.2) : Float(0), frequencyPenalty: frequency,
                prefill: NativePromptBoundary.prefill, seed: 42)
              let store = NativePromptReuse(), draftStore = NativePromptReuse()
              let governor = EngineGovernor(observeSystem: false)
              let baseline = try Self.unwrapped(context, draft: speculative ? draftContext : nil,
                prompt: prompt, parameters: parameters)
              let cold = try Self.run(context, draft: speculative ? draftContext : nil, prompt: prompt,
                store: store, draftStore: draftStore, governor: governor, parameters: parameters)
              let exact = try Self.run(context, draft: speculative ? draftContext : nil, prompt: prompt,
                store: store, draftStore: draftStore, governor: governor, parameters: parameters)
              store.clear(); draftStore.clear()
              _ = try Self.run(context, draft: speculative ? draftContext : nil, prompt: previous,
                store: store, draftStore: draftStore, governor: governor, parameters: parameters)
              let partial = try Self.run(context, draft: speculative ? draftContext : nil, prompt: prompt,
                store: store, draftStore: draftStore, governor: governor, parameters: parameters)
              results.append(.init(count: count, frequency: frequency, temperature: temperature, speculative: speculative,
                baselineTokens: baseline, cold: cold, exact: exact, partial: partial))
              #expect(cold.tokens == baseline, "Cold generation must retain the unwrapped model's original default preparation")
              #expect(cold.tokens == exact.tokens && cold.tokens == partial.tokens)
              #expect(cold.rawBoundarySHA256 == exact.rawBoundarySHA256 && cold.rawBoundarySHA256 == partial.rawBoundarySHA256)
              #expect(cold.cachedTokens == 0 && exact.cachedTokens == count)
              #expect(exact.forwardedPromptTokens == 0 && cold.forwardedPromptTokens == count)
              let schedule = try #require(NativePromptSchedule.forModel(context.model, tokens: count))
              #expect(partial.cachedTokens == schedule.sharedPrefix(with: schedule, maximum: count - 1))
              #expect(partial.forwardedPromptTokens == count - partial.cachedTokens)
              store.clear(); draftStore.clear()
              #expect(governor.reservedBytes == 0)
            }
          }
        }
        return results
      }
    }
    let encoder = JSONEncoder(); encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    try encoder.encode(cases).write(to: URL(fileURLWithPath: receipt))
    print("Production boundary receipt: \(receipt)")
  }

  private static func run(_ context: ModelContext, draft: ModelContext?, prompt: [Int],
    store: NativePromptReuse, draftStore: NativePromptReuse, governor: EngineGovernor,
    parameters: GenerateParameters) throws -> ProductionBoundaryRun {
    let key = NativePromptBoundary.policy
    let mainSchedule = NativePromptSchedule.forModel(context.model, tokens: prompt.count)
    let draftSchedule = draft.flatMap { NativePromptSchedule.forModel($0.model, tokens: prompt.count) }
    let paired = draft == nil ? nil : NativePromptReuse.takePaired(main: store, draft: draftStore,
      key: key, partition: .default, prompt: prompt, mainSchedule: mainSchedule, draftSchedule: draftSchedule)
    let ordinary = draft == nil ? store.take(key: key, prompt: prompt, schedule: mainSchedule) : nil
    let admission = draft == nil ? store.admission(for: .default) : nil
    let pairedAdmission = draft == nil ? nil : NativePromptReuse.currentPairedAdmission(main: store,
      draft: draftStore, partition: .default)
    let reused = paired?.tokens ?? ordinary?.tokens ?? 0
    let cache = try paired?.main ?? ordinary?.cache ?? context.model.newCache(parameters: parameters)
    let draftCache = try draft.map { try paired?.draft ?? $0.model.newCache(parameters: parameters) }
    let boundary = NativePromptBoundary(context.model, replay: paired?.mainBoundary ?? ordinary?.boundary,
      schedule: mainSchedule, reusedPositions: reused)
    let draftBoundary = draft.map { NativePromptBoundary($0.model, replay: paired?.draftBoundary,
      schedule: draftSchedule, reusedPositions: reused) }
    let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: prompt)
    let fed = LMInput(tokens: MLXArray(prompt.dropFirst(reused).map(Int32.init)))
    let started = ContinuousClock.now
    var iterator: any TokenIteratorProtocol
    if let draftBoundary, let draftCache {
      iterator = try SpeculativeTokenIterator(input: fed, mainModel: boundary, draftModel: draftBoundary,
        mainCache: cache, draftCache: draftCache, parameters: pipeline.parameters, numDraftTokens: 3,
        components: pipeline.components)
    } else {
      iterator = try TokenIterator(input: fed, model: boundary, cache: cache,
        parameters: pipeline.parameters, components: pipeline.components)
    }
    let row = try #require(boundary.captured)
    eval(row.logits)
    let prefilled = ContinuousClock.now
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    eval(cache.flatMap { $0.state })
    if let draftCache, let draftRow = draftBoundary?.captured, let pairedAdmission {
      _ = NativePromptReuse.stagePaired(main: store, draft: draftStore, key: key, partition: .default,
        prompt: prompt, mainCache: cache, draftCache: draftCache, mainBoundary: row,
        draftBoundary: draftRow, admission: pairedAdmission)
      store.commit(reserve: CacheAndReasoningTests.reserve(governor))
      draftStore.commit(reserve: CacheAndReasoningTests.reserve(governor))
    } else if draft == nil, let admission {
      store.stage(admission: admission, key: key, partition: .default, prompt: prompt, cache: cache, boundary: row)
      store.commit(reserve: CacheAndReasoningTests.reserve(governor))
    }
    func milliseconds(_ end: ContinuousClock.Instant) -> Double {
      let duration = started.duration(to: end).components
      return Double(duration.seconds) * 1000 + Double(duration.attoseconds) / 1e15
    }
    return .init(tokens: tokens, cachedTokens: reused, forwardedPromptTokens: boundary.promptForwardedTokens,
      rawBoundarySHA256: SHA256.hash(data: row.logits.asData(access: .copy).data).map { String(format: "%02x", $0) }.joined(),
      rawBoundaryBytes: row.bytes, proposed: iterator.speculativeDecodingTelemetry?.draftTokenCount ?? 0,
      accepted: iterator.speculativeDecodingTelemetry?.acceptedDraftTokenCount ?? 0,
      prefillMilliseconds: milliseconds(prefilled), elapsedMilliseconds: milliseconds(.now))
  }

  private static func unwrapped(_ context: ModelContext, draft: ModelContext?, prompt: [Int],
    parameters: GenerateParameters) throws -> [Int] {
    let input = LMInput(tokens: MLXArray(prompt.map(Int32.init)))
    let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: prompt)
    let cache = try context.model.newCache(parameters: parameters)
    var iterator: any TokenIteratorProtocol
    if let draft {
      iterator = try SpeculativeTokenIterator(input: input, mainModel: context.model, draftModel: draft.model,
        mainCache: cache, draftCache: try draft.model.newCache(parameters: parameters),
        parameters: pipeline.parameters, numDraftTokens: 3, components: pipeline.components)
    } else {
      iterator = try TokenIterator(input: input, model: context.model, cache: cache,
        parameters: pipeline.parameters, components: pipeline.components)
    }
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    eval(cache.flatMap { $0.state })
    return tokens
  }
}
