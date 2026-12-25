// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 1591 (specs/orvlet-engine-request-flow-row-1591.md): the measured flow of one served request.
/// Derivation from scripted meter readings, the loopback route and control replies, and with local
/// checkpoints real served requests whose model stages the engine measured.
/// Variables (each real-model test prints a skip line when unset): `ORVLET_ENGINE_TEST_QWEN3_DIR`
/// (mlx-community Qwen3-0.6B-4bit) and `ORVLET_ENGINE_TEST_OLMOE_DIR` (mlx-community OLMoE-1B-7B-0125-Instruct-4bit).
@Suite(.serialized) struct EngineRequestFlowRow1591Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "9", count: 64)

  static func record(timings: EngineRequestMeter.Timings?, flow: EngineRequestMeter.FlowInputs? = nil,
    duration: Double = 900, output: Int? = 11) -> LocalAPIRequestRecord {
    var record = LocalAPIRequestRecord(id: UUID(), timestamp: Date(timeIntervalSince1970: 1_800_000_000), method: "POST",
      route: "/v1/chat/completions", model: "m", status: 200, outcome: .completed, promptTokens: 120, outputTokens: output,
      firstTextMilliseconds: nil, durationMilliseconds: duration)
    record.cachedPromptTokens = 20
    record.timings = timings
    record.flow = flow
    return record
  }

  // MARK: Derivation

  @Test func spansComeFromTheMeterBoundariesAndNeverGoNegative() throws {
    var timings = EngineRequestMeter.Timings()
    timings.admittedMilliseconds = 12
    timings.promptDoneMilliseconds = 80
    timings.firstTokenMilliseconds = 95
    timings.lastTokenMilliseconds = 595
    timings.chunks = 11
    var inputs = EngineRequestMeter.FlowInputs()
    inputs.storageAtAdmission = .init(diskReadBytes: 1_000, pageIns: 3)
    inputs.storageAtEnd = .init(diskReadBytes: 5_096, pageIns: 4)
    inputs.endedMilliseconds = 600
    let flow = try #require(EngineRequestFlow.make(Self.record(timings: timings, flow: inputs)))
    let byID = Dictionary(uniqueKeysWithValues: flow.spans.map { ($0.id, $0) })
    #expect(byID["queue"]?.startMs == 0 && byID["queue"]?.durationMs == 12)
    #expect(byID["promptProcessing"]?.startMs == 12 && byID["promptProcessing"]?.durationMs == 68)
    #expect(byID["firstToken"]?.durationMs == 15)
    #expect(byID["decode"]?.startMs == 95 && byID["decode"]?.durationMs == 500)
    #expect(byID["finish"]?.startMs == 595 && byID["finish"]?.durationMs == 305)
    #expect(flow.spans.allSatisfy { $0.durationMs >= 0 && $0.startMs >= 0 })
    #expect(flow.metrics.timeToFirstTokenMs == 95)
    // (11 generated − 1) ÷ 0.5 s, the same formula as Recent requests.
    #expect(flow.metrics.decodeTokensPerSecond == 20)
    #expect(flow.metrics.storageBytesRead == 4_096 && flow.metrics.storagePageIns == 1)
    #expect(flow.tokens.prompt == 120 && flow.tokens.cachedPrompt == 20 && flow.tokens.generated == 11 && flow.tokens.outputUpdates == 11)
    #expect(flow.stages == nil)
    #expect(flow.notReported["stages"] != nil, "unmeasured stages are named, never invented")
    #expect(!flow.overlapped)
  }

  @Test func missingBoundariesAreNamedInsteadOfEstimated() throws {
    var timings = EngineRequestMeter.Timings()
    timings.admittedMilliseconds = 5
    timings.firstTokenMilliseconds = 40
    timings.lastTokenMilliseconds = 40
    timings.chunks = 1
    let flow = try #require(EngineRequestFlow.make(Self.record(timings: timings, flow: nil, output: 1)))
    #expect(flow.spans.contains { $0.id == "promptToFirstToken" })
    #expect(!flow.spans.contains { $0.id == "promptProcessing" || $0.id == "decode" })
    #expect(flow.notReported["span.promptProcessing"] != nil)
    #expect(flow.metrics.decodeTokensPerSecond == nil && flow.notReported["decodeTokensPerSecond"] != nil)
    #expect(flow.metrics.storageBytesRead == nil && flow.notReported["storageBytesRead"] != nil)
    // A request that never reached a model turn has no flow at all.
    #expect(EngineRequestFlow.make(Self.record(timings: EngineRequestMeter.Timings())) == nil)
    #expect(EngineRequestFlow.make(Self.record(timings: nil)) == nil)
  }

  @Test func aRequestedButUnavailableMeasurementSaysWhy() throws {
    var timings = EngineRequestMeter.Timings()
    timings.admittedMilliseconds = 1
    var inputs = EngineRequestMeter.FlowInputs()
    inputs.stageProfileRequested = true
    inputs.stageProfileUnavailable = "GGUF models run on llama.cpp, which reports no per-stage clock"
    let flow = try #require(EngineRequestFlow.make(Self.record(timings: timings, flow: inputs)))
    #expect(flow.stages?.passes.isEmpty == true)
    #expect(flow.stages?.unavailable == inputs.stageProfileUnavailable)
    #expect(flow.notReported["stages"] == nil)
  }

  @Test func theProfilerArmsOneRequestAndCancelsAnUnusedArm() {
    let profiler = EngineStageProfiler()
    #expect(profiler.status == .init(armed: false, measuring: false))
    profiler.arm()
    #expect(profiler.status.armed)
    #expect(profiler.cancel())
    #expect(!profiler.cancel(), "nothing left to cancel")
  }

  // MARK: Route and control (scripted responder)

  private struct ScriptedResponder: LocalModelResponding {
    func modelIdentifiers() async -> [String] { ["scripted-model"] }
    func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
      let meter = EngineRequestMeter.current
      meter?.admitted(model: model)
      defer { meter?.finished() }
      try await Task.sleep(for: .milliseconds(3))
      meter?.promptDone()
      for _ in 0..<4 { try await Task.sleep(for: .milliseconds(3)); meter?.token() }
      return LocalChatCompletion(text: "ok", promptTokens: 9, outputTokens: 4)
    }
    func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
      let completion = try await complete(model: model, messages: messages, maxTokens: maxTokens, temperature: temperature)
      let (events, continuation) = AsyncThrowingStream<LocalModelStreamEvent, Error>.makeStream()
      continuation.yield(.text(completion.text))
      continuation.yield(.completion(completion))
      continuation.finish()
      return LocalModelStream(events: events)
    }
  }

  private struct Idle: EngineStatusProviding {
    func status() async -> EngineStatus { EngineMonitorTests.status(model: true) }
  }

  private func chat(_ port: UInt16, model: String, prompt: String, maxTokens: Int = 16, stageProfile: Bool = false)
    async throws -> (status: Int, id: String?, body: Data) {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    if stageProfile { request.setValue("1", forHTTPHeaderField: "X-Orvlet-Stage-Profile") }
    request.httpBody = try JSONSerialization.data(withJSONObject: [
      "model": model, "messages": [["role": "user", "content": prompt]], "temperature": 0, "max_tokens": maxTokens,
    ] as [String: Any])
    let (data, response) = try await URLSession.shared.data(for: request)
    let http = try #require(response as? HTTPURLResponse)
    return (http.statusCode, http.value(forHTTPHeaderField: "X-Request-Id"), data)
  }

  private func waitForFlow(_ monitor: EngineMonitor, _ id: String) async throws -> EngineRequestFlow {
    for _ in 0..<200 {
      if let flow = monitor.metrics.flow(id: id) { return flow }
      try await Task.sleep(for: .milliseconds(20))
    }
    throw CoreFailure(code: "failed", message: "no flow for \(id)")
  }

  @Test func theFlowRouteAnswersRecentRequestsAndNothingElse() async throws {
    let monitor = EngineMonitor(log: EngineLog(directory: nil), systemMemory: EngineMonitorTests.system)
    monitor.attach(Idle())
    let server = LocalModelServer(responder: ScriptedResponder(), port: 0, accessToken: Self.token, monitor: monitor)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try await chat(port, model: "scripted-model", prompt: "hi")
    #expect(reply.status == 200)
    let id = try #require(reply.id)
    let flow = try await waitForFlow(monitor, id)
    #expect(flow.requestId == id && flow.tokens.generated == 4 && flow.tokens.outputUpdates == 4)
    #expect(flow.spans.contains { $0.id == "promptProcessing" } && flow.spans.contains { $0.id == "decode" })
    #expect(monitor.metrics.recent().last { $0.id == id }?.flow == true, "Recent requests says a flow is held")

    let read = try await http(port, "GET", path: "/orvlet/requests/\(id)/flow", token: Self.token)
    #expect(read.status == 200)
    let object = try #require(try JSONSerialization.jsonObject(with: read.body) as? [String: Any])
    #expect(object["object"] as? String == "orvlet.request_flow" && object["requestId"] as? String == id)
    #expect(try await http(port, "GET", path: "/orvlet/requests/\(UUID().uuidString)/flow", token: Self.token).status == 404)
    #expect(try await http(port, "POST", path: "/orvlet/requests/\(id)/flow", token: Self.token).status == 405)
    #expect(try await http(port, "GET", path: "/orvlet/requests/\(id)/flow", token: nil).status == 401)
    // Reading a flow is not itself a recorded request.
    try await Task.sleep(for: .milliseconds(100))
    #expect(!monitor.metrics.recent().contains { $0.route == EngineMonitor.flowRouteLabel })
  }

  @Test func overlappingRequestsAreMarked() async throws {
    let metrics = EngineMetrics()
    let first = metrics.makeMeter(), second = metrics.makeMeter(), third = metrics.makeMeter()
    first.admitted(model: "m")
    second.admitted(model: "m")
    second.finished()
    first.finished()
    third.admitted(model: "m")
    third.finished()
    #expect(first.flowInputs.overlapped && second.flowInputs.overlapped)
    #expect(!third.flowInputs.overlapped)
  }

  // MARK: Real served requests

  private struct Served {
    let host: EngineModelHost
    let server: LocalModelServer
    let monitor: EngineMonitor
    let port: UInt16
    let home: URL
    func stop() async {
      try? server.stop()
      await host.shutdown()
      try? FileManager.default.removeItem(at: home)
    }
  }

  private func serve(_ directory: String, folder: String) throws -> (Served, String) {
    let home = FileManager.default.temporaryDirectory.appendingPathComponent("request-flow-1591-\(UUID().uuidString)")
    let root = home.appendingPathComponent(".lmstudio/models/mlx-community", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    // An APFS clone (no bytes copied) of the checkpoint, with Hugging Face cache links resolved:
    // the engine reads library folders without following symbolic links.
    let clone = Process()
    clone.executableURL = URL(fileURLWithPath: "/bin/cp")
    clone.arguments = ["-cRL", directory, root.appendingPathComponent(folder).path]
    try clone.run()
    clone.waitUntilExit()
    guard clone.terminationStatus == 0 else { throw CoreFailure(code: "failed", message: "cloning the checkpoint failed") }
    var options = EngineOptions()
    options.home = home.path
    let monitor = EngineMonitor(log: EngineLog(directory: nil), systemMemory: EngineMonitorTests.system)
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    monitor.attach(host)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host, monitor: monitor)
    try server.start()
    return (Served(host: host, server: server, monitor: monitor, port: UInt16(try #require(server.endpoint?.port)), home: home),
      "lmstudio/mlx-community/\(folder)")
  }

  private func answer(_ body: Data) -> String {
    let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
    let choice = (json?["choices"] as? [[String: Any]])?.first
    return (choice?["message"] as? [String: Any])?["content"] as? String ?? ""
  }

  /// Serves one prompt unmeasured and once measured (prompt cache cleared before each), and checks
  /// the measured flow's stages and that measuring did not change the greedy answer.
  private func measure(directory: String, folder: String, architecture: String, layers: Int, expectedStages: Set<String>)
    async throws {
    let (served, model) = try serve(directory, folder: folder)
    let prompt = "List three facts about the Moon, one per line."
    do {
      let plain = try await chat(served.port, model: model, prompt: prompt, maxTokens: 48)
      #expect(plain.status == 200, "\(String(decoding: plain.body.prefix(300), as: UTF8.self))")
      _ = try await served.host.clearPromptCache(nil)
      let measured = try await chat(served.port, model: model, prompt: prompt, maxTokens: 48, stageProfile: true)
      #expect(measured.status == 200)
      #expect(answer(measured.body) == answer(plain.body), "measuring the stages does not change the greedy answer")
      let plainFlow = try await waitForFlow(served.monitor, try #require(plain.id))
      #expect(plainFlow.stages == nil && plainFlow.notReported["stages"] != nil)
      let flow = try await waitForFlow(served.monitor, try #require(measured.id))
      let stages = try #require(flow.stages)
      #expect(stages.unavailable == nil, "\(stages.unavailable ?? "")")
      #expect(stages.architecture == architecture && stages.layers == layers)
      let promptPasses = stages.passes.filter { $0.phase == "prompt" }
      let decode = try #require(stages.passes.first { $0.phase == "decode" })
      // One token for ordinary decode; prompt lookup (on for some models) verifies several per pass.
      #expect(!promptPasses.isEmpty && decode.tokens >= 1)
      #expect(Set(decode.stages.map(\.stage)) == expectedStages)
      // No expert-cache numbers are invented: a dense model has none, resident experts have none.
      #expect(stages.expertCache == nil)
      #expect(stages.expertCacheUnavailable?.contains(expectedStages.contains("router") ? "experts are resident" : "no routed experts") == true,
        "\(stages.expertCacheUnavailable ?? "")")
      let boundaries = Dictionary(uniqueKeysWithValues: decode.stages.map { ($0.stage, $0.boundaries) })
      #expect(boundaries["attention"] == layers && boundaries["embedding"] == 1 && boundaries["outputHead"] == 1)
      #expect(boundaries["normalization"] == layers * 4 + 1, "two norms and two residual adds per layer, then the final norm")
      #expect(decode.stages.allSatisfy { $0.ms >= 0 })
      let stageSum = decode.stages.reduce(0) { $0 + $1.ms }
      #expect(stageSum <= decode.durationMs + 0.01, "stage times are parts of the pass, never more")
      #expect(decode.spans?.count == decode.stages.reduce(0) { $0 + $1.boundaries })
      // The decode pass sits after the prompt boundary on the request clock.
      let promptBoundary = try #require(flow.spans.first { $0.id == "promptProcessing" })
      #expect(decode.startMs >= promptBoundary.startMs + promptBoundary.durationMs)
      #expect(flow.metrics.timeToFirstTokenMs != nil && flow.metrics.decodeTokensPerSecond != nil)
      #expect(flow.metrics.storageBytesRead != nil)
      print("row1591 \(architecture): ttft=\(flow.metrics.timeToFirstTokenMs ?? -1)ms decode=\(flow.metrics.decodeTokensPerSecond ?? -1)tok/s "
        + "storage=\(flow.metrics.storageBytesRead ?? 0)B prompt passes=\(promptPasses.count) decode pass=\(decode.durationMs)ms/\(decode.tokens) tokens "
        + decode.stages.map { "\($0.stage)=\($0.ms)ms/\($0.boundaries)" }.joined(separator: " "))
      if let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLOW_EXPORT_DIR"] {
        let data = try JSONEncoder().encode(flow)
        try data.write(to: URL(fileURLWithPath: path).appendingPathComponent("flow-\(architecture).json"))
      }
      // An armed measurement is consumed by the next request, and the one after is not measured.
      EngineStageProfiler.shared.arm()
      let armed = try await chat(served.port, model: model, prompt: "Say hello.", maxTokens: 8)
      let after = try await chat(served.port, model: model, prompt: "Say goodbye.", maxTokens: 8)
      #expect(try await waitForFlow(served.monitor, try #require(armed.id)).stages?.passes.isEmpty == false)
      #expect(try await waitForFlow(served.monitor, try #require(after.id)).stages == nil)
    } catch {
      await served.stop()
      throw error
    }
    await served.stop()
  }

  @Test func qwen3DenseStagesAreMeasuredOnAServedRequest() async throws {
    guard let directory = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN3_DIR"] else {
      print("skip: ORVLET_ENGINE_TEST_QWEN3_DIR is not set"); return
    }
    try await measure(directory: directory, folder: "flow-qwen3", architecture: "qwen3", layers: 28,
      expectedStages: ["embedding", "normalization", "attention", "mlp", "outputHead"])
  }

  @Test func olmoeRouterAndExpertStagesAreMeasuredOnAServedRequest() async throws {
    guard let directory = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_OLMOE_DIR"] else {
      print("skip: ORVLET_ENGINE_TEST_OLMOE_DIR is not set"); return
    }
    try await measure(directory: directory, folder: "flow-olmoe", architecture: "olmoe", layers: 16,
      expectedStages: ["embedding", "normalization", "attention", "router", "expertCompute", "outputHead"])
  }
}
