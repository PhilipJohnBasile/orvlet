// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2205 on the published pair: `RecursiveSI/flint` (the local int4 folder) drafted by
/// `incoai/Flint-DFlash2` (BF16 safetensors). Greedy drafted decoding through the real
/// `NativeDFlashIterator` must emit exactly the plain greedy token ids of the same target
/// forward, and the 20-prompt coding set must log a mean acceptance length of at least 3.5
/// (emitted tokens per verification round). The prompts are the w24 coding set, unchanged.
///
/// Opt-in only, never downloads:
///   ORVLET_ENGINE_TEST_FLINT_FOLDER=<flint-int4 folder> (shared with the other Flint suites)
///   ORVLET_ENGINE_TEST_FLINT_DFLASH2_FOLDER=<incoai--Flint-DFlash2 folder>
///   ORVLET_ENGINE_TEST_FLINT_DFLASH2_RECEIPT=<optional JSON path for the measured numbers>
///   ORVLET_ENGINE_TEST_FLINT_DFLASH2_PROMPTS=<optional prompt count, default 20>
///   ORVLET_ENGINE_TEST_FLINT_DFLASH2_TOKENS=<optional tokens per prompt, default 64>
/// The end-to-end test additionally needs ORVLET_ENGINE_TEST_FLINT_DFLASH2_E2E=1 with
/// ORVLET_DFLASH_FORCE_ENABLE=1 (the startup gate's diagnostic bypass: per-row verify trades
/// speed for exactness, so the gate keeps the draft off by default) and
/// ORVLET_ENGINE_FLINT_MEGAKERNEL=0 (both arms then decode on the native path the adapter
/// verifies against; the resident kernel has its own numerics).
@Suite(.serialized)
struct NativeFlintDFlash2Row2205RealTests {
  init() { MetalLibraryAnchor.register }

