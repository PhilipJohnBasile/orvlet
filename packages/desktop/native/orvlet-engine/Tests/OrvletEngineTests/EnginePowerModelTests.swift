// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation
import Testing
@testable import OrvletEngine

/// Power modes and GPU capture with real models (specs/orvlet-engine-power-and-diagnostics.md). Runs only
/// when `ORVLET_ENGINE_TEST_MODEL_HOME` names a home whose Hugging Face cache holds
/// `mlx-community/Qwen3-0.6B-4bit` and/or `bartowski/Llama-3.2-1B-Instruct-GGUF`; the capture test also
/// needs `MTL_CAPTURE_ENABLED=1` in the test process. Otherwise each test says it skipped.
@Suite(.serialized) struct EnginePowerModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "4", count: 64)
  static var home: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }
  static let models = ["mlx-community/Qwen3-0.6B-4bit", "bartowski/Llama-3.2-1B-Instruct-GGUF"]

  private func host() -> EngineModelHost? {
    guard let home = Self.home else { return nil }
    var options = EngineOptions()
    options.home = home
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  private func id(_ host: EngineModelHost, _ repository: String) async -> String? {
    await host.models().filter { $0.kind == "chat" }.first { $0.id == repository || $0.id.hasPrefix(repository + "/") }?.id
  }

  /// A greedy raw completion: its text and its decode rate, with the monitor's meter bound as the
  /// server binds it.
  private func run(_ host: EngineModelHost, model: String, metrics: EngineMetrics) async throws -> (text: String, rate: Double) {
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: "x")], tools: [], toolChoice: .none,
      parallelTools: true, maxTokens: 48, temperature: 0)
    request.rawPrompt = "Count slowly from one to fifty in words: one, two, three,"
    let meter = metrics.makeMeter()
    let started = ContinuousClock.now
    let completion = try await EngineRequestMeter.$current.withValue(meter) {
      try await host.complete(model: model, request: request)
    }
    // Wall-clock output tokens per second: the prompt is short, so this is nearly all decode. (GGUF
    // snapshots are coalesced, so the meter's chunk count is not a token count.)
    let elapsed = started.duration(to: .now).components
    let seconds = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
    return (completion.text, Double(completion.outputTokens) / seconds)
  }

  @Test func quietModeLowersTheDecodeRateAndKeepsTheText() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    defer { EnginePower.shared.setMode("balanced"); EnginePower.shared.record(.nominal) }
    let metrics = EngineMetrics()
    for repository in Self.models {
      guard let model = await id(host, repository) else { print("skipped: \(repository) is not in the test home"); continue }
      EnginePower.shared.record(.nominal)
      EnginePower.shared.setMode("performance")
      _ = try await run(host, model: model, metrics: metrics)  // warm
      let fast = try await run(host, model: model, metrics: metrics)
      EnginePower.shared.setMode("quiet")
      #expect(EnginePower.shared.dutyCycle == 0.5)
      var before = lab_gguf_duty_counters()
      lab_gguf_duty_stats(&before)
      let quiet = try await run(host, model: model, metrics: metrics)
      var after = lab_gguf_duty_counters()
      lab_gguf_duty_stats(&after)
      print("[\(model)] performance \(Int(fast.rate)) tok/s, quiet \(Int(quiet.rate)) tok/s")
      if after.steps > before.steps {
        let steps = Double(after.steps - before.steps)
        let work = after.work_seconds - before.work_seconds
        let slept = after.slept_seconds - before.slept_seconds
        let asked = after.requested_wait_seconds - before.requested_wait_seconds
        print("[\(model)] gguf throttled steps \(Int(steps)) work/step \(work / steps * 1000) ms asked/step \(asked / steps * 1000) ms slept/step \(slept / steps * 1000) ms perf step \(1000 / fast.rate) ms")
        // The policy's contract: synchronized work is half of each paced step's time.
        let realized = work / (work + slept)
        #expect(abs(realized - 0.5) <= 0.05, "realized GGUF duty \(realized)")
      }
      #expect(quiet.text == fast.text, "throttling never changes the answer")
      #expect(quiet.rate < fast.rate * 0.7, "a 50 % duty cycle roughly halves the decode rate")
      #expect(quiet.rate > fast.rate * 0.3)
    }
    await host.shutdown()
  }

  @Test func aCaptureRecordsOneRequestAsAGPUTrace() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    guard EngineGPUCapture.enabled else { print("skipped: run with MTL_CAPTURE_ENABLED=1"); return }
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-gputrace-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let outcomes = LockedBox([EngineGPUCapture.Outcome]())
    EngineGPUCapture.shared.onFinished { outcomes.value.append($0) }
    let metrics = EngineMetrics()
    for repository in Self.models {
      guard let model = await id(host, repository) else { print("skipped: \(repository) is not in the test home"); continue }
      let before = outcomes.value.count
      try EngineGPUCapture.shared.arm(directory: folder.path)
      _ = try await run(host, model: model, metrics: metrics)
      #expect(!EngineGPUCapture.shared.isArmed, "one capture, then disarmed")
      let outcome = try #require(outcomes.value.dropFirst(before).first)
      print("[\(model)] capture: \(outcome)")
      if repository.hasSuffix("-GGUF") {
        // llama.cpp's trace of one request is tens of gigabytes: refused, and nothing is left behind.
        #expect(outcome.path == nil && outcome.error?.contains("MLX models only") == true)
        #expect((try FileManager.default.contentsOfDirectory(atPath: folder.path)).isEmpty)
        continue
      }
      let path = try #require(outcome.path, "\(outcome.error ?? "")")
      var isDirectory: ObjCBool = false
      #expect(FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory))
      let size = (FileManager.default.enumerator(atPath: path)?.allObjects as? [String] ?? []).reduce(0) { total, name in
        total + ((try? FileManager.default.attributesOfItem(atPath: path + "/" + name)[.size] as? Int) ?? 0)
      }
      print("[\(model)] trace \(path) (\(size) bytes)")
      #expect(size > 0)
      try? FileManager.default.removeItem(atPath: path)
      // The next request is not captured.
      _ = try await run(host, model: model, metrics: metrics)
      #expect(outcomes.value.count == before + 1)
    }
    await host.shutdown()
  }
}
