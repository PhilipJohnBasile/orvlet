// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Independent real-model acceptance for the llama.cpp GGUF draft pair (parity row 1104).
/// The fixture is supplied by the test environment; this suite never downloads model files.
@Suite(.serialized) struct GGUFSpeculativeDecodingRow1104AcceptanceTests {
  private static let token = String(repeating: "7", count: 64)
  private static let targetFolderKey = "ORVLET_ENGINE_TEST_GGUF_TARGET_FOLDER"
  private static let draftFolderKey = "ORVLET_ENGINE_TEST_GGUF_DRAFT_FOLDER"
  private static let incompatibleFolderKey = "ORVLET_ENGINE_TEST_GGUF_INCOMPATIBLE_DRAFT_FOLDER"
  private static let wrongFormatFolderKey = "ORVLET_ENGINE_TEST_MLX_DRAFT_FOLDER"
  /// Optional: a cached recurrent or hybrid GGUF chat model, refused as a draft before anything loads.
  private static let recurrentFolderKey = "ORVLET_ENGINE_TEST_GGUF_RECURRENT_DRAFT_FOLDER"
  /// Optional: a GGUF draft whose token list matches the target's family (llama.cpp accepts the pair)
  /// but whose tokenizer splits text differently, so requests decode target-only and say why.
  private static let retokenizedFolderKey = "ORVLET_ENGINE_TEST_GGUF_RETOKENIZED_DRAFT_FOLDER"

