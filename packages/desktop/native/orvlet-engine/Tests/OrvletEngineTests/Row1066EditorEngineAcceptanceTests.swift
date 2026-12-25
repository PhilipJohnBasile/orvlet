// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 1066 end-to-end acceptance (specs/speculative-edits.md, "Verification"): the Host editor
/// service (packages/services/test/editorSpeculativeEdits1066RealEngine.test.ts, run by Node) against
/// this engine serving a real local target, first alone (original-text proposals) and then loaded with
/// a real local draft model. Runs only when ORVLET_ENGINE_TEST_LIBRARY_FOLDER (target),
/// ORVLET_ENGINE_TEST_DRAFT_FOLDER, ORVLET_ENGINE_TEST_NODE and ORVLET_ENGINE_SPECULATIVE_EDIT_RECEIPT_DIR
/// are set; it never downloads a model.
@Suite(.serialized) struct Row1066EditorEngineAcceptanceTests {
  static let token = String(repeating: "6", count: 64)

  private func runDriver(node: String, port: UInt16, model: String, phase: String, report: URL, prior: URL?) throws {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../../../..").standardized
    let process = Process()
    process.executableURL = URL(fileURLWithPath: node)
    process.arguments = ["--import", "tsx", "--test", "--test-reporter=spec",
      "packages/services/test/editorSpeculativeEdits1066RealEngine.test.ts"]
    process.currentDirectoryURL = root
    var environment = ["ORVLET_1066_BASE_URL": "http://127.0.0.1:\(port)/v1", "ORVLET_1066_TOKEN": Self.token,
      "ORVLET_1066_MODEL": model, "ORVLET_1066_PHASE": phase, "ORVLET_1066_REPORT": report.path,
      "PATH": "/usr/bin:/bin", "HOME": NSTemporaryDirectory()]
    if let prior { environment["ORVLET_1066_PRIOR"] = prior.path }
    // Measured repetitions per case for the driver (default 3 there).
    for name in ["ORVLET_1066_REPETITIONS", "ORVLET_1066_DRAFT_TOKENS"] {
      if let value = ProcessInfo.processInfo.environment[name] { environment[name] = value }
    }
    process.environment = environment
    let output = Pipe()
    process.standardOutput = output
    process.standardError = output
    try process.run()
    let data = output.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    let log = String(decoding: data, as: UTF8.self)
    try log.write(to: report.deletingPathExtension().appendingPathExtension("log"), atomically: true, encoding: .utf8)
    print(log)
    #expect(process.terminationStatus == 0, "\(phase) driver failed:\n\(log.suffix(3000))")
  }

