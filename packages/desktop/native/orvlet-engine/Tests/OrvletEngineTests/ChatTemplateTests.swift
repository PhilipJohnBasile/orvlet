// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Darwin
import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct ChatTemplateTests {
  private func fixture() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-template-test-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }
  private func base(_ model: String = "test/model", fingerprint: String = String(repeating: "a", count: 64)) -> EngineChatTemplateBase {
    .init(model: model, format: "mlx", path: "/fixture", fingerprint: fingerprint, installed: .init(default: "installed", tool_use: "installed tools"))
  }
  private func edit(_ base: EngineChatTemplateBase, revision: Int = 0, source: String? = "override") -> EngineChatTemplateEdit {
    .init(expectedRevision: revision, baseFingerprint: base.fingerprint, overrides: .init(default: source))
  }
  @Test func JSONBridgePreservesBooleanIdentityAndNumericTypes() throws {
    let raw = try #require(JSONSerialization.jsonObject(with: Data("{\"flag\":false,\"on\":true,\"number\":1,\"fraction\":1.5,\"nested\":[{\"enabled\":false}]}".utf8)) as? [String: Any])
    let converted = try #require(ChatTemplateValidation.sendable(raw) as? [String: any Sendable])
    let flag = try #require(converted["flag"]), on = try #require(converted["on"])
    #expect(type(of: flag) == Bool.self && (flag as? Bool) == false)
    #expect(type(of: on) == Bool.self && (on as? Bool) == true)
    #expect(type(of: try #require(converted["number"])) == Int.self)
    #expect(type(of: try #require(converted["fraction"])) == Double.self)
    let nested = try #require(converted["nested"] as? [[String: any Sendable]])
    #expect(type(of: try #require(nested[0]["enabled"])) == Bool.self)
  }
  @Test func sourcePrecedenceVariantsLargeInstalledAndFormat() async throws {
    let folder = try fixture(); defer { try? FileManager.default.removeItem(at: folder) }
    let config = ["chat_template": [["name": "default", "template": "default variant"], ["name": "tool_use", "template": "tool variant"]]]
    try JSONSerialization.data(withJSONObject: config).write(to: folder.appendingPathComponent("tokenizer_config.json"))
    let entry = EngineCatalogEntry(id: "test", name: "test", source: "library", format: "safetensors", path: folder.path, sizeBytes: 0, quantization: nil)
    let variants = try await EngineChatTemplateBase.read(entry)
    #expect(variants.format == "mlx")
    #expect(variants.installed.source(hasTools: true) == "tool variant")
    #expect(try variants.binding(.init(default: "override")).sources.source(hasTools: true) == "tool variant")
    try Data("{\"chat_template\":\"json source\"}".utf8).write(to: folder.appendingPathComponent("chat_template.json"))
    #expect(try await EngineChatTemplateBase.read(entry).installed.default == "json source")
    let large = String(repeating: "x", count: 40_000)
    try Data(large.utf8).write(to: folder.appendingPathComponent("chat_template.jinja"))
    let installed = try await EngineChatTemplateBase.read(entry)
    #expect(installed.installed.default == large)
    #expect(installed.fingerprint != variants.fingerprint)
    let mixed = try installed.binding(.init(tool_use: "short tool override"))
    try mixed.sources.validate(maximumBytes: 1_048_576)
    #expect(mixed.sources.default == large && mixed.sources.tool_use == "short tool override")
    #expect(throws: CoreFailure.self) { try EngineChatTemplateSources(default: large).validate() }
    #expect(try await EngineChatTemplateStore(directory: nil).hasOverrides(model: entry.id, format: entry.format) == false)
  }
  @Test func revisionsCASResetRestartAndModelIsolation() async throws {
    let folder = try fixture(); defer { try? FileManager.default.removeItem(at: folder) }
    let store = EngineChatTemplateStore(directory: folder.path), first = base()
    async let left = Result { try await store.save(first, edit: edit(first)) }
    async let right = Result { try await store.save(first, edit: edit(first)) }
    let results = await [left, right]
    #expect(results.filter { if case .success = $0 { true } else { false } }.count == 1)
    let loaded = try #require(await store.read(first)); #expect(loaded.revision == 1)
    #expect(try await store.read(base("other/model")) == nil)
    let reopened = EngineChatTemplateStore(directory: folder.path)
    #expect(try await reopened.read(first)?.overrides.default == "override")
    let reset = try await store.save(first, edit: edit(first, revision: 1, source: nil))
    #expect(reset.revision == 2 && reset.overrides.isEmpty)
    await #expect(throws: CoreFailure.self) { try await store.save(first, edit: edit(first, revision: 1)) }
    #expect(try await store.hasOverrides(model: first.model, format: first.format) == false)
  }
  @Test func revisionSaturationRefusesSaveAndResetBeforeWriting() async throws {
    let folder = try fixture(); defer { try? FileManager.default.removeItem(at: folder) }
    let store = EngineChatTemplateStore(directory: folder.path), source = base()
    _ = try await store.save(source, edit: edit(source))
    let file = folder.appendingPathComponent("chat-templates/" + EngineChatTemplateBase.hash(Data(source.model.utf8)) + ".json")
    let nearLimit = EngineChatTemplateStore.Record(schemaVersion: 1, model: source.model, format: source.format,
      baseFingerprint: source.fingerprint, revision: EngineChatTemplateStore.maximumRevision - 1,
      overrides: .init(default: "near limit"))
    try JSONEncoder().encode(nearLimit).write(to: file)
    let last = try await store.save(source, edit: edit(source, revision: nearLimit.revision, source: "last readable revision"))
    #expect(last.revision == EngineChatTemplateStore.maximumRevision)
    #expect(try await store.read(source)?.revision == last.revision)
    let before = try Data(contentsOf: file)
    await #expect(throws: CoreFailure.self) { try await store.save(source, edit: edit(source, revision: last.revision)) }
    await #expect(throws: CoreFailure.self) { try await store.save(source, edit: edit(source, revision: last.revision, source: nil)) }
    #expect(try Data(contentsOf: file) == before)
    #expect(try await store.binding(source).sources.default == "last readable revision")
  }
  @Test func changedBaseCorruptStateAndFailedDestinationPreserveData() async throws {
    let folder = try fixture(); defer { try? FileManager.default.removeItem(at: folder) }
    let store = EngineChatTemplateStore(directory: folder.path), original = base()
    _ = try await store.save(original, edit: edit(original))
    let changed = base(fingerprint: String(repeating: "b", count: 64))
    await #expect(throws: CoreFailure.self) { try await store.binding(changed) }
    _ = try await store.save(changed, edit: edit(changed, revision: 1, source: nil))
    #expect(try await store.binding(changed).custom == false)
    let file = folder.appendingPathComponent("chat-templates/" + EngineChatTemplateBase.hash(Data(original.model.utf8)) + ".json")
    try Data("preserve corrupt data".utf8).write(to: file)
    await #expect(throws: CoreFailure.self) { try await store.read(original) }
    #expect(try String(contentsOf: file, encoding: .utf8) == "preserve corrupt data")
    let blocked = folder.appendingPathComponent("blocked")
    try FileManager.default.createDirectory(at: blocked, withIntermediateDirectories: true)
    try Data("do not replace".utf8).write(to: blocked.appendingPathComponent("chat-templates"))
    let failing = EngineChatTemplateStore(directory: blocked.path)
    await #expect(throws: (any Error).self) { try await failing.save(original, edit: edit(original)) }
    #expect(try String(contentsOf: blocked.appendingPathComponent("chat-templates"), encoding: .utf8) == "do not replace")
  }
  @Test func isolatedDeadlineCancellationAndPipeFailureReapChildren() async throws {
    let folder = try fixture(); defer { try? FileManager.default.removeItem(at: folder) }
    signal(SIGPIPE, SIG_IGN)
    let input = ChatTemplateValidation.Input(modelPath: "/unused", format: "mlx", sources: .init(default: "hello"), checkTools: false)
    func helper(_ name: String, _ body: String) throws -> (URL, URL) {
      let executable = folder.appendingPathComponent(name), pid = folder.appendingPathComponent(name + ".pid")
      let script = "#!/usr/bin/perl\nopen(my $f, '>', '\(pid.path)') or die; print $f $$; close($f); \(body)\n"
      try Data(script.utf8).write(to: executable)
      try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: executable.path)
      return (executable, pid)
    }
    func gone(_ path: URL) throws -> Bool {
      let pid = try #require(Int32(String(contentsOf: path, encoding: .utf8)))
      return kill(pid, 0) == -1 && errno == ESRCH
    }
    let (timed, timedPID) = try helper("timed", "sleep 60;")
    let start = Date()
    await #expect(throws: (any Error).self) { try await ChatTemplateValidation.validate(input, executable: timed, deadline: 2.0) }
    #expect(Date().timeIntervalSince(start) < 5)
    #expect(try gone(timedPID))
    let (cancelled, cancelledPID) = try helper("cancelled", "sleep 60;")
    let task = Task { try await ChatTemplateValidation.validate(input, executable: cancelled) }
    for _ in 0..<2500 { if let text = try? String(contentsOf: cancelledPID, encoding: .utf8), Int32(text) != nil { break }; try await Task.sleep(for: .milliseconds(2)) }
    task.cancel()
    await #expect(throws: (any Error).self) { try await task.value }
    #expect(try gone(cancelledPID))
    let (sync, syncPID) = try helper("synchronous", "sleep 60;")
    let syncTask = Task {
      try await ChatTemplateValidation.preparing {
        try ChatTemplateValidation.tokenizeIsolated(directory: folder, sources: .init(default: "hello"),
          messages: [["role": "user", "content": "hello"]], tools: nil, additionalContext: nil, executable: sync)
      }
    }
    for _ in 0..<2500 { if let text = try? String(contentsOf: syncPID, encoding: .utf8), Int32(text) != nil { break }; try await Task.sleep(for: .milliseconds(2)) }
    let cancelledAt = Date(); syncTask.cancel()
    await #expect(throws: (any Error).self) { try await syncTask.value }
    #expect(Date().timeIntervalSince(cancelledAt) < 2)
    #expect(try gone(syncPID))
    let (broken, brokenPID) = try helper("broken", "close(STDIN); sleep 60;")
    let big = ChatTemplateValidation.Input(modelPath: "/unused", format: "mlx", sources: .init(default: String(repeating: "x", count: 32_768)), checkTools: false)
    await #expect(throws: (any Error).self) { try await ChatTemplateValidation.validate(big, executable: broken, deadline: 2.0) }
    #expect(try gone(brokenPID))
  }
}

private extension Result where Failure == any Error {
  init(catching operation: () async throws -> Success) async {
    do { self = .success(try await operation()) } catch { self = .failure(error) }
  }
}