  private func fixtureHost(includeIncompatible: Bool = false, includeWrongFormat: Bool = false,
    includeRecurrent: Bool = false, includeRetokenized: Bool = false) async throws
    -> (host: EngineModelHost, target: EngineCatalogEntry, draft: EngineCatalogEntry,
      incompatible: EngineCatalogEntry?, wrongFormat: EngineCatalogEntry?, recurrent: EngineCatalogEntry?,
      retokenized: EngineCatalogEntry?)? {
    let env = ProcessInfo.processInfo.environment
    guard let targetPath = env[Self.targetFolderKey], let draftPath = env[Self.draftFolderKey] else {
      print("skipped: row-1104 acceptance needs explicit cached GGUF target and draft folders")
      return nil
    }
    MetalLibraryAnchor.register
    var folders = [
      EngineLibraryFolder(id: "row-1104-target", path: targetPath),
      EngineLibraryFolder(id: "row-1104-draft", path: draftPath),
    ]
    if includeIncompatible, let path = env[Self.incompatibleFolderKey] {
      folders.append(EngineLibraryFolder(id: "row-1104-incompatible", path: path))
    }
    if includeWrongFormat, let path = env[Self.wrongFormatFolderKey] {
      folders.append(EngineLibraryFolder(id: "row-1104-mlx-draft", path: path))
    }
    if includeRecurrent, let path = env[Self.recurrentFolderKey] {
      folders.append(EngineLibraryFolder(id: "row-1104-recurrent-draft", path: path))
    }
    if includeRetokenized, let path = env[Self.retokenizedFolderKey] {
      folders.append(EngineLibraryFolder(id: "row-1104-retokenized-draft", path: path))
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.promptReuse = true
    options.libraryFolders = folders
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models()
    guard let target = models.first(where: { $0.libraryFolderId == "row-1104-target" }),
      let draft = models.first(where: { $0.libraryFolderId == "row-1104-draft" }) else {
      await host.shutdown()
      Issue.record("The explicit GGUF fixture folders did not yield a target and a draft chat model.")
      return nil
    }
    guard target.format == "gguf", draft.format == "gguf", target.id != draft.id else {
      await host.shutdown()
      Issue.record("Row-1104 fixtures must be distinct GGUF chat models.")
      return nil
    }
    guard draft.sizeBytes < target.sizeBytes else {
      await host.shutdown()
      Issue.record("The row-1104 draft fixture must be smaller than its GGUF target.")
      return nil
    }
    let incompatible = models.first(where: { $0.libraryFolderId == "row-1104-incompatible" })
    let wrongFormat = models.first(where: { $0.libraryFolderId == "row-1104-mlx-draft" })
    let recurrent = models.first(where: { $0.libraryFolderId == "row-1104-recurrent-draft" })
    let retokenized = models.first(where: { $0.libraryFolderId == "row-1104-retokenized-draft" })
    return (host, target, draft, incompatible, wrongFormat, recurrent, retokenized)
  }

  private func draftProfile(model: String, context: Int = 4096, tokens: Int = 3, parallel: Int? = nil) -> NativeLoadProfile {
    var profile = NativeLoadProfile(context: .tokens(context))
    profile.draftModel = model
    profile.draftTokens = tokens
    profile.parallel = parallel
    return profile
  }

  private func expectRejectedLoad(host: EngineModelHost, targetID: String, profile: NativeLoadProfile,
    label: String) async {
    var refusal: CoreFailure?
    do {
      _ = try await host.load(targetID, profile: profile)
    } catch let failure as CoreFailure {
      refusal = failure
    } catch {
      Issue.record("\(label): the refusal was not a CoreFailure: \(error)")
    }
    #expect(refusal != nil, "\(label) must be refused")
    let status = await host.status()
    #expect(status.model?.draftModel == nil, "a rejected load must not leave a draft reported as loaded")
    print(Self.evidence(["case": "refusal", "subcase": label, "code": refusal?.code ?? "none",
      "message": refusal?.message ?? "", "status_draft": status.model?.draftModel ?? "none"]))
  }

  @Test func compatibleGGUFDraftPreservesTheTargetGreedyAnswer() async throws {
    guard let fixture = try await fixtureHost() else { return }
    defer { Task { await fixture.host.shutdown() } }
    var request = LocalInferenceRequest(messages: [.init(role: .user, content:
      "Copy exactly after the colon and add no other text: alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu.")],
      tools: [], toolChoice: .none, parallelTools: true, maxTokens: 48, temperature: 0)
    request.sampling.seed = 42

    let loaded = try await fixture.host.load(fixture.target.id,
      profile: draftProfile(model: fixture.draft.id))
    #expect(loaded.model?.draftModel == fixture.draft.id)
    #expect(loaded.model?.draftTokens == 3)
    let drafted = try await fixture.host.complete(model: fixture.target.id, request: request)
    let draftedStatus = await fixture.host.status()
    #expect(draftedStatus.model?.draftAcceptance != nil, "observed proposals must produce an acceptance measurement")
    // The request's own counters come from the bridge's verifier, not from the status aggregate.
    let counts = try #require(drafted.selfSpeculationUsage, "a paired request reports its speculation counters")
    #expect(counts.method == "draft-model" && !counts.fellBack)
    #expect(counts.proposedTokens > 0 && counts.acceptedTokens <= counts.proposedTokens)
    #expect(drafted.draftUsage?.modelID == fixture.draft.id)
    #expect(drafted.draftUsage?.acceptedTokens == counts.acceptedTokens)
    #expect(draftedStatus.model?.speculativeVerification?.draftTokenCount == counts.proposedTokens)

    _ = try await fixture.host.unload()
    let targetOnly = try await fixture.host.load(fixture.target.id, profile: NativeLoadProfile(context: .tokens(4096)))
    #expect(targetOnly.model?.draftModel == nil)
    let ordinary = try await fixture.host.complete(model: fixture.target.id, request: request)
    #expect(drafted.text == ordinary.text, "drafting must preserve the target's temperature-0 output")
    #expect(drafted.finishReason == ordinary.finishReason)
    #expect(drafted.outputTokens == ordinary.outputTokens)
    #expect(ordinary.selfSpeculationUsage == nil && ordinary.draftUsage == nil, "a target-only load reports no draft")
    print(Self.evidence(["case": "parity", "target": fixture.target.id, "draft": fixture.draft.id,
      "identical_text": drafted.text == ordinary.text, "finish_reason": drafted.finishReason,
      "output_tokens": drafted.outputTokens, "proposed": counts.proposedTokens, "accepted": counts.acceptedTokens,
      "rounds": counts.rounds, "target_calls": counts.targetCalls, "draft_calls": counts.headCalls,
      "status_acceptance": draftedStatus.model?.draftAcceptance ?? -1, "text": drafted.text]))
    await fixture.host.shutdown()
  }

  /// Same binary, same target, same prompts: target-only and paired loads, with cold (first request
  /// after the load) and warm timings. Printed for the receipt; only output equality and observed
  /// proposals are asserted (specs/orvlet-engine-gguf-speculative-decoding-v153-row-1104.md).
  @Test func throughputWithAndWithoutTheDraft() async throws {
    guard ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GGUF_THROUGHPUT"] == "1" else {
      print("skipped: set ORVLET_ENGINE_TEST_GGUF_THROUGHPUT=1 to measure the row-1104 pair")
      return
    }
    guard let fixture = try await fixtureHost() else { return }
    defer { Task { await fixture.host.shutdown() } }
    let prompts: [(name: String, text: String)] = [
      ("explain", "Explain in plain English how a hash table handles collisions. Use three short paragraphs."),
      ("code", "Write a Python function that returns the n-th Fibonacci number iteratively, with a docstring and two doctest examples."),
      ("list", "List the first twenty chemical elements by atomic number, one per line, as 'number. name (symbol)'."),
    ]
    let warmRuns = 3
    var answers: [String: [String: String]] = [:]
    for round in 1...2 {
      for drafting in [false, true] {
        let mode = drafting ? "draft" : "target-only"
        _ = try await fixture.host.unload()
        _ = try await fixture.host.load(fixture.target.id, profile: drafting
          ? draftProfile(model: fixture.draft.id) : NativeLoadProfile(context: .tokens(4096)))
        for prompt in prompts {
          var request = LocalInferenceRequest(messages: [.init(role: .user, content: prompt.text)],
            tools: [], toolChoice: .none, parallelTools: true, maxTokens: 256, temperature: 0)
          request.sampling.seed = 42
          var runs: [[String: Any]] = []
          var proposed = 0, accepted = 0
          for run in 0...warmRuns {
            let started = ContinuousClock.now
            let completion = try await fixture.host.complete(model: fixture.target.id, request: request)
            let elapsed = started.duration(to: .now)
            let seconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
            if let previous = answers[mode]?[prompt.name] {
              #expect(previous == completion.text, "\(mode) \(prompt.name) changed between repetitions")
            }
            answers[mode, default: [:]][prompt.name] = completion.text
            if drafting {
              let counts = try #require(completion.selfSpeculationUsage)
              #expect(counts.method == "draft-model" && counts.proposedTokens > 0)
              proposed += counts.proposedTokens; accepted += counts.acceptedTokens
            }
            runs.append(["run": run == 0 ? "cold" : "warm", "output_tokens": completion.outputTokens,
              "prompt_tokens": completion.promptTokens, "cached_prompt_tokens": completion.cachedPromptTokens,
              "seconds": (seconds * 1000).rounded() / 1000,
              "tokens_per_second": seconds > 0 ? (Double(completion.outputTokens) / seconds * 10).rounded() / 10 : 0])
          }
          let warm = runs.dropFirst().compactMap { $0["tokens_per_second"] as? Double }.sorted()
          print(Self.evidence(["case": "throughput", "round": round, "mode": mode, "prompt": prompt.name,
            "runs": runs, "median_warm_tokens_per_second": warm[warm.count / 2],
            "proposed": proposed, "accepted": accepted]))
        }
      }
    }
    for prompt in prompts {
      let plain = answers["target-only"]?[prompt.name] ?? "", drafted = answers["draft"]?[prompt.name] ?? ""
      if plain != drafted {
        // Diagnostic only: where the two greedy answers first part ways.
        let a = Array(plain), b = Array(drafted)
        let at = zip(a, b).enumerated().first(where: { $0.element.0 != $0.element.1 })?.offset ?? min(a.count, b.count)
        print(Self.evidence(["case": "throughput-divergence", "prompt": prompt.name, "first_difference_index": at,
          "target_only_length": a.count, "draft_length": b.count,
          "target_only_context": String(a[max(0, at - 30)..<min(a.count, at + 30)]),
          "draft_context": String(b[max(0, at - 30)..<min(b.count, at + 30)])]))
      }
      #expect(drafted == plain, "drafting must preserve the target's temperature-0 answer to \(prompt.name)")
    }
    print(Self.evidence(["case": "throughput-parity", "identical": prompts.allSatisfy {
      answers["draft"]?[$0.name] == answers["target-only"]?[$0.name] }]))
    await fixture.host.shutdown()
  }

