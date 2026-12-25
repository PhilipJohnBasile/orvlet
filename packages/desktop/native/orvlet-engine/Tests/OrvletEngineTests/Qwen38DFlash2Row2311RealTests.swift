// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2311: the published Qwen3.8-27B DFlash2 pair (`z-lab/Qwen3.8-27B-DFlash2`, a mirror of
/// `incoai/Qwen3.8-27B-DFlash2`, Apache-2.0) on the local 4-bit target, through the real
/// `NativeDFlashIterator`. Reports, per prompt and in total, whether drafted greedy tokens equal plain
/// greedy tokens of the same target, the mean acceptance length (emitted tokens per verification round;
/// the drafter card reports 4.39-4.79 on HumanEval/MBPP at block size 8) and plain versus drafted time.
/// The time is a diagnostic; speed claims come from the same-Mac referee under `lane.sh run`.
///
/// Opt-in only, never downloads:
///   ORVLET_ENGINE_TEST_QWEN38_FOLDER=<mlx-community--Qwen3.8-27B-4bit folder>
///   ORVLET_ENGINE_TEST_QWEN38_DFLASH2_FOLDER=<z-lab--Qwen3.8-27B-DFlash2 folder>
///   ORVLET_ENGINE_TEST_QWEN38_DFLASH2_RECEIPT=<optional JSON path>
///   ORVLET_ENGINE_TEST_QWEN38_DFLASH2_PROMPTS=<optional prompt count, default 8>
///   ORVLET_ENGINE_TEST_QWEN38_DFLASH2_TOKENS=<optional tokens per prompt, default 128>
@Suite(.serialized)
struct Qwen38DFlash2Row2311RealTests {
  init() { MetalLibraryAnchor.register }

  private static let environment = ProcessInfo.processInfo.environment
  private static var targetPath: String? { environment["ORVLET_ENGINE_TEST_QWEN38_FOLDER"] }
  private static var draftPath: String? { environment["ORVLET_ENGINE_TEST_QWEN38_DFLASH2_FOLDER"] }
  private static var enabled: Bool { targetPath != nil && draftPath != nil }
  private static var promptLimit: Int {
    min(NativeFlintDFlash2Row2205RealTests.prompts.count,
      max(1, environment["ORVLET_ENGINE_TEST_QWEN38_DFLASH2_PROMPTS"].flatMap(Int.init) ?? 8))
  }
  private static var outputTokens: Int {
    max(8, environment["ORVLET_ENGINE_TEST_QWEN38_DFLASH2_TOKENS"].flatMap(Int.init) ?? 128)
  }

