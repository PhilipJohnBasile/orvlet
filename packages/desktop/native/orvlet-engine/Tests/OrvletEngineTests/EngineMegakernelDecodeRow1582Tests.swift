// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 1582 through the real engine path: the in-process engine HTTP server (`LocalModelServer` over
/// `EngineModelHost`, the same objects the shipped `orvlet-engine` binary runs) with
/// `ORVLET_ENGINE_MEGAKERNEL_DECODE=1`, on real Qwen3 checkpoints from local folders. It covers the
/// prefill-to-decode handoff, chunked prefill, streamed and non-streamed requests, mid-stream
/// cancellation (client disconnect and the cancel endpoint), a shutdown and restart of the host, the
/// load shapes that must not install the decorator, and an unquantized checkpoint.
/// Variables (the suite prints a skip line when `ORVLET_ENGINE_TEST_QWEN3_DIR` is unset):
/// `ORVLET_ENGINE_TEST_QWEN3_DIR`, `ORVLET_ENGINE_TEST_QWEN3_SECOND_DIR`, `ORVLET_ENGINE_TEST_QWEN3_BF16_DIR`.
@Suite(.serialized) struct EngineMegakernelDecodeRow1582Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "5", count: 64)
  static let flag = MegakernelDecode.environmentKey

  struct Models {
    var home: URL
    var ids: [String: String]
  }

  /// A throwaway home whose LM Studio folder links the checkpoints, so the engine discovers them read-only.
  private func makeHome() throws -> Models? {
    let sources: [(String, String)] = [
      ("small", "ORVLET_ENGINE_TEST_QWEN3_DIR"), ("second", "ORVLET_ENGINE_TEST_QWEN3_SECOND_DIR"),
      ("bf16", "ORVLET_ENGINE_TEST_QWEN3_BF16_DIR"),
    ]
    guard NativeMegakernelDecodeTests.modelDirectory != nil else { return nil }
    let home = FileManager.default.temporaryDirectory.appendingPathComponent("megakernel-1582-\(UUID().uuidString)")
    let root = home.appendingPathComponent(".lmstudio/models/mlx-community", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    var ids: [String: String] = [:]
    for (name, key) in sources {
      guard let path = ProcessInfo.processInfo.environment[key] else { continue }
      let folder = "megakernel-\(name)"
      try FileManager.default.createSymbolicLink(
        at: root.appendingPathComponent(folder), withDestinationURL: URL(fileURLWithPath: path, isDirectory: true))
      ids[name] = "lmstudio/mlx-community/\(folder)"
    }
    return Models(home: home, ids: ids)
  }

  private struct Served {
    let host: EngineModelHost
    let server: LocalModelServer
    let port: UInt16
    func stop() async {
      try? server.stop()
      await host.shutdown()
    }
  }

  private func serve(_ home: URL) throws -> Served {
    var options = EngineOptions()
    options.home = home.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    return Served(host: host, server: server, port: UInt16(try #require(server.endpoint?.port)))
  }

  private func body(_ model: String, _ prompt: String, maxTokens: Int, stream: Bool) throws -> Data {
    var object: [String: Any] = [
      "model": model, "messages": [["role": "user", "content": prompt]], "temperature": 0, "max_tokens": maxTokens,
    ]
    if stream { object["stream"] = true; object["stream_options"] = ["include_usage": true] }
    return try JSONSerialization.data(withJSONObject: object)
  }

  /// Progress of a streamed request observed by a background task.
  private final class Progress: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    private var requestID: String?
    private var reason: String?
    func add(id: String?, finish: String?) {
      lock.withLock { count += 1; requestID = requestID ?? id; reason = finish ?? reason }
    }
    var seen: Int { lock.withLock { count } }
    var id: String? { lock.withLock { requestID } }
    var finish: String? { lock.withLock { reason } }
  }

  struct Answer: Equatable {
    var text: String
    var tokens: Int
  }

  private func ask(_ served: Served, _ model: String, _ prompt: String, maxTokens: Int = 64, stream: Bool = false)
    async throws -> Answer
  {
    let reply = try await http(served.port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try body(model, prompt, maxTokens: maxTokens, stream: stream), contentType: "application/json")
    #expect(reply.status == 200, "\(String(decoding: reply.body.prefix(400), as: UTF8.self))")
    if !stream {
      let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
      let choice = (json["choices"] as? [[String: Any]])?.first
      let usage = json["usage"] as? [String: Any]
      return Answer(
        text: (choice?["message"] as? [String: Any])?["content"] as? String ?? "",
        tokens: usage?["completion_tokens"] as? Int ?? -1)
    }
    let frames = String(decoding: reply.body, as: UTF8.self).split(separator: "\n").filter { $0.hasPrefix("data: ") }
      .map { String($0.dropFirst(6)) }
    #expect(frames.last == "[DONE]")
    var text = "", tokens = -1
    for frame in frames.dropLast() {
      guard let chunk = try? JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: Any] else { continue }
      if let usage = chunk["usage"] as? [String: Any] { tokens = usage["completion_tokens"] as? Int ?? tokens }
      text += ((chunk["choices"] as? [[String: Any]])?.first?["delta"] as? [String: Any])?["content"] as? String ?? ""
    }
    return Answer(text: text, tokens: tokens)
  }

  /// The fused decorator's counters on the engine's loaded model, nil when it is not installed.
  private func decorator(_ served: Served) async -> (fused: Int, base: Int)? {
    guard let container = await served.host.engine.container else { return nil }
    return await container.perform { context in
      (context.model as? MegakernelDecodeModel).map { ($0.fusedSteps, $0.baseForwards) }
    }
  }

  static let longDocument = "Field notes. " + (0..<60).map {
    "Entry \($0): the survey team recorded the tide at \($0 % 9) meters and logged the weather as calm."
  }.joined(separator: " ")
  static let prompts: [(name: String, text: String, maxTokens: Int)] = [
    ("short", "Name the three primary colors, then say one sentence about each.", 80),
    ("code", "Write a Python function that reverses a string, with a one-line docstring.", 96),
    ("chunked", longDocument + "\n\nHow many entries are in the notes above? Answer in one sentence.", 48),
  ]

  /// Runs every prompt non-streamed and streamed; returns the answers keyed by name.
  private func runAll(_ served: Served, model: String) async throws -> [String: Answer] {
    var out: [String: Answer] = [:]
    for prompt in Self.prompts {
      let plain = try await ask(served, model, prompt.text, maxTokens: prompt.maxTokens)
      let streamed = try await ask(served, model, prompt.text, maxTokens: prompt.maxTokens, stream: true)
      #expect(streamed.text == plain.text, "[\(prompt.name)] streamed text differs from non-streamed")
      out[prompt.name] = plain
    }
    return out
  }

  /// Sets or clears the environment variable the engine reads at model load.
  private func setFlag(_ on: Bool) {
    if on { setenv(Self.flag, "1", 1) } else { unsetenv(Self.flag) }
  }

  @Test func flagOnServesTheSameAnswersThroughTheEngineWithCancellationAndRestart() async throws {
    guard let models = try makeHome() else {
      print("[megakernel-engine] skipped: ORVLET_ENGINE_TEST_QWEN3_DIR is not set"); return
    }
    defer { try? FileManager.default.removeItem(at: models.home) }
    let id = try #require(models.ids["small"])

    // Baseline: flag off, the pinned graph.
    setFlag(false)
    let baseline: [String: Answer]
    do {
      let served = try serve(models.home)
      baseline = try await runAll(served, model: id)
      #expect(await decorator(served) == nil, "flag off: no decorator is installed")
      await served.stop()
    }
    for (name, answer) in baseline.sorted(by: { $0.key < $1.key }) {
      print("[megakernel-engine] baseline \(name) tokens=\(answer.tokens) text=\(answer.text.prefix(60).debugDescription)")
      #expect(answer.tokens > 0 && !answer.text.isEmpty)
    }

    setFlag(true)
    defer { setFlag(false) }
    do {
      // Flag on: prefill to decode, chunked prefill, streamed and plain.
      var served = try serve(models.home)
      let answers = try await runAll(served, model: id)
      let counters = try #require(await decorator(served), "flag on: the engine installed the decorator")
      let decodeSteps = baseline.values.reduce(0) { $0 + max(0, $1.tokens - 1) } * 2
      print("[megakernel-engine] flag on fusedSteps=\(counters.fused) baseForwards=\(counters.base) expectedDecodeStepsAbout=\(decodeSteps)")
      for prompt in Self.prompts {
        #expect(answers[prompt.name] == baseline[prompt.name], "[\(prompt.name)] fused answer differs from the pinned graph")
      }
      #expect(counters.fused >= decodeSteps * 9 / 10, "decode ran fused: \(counters) of about \(decodeSteps)")
      #expect(counters.base >= Self.prompts.count * 2, "prefill (and chunked prefill) forwarded to the base graph: \(counters)")

      // Cancellation 1: the client drops the connection mid-stream.
      let before = try #require(await decorator(served))
      let request = {
        var request = URLRequest(url: URL(string: "http://127.0.0.1:\(served.port)/v1/chat/completions")!)
        request.httpMethod = "POST"
        request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return request
      }
      var disconnect = request()
      disconnect.httpBody = try body(id, "Write a very long story about a lighthouse keeper.", maxTokens: 600, stream: true)
      let disconnectRequest = disconnect
      let dropped = Progress()
      let streamTask = Task {
        let (bytes, _) = try await streamingTestSession.bytes(for: disconnectRequest)
        for try await line in bytes.lines where line.hasPrefix("data: ") && line != "data: [DONE]" {
          if let chunk = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any] {
            if ((chunk["choices"] as? [[String: Any]])?.first?["delta"] as? [String: Any])?["content"] != nil {
              dropped.add(id: chunk["id"] as? String, finish: nil)
            }
          }
          if dropped.seen >= 12 { break }
        }
      }
      _ = try? await streamTask.value
      streamTask.cancel()
      // Let the cancelled generation unwind, then use the same loaded model again.
      try await Task.sleep(for: .seconds(2))
      let afterDisconnect = try #require(await decorator(served))
      #expect(afterDisconnect.fused - before.fused < 300, "the disconnected generation stopped early: \(afterDisconnect) vs \(before)")
      let again = try await ask(served, id, Self.prompts[0].text, maxTokens: Self.prompts[0].maxTokens)
      #expect(again == baseline["short"], "a request after a client disconnect is unaffected")

      // Cancellation 2: the engine's cancel endpoint, by request id.
      var cancelled = request()
      cancelled.httpBody = try body(id, "Write a very long story about a harbor.", maxTokens: 600, stream: true)
      let cancelledRequest = cancelled
      let progress = Progress()
      let port = served.port
      let cancelStream = Task {
        let (bytes, _) = try await streamingTestSession.bytes(for: cancelledRequest)
        for try await line in bytes.lines where line.hasPrefix("data: ") && line != "data: [DONE]" {
          guard let chunk = try? JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any] else { continue }
          let reason = (chunk["choices"] as? [[String: Any]])?.first?["finish_reason"] as? String
          progress.add(id: chunk["id"] as? String, finish: reason)
          if progress.seen == 10, let identifier = progress.id {
            let reply = try await http(port, "POST", path: "/v1/mtplx/cancel/\(identifier)", token: Self.token)
            #expect(reply.status == 200, "cancel endpoint: \(reply.status)")
          }
        }
      }
      _ = try? await cancelStream.value
      let seen = progress.seen
      print("[megakernel-engine] cancel endpoint chunksSeen=\(seen) finish=\(progress.finish ?? "nil")")
      #expect(seen < 590, "the cancelled stream ended before its token limit")
      let afterCancel = try await ask(served, id, Self.prompts[1].text, maxTokens: Self.prompts[1].maxTokens)
      #expect(afterCancel == baseline["code"], "a request after the cancel endpoint is unaffected")

      // Restart: shut the host down, start a new one on the same home.
      await served.stop()
      served = try serve(models.home)
      let restarted = try await runAll(served, model: id)
      for prompt in Self.prompts {
        #expect(restarted[prompt.name] == baseline[prompt.name], "[\(prompt.name)] answer after restart differs")
      }
      let restartedCounters = try #require(await decorator(served))
      #expect(restartedCounters.fused > 0 && restartedCounters.fused < counters.fused * 2, "fresh counters after restart")
      await served.stop()
    }
  }

  @Test func loadShapesThatMustNotInstallTheDecoratorStillServe() async throws {
    guard let models = try makeHome() else {
      print("[megakernel-engine] skipped: ORVLET_ENGINE_TEST_QWEN3_DIR is not set"); return
    }
    defer { try? FileManager.default.removeItem(at: models.home) }
    let id = try #require(models.ids["small"])
    defer { setFlag(false) }
    do {
      // Two-slot batched load: not installed, answers still identical to the pinned graph.
      setFlag(false)
      let reference: Answer
      do {
        let served = try serve(models.home)
        reference = try await ask(served, id, Self.prompts[0].text, maxTokens: Self.prompts[0].maxTokens)
        await served.stop()
      }
      setFlag(true)
      let served = try serve(models.home)
      _ = try await served.host.load(id, profile: NativeLoadProfile(context: .tokens(4096), parallel: 2))
      #expect(await decorator(served) == nil, "a batched two-slot load keeps the pinned graph")
      let batched = try await ask(served, id, Self.prompts[0].text, maxTokens: Self.prompts[0].maxTokens)
      #expect(batched == reference)
      await served.stop()

      // Quantized key/value cache: not installed.
      let quantized = try serve(models.home)
      _ = try await quantized.host.load(id, profile: NativeLoadProfile(kvPrecision: .int8, context: .tokens(4096)))
      #expect(await decorator(quantized) == nil, "a quantized-cache load keeps the pinned graph")
      let quantizedAnswer = try await ask(quantized, id, Self.prompts[0].text, maxTokens: 24)
      #expect(!quantizedAnswer.text.isEmpty)
      await quantized.stop()

      // Unquantized checkpoint: refused by the fused path, served by the pinned graph.
      if let bf16 = models.ids["bf16"] {
        let plain = try serve(models.home)
        let answer = try await ask(plain, bf16, Self.prompts[0].text, maxTokens: 24)
        #expect(!answer.text.isEmpty)
        #expect(await decorator(plain) == nil, "an unquantized checkpoint keeps the pinned graph")
        await plain.stop()
      } else {
        print("[megakernel-engine] bf16 case skipped: ORVLET_ENGINE_TEST_QWEN3_BF16_DIR is not set")
      }
    }
  }

  @Test func secondModelServesTheSameAnswersFused() async throws {
    guard let models = try makeHome(), let id = models.ids["second"] else {
      print("[megakernel-engine] skipped: ORVLET_ENGINE_TEST_QWEN3_SECOND_DIR is not set"); return
    }
    defer { try? FileManager.default.removeItem(at: models.home) }
    setFlag(false)
    defer { setFlag(false) }
    let baseline: [String: Answer]
    do {
      let served = try serve(models.home)
      baseline = try await runAll(served, model: id)
      await served.stop()
    }
    setFlag(true)
    do {
      let served = try serve(models.home)
      let answers = try await runAll(served, model: id)
      let counters = try #require(await decorator(served))
      print("[megakernel-engine] second model fusedSteps=\(counters.fused) baseForwards=\(counters.base)")
      for prompt in Self.prompts { #expect(answers[prompt.name] == baseline[prompt.name], "[\(prompt.name)] differs") }
      #expect(counters.fused > 0)
      await served.stop()
    }
  }
}
