// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 685: architecture model patches on real models already on this Mac
/// (specs/orvlet-engine-architecture-model-patches.md, "Verification boundary").
///
/// `ORVLET_ENGINE_TEST_MODEL_HOME` names a home whose Hugging Face cache holds MLX checkpoints, and
/// `ORVLET_ENGINE_TEST_PATCH_LIBRARY_FOLDERS` (colon-separated absolute paths) adds library folders,
/// read-only. Every chat model found there whose `model_type` has an architecture rule is loaded by
/// the engine host through a loopback chat request, so both must hold only instruction-tuned chat
/// checkpoints that answer the conversation below. Without either variable the test says it
/// skipped. It never downloads a model.
@Suite(.serialized) struct ArchitectureModelPatchesRealModel685Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "5", count: 64)
  static let maximumTokens = 96
  /// A short conversation (original text written for this test). The earlier turns show the
  /// chat format, so a checkpoint without instruction tuning also answers in turn.
  static let conversation: [(LocalChatMessage.Role, String)] = [
    (.system, "You are a helpful assistant. Answer in one short sentence."),
    (.user, "What is the largest planet in the solar system?"),
    (.assistant, "The largest planet in the solar system is Jupiter."),
    (.user, "At what temperature does water boil at sea level, in Celsius?"),
    (.assistant, "Water boils at 100 degrees Celsius at sea level."),
    (.user, "What is the capital of France?"),
  ]
  /// Text that only appears when a model writes past the end of its own turn.
  static let nextTurnMarkers = ["<|im_start|>", "<|start_header_id|>", "<start_of_turn>", "<|user|>", "<|assistant|>"]

  private static var environment: [String: String] { ProcessInfo.processInfo.environment }

  private static func request() -> LocalInferenceRequest {
    LocalInferenceRequest(messages: conversation.map { LocalChatMessage(role: $0.0, content: $0.1) }, tools: [],
      toolChoice: .none, parallelTools: false, maxTokens: maximumTokens, temperature: 0)
  }

  private struct Reply {
    let status: Int
    let text: String
    let finishReason: String?
    let completionTokens: Int?
    let raw: String
  }

  private func chat(_ port: UInt16, model: String, stream: Bool) async throws -> Reply {
    var body: [String: Any] = ["model": model, "messages": Self.conversation.map { ["role": $0.0.rawValue, "content": $0.1] },
      "temperature": 0, "max_tokens": Self.maximumTokens]
    if stream { body["stream"] = true; body["stream_options"] = ["include_usage": true] }
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let raw = String(decoding: reply.body, as: UTF8.self)
    guard stream else {
      let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
      let choice = (json["choices"] as? [[String: Any]])?.first
      return Reply(status: reply.status, text: (choice?["message"] as? [String: Any])?["content"] as? String ?? "",
        finishReason: choice?["finish_reason"] as? String,
        completionTokens: (json["usage"] as? [String: Any])?["completion_tokens"] as? Int, raw: String(raw.prefix(600)))
    }
    let frames = raw.split(separator: "\n").filter { $0.hasPrefix("data: ") }.map { String($0.dropFirst(6)) }
    #expect(frames.last == "[DONE]", "\(raw.prefix(400))")
    var text = "", finish: String?, tokens: Int?
    for frame in frames.dropLast() {
      guard let chunk = try? JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: Any] else { continue }
      if let usage = chunk["usage"] as? [String: Any] { tokens = usage["completion_tokens"] as? Int }
      guard let choice = (chunk["choices"] as? [[String: Any]])?.first else { continue }
      text += (choice["delta"] as? [String: Any])?["content"] as? String ?? ""
      if let reason = choice["finish_reason"] as? String { finish = reason }
    }
    return Reply(status: reply.status, text: text, finishReason: finish, completionTokens: tokens, raw: String(raw.prefix(600)))
  }

  /// What the loaded context declares, and a greedy token run on the same weights with the patch's
  /// markers removed: whether the model writes its end-of-turn marker and keeps going.
  private struct Probe: Sendable {
    let extraEOSTokens: Set<String>
    let stopStrings: Set<String>
    let markerIDs: [String: Int]
    let singleTokenMarkers: Bool
    let checkpointEnds: Set<Int>
    let patched: LocalChatCompletion
    let unpatched: LocalChatCompletion
    let unpatchedTokens: [Int]
    let markerIndex: Int?
    let continuation: String
  }

  private func probe(_ container: ModelContainer, record: ArchitectureModelPatch, contextLimit: Int) async throws -> Probe {
    let request = Self.request()
    let markers = Set(record.endTokens)
    return try await container.perform { context in
      var ids: [String: Int] = [:]
      var single = true
      for marker in record.endTokens {
        guard let id = context.tokenizer.convertTokenToId(marker) else { single = false; continue }
        ids[marker] = id
        if context.tokenizer.encode(text: marker, addSpecialTokens: false) != [id] { single = false }
      }
      var checkpointEnds = context.configuration.eosTokenIds
      if let eos = context.tokenizer.eosTokenId { checkpointEnds.insert(eos) }
      let patched = try await NativeAPIGeneration.generate(context: context, request: request,
        contextLimit: contextLimit, onSnapshot: { _ in })

      // The same loaded weights and tokenizer without the patch's markers.
      var unpatchedContext = context
      unpatchedContext.configuration.extraEOSTokens.subtract(markers)
      unpatchedContext.configuration.stopStrings = context.configuration.effectiveStopStrings.subtracting(markers)
      let unpatched = try await NativeAPIGeneration.generate(context: unpatchedContext, request: request,
        contextLimit: contextLimit, onSnapshot: { _ in })

      // Token level: greedy decoding that stops only at the checkpoint's own end tokens and the
      // configuration's remaining extra end tokens.
      var ends = checkpointEnds
      for token in unpatchedContext.configuration.extraEOSTokens {
        if let id = context.tokenizer.convertTokenToId(token) { ends.insert(id) }
      }
      let (userInput, _) = try NativeChatInput.userInput(configuration: context.configuration, request: request)
      let input = try await context.processor.prepare(input: userInput)
      let parameters = GenerateParameters(maxTokens: Self.maximumTokens, temperature: 0)
      var iterator = try TokenIterator(input: input, model: context.model,
        cache: try context.model.newCache(parameters: parameters), parameters: parameters)
      var tokens = [Int]()
      while let token = iterator.next() {
        tokens.append(token)
        if ends.contains(token) { break }
      }
      let markerIDs = Set(ids.values)
      let markerIndex = tokens.firstIndex(where: markerIDs.contains)
      let continuation = markerIndex.map {
        context.tokenizer.decode(tokenIds: Array(tokens[$0...]), skipSpecialTokens: false)
      } ?? ""
      return Probe(extraEOSTokens: context.configuration.extraEOSTokens,
        stopStrings: context.configuration.effectiveStopStrings, markerIDs: ids, singleTokenMarkers: single,
        checkpointEnds: checkpointEnds, patched: patched, unpatched: unpatched, unpatchedTokens: tokens,
        markerIndex: markerIndex, continuation: continuation)
    }
  }

  @Test func realModelLoadAppliesAndRecordsItsArchitecturePatchAndEndsTheTurn() async throws {
    let home = Self.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
    let folders = (Self.environment["ORVLET_ENGINE_TEST_PATCH_LIBRARY_FOLDERS"] ?? "")
      .split(separator: ":").map(String.init).filter { !$0.isEmpty }
    guard home != nil || !folders.isEmpty else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME and/or ORVLET_ENGINE_TEST_PATCH_LIBRARY_FOLDERS")
      return
    }
    var options = EngineOptions()
    options.home = home ?? "/nonexistent"
    options.libraryFolders = folders.enumerated().map { EngineLibraryFolder(id: "patch-\($0.offset)", path: $0.element) }
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    var exercised = 0, loadBearing = 0
    for entry in await host.models().filter({ $0.kind == "chat" && $0.format != "gguf" && $0.format != "diffusers" }) {
      guard let config = HubModelFiles.json(entry.location.appendingPathComponent("config.json")),
        let modelType = config["model_type"] as? String else { continue }
      let configured = NativeModelLoadConfiguration(directory: entry.location, label: entry.id, family: modelType)
      guard let record = configured.architecturePatch else {
        print("[row-685] \(entry.id): model_type \(modelType) has no architecture rule; not exercised")
        continue
      }
      exercised += 1

      // The production path: a loopback request loads the model just in time and answers.
      let reply = try await chat(port, model: entry.id, stream: false)
      #expect(reply.status == 200, "[\(entry.id)] \(reply.raw)")
      let streamed = try await chat(port, model: entry.id, stream: true)
      #expect(streamed.status == 200, "[\(entry.id)] \(streamed.raw)")

      // The record, as the running engine reports it.
      let parsers = try await http(port, "GET", path: "/orvlet/parsers", token: Self.token)
      #expect(parsers.status == 200)
      let loaded = (try? JSONSerialization.jsonObject(with: parsers.body) as? [String: Any])?["loaded"] as? [String: Any]
      let reported = loaded?["architecturePatch"] as? [String: Any]
      #expect(loaded?["model"] as? String == entry.id)
      #expect(loaded?["family"] as? String == modelType)
      #expect(reported?["modelType"] as? String == record.modelType, "[\(entry.id)] \(loaded ?? [:])")
      #expect(reported?["endTokens"] as? [String] == record.endTokens, "[\(entry.id)] \(loaded ?? [:])")

      let engine = await host.engine
      let container = try #require(await engine.container, "the request loads the model")
      let selection = try #require(await engine.selection)
      #expect(selection.loadConfiguration.architecturePatch == record)
      // The pinned factory that loaded it: the vision loader for a multimodal checkpoint.
      let loader = selection.loader.rawValue
      let acceptsImages = await engine.acceptsImages
      #expect(acceptsImages == (selection.loader == .vision))
      let probe = try await probe(container, record: record, contextLimit: selection.contextTokens)

      // The loaded context carries every marker, and each is one token of the loaded tokenizer.
      #expect(probe.extraEOSTokens.isSuperset(of: record.endTokens), "[\(entry.id)] \(probe.extraEOSTokens)")
      #expect(probe.stopStrings.isSuperset(of: record.endTokens), "[\(entry.id)] \(probe.stopStrings)")
      #expect(probe.singleTokenMarkers && probe.markerIDs.count == record.endTokens.count, "[\(entry.id)] \(probe.markerIDs)")

      // A correct, complete turn: stopped before the limit, no marker or next-turn text, and the
      // same answer streamed, not streamed and from the production generator on the same context.
      for (label, answer) in [("api", reply), ("stream", streamed)] {
        #expect(answer.finishReason == "stop", "[\(entry.id) \(label)] \(answer.raw)")
        #expect((answer.completionTokens ?? Self.maximumTokens) < Self.maximumTokens, "[\(entry.id) \(label)] \(answer.raw)")
        #expect(answer.text.localizedCaseInsensitiveContains("paris"), "[\(entry.id) \(label)] \(answer.text)")
        for marker in record.endTokens + Self.nextTurnMarkers {
          #expect(!answer.text.contains(marker), "[\(entry.id) \(label)] \(answer.text)")
        }
      }
      #expect(streamed.text == reply.text, "[\(entry.id)] streamed text differs")
      #expect(probe.patched.text == reply.text, "[\(entry.id)] production generator text differs from the API")
      #expect(probe.patched.finishReason == "stop")
      #expect(probe.patched.outputTokens == reply.completionTokens)

      // Whether the checkpoint already ends the turn: its own end tokens include every marker.
      let required = !Set(probe.markerIDs.values).isSubset(of: probe.checkpointEnds)
      if required {
        loadBearing += 1
        // Without the patch the same weights write the marker and keep going.
        let index = try #require(probe.markerIndex, "[\(entry.id)] the model never wrote its end-of-turn marker")
        #expect(probe.unpatchedTokens.count > index + 1, "[\(entry.id)] generation stopped at the marker without the patch")
        #expect(probe.unpatched.outputTokens > probe.patched.outputTokens, "[\(entry.id)] \(probe.unpatched.text)")
        #expect(probe.unpatched.text.hasPrefix(probe.patched.text), "[\(entry.id)] \(probe.unpatched.text)")
        #expect(probe.unpatched.text.count > probe.patched.text.count, "[\(entry.id)] \(probe.unpatched.text)")
      } else {
        // The checkpoint's own end tokens already stop the turn; the patch changes nothing.
        #expect(probe.unpatched.text == probe.patched.text, "[\(entry.id)] \(probe.unpatched.text)")
        #expect(probe.unpatched.outputTokens == probe.patched.outputTokens)
      }

      let report: [String: Any] = [
        "model": entry.id, "path": entry.path, "modelType": modelType, "loader": loader, "acceptsImages": acceptsImages, "record": ["modelType": record.modelType, "endTokens": record.endTokens] as [String: Any],
        "reportedByParsers": reported ?? NSNull(), "markerIDs": probe.markerIDs, "checkpointEndIDs": probe.checkpointEnds.sorted(),
        "patchRequired": required, "apiText": reply.text, "apiFinish": reply.finishReason ?? NSNull(),
        "apiCompletionTokens": reply.completionTokens ?? -1, "streamFinish": streamed.finishReason ?? NSNull(),
        "streamIdentical": streamed.text == reply.text, "unpatchedText": String(probe.unpatched.text.prefix(400)),
        "unpatchedFinish": probe.unpatched.finishReason, "unpatchedOutputTokens": probe.unpatched.outputTokens,
        "unpatchedRawTokens": probe.unpatchedTokens.count, "markerIndex": probe.markerIndex ?? -1,
        "continuationAfterMarker": String(probe.continuation.prefix(400)),
      ]
      let line = String(decoding: try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]), as: UTF8.self)
      print("[row-685] \(line)")
      _ = try await host.unload()
    }
    print("[row-685] exercised \(exercised) models with an architecture rule; \(loadBearing) needed the patch to end the turn")
    #expect(exercised > 0, "no chat model with an architecture rule was found in the test home or library folders")
    if Self.environment["ORVLET_ENGINE_TEST_REQUIRE_PATCH_EFFECT"] == "1" {
      #expect(loadBearing > 0, "ORVLET_ENGINE_TEST_REQUIRE_PATCH_EFFECT=1 but every loaded checkpoint already lists its marker as an end token, so the patch's effect was not shown")
    }
    await host.shutdown()
  }
}
