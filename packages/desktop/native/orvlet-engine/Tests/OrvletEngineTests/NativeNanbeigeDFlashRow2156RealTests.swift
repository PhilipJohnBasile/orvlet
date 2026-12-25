// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2156 on the owner's real checkpoints: `Nanbeige/Nanbeige4.3-33B` (loaded from a local 4-bit
/// conversion) and `kapitsaprime/Nanbeige4.3-33B-DFlash2`. The pair must be admitted by the real
/// loader, emit the same greedy tokens as plain decoding, and clear the row's 1.5x speed clause.
///
/// Opt-in only, never downloads:
///   ORVLET_ENGINE_TEST_NANBEIGE_TARGET=<4-bit Nanbeige folder>
///   ORVLET_ENGINE_TEST_NANBEIGE_DRAFT=<DFlash 2 package folder>
///   ORVLET_ENGINE_TEST_NANBEIGE_RECEIPT=<optional JSON path for the measured numbers>
@Suite(.serialized)
struct NativeNanbeigeDFlashRow2156RealTests {
  init() { MetalLibraryAnchor.register }

  private static var targetPath: String? {
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_NANBEIGE_TARGET"]
  }
  private static var draftPath: String? {
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_NANBEIGE_DRAFT"]
  }
  private static var enabled: Bool { targetPath != nil && draftPath != nil }

  private static let messages = [
    LocalChatMessage(role: .user,
      content: "Write one short paragraph of about 60 words about the ocean at night."),
  ]
  private static let outputTokens = 48