  @Test(.enabled(if: Qwen38DFlash2Row2311RealTests.enabled))
  func thePublishedPairIsTokenIdenticalAndReportsAcceptance() async throws {
    let targetURL = URL(fileURLWithPath: try #require(Self.targetPath), isDirectory: true)
    let draftURL = URL(fileURLWithPath: try #require(Self.draftPath), isDirectory: true)
    let configuration = try NativeDFlashDraftConfiguration.parse(
      Data(contentsOf: draftURL.appendingPathComponent("config.json")),
      target: try NativeDFlashDraftPackage.targetShape(targetURL))
    let target = try await LocalMLXModel.inspect(targetURL)
    let draft = try await LocalMLXModel.inspectDraftPackage(draftURL)
    let package = try await NativeDFlashDraftPackage.load(
      draft, id: "qwen38-dflash2", main: target, core: EngineGovernor(observeSystem: false))
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: targetURL, using: NativeMLXTokenizerLoader())
    let count = Self.outputTokens
    let prompts = Array(NativeFlintDFlash2Row2205RealTests.prompts.prefix(Self.promptLimit))

    struct Row: Sendable {
      var promptTokens = 0, plain: [Int] = [], drafted: [Int] = []
      var accepted = 0, proposed = 0, rounds = 0, emitted = 0
      var plainSeconds = 0.0, draftedSeconds = 0.0
    }
    let rows = try await container.perform { context -> [Row] in
      var result: [Row] = []
      for prompt in prompts {
        var request = LocalInferenceRequest(messages: [LocalChatMessage(role: .user, content: prompt)], tools: [],
          toolChoice: .none, parallelTools: false, maxTokens: count, temperature: 0)
        request.thinking = false
        let (input, _) = try await NativeChatInput.prepare(context: context, request: request)
        let promptTokens = input.text.tokens.asArray(Int.self)
        var row = Row(promptTokens: promptTokens.count)
        let plainStarted = Date.timeIntervalSinceReferenceDate
        row.plain = try NativeNanbeigeDFlashRow2156RealTests.plainGreedy(context.model, prompt: promptTokens, count: count)
        row.plainSeconds = Date.timeIntervalSinceReferenceDate - plainStarted
        let cache = try context.model.newCache(parameters: nil)
        let pair = try NativeDFlashMLXTarget(model: context.model, cache: cache, layerIDs: configuration.targetLayerIDs)
        let profile = NativeSpeculationProfile.make()
        var iterator = try NativeDFlashIterator(prompt: promptTokens, target: pair,
          drafter: NativeDFlashDraftRuntime(weights: package.weights),
          temperature: 0, seed: 2311, maxTokens: count, profile: profile)
        let draftedStarted = Date.timeIntervalSinceReferenceDate
        while let token = iterator.next() { row.drafted.append(token) }
        row.draftedSeconds = Date.timeIntervalSinceReferenceDate - draftedStarted
        profile?.report("qwen38-dflash2 promptTokens=\(promptTokens.count)")
        let telemetry = iterator.speculativeDecodingTelemetry
        row.accepted = telemetry?.acceptedDraftTokenCount ?? 0
        row.proposed = telemetry?.draftTokenCount ?? 0
        row.rounds = telemetry?.roundCount ?? 0
        row.emitted = telemetry?.emittedTokenCount ?? 0
        result.append(row)
      }
      return result
    }

    var accepted = 0, proposed = 0, rounds = 0, emitted = 0
    var plainSeconds = 0.0, draftedSeconds = 0.0
    var perPrompt: [[String: Any]] = []
    for (index, row) in rows.enumerated() {
      let matching = zip(row.plain, row.drafted).prefix { $0 == $1 }.count
      accepted += row.accepted; proposed += row.proposed; rounds += row.rounds; emitted += row.emitted
      plainSeconds += row.plainSeconds; draftedSeconds += row.draftedSeconds
      print("ROW2311 prompt \(index): promptTokens=\(row.promptTokens) identical=\(row.drafted == row.plain) "
        + "prefixMatch=\(matching)/\(row.plain.count) accepted=\(row.accepted)/\(row.proposed) rounds=\(row.rounds) "
        + "acceptanceLength=\(String(format: "%.2f", row.rounds > 0 ? Double(row.emitted) / Double(row.rounds) : 0)) "
        + "plain=\(String(format: "%.2f", row.plainSeconds))s drafted=\(String(format: "%.2f", row.draftedSeconds))s")
      perPrompt.append(["index": index, "promptTokens": row.promptTokens, "identical": row.drafted == row.plain,
        "prefixMatch": matching, "accepted": row.accepted, "proposed": row.proposed, "rounds": row.rounds,
        "emitted": row.emitted, "plainSeconds": row.plainSeconds, "draftedSeconds": row.draftedSeconds])
    }
    let mean = rounds > 0 ? Double(emitted) / Double(rounds) : 0
    print("ROW2311 total: prompts=\(rows.count) tokensPerPrompt=\(count) accepted=\(accepted)/\(proposed) rounds=\(rounds) "
      + "meanAcceptanceLength=\(String(format: "%.3f", mean)) plainSeconds=\(String(format: "%.2f", plainSeconds)) "
      + "draftedSeconds=\(String(format: "%.2f", draftedSeconds)) allIdentical=\(rows.allSatisfy { $0.drafted == $0.plain })")
    if let path = Self.environment["ORVLET_ENGINE_TEST_QWEN38_DFLASH2_RECEIPT"],
      let data = try? JSONSerialization.data(withJSONObject: [
        "object": "orvlet.row2311.qwen38-dflash2", "target": targetURL.lastPathComponent, "draft": draftURL.lastPathComponent,
        "targetLayerIDs": configuration.targetLayerIDs, "blockSize": configuration.blockSize, "prompts": rows.count,
        "tokensPerPrompt": count, "acceptedDraftTokens": accepted, "proposedDraftTokens": proposed, "rounds": rounds,
        "emittedTokens": emitted, "meanAcceptanceLength": mean, "plainSeconds": plainSeconds,
        "draftedSeconds": draftedSeconds, "allIdentical": rows.allSatisfy { $0.drafted == $0.plain }, "perPrompt": perPrompt,
      ] as [String: Any], options: [.prettyPrinted, .sortedKeys]) {
      try? data.write(to: URL(fileURLWithPath: path))
    }
    #expect(proposed > 0, "the drafter never proposed a token")
    #expect(rows.allSatisfy { $0.drafted == $0.plain }, "drafted greedy tokens differ from plain greedy tokens")
  }
}
