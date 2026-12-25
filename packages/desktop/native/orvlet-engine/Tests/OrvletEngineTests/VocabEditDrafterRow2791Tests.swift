// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2791: a drafter built with `orvlet_vocab_edit.py` is judged by the engine's own drafter rule
/// (`NativeDraftModel.check` / `sameVocabulary`). Set `ORVLET_ENGINE_TEST_VOCAB_MODEL` to a small fp16 or
/// bf16 model folder (SmolLM-135M-Instruct-fp16); `ORVLET_ENGINE_TEST_PYTHON` names a python3 with numpy and tokenizers.
@Suite(.serialized) struct VocabEditDrafterRow2791Tests {
  init() { MetalLibraryAnchor.register }

  private static func run(_ arguments: [String]) throws -> (status: Int32, output: String) {
    let python = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_PYTHON"] ?? "python3"
    let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("train-worker/orvlet_vocab_edit.py")
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    process.arguments = [python, script.path] + arguments
    let pipe = Pipe()
    process.standardOutput = pipe; process.standardError = pipe
    try process.run()
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    return (process.terminationStatus, String(decoding: data, as: UTF8.self))
  }

  @Test func theEngineAcceptsAnIdenticallyExtendedDrafterAndRefusesADifferentVocabulary() async throws {
    guard let source = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_VOCAB_MODEL"] else {
      print("skipped: set ORVLET_ENGINE_TEST_VOCAB_MODEL to a small fp16 model folder"); return
    }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-vocab-2791-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let shared = ["--token", " orvletalphatoken", "--token", " orvletbetatoken"]
    let target = root.appendingPathComponent("target"), drafter = root.appendingPathComponent("drafter")
    let other = root.appendingPathComponent("other"), plain = root.appendingPathComponent("plain")
    for (out, tokens) in [(target, shared), (drafter, shared), (other, ["--token", " orvletgammatoken"])] {
      let result = try Self.run(["extend", "--model", source, "--out", out.path] + tokens)
      try #require(result.status == 0, Comment(rawValue: result.output))
    }
    // The drafter is a distinct artifact (the engine refuses to draft a model with itself): a note in config.json.
    var config = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: drafter.appendingPathComponent("config.json"))) as? [String: Any])
    config["orvlet_note"] = "drafter built by orvlet_vocab_edit.py"
    try JSONSerialization.data(withJSONObject: config, options: [.prettyPrinted, .sortedKeys])
      .write(to: drafter.appendingPathComponent("config.json"))
    // A drafter that is the unedited model: a different vocabulary from the extended target.
    try FileManager.default.copyItem(at: URL(fileURLWithPath: source), to: plain)

    let main = try await LocalMLXModel.inspect(target)
    let good = try await LocalMLXModel.inspect(drafter)
    let different = try await LocalMLXModel.inspect(other)
    let unedited = try await LocalMLXModel.inspect(plain)
    let tokenizer = { (directory: URL) in directory.appendingPathComponent("tokenizer.json") }
    #expect(try NativeDraftModel.sameVocabulary(tokenizer(target), tokenizer(drafter)))
    #expect(try !NativeDraftModel.sameVocabulary(tokenizer(target), tokenizer(other)))
    #expect(try !NativeDraftModel.sameVocabulary(tokenizer(target), tokenizer(plain)))
    try NativeDraftModel.check(good, main: main, precision: .float16)
    for refused in [different, unedited] {
      do {
        try NativeDraftModel.check(refused, main: main, precision: .float16)
        Issue.record("The engine accepted a drafter with another vocabulary.")
      } catch let failure as CoreFailure {
        #expect(failure.message.contains("tokenizer differs"), Comment(rawValue: failure.message))
      }
    }

    // Load the pair and draft a short generation; greedy output matches the target alone.
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.promptReuse = false
    options.libraryFolders = [.init(id: "vocab-2791", path: root.path)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models().filter { $0.kind == "chat" && $0.libraryFolderId == "vocab-2791" }.map(\.id)
    let targetId = try #require(models.first { $0.hasSuffix("target") })
    let drafterId = try #require(models.first { $0.hasSuffix("drafter") })
    let otherId = try #require(models.first { $0.hasSuffix("other") })
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: String(repeating: "Use decimal digits and commas. ", count: 96) + "List the first ten prime numbers, separated by commas.")],
      tools: [], toolChoice: .none, parallelTools: true, maxTokens: 32, temperature: 0)
    _ = try await host.load(targetId)
    let baseline = try await host.complete(model: targetId, request: request)
    _ = try await host.load(targetId, profile: NativeLoadProfile(draftModel: drafterId, draftTokens: 3))
    let status = await host.status()
    #expect(status.model?.draftModel == drafterId)
    let drafted = try await host.complete(model: targetId, request: request)
    #expect(drafted.text == baseline.text, "draft: \(drafted.text)\nplain: \(baseline.text)")
    print("speculative acceptance:", (await host.status()).model?.draftAcceptance ?? -1, "text:", drafted.text)
    await #expect(throws: CoreFailure.self) { _ = try await host.load(targetId, profile: NativeLoadProfile(draftModel: otherId)) }
    await host.shutdown()
  }
}