  private static func evidence(_ object: [String: Any]) -> String {
    var value = object
    value["row"] = 1104
    let data = (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data()
    return "[row-1104] " + String(decoding: data, as: UTF8.self)
  }

  @Test func invalidSelfDepthParallelAndIncompatiblePairsAreRefused() async throws {
    guard let fixture = try await fixtureHost(includeIncompatible: true, includeWrongFormat: true,
      includeRecurrent: true) else { return }
    defer { Task { await fixture.host.shutdown() } }

    await expectRejectedLoad(host: fixture.host, targetID: fixture.target.id,
      profile: draftProfile(model: fixture.target.id), label: "self-pair")
    await expectRejectedLoad(host: fixture.host, targetID: fixture.target.id,
      profile: draftProfile(model: fixture.draft.id, tokens: 9), label: "draftTokens 9")
    await expectRejectedLoad(host: fixture.host, targetID: fixture.target.id,
      profile: draftProfile(model: fixture.draft.id, tokens: 0), label: "draftTokens 0")
    await expectRejectedLoad(host: fixture.host, targetID: fixture.target.id,
      profile: draftProfile(model: fixture.draft.id, parallel: 2), label: "parallel 2")

    if let wrongFormat = fixture.wrongFormat {
      #expect(wrongFormat.format == "mlx")
      await expectRejectedLoad(host: fixture.host, targetID: fixture.target.id,
        profile: draftProfile(model: wrongFormat.id), label: "MLX draft")
    } else {
      print("skipped mixed-format rejection subcase: set \(Self.wrongFormatFolderKey) to a cached MLX chat model")
    }

    if let incompatible = fixture.incompatible {
      #expect(incompatible.format == "gguf" && incompatible.id != fixture.target.id)
      #expect(incompatible.sizeBytes < fixture.target.sizeBytes,
        "the optional incompatible draft fixture must be smaller than its target")
      await expectRejectedLoad(host: fixture.host, targetID: fixture.target.id,
        profile: draftProfile(model: incompatible.id), label: "incompatible vocabulary")
    } else {
      print("skipped incompatible-vocabulary subcase: set \(Self.incompatibleFolderKey) to a cached GGUF chat model")
    }

    if let recurrent = fixture.recurrent {
      #expect(recurrent.format == "gguf" && recurrent.sizeBytes < fixture.target.sizeBytes)
      await expectRejectedLoad(host: fixture.host, targetID: fixture.target.id,
        profile: draftProfile(model: recurrent.id), label: "recurrent or hybrid draft")
    } else {
      print("skipped recurrent-draft subcase: set \(Self.recurrentFolderKey) to a cached hybrid GGUF chat model")
    }
    await fixture.host.shutdown()
  }

