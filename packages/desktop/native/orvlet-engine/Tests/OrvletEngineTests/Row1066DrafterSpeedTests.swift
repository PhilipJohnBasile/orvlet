// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 1066 drafter speed (specs/speculative-edits.md, "Draft-model iterator for edit hunks"). For
/// each recorded editor edit prompt it times, interleaved and repeated, the plain target
/// (token-by-token, no draft) against the draft-model iterators at several depths, with fresh caches
/// and the engine's own prompt boundaries. It records prefill and decode time separately, the output
/// tokens and whether each draft run emitted exactly the plain target's tokens. Runs only when
/// ORVLET_1066_SPEED_TARGET, ORVLET_1066_SPEED_DRAFT, ORVLET_1066_SPEED_CASES and
/// ORVLET_1066_SPEED_REPORT are set; it never downloads a model. Optional: ORVLET_1066_SPEED_REPS
/// (default 5), ORVLET_1066_SPEED_DEPTHS (default "1,2,3,4,6"), ORVLET_1066_SPEED_PARALLEL=1 to also
/// time the two-branch parallel-candidate iterator at depth 3.
@Suite(.serialized) struct Row1066DrafterSpeedTests {
  @Test func drafterAgainstPlainTargetOnEditHunks() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let targetPath = env["ORVLET_1066_SPEED_TARGET"], let draftPath = env["ORVLET_1066_SPEED_DRAFT"],
      let casesPath = env["ORVLET_1066_SPEED_CASES"], let reportPath = env["ORVLET_1066_SPEED_REPORT"] else {
      print("skipped: row 1066 drafter speed needs target, draft, cases and report paths")
      return
    }
    let repetitions = Int(env["ORVLET_1066_SPEED_REPS"] ?? "") ?? 5
    let depths = (env["ORVLET_1066_SPEED_DEPTHS"] ?? "1,2,3,4,6").split(separator: ",").compactMap { Int($0) }
    let includeParallel = env["ORVLET_1066_SPEED_PARALLEL"] == "1"
    let cases = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: casesPath)))
      as? [[String: Any]])
    MetalLibraryAnchor.register
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "main", path: targetPath), .init(id: "draft", path: draftPath)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models()
    let main = try #require(models.first { $0.libraryFolderId == "main" })
    let draft = try #require(models.first { $0.libraryFolderId == "draft" })
    var profile = NativeLoadProfile(context: .tokens(8192))
    profile.draftModel = draft.id
    profile.draftTokens = 3
    _ = try await host.load(main.id, profile: profile)
    let engine = await host.engine
    let container = try #require(await engine.container)
    let draftModel = try #require(await engine.draft)
    let draftContainer = draftModel.container

    var caseReports: [[String: Any]] = []
    for item in cases {
      let name = try #require(item["name"] as? String)
      let prompt = try #require(item["prompt"] as? String)
      let maxTokens = try #require(item["maxTokens"] as? Int)
      let request = LocalInferenceRequest(messages: [.init(role: .user, content: prompt)], tools: [], toolChoice: .none,
        parallelTools: false, maxTokens: maxTokens, temperature: 0)
      let data: Data = try await container.perform { context in
        let owned = NativeUncheckedBox(value: context)
        return try await draftContainer.perform { draftContext in
          let context = owned.value
          let (userInput, _) = try NativeChatInput.userInput(configuration: context.configuration, request: request)
          let input = try await context.processor.prepare(input: userInput)
          let promptTokens = input.text.tokens.asArray(Int.self)
          var ends = context.configuration.eosTokenIds
          if let eos = context.tokenizer.eosTokenId { ends.insert(eos) }
          for token in context.configuration.extraEOSTokens {
            if let id = context.tokenizer.convertTokenToId(token) { ends.insert(id) }
          }
          let parameters = GenerateParameters(maxTokens: maxTokens, temperature: 0, prefill: NativePromptBoundary.prefill)
          let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: promptTokens)
          let schedule = NativePromptSchedule.forModel(context.model, tokens: promptTokens.count)
          let draftSchedule = NativePromptSchedule.forModel(draftContext.model, tokens: promptTokens.count)
          func now() -> Double { Date.timeIntervalSinceReferenceDate * 1000 }
          func drain<I: TokenIteratorProtocol>(_ iterator: inout I) -> [Int] {
            var tokens = [Int]()
            while let token = iterator.next() {
              tokens.append(token)
              if ends.contains(token) { break }
            }
            return tokens
          }
          struct Run { var prefillMs: Double; var decodeMs: Double; var tokens: [Int]; var accepted: Int; var drafted: Int; var rounds: Int }
          func plain() throws -> Run {
            Memory.clearCache()
            let started = now()
            var iterator = try TokenIterator(input: input, model: context.model,
              cache: try context.model.newCache(parameters: parameters), parameters: parameters)
            let prepared = now()
            let tokens = drain(&iterator)
            return Run(prefillMs: prepared - started, decodeMs: now() - prepared, tokens: tokens, accepted: 0, drafted: 0, rounds: 0)
          }
          func paired(depth: Int) throws -> Run {
            Memory.clearCache()
            let started = now()
            var iterator = try SpeculativeTokenIterator(input: input,
              mainModel: NativePromptBoundary(context.model, enabled: true, schedule: schedule),
              draftModel: NativePromptBoundary(draftContext.model, enabled: true, schedule: draftSchedule),
              mainCache: try context.model.newCache(parameters: parameters),
              draftCache: try draftContext.model.newCache(parameters: parameters), parameters: pipeline.parameters,
              numDraftTokens: depth, components: pipeline.components)
            let prepared = now()
            let tokens = drain(&iterator)
            let telemetry = iterator.speculativeDecodingTelemetry
            return Run(prefillMs: prepared - started, decodeMs: now() - prepared, tokens: tokens,
              accepted: telemetry?.acceptedDraftTokenCount ?? 0, drafted: telemetry?.draftTokenCount ?? 0,
              rounds: telemetry?.roundCount ?? 0)
          }
          func parallel(depth: Int) throws -> Run? {
            Memory.clearCache()
            let started = now()
            guard var iterator = try NativeParallelDraftCandidateIterator.prepare(input: input,
              mainModel: NativePromptBoundary(context.model, enabled: true, schedule: schedule),
              draftModel: NativePromptBoundary(draftContext.model, enabled: true, schedule: draftSchedule),
              mainCache: try context.model.newCache(parameters: parameters),
              draftCache: try draftContext.model.newCache(parameters: parameters), parameters: pipeline.parameters,
              numDraftTokens: depth, components: pipeline.components) else { return nil }
            let prepared = now()
            let tokens = drain(&iterator)
            let telemetry = iterator.speculativeDecodingTelemetry
            return Run(prefillMs: prepared - started, decodeMs: now() - prepared, tokens: tokens,
              accepted: telemetry?.acceptedDraftTokenCount ?? 0, drafted: telemetry?.draftTokenCount ?? 0,
              rounds: telemetry?.roundCount ?? 0)
          }
          // One unmeasured warm-up of every variant (kernel compilation, allocator).
          _ = try plain()
          for depth in depths { _ = try paired(depth: depth) }
          if includeParallel { _ = try parallel(depth: 3) }

          var series: [String: [Run]] = [:]
          for _ in 0 ..< repetitions {
            series["plain-target", default: []].append(try plain())
            for depth in depths { series["draft-depth-\(depth)", default: []].append(try paired(depth: depth)) }
            if includeParallel, let run = try parallel(depth: 3) { series["parallel-candidates-depth-3", default: []].append(run) }
          }
          func median(_ values: [Double]) -> Double { let sorted = values.sorted(); return sorted[sorted.count / 2] }
          let reference = series["plain-target"]![0].tokens
          let plainDecode = median(series["plain-target"]!.map(\.decodeMs))
          let plainTotal = median(series["plain-target"]!.map { $0.prefillMs + $0.decodeMs })
          var variants: [String: Any] = [:]
          for (variant, runs) in series {
            let decode = median(runs.map(\.decodeMs))
            let total = median(runs.map { $0.prefillMs + $0.decodeMs })
            variants[variant] = [
              "decodeMs": runs.map { ($0.decodeMs * 10).rounded() / 10 },
              "prefillMs": runs.map { ($0.prefillMs * 10).rounded() / 10 },
              "medianDecodeMs": (decode * 10).rounded() / 10, "medianTotalMs": (total * 10).rounded() / 10,
              "decodeOverPlainTarget": ((decode / plainDecode) * 1000).rounded() / 1000,
              "totalOverPlainTarget": ((total / plainTotal) * 1000).rounded() / 1000,
              "outputTokens": runs[0].tokens.count,
              "decodeTokensPerSecond": ((Double(runs[0].tokens.count) / (decode / 1000)) * 10).rounded() / 10,
              "sameTokensAsPlainTarget": runs.allSatisfy { $0.tokens == reference },
              "deterministicAcrossRuns": runs.allSatisfy { $0.tokens == runs[0].tokens },
              "acceptedDraftTokens": runs[0].accepted, "draftTokens": runs[0].drafted, "rounds": runs[0].rounds,
            ] as [String: Any]
            print("1066 speed \(name) \(variant): decode \(Int(decode)) ms (\(String(format: "%.3f", decode / plainDecode)) x plain)"
              + ", total \(Int(total)) ms, \(runs[0].tokens.count) tokens, accepted \(runs[0].accepted)/\(runs[0].drafted)"
              + ", same as plain: \(runs.allSatisfy { $0.tokens == reference })")
          }
          let result: [String: Any] = ["name": name, "promptTokens": promptTokens.count, "repetitions": repetitions,
            "plainTargetText": context.tokenizer.decode(tokenIds: reference.filter { !ends.contains($0) }),
            "variants": variants]
          return try JSONSerialization.data(withJSONObject: result)
        }
      }
      caseReports.append(try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any]))
    }
    let report: [String: Any] = ["target": targetPath, "draft": draftPath, "depths": depths, "repetitions": repetitions,
      "cases": caseReports]
    try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
      .write(to: URL(fileURLWithPath: reportPath))
    _ = try await host.unload()
    await host.shutdown()
  }
}
