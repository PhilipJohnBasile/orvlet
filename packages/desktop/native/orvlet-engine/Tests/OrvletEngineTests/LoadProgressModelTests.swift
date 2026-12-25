// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Load progress on real models already on disk (specs/orvlet-engine-load-progress.md). Runs only with
/// `ORVLET_ENGINE_TEST_MODEL_HOME` holding Qwen3-0.6B as GGUF and as MLX 4-bit.
@Suite(.serialized) struct LoadProgressModelTests {
  init() { MetalLibraryAnchor.register }

  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]

  final class Recorder: @unchecked Sendable {
    let lock = NSLock()
    var events: [EngineLoadProgress] = []
    func append(_ event: EngineLoadProgress) { lock.withLock { events.append(event) } }
    var all: [EngineLoadProgress] { lock.withLock { events } }
  }

  private func host() -> EngineModelHost? {
    guard let home = Self.home else { return nil }
    var options = EngineOptions(); options.home = home
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  @Test func ggufLoadReportsLlamaCppProgressAndSucceeds() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    guard let entry = await host.models().first(where: { $0.kind == "chat" && $0.format == "gguf" && $0.id.contains("Qwen3-0.6B") }) else {
      print("skipped: no Qwen3-0.6B GGUF in the test home"); return
    }
    let recorder = Recorder()
    await host.setLoadProgressHandler { recorder.append($0) }
    _ = try await host.load(entry.id)
    let events = recorder.all
    print("gguf load events: \(events.map { "\($0.phase.rawValue)\($0.fraction.map { " \($0)" } ?? "")" })")
    #expect(events.first?.phase == .started && events.first?.format == "gguf")
    #expect(events.last?.phase == .succeeded && (events.last?.seconds ?? -1) >= 0)
    let fractions = events.filter { $0.phase == .progress }.compactMap(\.fraction)
    #expect(!fractions.isEmpty, "llama.cpp reported progress")
    #expect(fractions == fractions.sorted() && fractions.allSatisfy { (0...1).contains($0) })
    #expect(events.filter { $0.phase == .progress }.allSatisfy { $0.estimated == false })
    #expect(Set(events.map(\.loadId)).count == 1)
    // Loading it again with the same settings changes nothing and reports nothing.
    _ = try await host.load(entry.id)
    #expect(recorder.all.count == events.count)
    _ = try await host.unload()
  }

  @Test func cancelLoadStopsAGGUFLoadMidwayAndLeavesNothingResident() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    guard let entry = await host.models().first(where: { $0.kind == "chat" && $0.format == "gguf" && $0.id.contains("Qwen3-0.6B") }) else {
      print("skipped: no Qwen3-0.6B GGUF in the test home"); return
    }
    let recorder = Recorder()
    final class Once: @unchecked Sendable { let lock = NSLock(); var fired = false }
    let once = Once()
    await host.setLoadProgressHandler { event in
      recorder.append(event)
      if event.phase == .progress, (event.fraction ?? 1) < 0.9, once.lock.withLock({ () -> Bool in
        defer { once.fired = true }
        return !once.fired
      }) {
        Task { _ = await host.cancelLoad(model: entry.id) }
      }
    }
    do {
      _ = try await host.load(entry.id)
      Issue.record("the load finished although it was cancelled")
    } catch {
      #expect((error as? CoreFailure)?.code == "load_cancelled")
      #expect(LocalModelServer.status(for: error) == 409)
    }
    let events = recorder.all
    print("cancelled gguf load events: \(events.map(\.phase.rawValue))")
    #expect(events.last?.phase == .cancelled && events.last?.error?.code == "load_cancelled")
    #expect(events.filter(\.isTerminal).count == 1)
    let status = await host.status()
    #expect(status.model == nil && status.loadingModel == nil)
    // A later load is not affected by the cancelled one.
    _ = try await host.load(entry.id)
    #expect(await host.status().model?.id == entry.id)
    _ = try await host.unload()
  }

  @Test func mlxLoadReportsAnEstimatedFractionAndSucceeds() async throws {
    guard let host = host() else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    guard let entry = await host.models().first(where: { $0.kind == "chat" && $0.format == "mlx" && $0.id.hasPrefix("mlx-community/Qwen3-0.6B-4bit") }) else {
      print("skipped: no Qwen3-0.6B-4bit MLX in the test home"); return
    }
    let recorder = Recorder()
    await host.setLoadProgressHandler { recorder.append($0) }
    _ = try await host.load(entry.id)
    let events = recorder.all
    print("mlx load events: \(events.map { "\($0.phase.rawValue)\($0.fraction.map { " \($0)" } ?? "")" })")
    #expect(events.first?.phase == .started && events.first?.format == "mlx")
    #expect(events.last?.phase == .succeeded)
    let progress = events.filter { $0.phase == .progress }
    #expect(progress.allSatisfy { $0.estimated == true && ($0.fraction ?? 1) <= 0.99 })
    _ = try await host.unload()
  }
}