  /// A pair llama.cpp accepts but whose tokenizers split the prompt differently decodes target-only,
  /// reports `fallback: "tokenizer"`, and stays paired (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md).
  @Test func aDraftThatTokenizesThePromptDifferentlyDecodesTargetOnly() async throws {
    guard ProcessInfo.processInfo.environment[Self.retokenizedFolderKey] != nil else {
      print("skipped tokenizer-fallback case: set \(Self.retokenizedFolderKey) to a retokenized GGUF draft")
      return
    }
    guard let fixture = try await fixtureHost(includeRetokenized: true) else { return }
    defer { Task { await fixture.host.shutdown() } }
    let retokenized = try #require(fixture.retokenized, "the retokenized draft folder yielded no chat model")
    #expect(retokenized.format == "gguf" && retokenized.sizeBytes < fixture.target.sizeBytes)
    var request = LocalInferenceRequest(messages: [.init(role: .user, content:
      "Write one sentence about the theory that the tide is caused by the moon.")],
      tools: [], toolChoice: .none, parallelTools: true, maxTokens: 40, temperature: 0)
    request.sampling.seed = 42
    _ = try await fixture.host.load(fixture.target.id, profile: NativeLoadProfile(context: .tokens(4096)))
    let ordinary = try await fixture.host.complete(model: fixture.target.id, request: request)
    _ = try await fixture.host.unload()
    let loaded = try await fixture.host.load(fixture.target.id, profile: draftProfile(model: retokenized.id))
    #expect(loaded.model?.draftModel == retokenized.id, "llama.cpp accepts the pair: same token list")
    let fallback = try await fixture.host.complete(model: fixture.target.id, request: request)
    let usage = try #require(fallback.selfSpeculationUsage, "a paired request reports why it did not draft")
    #expect(usage.fellBack && usage.fallbackReason == "tokenizer" && usage.method == "none")
    #expect(usage.proposedTokens == 0 && fallback.draftUsage == nil)
    #expect(fallback.text == ordinary.text && fallback.outputTokens == ordinary.outputTokens)
    let status = await fixture.host.status()
    #expect(status.model?.draftModel == retokenized.id && status.model?.draftAcceptance == nil)
    print(Self.evidence(["case": "tokenizer-fallback", "draft": retokenized.id, "fallback": usage.fallbackReason ?? "none",
      "proposed": usage.proposedTokens, "identical_text": fallback.text == ordinary.text,
      "status_draft": status.model?.draftModel ?? "none"]))
    await fixture.host.shutdown()
  }

