// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

/// Row 1209: one execution contract through the Engine's native MLX worker and its GGUF worker, with a
/// controlled reference (specs/orvlet-engine-execution-adapter-portability-row-1209.md).
///
/// Needs four local artifacts of one model family, cloned (APFS copy-on-write) into a private library:
/// ORVLET_ROW1209_MLX_4BIT and ORVLET_ROW1209_MLX_BF16 (MLX folders), ORVLET_ROW1209_GGUF_Q8 and
/// ORVLET_ROW1209_GGUF_BF16 (GGUF files). ORVLET_ROW1209_RECEIPT names an optional JSON receipt path.
@Suite(.serialized) struct ExecutionAdapterPortabilityRow1209ModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)
  static let environment = ProcessInfo.processInfo.environment
  /// Fixture subfolder, environment variable, backend and role.
  static let fixtures: [(name: String, variable: String, worker: String)] = [
    ("mlx-bf16", "ORVLET_ROW1209_MLX_BF16", "mlx"), ("gguf-bf16", "ORVLET_ROW1209_GGUF_BF16", "gguf"),
    ("mlx-4bit", "ORVLET_ROW1209_MLX_4BIT", "mlx"), ("gguf-q8_0", "ORVLET_ROW1209_GGUF_Q8", "gguf"),
  ]
  static let prompts = [
    "What is the capital of France? Answer in one word.",
    "List the first five prime numbers, separated by commas.",
    "Write one short sentence about the ocean.",
  ]
  static let outputTokens = 32

  /// The worker a loaded model's reported format runs on: GGUF on llama.cpp, MLX weights
  /// (`safetensors` unquantized, `mlx` quantized) on mlx-swift.
  static func worker(_ format: String?) -> String? {
    switch format {
    case "gguf": "gguf"
    case "mlx", "safetensors": "mlx"
    default: nil
    }
  }

  struct Library {
    let root: URL
    let host: EngineModelHost
    let governor: EngineGovernor
    /// Fixture name to catalog id.
    let ids: [String: String]
  }

  /// Clones every fixture into a private library root and opens one Engine over it, or nil (skip).
  private func library(budget: NativeMemoryBudget? = nil) throws -> Library? {
    guard Self.fixtures.allSatisfy({ Self.environment[$0.variable] != nil }) else {
      print("skipped: set ORVLET_ROW1209_MLX_4BIT, _MLX_BF16, _GGUF_Q8 and _GGUF_BF16 for row 1209")
      return nil
    }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row1209-\(UUID().uuidString)")
    for fixture in Self.fixtures {
      let source = URL(fileURLWithPath: Self.environment[fixture.variable]!)
      let target = root.appendingPathComponent(fixture.name)
      try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
      var isDirectory: ObjCBool = false
      #expect(FileManager.default.fileExists(atPath: source.path, isDirectory: &isDirectory))
      let files = isDirectory.boolValue
        ? try FileManager.default.contentsOfDirectory(atPath: source.path).filter { !$0.hasPrefix(".") }.map { source.appendingPathComponent($0) }
        : [source]
      // Hugging Face snapshots hold symlinks to blobs; clone the resolved file so identities are local.
      for file in files {
        try FileManager.default.copyItem(at: file.resolvingSymlinksInPath(), to: target.appendingPathComponent(file.lastPathComponent))
      }
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.promptReuse = false
    options.libraryFolders = [.init(id: "row1209", path: root.path)]
    let governor = budget.map { EngineGovernor(budget: $0, observeSystem: false) } ?? EngineGovernor(observeSystem: false)
    let host = EngineModelHost(governor: governor, options: options)
    return Library(root: root, host: host, governor: governor, ids: [:])
  }

  private func catalog(_ library: Library) async throws -> Library {
    let entries = await library.host.models().filter { $0.kind == "chat" && $0.libraryFolderId == "row1209" }
    var ids: [String: String] = [:]
    for fixture in Self.fixtures {
      let matches = entries.filter { $0.id.contains("/\(fixture.name)") }
      #expect(matches.count == 1, "fixture \(fixture.name) admitted once: \(entries.map(\.id))")
      if let id = matches.first?.id { ids[fixture.name] = id }
    }
    return Library(root: library.root, host: library.host, governor: library.governor, ids: ids)
  }

  private func close(_ library: Library) async {
    await library.host.shutdown()
    try? FileManager.default.removeItem(at: library.root)
  }

  private func post(_ port: UInt16, _ path: String, _ object: [String: Any], headers: [String: String] = [:]) async throws
    -> (status: Int, json: [String: Any]) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 300
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    request.httpBody = try JSONSerialization.data(withJSONObject: object)
    let (data, response) = try await URLSession.shared.data(for: request)
    return ((response as? HTTPURLResponse)?.statusCode ?? 0, (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:])
  }

  private static func messages(_ prompt: String) -> [[String: String]] { [["role": "user", "content": prompt]] }

  private static func request(_ prompt: String, maxTokens: Int) -> LocalInferenceRequest {
    LocalInferenceRequest(messages: [.init(role: .user, content: prompt)], tools: [], toolChoice: .none, parallelTools: true,
      maxTokens: maxTokens, temperature: 0)
  }

  /// Drains a host stream: whether it delivered a completion, the error that ended it, and when.
  private static func drain(_ stream: LocalModelStream, onFirstText: (() async -> Void)? = nil) async
    -> (completion: LocalChatCompletion?, error: Error?) {
    var completion: LocalChatCompletion?, first = true
    do {
      for try await event in stream.events {
        switch event {
        case .text(let delta) where !delta.isEmpty:
          if first { first = false; await onFirstText?() }
        case .completion(let value): completion = value
        default: break
        }
      }
    } catch {
      await stream.wait()
      return (completion, error)
    }
    await stream.wait()
    return (completion, nil)
  }

  private static func prefix(_ a: [Int], _ b: [Int]) -> Int { zip(a, b).prefix { $0 == $1 }.count }

  // MARK: Contract and controlled reference

  @Test func sameAdmittedContractAgreesAcrossMLXAndGGUFAgainstAReference() async throws {
    guard let opened = try library() else { return }
    let library = try await catalog(opened)
    let server = LocalModelServer(responder: library.host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    var receipt: [String: Any] = [:]
    do {
      // 1. The chat-completions contract the app sends, unchanged, through every worker.
      var rendered: [String: [String]] = [:], literal: [String: [[Int]]] = [:]
      var chat: [String: [[String: Any]]] = [:]
      for fixture in Self.fixtures {
        let id = try #require(library.ids[fixture.name])
        _ = try await library.host.load(id)
        let status = await library.host.status()
        #expect(Self.worker(status.model?.format) == fixture.worker, "\(fixture.name) runs on the \(fixture.worker) worker")
        for prompt in Self.prompts {
          let template = try await post(port, "/v1/apply-template", ["model": id, "messages": Self.messages(prompt)])
          #expect(template.status == 200, "\(template.json)")
          let text = try #require(template.json["prompt"] as? String)
          rendered[fixture.name, default: []].append(text)
          let tokens = try await post(port, "/v1/tokenize", ["model": id, "content": text, "add_special": false, "parse_special": true])
          literal[fixture.name, default: []].append(try #require(tokens.json["tokens"] as? [Int]))
          let reply = try await post(port, "/v1/chat/completions", ["model": id, "messages": Self.messages(prompt),
            "temperature": 0, "max_tokens": Self.outputTokens])
          #expect(reply.status == 200, "\(fixture.name): \(reply.json)")
          let choice = (reply.json["choices"] as? [[String: Any]])?.first ?? [:]
          let message = choice["message"] as? [String: Any] ?? [:]
          let usage = reply.json["usage"] as? [String: Any] ?? [:]
          #expect(reply.json["object"] as? String == "chat.completion")
          #expect(message["role"] as? String == "assistant" && message["content"] is String)
          #expect(["stop", "length"].contains(choice["finish_reason"] as? String ?? ""))
          #expect((usage["completion_tokens"] as? Int ?? 0) >= 1 && (usage["completion_tokens"] as? Int ?? 99) <= Self.outputTokens)
          chat[fixture.name, default: []].append(["prompt_tokens": usage["prompt_tokens"] ?? -1,
            "completion_tokens": usage["completion_tokens"] ?? -1, "finish_reason": choice["finish_reason"] ?? "",
            "content": message["content"] ?? "", "keys": (reply.json.keys.sorted())])
        }
        _ = try await library.host.unload()
      }
      // One tokenizer and template family: every worker renders and tokenizes the same input.
      let reference = try #require(literal["mlx-bf16"])
      for fixture in Self.fixtures {
        #expect(literal[fixture.name] == reference, "\(fixture.name) tokenizes the frozen input like the reference")
        #expect(rendered[fixture.name] == rendered["mlx-bf16"], "\(fixture.name) renders the chat template like the reference")
        for (index, row) in (chat[fixture.name] ?? []).enumerated() {
          #expect(row["prompt_tokens"] as? Int == reference[index].count, "\(fixture.name) prompt \(index) admits the same input length")
          #expect(row["keys"] as? [String] == chat["mlx-bf16"]?[index]["keys"] as? [String], "response shape")
        }
      }

      // 2. The controlled reference: the same frozen literal token IDs through each worker's qualification
      // route, returning the emitted greedy token IDs (no template, BOS or tokenizer in the loop).
      var emitted: [String: [[Int]]] = [:]
      for fixture in Self.fixtures {
        let id = try #require(library.ids[fixture.name])
        _ = try await library.host.load(id)
        for ids in reference {
          var settings = EngineBenchmark.Settings()
          settings.qualificationTokenIDs = true
          settings.qualificationInputTokenIDs = ids
          settings.promptTokens = ids.count
          settings.runs = 1
          settings.maxTokens = Self.outputTokens
          let result = try await EngineBenchmark.run(host: library.host, model: id, settings: settings)
          let run = try #require(result.runs.first)
          #expect(Self.worker(result.model.format) == fixture.worker)
          #expect(run.promptTokens == ids.count && run.cachedTokens == 0 && result.warmupRequests == 0)
          #expect(run.inputTokenIdentityScope == "literal_input_token_ids_no_template")
          #expect(run.tokenIdentityScope == "emitted_nonterminal_token_ids")
          let output = try #require(run.qualificationTokenIDs)
          #expect(output.count == run.outputTokens && (1...Self.outputTokens).contains(output.count))
          emitted[fixture.name, default: []].append(output)
        }
        _ = try await library.host.unload()
      }
      let golden = try #require(emitted["mlx-bf16"])
      var agreement: [String: [Int]] = [:]
      for fixture in Self.fixtures {
        agreement[fixture.name] = zip(emitted[fixture.name] ?? [], golden).map { Self.prefix($0, $1) }
      }
      print("[row1209] greedy prefix agreement with MLX bf16 (of \(Self.outputTokens)): \(agreement)")
      for (index, length) in (agreement["gguf-bf16"] ?? []).enumerated() {
        // Same bf16 weights on both workers: only kernel accumulation order differs, so the greedy
        // sequences must agree for at least half of the window (a near-tie may flip later).
        #expect(length >= min(golden[index].count, Self.outputTokens / 2), "GGUF bf16 vs MLX bf16 prompt \(index): \(length)")
      }
      for name in ["mlx-4bit", "gguf-q8_0"] {
        for (index, length) in (agreement[name] ?? []).enumerated() {
          // Quantized weights change logits; the first greedy token must still match the reference.
          #expect(length >= 1, "\(name) prompt \(index) first token")
        }
      }
      receipt["literalInputTokens"] = reference.map(\.count)
      receipt["emitted"] = emitted
      receipt["prefixAgreementWithMLXBF16"] = agreement
      receipt["chat"] = chat
      receipt["templatesEqual"] = Self.fixtures.allSatisfy { rendered[$0.name] == rendered["mlx-bf16"] }
    } catch {
      await close(library)
      throw error
    }
    await close(library)
    if let path = Self.environment["ORVLET_ROW1209_RECEIPT"] {
      let data = try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
      try data.write(to: URL(fileURLWithPath: path + ".contract.json"))
    }
  }

  // MARK: Refusal

  @Test func unsupportedQualificationShapesAreRefusedOnBothWorkers() async throws {
    guard let opened = try library() else { return }
    let library = try await catalog(opened)
    var observed: [String: [String]] = [:]
    do {
      for name in ["mlx-4bit", "gguf-q8_0"] {
        let id = try #require(library.ids[name])
        _ = try await library.host.load(id)
        var thinking = Self.request("Say hello.", maxTokens: 4)
        thinking.qualificationTokenIDsRequested = true
        thinking.thinking = true
        var outside = Self.request("", maxTokens: 4)
        outside.messages = []
        outside.rawPrompt = ""
        outside.qualificationTokenIDsRequested = true
        outside.qualificationInputTokenIDs = [1, 2, 10_000_000]
        var uncaptured = outside
        uncaptured.qualificationInputTokenIDs = [1, 2, 3]
        uncaptured.qualificationTokenIDsRequested = false
        for (label, request, code) in [("thinking", thinking, "unavailable_capability"), ("outside-vocabulary", outside, "invalid_input"),
          ("literal-without-capture", uncaptured, "unavailable_capability")] {
          let result = await Self.drain(try await library.host.stream(model: id, request: request))
          #expect(result.completion == nil, "\(name) \(label) never claims a result")
          let failure = result.error as? CoreFailure
          #expect(failure?.code == code, "\(name) \(label): \(String(describing: result.error))")
          observed[name, default: []].append("\(label):\(failure?.code ?? "none")")
        }
        _ = try await library.host.unload()
      }
    } catch { await close(library); throw error }
    await close(library)
    #expect(observed["mlx-4bit"] == observed["gguf-q8_0"], "both workers refuse the same shapes the same way: \(observed)")
    print("[row1209] refusals \(observed)")
  }

  @Test func memoryGovernorRefusesBothWorkersBeforeLoading() async throws {
    // 64 MiB usable: neither the 4-bit MLX folder nor the Q8_0 GGUF fits.
    guard let opened = try library(budget: NativeMemoryBudget(physical: 6 << 30, recommended: 64 << 20)) else { return }
    let library = try await catalog(opened)
    for name in ["mlx-4bit", "gguf-q8_0"] {
      do {
        _ = try await library.host.load(try #require(library.ids[name]))
        Issue.record("\(name) loaded past the governor")
      } catch let failure as CoreFailure {
        #expect(failure.code == "resource_pressure", "\(name): \(failure.code) \(failure.message)")
      }
      #expect(library.governor.reservedBytes == 0, "\(name) leaves no reservation behind")
    }
    await close(library)
  }

  // MARK: Cancellation, leases and stale results

  @Test func cancellationReleasesTheTurnLeaseOnBothWorkers() async throws {
    guard let opened = try library() else { return }
    let library = try await catalog(opened)
    let server = LocalModelServer(responder: library.host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    var receipt: [String: Any] = [:]
    do {
      for name in ["mlx-4bit", "gguf-q8_0"] {
        let id = try #require(library.ids[name])
        #expect(library.governor.reservedBytes == 0)
        _ = try await library.host.load(id)
        let resident = library.governor.reservedBytes
        #expect(resident > 0, "\(name) holds a governor lease while loaded")
        // In-process cancellation of a long greedy turn, after its first text.
        let long = Self.request("Count from 1 to 3000, separated by spaces.", maxTokens: 3000)
        let stream = try await library.host.stream(model: id, request: long)
        let turnBytes = LockedBox<UInt64>(0)
        let cancelled = LockedBox<ContinuousClock.Instant?>(nil)
        let result = await Self.drain(stream) {
          turnBytes.value = library.governor.reservedBytes
          cancelled.value = .now
          stream.cancel()
        }
        let stopped = cancelled.value.map { $0.duration(to: .now) } ?? .seconds(999)
        #expect(result.completion == nil, "\(name) cancelled turn delivers no completion")
        #expect(result.error != nil)
        #expect(turnBytes.value > resident, "\(name) turn holds its own lease while running")
        #expect(stopped < .seconds(5), "\(name) stopped \(stopped) after cancellation")
        #expect(library.governor.reservedBytes == resident, "\(name) turn lease released on cancellation")
        // Cancellation by id through the same registry chat uses.
        let requestID = "row1209-\(name)"
        let running = Task { () async throws -> (status: Int, code: String?) in
          let reply = try await post(port, "/v1/chat/completions", ["model": id, "temperature": 0, "max_tokens": 3000,
            "messages": Self.messages("Count from 1 to 3000, separated by spaces.")], headers: ["x-mtplx-request-id": requestID])
          return (reply.status, (reply.json["error"] as? [String: Any])?["code"] as? String)
        }
        var registered = false
        for _ in 0..<200 where !registered {
          try await Task.sleep(for: .milliseconds(25))
          registered = server.cancellations.activeCount == 1
        }
        try await Task.sleep(for: .milliseconds(500))
        let cancel = try await post(port, "/v1/mtplx/cancel/\(requestID)", [:])
        #expect(cancel.status == 200 && cancel.json["cancelled"] as? Bool == true, "\(name): \(cancel.json)")
        let reply = try await running.value
        #expect(reply.status == 499, "\(name) cancelled request answers 499, not a result: \(reply.status)")
        #expect(reply.code == "request_cancelled")
        #expect(library.governor.reservedBytes == resident, "\(name) lease released after HTTP cancellation")
        // The worker serves the next request normally.
        let after = try await library.host.complete(model: id, request: Self.request("Say OK.", maxTokens: 4))
        #expect(after.outputTokens >= 1)
        _ = try await library.host.unload()
        #expect(library.governor.reservedBytes == 0, "\(name) unload releases every lease")
        receipt[name] = ["residentBytes": resident, "turnBytes": turnBytes.value, "stopMs": Int(stopped.components.seconds * 1000
          + stopped.components.attoseconds / 1_000_000_000_000_000), "httpStatus": reply.status]
      }
    } catch { await close(library); throw error }
    await close(library)
    print("[row1209] cancellation \(receipt)")
    if let path = Self.environment["ORVLET_ROW1209_RECEIPT"] {
      try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
        .write(to: URL(fileURLWithPath: path + ".cancellation.json"))
    }
  }

  @Test func aResultFromChangedModelFilesIsDiscardedOnBothWorkers() async throws {
    guard let opened = try library() else { return }
    let library = try await catalog(opened)
    do {
      for (name, file) in [("mlx-4bit", "model.safetensors"), ("gguf-q8_0", URL(fileURLWithPath: Self.environment["ORVLET_ROW1209_GGUF_Q8"]!).lastPathComponent)] {
        let id = try #require(library.ids[name])
        _ = try await library.host.load(id)
        let resident = library.governor.reservedBytes
        let path = library.root.appendingPathComponent(name).appendingPathComponent(file).path
        let stream = try await library.host.stream(model: id, request: Self.request("Write a short poem about rivers.", maxTokens: 48))
        let result = await Self.drain(stream) {
          // The weights the turn is reading are replaced on disk (a new modification time here).
          var times = [timespec(tv_sec: 0, tv_nsec: Int(UTIME_NOW)), timespec(tv_sec: 1_000_000, tv_nsec: 0)]
          #expect(utimensat(AT_FDCWD, path, &times, 0) == 0)
        }
        #expect(result.completion == nil, "\(name) result from changed files is not delivered")
        let message = (result.error as? CoreFailure)?.message ?? String(describing: result.error)
        #expect(message.contains("changed"), "\(name): \(message)")
        #expect(library.governor.reservedBytes == resident, "\(name) discarded turn releases its lease")
        // The next turn refuses before generating rather than reading stale weights.
        do {
          _ = try await library.host.complete(model: id, request: Self.request("Say OK.", maxTokens: 4))
          Issue.record("\(name) served from changed files")
        } catch let failure as CoreFailure { #expect(failure.message.contains("changed"), "\(name): \(failure.message)") }
        _ = try? await library.host.unload()
        print("[row1209] stale \(name): \(message)")
      }
    } catch { await close(library); throw error }
    await close(library)
  }
}