  private static var draftPath: String? {
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_DFLASH2_FOLDER"]
  }
  private static var enabled: Bool {
    NativeFlintLongContextRow2037Tests.folder != nil && draftPath != nil
  }
  private static var promptLimit: Int {
    min(prompts.count, max(1, ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_DFLASH2_PROMPTS"].flatMap(Int.init) ?? prompts.count))
  }
  private static var outputTokens: Int {
    max(8, ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_DFLASH2_TOKENS"].flatMap(Int.init) ?? 64)
  }

  /// The 20 coding prompts of docs/parity-workstreams/receipts/w24-20261030/2205/coding-set.mjs.
  static let prompts = [
    "Write a Python function is_palindrome(s) that ignores case and non-alphanumeric characters, then three short tests.",
    "Implement binary search in Go over a sorted []int, returning the index or -1, with a short main that prints two cases.",
    "Write a Rust function that reverses a singly linked list in place, and show the struct and the function.",
    "Write a TypeScript debounce utility with leading and trailing options and a cancel method.",
    "Write one SQL query that returns the second highest salary in each department, with ties handled.",
    "Write a C function that copies a string into a fixed-size buffer and reports truncation, without undefined behavior.",
    "Write a JavaScript function that deep-clones a plain object without JSON.stringify, handling arrays and cycles.",
    "Implement an LRU cache in Python with O(1) get and put, using only the standard library.",
    "Write a Bash script that renames every .jpeg file in a directory to .jpg and refuses to overwrite.",
    "Write a Java method that merges two sorted int arrays into one sorted array, plus a tiny test.",
    "Write a React hook useWindowWidth that returns the current inner width and updates on resize.",
    "Write a Python decorator that retries a function with exponential backoff, a max attempt count and jitter.",
    "Write a Swift function that parses an ISO 8601 timestamp into a Date, returning nil on failure.",
    "Write a regular expression that validates a semantic version string, and explain each part.",
    "Write CSS for a responsive three-column image gallery using grid, with a single-column layout on phones.",
    "Write a Python script that walks a directory and prints the ten largest files with human-readable sizes.",
    "Implement quicksort in C++ with a random pivot and a small-array insertion-sort cutoff.",
    "Write a Kotlin data class for a money amount and a factory that validates currency and scale.",
    "Write a SQL query that computes a seven-day rolling average of daily revenue per store.",
    "Write a Makefile target that runs the tests with coverage and fails when coverage is under 80 percent.",
  ]

  private static func request(_ prompt: String, maxTokens: Int) -> LocalInferenceRequest {
    // Flint always reasons: its template refuses a thinking-off render, so the prompt is the
    // thinking-on render a real Flint request carries. This test drives the iterator directly,
    // below request routing.
    var request = LocalInferenceRequest(messages: [LocalChatMessage(role: .user, content: prompt)], tools: [],
      toolChoice: .none, parallelTools: false, maxTokens: maxTokens, temperature: 0)
    request.thinking = true
    return request
  }

  private static func writeReceipt(_ object: [String: Any], suffix: String = "") {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_DFLASH2_RECEIPT"],
      let data = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
    else { return }
    let target = suffix.isEmpty ? path : path.replacingOccurrences(of: ".json", with: "\(suffix).json")
    try? data.write(to: URL(fileURLWithPath: target))
  }

  @Test(.enabled(if: NativeFlintDFlash2Row2205RealTests.enabled), .flintCheckpoint)
  func thePublishedPairIsTokenIdenticalWithAcceptanceAtLeastThreePointFive() async throws {
    let targetURL = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder), isDirectory: true)
    let draftURL = URL(fileURLWithPath: try #require(Self.draftPath), isDirectory: true)
    let configuration = try NativeDFlashDraftConfiguration.parse(
      Data(contentsOf: draftURL.appendingPathComponent("config.json")),
      target: try NativeDFlashDraftPackage.targetShape(targetURL))
    #expect(configuration.targetLayerIDs == [5, 15, 26, 36, 46])
    #expect(configuration.blockSize == 8)
    let target = try await LocalMLXModel.inspect(targetURL)
    let draft = try await LocalMLXModel.inspectDraftPackage(draftURL)
    let package = try await NativeDFlashDraftPackage.load(
      draft, id: "flint-dflash2", main: target, core: EngineGovernor(observeSystem: false))

    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(
      from: targetURL, using: NativeMLXTokenizerLoader())
    let count = Self.outputTokens
    let prompts = Array(Self.prompts.prefix(Self.promptLimit))

    struct Row: Sendable {
      var promptTokens = 0, plain: [Int] = [], drafted: [Int] = []
      var accepted = 0, proposed = 0, rounds = 0, emitted = 0
      var plainSeconds = 0.0, draftedSeconds = 0.0
    }
    let rows = try await container.perform { context -> [Row] in
      var result: [Row] = []
      for prompt in prompts {
        let (input, _) = try await NativeChatInput.prepare(context: context, request: Self.request(prompt, maxTokens: count))
        let promptTokens = input.text.tokens.asArray(Int.self)
        var row = Row(promptTokens: promptTokens.count)
        let plainStarted = Date.timeIntervalSinceReferenceDate
        row.plain = try NativeNanbeigeDFlashRow2156RealTests.plainGreedy(context.model, prompt: promptTokens, count: count)
        row.plainSeconds = Date.timeIntervalSinceReferenceDate - plainStarted

        let cache = try context.model.newCache(parameters: nil)
        let pair = try NativeDFlashMLXTarget(model: context.model, cache: cache,
          layerIDs: configuration.targetLayerIDs)
        let profile = NativeSpeculationProfile.make()
        var iterator = try NativeDFlashIterator(prompt: promptTokens, target: pair,
          drafter: NativeDFlashDraftRuntime(weights: package.weights),
          temperature: 0, seed: 2205, maxTokens: count, profile: profile)
        let draftedStarted = Date.timeIntervalSinceReferenceDate
        while let token = iterator.next() { row.drafted.append(token) }
        row.draftedSeconds = Date.timeIntervalSinceReferenceDate - draftedStarted
        profile?.report("flint-dflash2 promptTokens=\(promptTokens.count)")
        let telemetry = iterator.speculativeDecodingTelemetry
        row.accepted = telemetry?.acceptedDraftTokenCount ?? 0
        row.proposed = telemetry?.draftTokenCount ?? 0
        row.rounds = telemetry?.roundCount ?? 0
        row.emitted = telemetry?.emittedTokenCount ?? 0
        result.append(row)
      }
      return result
    }

    var totalAccepted = 0, totalProposed = 0, totalRounds = 0, totalEmitted = 0
    var plainSeconds = 0.0, draftedSeconds = 0.0
    var perPrompt: [[String: Any]] = []
    for (index, row) in rows.enumerated() {
      let matching = zip(row.plain, row.drafted).prefix { $0 == $1 }.count
      let identical = row.drafted == row.plain
      totalAccepted += row.accepted; totalProposed += row.proposed
      totalRounds += row.rounds; totalEmitted += row.emitted
      plainSeconds += row.plainSeconds; draftedSeconds += row.draftedSeconds
      print("ROW2205 prompt \(index): promptTokens=\(row.promptTokens) identical=\(identical) "
        + "prefixMatch=\(matching)/\(row.plain.count) accepted=\(row.accepted)/\(row.proposed) rounds=\(row.rounds) "
        + "acceptanceLength=\(String(format: "%.2f", row.rounds > 0 ? Double(row.emitted) / Double(row.rounds) : 0))")
      perPrompt.append(["index": index, "promptTokens": row.promptTokens, "identical": identical,
        "prefixMatch": matching, "plainTokens": row.plain.count, "draftedTokens": row.drafted.count,
        "plainTokenIDs": row.plain, "draftedTokenIDs": row.drafted,
        "accepted": row.accepted, "proposed": row.proposed, "rounds": row.rounds, "emitted": row.emitted,
        "plainSeconds": row.plainSeconds, "draftedSeconds": row.draftedSeconds])
      #expect(identical, "prompt \(index): drafted greedy tokens differ from plain at \(matching)")
    }
    let meanAcceptance = totalRounds > 0 ? Double(totalEmitted) / Double(totalRounds) : 0
    print("ROW2205 total: prompts=\(rows.count) tokensPerPrompt=\(count) accepted=\(totalAccepted)/\(totalProposed) "
      + "rounds=\(totalRounds) meanAcceptanceLength=\(String(format: "%.3f", meanAcceptance)) "
      + "plainSeconds=\(String(format: "%.2f", plainSeconds)) draftedSeconds=\(String(format: "%.2f", draftedSeconds))")
    Self.writeReceipt([
      "object": "orvlet.row2205.flint-dflash2",
      "target": targetURL.lastPathComponent, "draft": draftURL.lastPathComponent,
      "targetLayerIDs": configuration.targetLayerIDs, "blockSize": configuration.blockSize,
      "prompts": rows.count, "tokensPerPrompt": count, "seed": 2205,
      "allIdentical": rows.allSatisfy { $0.drafted == $0.plain },
      "acceptedDraftTokens": totalAccepted, "proposedDraftTokens": totalProposed,
      "rounds": totalRounds, "emittedTokens": totalEmitted,
      "meanAcceptanceLength": meanAcceptance,
      "plainSeconds": plainSeconds, "draftedSeconds": draftedSeconds,
      "perPrompt": perPrompt,
    ])
    #expect(totalProposed > 0, "the drafter never proposed a token")
    #expect(meanAcceptance >= 3.5,
      "mean acceptance length \(String(format: "%.3f", meanAcceptance)) is below the row's 3.5")
  }

  private static var endToEndEnabled: Bool {
    enabled && ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_DFLASH2_E2E"] == "1"
  }

  /// The full request path: Flint loaded through `EngineModelHost` with the published package
  /// as its draft. The request thinks (Flint always reasons), so this proves the library offers
  /// the package, the drafted route serves a thinking request with accepted draft tokens, and
  /// its reasoning split + answer equal plain greedy decoding through the model's one-token
  /// forwards (the baseline of the other DFlash rows: the production iterator reserves the
  /// last prompt token, which rounds differently; specs/dflash2-speculation.md).
  @Test(.enabled(if: NativeFlintDFlash2Row2205RealTests.endToEndEnabled), .flintCheckpoint)
  func theEngineServesAFlintThinkingRequestWithThePublishedDraft() async throws {
    #expect(ProcessInfo.processInfo.environment["ORVLET_DFLASH_FORCE_ENABLE"] == "1",
      "set ORVLET_DFLASH_FORCE_ENABLE=1: per-row verify is exact, not faster, so the gate keeps the draft off")
    #expect(ProcessInfo.processInfo.environment["ORVLET_ENGINE_FLINT_MEGAKERNEL"] == "0",
      "set ORVLET_ENGINE_FLINT_MEGAKERNEL=0: both arms must decode on the native path")
    let targetURL = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder), isDirectory: true)
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.promptReuse = false
    options.libraryFolders = [
      .init(id: "target", path: targetURL.path),
      .init(id: "draft", path: try #require(Self.draftPath)),
    ]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let request = Self.request(Self.prompts[2], maxTokens: 320)
    let drafted: LocalChatCompletion
    let pairingInstalled: Bool
    let loadedDraftModel: String?
    do {
      let models = await host.models()
      let target = try #require(models.first { $0.kind == "chat" && $0.libraryFolderId == "target" })
      let draft = try #require(models.first { $0.libraryFolderId == "draft" })
      pairingInstalled = await host.flintDrafterStatus().isInstalled
      var profile = NativeLoadProfile()
      profile.draftModel = draft.id
      _ = try await host.load(target.id, profile: profile)
      loadedDraftModel = await host.status().model?.draftModel
      drafted = try await host.complete(model: target.id, request: request)
      _ = try await host.unload()
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()

    // Plain baseline: greedy one-token forwards over the same prepared prompt, split with the
    // same reasoning splitter semantics the serve loop uses (per-token chunks, dedicated end
    // token counted as tokens emit).
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(
      from: targetURL, using: NativeMLXTokenizerLoader())
    let plain = try await container.perform { context -> (text: String, reasoning: String, tokens: Int) in
      let (input, _) = try await NativeChatInput.prepare(context: context, request: request)
      let promptTokens = input.text.tokens.asArray(Int.self)
      let ids = try NativeNanbeigeDFlashRow2156RealTests.plainGreedy(context.model, prompt: promptTokens, count: 320)
      let reasoning = try #require(context.configuration.reasoningConfig)
      let inside = ReasoningControlProcessor.make(reasoning: reasoning, tokenizer: context.tokenizer,
        promptTokens: promptTokens, control: nil)?.inside ?? false
      var splitter = ReasoningTextSplitter(start: reasoning.startDelimiter, end: reasoning.endDelimiter,
        startsInside: inside)
      let endCounter = DedicatedMarkerCounter.dedicatedID(reasoning.endDelimiter, tokenizer: context.tokenizer)
        .map(DedicatedMarkerCounter.init)
      if let endCounter { splitter.sampledEnds = { endCounter.count } }
      var text = "", reasoningText = ""
      var detokenizer = NaiveStreamingDetokenizer(tokenizer: context.tokenizer)
      for id in ids {
        endCounter?.didSample(token: MLXArray(Int32(id)))
        detokenizer.append(token: id)
        if let chunk = detokenizer.next() {
          let parts = splitter.append(chunk)
          reasoningText += parts.reasoning
          text += parts.content
        }
      }
      let rest = splitter.finish()
      reasoningText += rest.reasoning
      text += rest.content
      return (text: text, reasoning: reasoningText, tokens: ids.count)
    }
    print("ROW2205 e2e: plainTokens=\(plain.tokens) draftedTokens=\(drafted.outputTokens) "
      + "sameText=\(plain.text == drafted.text) sameReasoning=\(plain.reasoning == (drafted.reasoning ?? "")) "
      + "accepted=\(drafted.draftUsage?.acceptedTokens ?? -1) rejected=\(drafted.draftUsage?.rejectedTokens ?? -1)")
    #expect(pairingInstalled, "the library does not report the published drafter on this Mac")
    #expect(loadedDraftModel != nil, "the host did not load the draft package")
    #expect(drafted.draftUsage != nil, "the request did not take the drafted route")
    #expect((drafted.draftUsage?.acceptedTokens ?? 0) > 0, "the drafter was never accepted")
    #expect(drafted.text == plain.text, "the drafted answer differs from plain decoding")
    #expect((drafted.reasoning ?? "") == plain.reasoning, "the drafted reasoning differs from plain decoding")
    #expect(drafted.outputTokens == plain.tokens)
    let receipt: [String: Any] = [
      "object": "orvlet.row2205.flint-dflash2.end-to-end",
      "plainBaseline": "one-token forwards, whole-prompt prefill",
      "plainTokens": plain.tokens, "draftedTokens": drafted.outputTokens,
      "sameText": plain.text == drafted.text, "sameReasoning": plain.reasoning == (drafted.reasoning ?? ""),
      "acceptedDraftTokens": drafted.draftUsage?.acceptedTokens ?? 0,
      "rejectedDraftTokens": drafted.draftUsage?.rejectedTokens ?? 0,
      "pairingInstalled": pairingInstalled,
    ]
    Self.writeReceipt(receipt, suffix: "-e2e")
  }
}