  private static func request(maxTokens: Int = outputTokens) -> LocalInferenceRequest {
    var request = LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none,
      parallelTools: false, maxTokens: maxTokens, temperature: 0)
    request.thinking = false
    return request
  }

  /// Plain greedy decoding of the real target: one forward per token, fresh cache.
  static func plainGreedy(_ model: any LanguageModel, prompt: [Int], count: Int) throws -> [Int] {
    let cache = try model.newCache(parameters: nil)
    var logits = model(MLXArray(prompt.map(Int32.init), [1, prompt.count]), cache: cache)
    var tokens: [Int] = []
    for _ in 0 ..< count {
      let token = argMax(logits[0, -1], axis: -1).item(Int.self)
      tokens.append(token)
      logits = model(MLXArray([Int32(token)], [1, 1]), cache: cache)
    }
    return tokens
  }

  private static func writeReceipt(_ object: [String: Any]) {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_NANBEIGE_RECEIPT"] else { return }
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
    else { return }
    try? data.write(to: URL(fileURLWithPath: path))
  }

  /// Loads the real draft through the production package loader (admission, memory lease and strict
  /// tensor validation) beside the inspected target.
  private static func loadPair() async throws -> (target: LocalMLXModel, package: NativeDFlashDraftPackage,
    configuration: NativeDFlashDraftConfiguration)
  {
    let targetURL = URL(fileURLWithPath: targetPath!, isDirectory: true)
    let draftURL = URL(fileURLWithPath: draftPath!, isDirectory: true)
    let configuration = try NativeDFlashDraftConfiguration.parse(
      Data(contentsOf: draftURL.appendingPathComponent("config.json")),
      target: try NativeDFlashDraftPackage.targetShape(targetURL))
    try NativeNanbeigeDFlashAdmission.check(
      target: Data(contentsOf: targetURL.appendingPathComponent("config.json")), draft: configuration)
    let target = try await LocalMLXModel.inspect(targetURL)
    let draft = try await LocalMLXModel.inspectDraftPackage(draftURL)
    let governor = EngineGovernor(observeSystem: false)
    let package = try await NativeDFlashDraftPackage.load(draft, id: "nanbeige-dflash2", main: target, core: governor)
    return (target, package, configuration)
  }

  @Test(.enabled(if: NativeNanbeigeDFlashRow2156RealTests.enabled))
  func theReleasedPairIsTokenIdenticalAndClearsTheSpeedClause() async throws {
    let (target, package, configuration) = try await Self.loadPair()
    #expect(configuration.slidingWindow == nil, "the released Nanbeige draft is full_attention")
    #expect(package.proposals == 7)

    let container = try await LLMModelFactory.shared.loadContainer(
      from: URL(fileURLWithPath: Self.targetPath!, isDirectory: true), using: NativeMLXTokenizerLoader())
    let request = Self.request()
    let count = Self.outputTokens

    let result = try await container.perform { context -> (plain: [Int], drafted: [Int], accepted: Int,
      proposed: Int, rounds: Int)
    in
      let (input, _) = try await NativeChatInput.prepare(context: context, request: request)
      let prompt = input.text.tokens.asArray(Int.self)
      let plain = try Self.plainGreedy(context.model, prompt: prompt, count: count)

      let cache = try context.model.newCache(parameters: nil)
      let pair = try NativeDFlashMLXTarget(model: context.model, cache: cache,
        layerIDs: configuration.targetLayerIDs)
      let drafter = NativeDFlashDraftRuntime(weights: package.weights)
      var iterator = try NativeDFlashIterator(prompt: prompt, target: pair, drafter: drafter,
        temperature: 0, seed: 1, maxTokens: count)
      var drafted: [Int] = []
      while let token = iterator.next() { drafted.append(token) }
      let telemetry = iterator.speculativeDecodingTelemetry
      return (plain, drafted, telemetry?.acceptedDraftTokenCount ?? 0,
        telemetry?.draftTokenCount ?? 0, telemetry?.roundCount ?? 0)
    }

    let matching = zip(result.plain, result.drafted).prefix { $0 == $1 }.count
    print("ROW2156 target=\(Self.targetPath!) draft=\(Self.draftPath!) prompt+plain pipeline: "
      + "plain=\(result.plain.count) drafted=\(result.drafted.count) prefixMatch=\(matching) "
      + "accepted=\(result.accepted)/\(result.proposed) rounds=\(result.rounds)")
    #expect(result.drafted == result.plain, "the drafted token stream differs from plain decoding")
    #expect(result.accepted > 0, "the drafter was never accepted")

    // The startup benchmark on the same real weights: a deterministic probe, fresh caches, the
    // row's own window (32 tokens, 5 alternating samples) rather than the 12-token gate default.
    let gate = await container.perform { context in
      NativeDFlashStartupBenchmark.measure(model: context.model, weights: package.weights,
        configuration: configuration, proposals: configuration.proposals, tokens: 32, sampleCount: 5,
        tokenizer: context.tokenizer)
    }
    let plainRate = gate.plainTokensPerSecond ?? 0
    let draftedRate = gate.speculativeTokensPerSecond ?? 0
    let ratio = draftedRate / max(plainRate, .leastNonzeroMagnitude)
    let plainText = String(format: "%.2f", plainRate), draftedText = String(format: "%.2f", draftedRate)
    print("ROW2156 speed: plain=\(plainText) tok/s drafted=\(draftedText) tok/s "
      + "ratio=\(String(format: "%.2f", ratio))x gate=\(gate.verdict.rawValue) reason=\(gate.reason)")
    let identical = result.drafted == result.plain
    let receipt: [String: Any] = [
      "object": "orvlet.row2156",
      "target": Self.targetPath ?? "",
      "draft": Self.draftPath ?? "",
      "fullAttentionDraft": configuration.slidingWindow == nil,
      "blockSize": configuration.blockSize,
      "proposals": package.proposals,
      "generatedTokens": count,
      "identityPrefixMatch": matching,
      "tokensIdentical": identical,
      "acceptedDraftTokens": result.accepted,
      "proposedDraftTokens": result.proposed,
      "rounds": result.rounds,
      "plainTokensPerSecond": plainRate,
      "draftedTokensPerSecond": draftedRate,
      "speedRatio": ratio,
      "gateVerdict": gate.verdict.rawValue,
      "gateReason": gate.reason,
    ]
    Self.writeReceipt(receipt)
    #expect(ratio >= 1.5, "the row requires at least 1.5x; measured \(String(format: "%.2f", ratio))x")
    #expect(gate.isEnabled, "the startup gate refused the measured pair: \(gate.reason)")
  }

  /// The full request path: the same target loaded through `EngineModelHost`, then with the DFlash 2
  /// package as its draft. The greedy answer must be the same text and token count, the package must
  /// be the loaded draft, and the engine must report acceptance above zero.
  @Test(.enabled(if: NativeNanbeigeDFlashRow2156RealTests.enabled))
  func theRealEngineServesTheReleasedDraftEndToEnd() async throws {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.promptReuse = false
    options.libraryFolders = [
      .init(id: "target", path: Self.targetPath!), .init(id: "draft", path: Self.draftPath!),
    ]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    do {
      let models = await host.models()
      let target = try #require(models.first { $0.kind == "chat" && $0.libraryFolderId == "target" })
      let draft = try #require(models.first { $0.libraryFolderId == "draft" })
      let request = Self.request()

      let plain = try await host.complete(model: target.id, request: request)
      _ = try await host.complete(model: target.id, request: request)
      var plainSeconds: [Double] = []
      for _ in 0 ..< 3 {
        let started = Date.timeIntervalSinceReferenceDate
        _ = try await host.complete(model: target.id, request: request)
        plainSeconds.append(Date.timeIntervalSinceReferenceDate - started)
      }
      var profile = NativeLoadProfile()
      profile.draftModel = draft.id
      _ = try await host.load(target.id, profile: profile)
      let drafted = try await host.complete(model: target.id, request: request)
      _ = try await host.complete(model: target.id, request: request)
      var draftedSeconds: [Double] = []
      for _ in 0 ..< 3 {
        let started = Date.timeIntervalSinceReferenceDate
        _ = try await host.complete(model: target.id, request: request)
        draftedSeconds.append(Date.timeIntervalSinceReferenceDate - started)
      }
      let status = await host.status()
      let plainMedian = plainSeconds.sorted()[1], draftedMedian = draftedSeconds.sorted()[1]
      let servedRatio = plainMedian / draftedMedian
      let acceptance = status.model?.draftAcceptance ?? 0
      print("ROW2156 end-to-end: plainTokens=\(plain.outputTokens) draftedTokens=\(drafted.outputTokens) "
        + "sameText=\(plain.text == drafted.text) draftModel=\(status.model?.draftModel ?? "-") "
        + "acceptance=\(String(format: "%.3f", acceptance)) "
        + "plainMedian=\(String(format: "%.2f", plainMedian))s draftedMedian=\(String(format: "%.2f", draftedMedian))s "
        + "servedRatio=\(String(format: "%.2f", servedRatio))x")
      #expect(drafted.text == plain.text)
      #expect(drafted.outputTokens == plain.outputTokens)
      #expect(status.model?.draftModel == draft.id)
      #expect(acceptance > 0)
      #expect(servedRatio >= 1.5, "the served request path measured \(String(format: "%.2f", servedRatio))x")
      let receipt: [String: Any] = [
        "object": "orvlet.row2156.end-to-end",
        "target": Self.targetPath ?? "",
        "draft": Self.draftPath ?? "",
        "plainTokens": plain.outputTokens,
        "draftedTokens": drafted.outputTokens,
        "sameText": plain.text == drafted.text,
        "sameTokenCount": drafted.outputTokens == plain.outputTokens,
        "draftModel": status.model?.draftModel ?? "",
        "acceptance": acceptance,
        "plainMedianSeconds": plainMedian,
        "draftedMedianSeconds": draftedMedian,
        "servedRatio": servedRatio,
      ]
      Self.writeReceipt(receipt)
      _ = try await host.unload()
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
  }
}