  private func host(mainPath: String, draftPath: String) -> EngineModelHost {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "main", path: mainPath), .init(id: "draft", path: draftPath)]
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  @Test func hostEditorSpeculationAgainstRealTargetAndDraft() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let mainPath = env["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"], let draftPath = env["ORVLET_ENGINE_TEST_DRAFT_FOLDER"],
      let node = env["ORVLET_ENGINE_TEST_NODE"], let receipts = env["ORVLET_ENGINE_SPECULATIVE_EDIT_RECEIPT_DIR"] else {
      print("skipped: row 1066 acceptance needs local target, draft, Node and receipt directory paths")
      return
    }
    MetalLibraryAnchor.register
    let host = host(mainPath: mainPath, draftPath: draftPath)
    let models = await host.models()
    let main = try #require(models.first { $0.libraryFolderId == "main" })
    let draft = try #require(models.first { $0.libraryFolderId == "draft" })
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let directory = URL(fileURLWithPath: receipts, isDirectory: true)
    let ordinaryReport = directory.appendingPathComponent("engine-host-ordinary.json")
    let draftReport = directory.appendingPathComponent("engine-host-draft.json")

    let ordinaryLoad = try await host.load(main.id, profile: .init(context: .tokens(8192)))
    try #require(ordinaryLoad.model?.draftModel == nil)
    try runDriver(node: node, port: port, model: main.id, phase: "ordinary", report: ordinaryReport, prior: nil)
    _ = try await host.unload()

    var speculative = NativeLoadProfile(context: .tokens(8192))
    speculative.draftModel = draft.id
    // The pinned draft depth (Load options' draftTokens); ORVLET_1066_DRAFT_TOKENS overrides the default 3.
    speculative.draftTokens = Int(env["ORVLET_1066_DRAFT_TOKENS"] ?? "") ?? 3
    print("1066 acceptance: draft depth \(speculative.draftTokens ?? -1)")
    let speculativeLoad = try await host.load(main.id, profile: speculative)
    try #require(speculativeLoad.model?.draftModel == draft.id)
    try runDriver(node: node, port: port, model: main.id, phase: "draft", report: draftReport, prior: ordinaryReport)

    // Every draft-phase difference from the target loaded without a draft must be target-verified:
    // the draft iterators reproduce the served text, and their first token that differs from
    // token-by-token decoding is the target's own greedy choice in one forward pass over that prefix.
    let report = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: draftReport)) as? [String: Any])
    let divergences = report["divergences"] as? [[String: Any]] ?? []
    var verified: [[String: Any]] = []
    for divergence in divergences {
      let prompt = try #require(divergence["prompt"] as? String)
      let maxTokens = try #require(divergence["maxTokens"] as? Int)
      let served = try #require(divergence["draftText"] as? String)
      let result = try await Self.verifyDivergence(host: host, prompt: prompt, maxTokens: maxTokens,
        depth: speculative.draftTokens ?? 3, probes: false)
      let texts = result.iterators.compactMap { $0["text"] as? String }
      #expect(texts.contains(served), "\(divergence["name"] ?? ""): no draft iterator reproduces the served text")
      #expect(result.allTargetVerified, "\(divergence["name"] ?? ""): a divergence is not the target's one-forward choice")
      verified.append(["name": divergence["name"] ?? "", "reproduced": texts.contains(served),
        "allTargetVerified": result.allTargetVerified, "iterators": result.iterators])
    }
    let data = try JSONSerialization.data(withJSONObject: ["divergences": verified], options: [.prettyPrinted, .sortedKeys])
    try data.write(to: directory.appendingPathComponent("engine-host-draft-divergences.json"))
    _ = try await host.unload()
    await host.shutdown()
  }

  /// The documented divergence on its recorded prompt (ORVLET_1066_PROMPT_FILE), with logit probes:
  /// draft iterators at depths 1–4 and the target's choice under different forward shapes.
  @Test func recordedDivergenceIsTargetVerified() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let mainPath = env["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"], let draftPath = env["ORVLET_ENGINE_TEST_DRAFT_FOLDER"],
      let promptPath = env["ORVLET_1066_PROMPT_FILE"], let receipts = env["ORVLET_ENGINE_SPECULATIVE_EDIT_RECEIPT_DIR"] else {
      print("skipped: row 1066 divergence record needs target, draft, prompt file and receipt directory")
      return
    }
    MetalLibraryAnchor.register
    let host = host(mainPath: mainPath, draftPath: draftPath)
    let models = await host.models()
    let main = try #require(models.first { $0.libraryFolderId == "main" })
    let draft = try #require(models.first { $0.libraryFolderId == "draft" })
    var profile = NativeLoadProfile(context: .tokens(8192))
    profile.draftModel = draft.id
    profile.draftTokens = 3
    _ = try await host.load(main.id, profile: profile)
    let prompt = try String(contentsOfFile: promptPath, encoding: .utf8)
    var runs: [[String: Any]] = []
    var probes: [String: Any] = [:]
    var verifiedEverywhere = true
    for depth in [1, 2, 3, 4] {
      let result = try await Self.verifyDivergence(host: host, prompt: prompt, maxTokens: 700, depth: depth, probes: depth == 1)
      runs += result.iterators
      if depth == 1 { probes = result.probes }
      verifiedEverywhere = verifiedEverywhere && result.allTargetVerified
    }
    #expect(verifiedEverywhere, "every draft-iterator divergence must be the target's one-forward greedy choice")
    let data = try JSONSerialization.data(withJSONObject: ["runs": runs, "probes": probes, "allTargetVerified": verifiedEverywhere],
      options: [.prettyPrinted, .sortedKeys])
    try data.write(to: URL(fileURLWithPath: receipts).appendingPathComponent("iterator-diagnostic.json"))
    _ = try await host.unload()
    await host.shutdown()
  }

  private struct Verification: @unchecked Sendable {
    var iterators: [[String: Any]]
    var probes: [String: Any]
    var allTargetVerified: Bool
  }

  /// Runs token-by-token target decoding and both draft iterators (parallel candidates and the pinned
  /// iterator) on `prompt` with the loaded target and draft. At each iterator's first token that
  /// differs from token-by-token decoding, the target scores the prompt plus the iterator's prefix in
  /// one forward pass; the divergence is target-verified when that greedy choice is the emitted token.
  private static func verifyDivergence(host: EngineModelHost, prompt: String, maxTokens: Int, depth: Int, probes wantProbes: Bool)
    async throws -> Verification {
    let engine = await host.engine
    let container = try #require(await engine.container)
    let draft = try #require(await engine.draft)
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: prompt)], tools: [], toolChoice: .none,
      parallelTools: false, maxTokens: maxTokens, temperature: 0)
    let draftContainer = draft.container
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
        func drain<I: TokenIteratorProtocol>(_ iterator: inout I) -> [Int] {
          var tokens = [Int]()
          while let token = iterator.next() {
            tokens.append(token)
            if ends.contains(token) { break }
          }
          return tokens
        }
        func text(_ tokens: [Int]) -> String { context.tokenizer.decode(tokenIds: tokens.filter { !ends.contains($0) }) }
        func top(_ logits: MLXArray) -> (token: Int, entries: [[String: Any]]) {
          let raw = logits.reshaped([-1]).asType(.float32)
          let row = raw - logSumExp(raw, axis: -1, keepDims: true)
          let order = argSort(-row).asArray(Int.self)
          let values = row.asArray(Float.self)
          return (order[0], order.prefix(3).map { ["token": context.tokenizer.decode(tokenIds: [$0]), "logprob": values[$0]] })
        }
        /// The target's greedy choice after `prefix` in one forward pass over prompt + prefix.
        func oneForward(_ prefix: [Int]) throws -> (token: Int, entries: [[String: Any]]) {
          let cache = try context.model.newCache(parameters: parameters)
          let tokens = (promptTokens + prefix).map { Int32($0) }
          let output = context.model(LMInput.Text(tokens: MLXArray(tokens))[text: .newAxis], cache: cache, state: nil)
          return top(output.logits[0..., -1, 0...])
        }

        var ordinaryIterator = try TokenIterator(input: input, model: context.model,
          cache: try context.model.newCache(parameters: parameters), parameters: parameters)
        let ordinary = drain(&ordinaryIterator)
        var allVerified = true
        var probeReport: [String: Any] = [:]
        func check(_ name: String, _ tokens: [Int], _ telemetry: SpeculativeDecodingTelemetry?) throws -> [String: Any] {
          let shared = Swift.min(tokens.count, ordinary.count)
          let first = (0..<shared).first { tokens[$0] != ordinary[$0] } ?? (tokens.count == ordinary.count ? nil : shared)
          var entry: [String: Any] = ["name": name, "depth": depth, "tokens": tokens.count, "text": text(tokens),
            "equalToTokenByToken": tokens == ordinary,
            "accepted": telemetry?.acceptedDraftTokenCount ?? -1, "drafted": telemetry?.draftTokenCount ?? -1]
          if let first, first < tokens.count {
            let reference = try oneForward(Array(tokens[0..<first]))
            let verified = reference.token == tokens[first]
            allVerified = allVerified && verified
            entry["firstDivergence"] = first
            entry["tokenByTokenAt"] = first < ordinary.count ? context.tokenizer.decode(tokenIds: [ordinary[first]]) : "<end>"
            entry["iteratorAt"] = context.tokenizer.decode(tokenIds: [tokens[first]])
            entry["oneForwardTop"] = reference.entries
            entry["targetVerified"] = verified
            if wantProbes && probeReport.isEmpty {
              probeReport["position"] = first
              probeReport["one-forward-prompt-plus-prefix"] = reference.entries
              for width in [1, 2, 4] {
                // The prefix fed in steps of `width` after a one-forward prompt: width 1 is how
                // token-by-token decoding builds its cache, wider steps how verification does.
                let cache = try context.model.newCache(parameters: parameters)
                var last = context.model(LMInput.Text(tokens: MLXArray(promptTokens.map { Int32($0) }))[text: .newAxis],
                  cache: cache, state: nil).logits
                eval(last)
                var position = 0
                while position < first {
                  let end = Swift.min(first, position + width)
                  last = context.model(LMInput.Text(tokens: MLXArray(tokens[position..<end].map { Int32($0) }))[text: .newAxis],
                    cache: cache, state: nil).logits
                  eval(last)
                  position = end
                }
                probeReport["prompt-then-steps-of-\(width)"] = top(last[0..., -1, 0...]).entries
              }
            }
          } else if let first {
            entry["firstDivergence"] = first
            entry["iteratorEndedEarly"] = true
            allVerified = false
          }
          print("1066 verification \(entry.filter { $0.key != "text" })")
          return entry
        }

        var runs: [[String: Any]] = []
        let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: promptTokens)
        let schedule = NativePromptSchedule.forModel(context.model, tokens: promptTokens.count)
        let draftSchedule = NativePromptSchedule.forModel(draftContext.model, tokens: promptTokens.count)
        if var parallel = try NativeParallelDraftCandidateIterator.prepare(input: input,
          mainModel: NativePromptBoundary(context.model, enabled: true, schedule: schedule),
          draftModel: NativePromptBoundary(draftContext.model, enabled: true, schedule: draftSchedule),
          mainCache: try context.model.newCache(parameters: parameters),
          draftCache: try draftContext.model.newCache(parameters: parameters), parameters: pipeline.parameters,
          numDraftTokens: depth, components: pipeline.components) {
          runs.append(try check("parallel-candidates", drain(&parallel), parallel.speculativeDecodingTelemetry))
        }
        var single = try SpeculativeTokenIterator(input: input,
          mainModel: NativePromptBoundary(context.model, enabled: true, schedule: schedule),
          draftModel: NativePromptBoundary(draftContext.model, enabled: true, schedule: draftSchedule),
          mainCache: try context.model.newCache(parameters: parameters),
          draftCache: try draftContext.model.newCache(parameters: parameters), parameters: pipeline.parameters,
          numDraftTokens: depth, components: pipeline.components)
        runs.append(try check("paired", drain(&single), single.speculativeDecodingTelemetry))
        let result: [String: Any] = ["runs": runs, "probes": probeReport, "allTargetVerified": allVerified,
          "promptTokens": promptTokens.count, "tokenByTokenTokens": ordinary.count]
        return try JSONSerialization.data(withJSONObject: result)
      }
    }
    let object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    return Verification(iterators: object["runs"] as? [[String: Any]] ?? [], probes: object["probes"] as? [String: Any] ?? [:],
      allTargetVerified: object["allTargetVerified"] as? Bool ?? false)
  }
}