  @Test func cancellingGGUFDraftGenerationReleasesTheTurnAndAllowsAnotherRequest() async throws {
    guard let fixture = try await fixtureHost() else { return }
    defer { Task { await fixture.host.shutdown() } }
    _ = try await fixture.host.load(fixture.target.id, profile: draftProfile(model: fixture.draft.id))

    let server = LocalModelServer(responder: fixture.host, port: 0, accessToken: Self.token,
      embeddingResponder: fixture.host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port, "The local Engine did not bind its test port."))

    let requestID = "row1104-cancel"
    let request = try chatRequest(port: port, model: fixture.target.id, id: requestID, maxTokens: 3000,
      text: "Count from one to 2000, one number per line.")
    async let response = URLSession.shared.data(for: request)
    var cancelled = false
    for _ in 0..<100 where !cancelled {
      try await Task.sleep(for: .milliseconds(100))
      cancelled = try await cancel(port: port, id: requestID)
    }
    #expect(cancelled, "the long generation should still be cancellable by request id")
    let (data, rawResponse) = try await response
    let body = String(decoding: data, as: UTF8.self)
    #expect((rawResponse as? HTTPURLResponse)?.statusCode == 499 && body.contains("request_cancelled"), "\(body)")
    print(Self.evidence(["case": "cancel", "cancelled_by_id": cancelled,
      "http_status": (rawResponse as? HTTPURLResponse)?.statusCode ?? -1, "request_cancelled": body.contains("request_cancelled")]))

    let followUp = try chatRequest(port: port, model: fixture.target.id,
      id: "row1104-after-cancel", maxTokens: 24, text: "Say only: recovered")
    let (nextData, nextResponse) = try await URLSession.shared.data(for: followUp)
    let nextBody = String(decoding: nextData, as: UTF8.self)
    #expect((nextResponse as? HTTPURLResponse)?.statusCode == 200, "\(nextBody)")
    #expect(!nextBody.contains("request_cancelled"), "\(nextBody)")
    let afterCancellation = await fixture.host.status()
    #expect(afterCancellation.model?.draftModel == fixture.draft.id)
    #expect(afterCancellation.model?.draftAcceptance != nil,
      "the follow-up must run with fresh speculative state after cancellation")
    // The local API reports the paired request in the MLX draft shape (row 653).
    let reply = try JSONSerialization.jsonObject(with: nextData) as? [String: Any]
    let speculation = (reply?["usage"] as? [String: Any])?["speculative_decoding"] as? [String: Any]
    #expect(speculation?["method"] as? String == "draft-model", "\(nextBody)")
    #expect(speculation?["draft_model_id"] as? String == fixture.draft.id, "\(nextBody)")
    print(Self.evidence(["case": "api-usage-after-cancel", "speculative_decoding": speculation ?? [:],
      "status_draft": afterCancellation.model?.draftModel ?? "none"]))
    await fixture.host.shutdown()
  }

  private func chatRequest(port: UInt16, model: String, id: String, maxTokens: Int, text: String) throws -> URLRequest {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 180
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue(id, forHTTPHeaderField: "x-mtplx-request-id")
    request.httpBody = try JSONSerialization.data(withJSONObject: [
      "model": model, "stream": false, "max_tokens": maxTokens, "temperature": 0,
      "messages": [["role": "user", "content": text]],
    ])
    return request
  }

  private func cancel(port: UInt16, id: String) async throws -> Bool {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/mtplx/cancel/chatcmpl-\(id)")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 10
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    let (data, _) = try await URLSession.shared.data(for: request)
    return (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["cancelled"] as? Bool == true
  }
}
