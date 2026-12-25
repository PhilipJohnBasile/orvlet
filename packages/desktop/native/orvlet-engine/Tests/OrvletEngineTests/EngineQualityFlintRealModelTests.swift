// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The quality suite across the quality knobs that exist for real Flint (tuner v2, tv2-quality2). Opt in with
/// `ORVLET_ENGINE_TEST_FLINT_FOLDER` (read-only model folder, never downloads). `ORVLET_QUALITY_CANDIDATES` is a
/// comma list of candidate names (default: all); `ORVLET_QUALITY_OUT` appends one JSON line per candidate.
@Suite(.serialized) struct EngineQualityFlintRealModelTests {
  init() { MetalLibraryAnchor.register }

  static let candidates: [(String, EngineQualityConfig)] = {
    func c(_ edit: (inout EngineQualityConfig) -> Void) -> EngineQualityConfig { var v = EngineQualityConfig(); edit(&v); return v }
    return [
      ("default", EngineQualityConfig()),
      ("reasoning-off", c { $0.thinking = false }),
      ("reasoning-budget-128", c { $0.thinkingBudget = 128 }),
      ("reasoning-budget-1024", c { $0.thinkingBudget = 1024 }),
      ("reasoning-budget-4096", c { $0.thinkingBudget = 4096 }),
      ("compact-prompt", c { $0.profile = .compact }),
      ("card-sampling", c { $0.temperature = 1.0; $0.topP = 0.95; $0.topK = 20 }),
      ("temperature-0.6", c { $0.temperature = 0.6; $0.topP = 0.9 }),
      ("min-p-0.05", c { $0.temperature = 0.6; $0.minP = 0.05 }),
      ("repetition-1.05", c { $0.repetitionPenalty = 1.05 }),
    ]
  }()

  private func host(_ folder: String) async throws -> (EngineModelHost, String) {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "m", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models(refresh: true).first {
      URL(fileURLWithPath: $0.path).resolvingSymlinksInPath().path == URL(fileURLWithPath: folder).resolvingSymlinksInPath().path
    })
    return (host, entry.id)
  }

  private func record(_ name: String, context: Int, _ score: EngineQualityScore, extra: [String: String] = [:]) {
    let by = EngineQualityCategory.allCases.map { "\($0.rawValue)=\(Int(score.rate($0) * 100))%" }.joined(separator: " ")
    let failed = score.items.filter { !$0.passed }.map(\.id)
    let firstNote = score.items.compactMap(\.note).first ?? ""
    print("QUALITY flint \(name) ctx=\(context) \(score.passed)/\(score.total) \(by) tokens=\(score.outputTokens) seconds=\(Int(score.seconds)) failed=\(failed.count) \(firstNote)")
    guard let out = ProcessInfo.processInfo.environment["ORVLET_QUALITY_OUT"] else { return }
    var line: [String: Any] = ["candidate": name, "context": context, "passed": score.passed, "total": score.total, "rate": score.rate,
      "tokens": score.outputTokens, "seconds": score.seconds, "failed": failed, "firstNote": firstNote]
    for category in EngineQualityCategory.allCases { line[category.rawValue] = score.rate(category) }
    for (k, v) in extra { line[k] = v }
    if let data = try? JSONSerialization.data(withJSONObject: line), var text = String(data: data, encoding: .utf8) {
      text += "\n"
      if let handle = FileHandle(forWritingAtPath: out) { handle.seekToEndOfFile(); handle.write(Data(text.utf8)); try? handle.close() }
      else { try? text.write(toFile: out, atomically: true, encoding: .utf8) }
    }
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"] != nil))
  func theSuiteRunsAcrossTheSamplingReasoningAndPromptKnobs() async throws {
    let folder = try #require(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"])
    let wanted = ProcessInfo.processInfo.environment["ORVLET_QUALITY_CANDIDATES"]?.split(separator: ",").map(String.init)
    let context = Int(ProcessInfo.processInfo.environment["ORVLET_QUALITY_CONTEXT"] ?? "") ?? 131_072
    let (host, id) = try await host(folder)
    _ = try await host.load(id, profile: NativeLoadProfile(context: .tokens(context)))
    let tasks = EngineQualitySuite.tasks(maxContextTokens: context)
    for (name, config) in Self.candidates where wanted?.contains(name) ?? true {
      let score = await EngineQualitySuite.run(model: id, responder: host, config: config, tasks: tasks, maxTokensScale: 8)
      record(name, context: context, score)
      #expect(score.total == tasks.count)
    }
  }

  /// KV precision: Flint keeps its full-attention cache quantized itself, so an 8-bit or 4-bit setting is refused.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"] != nil))
  func aQuantizedKVSettingIsRefusedForFlintWithTheSinkReason() async throws {
    let folder = try #require(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"])
    let (host, id) = try await host(folder)
    for precision in [KVCachePrecision.int8, .int4] {
      do {
        _ = try await host.load(id, profile: NativeLoadProfile(kvPrecision: precision, context: .tokens(8192)))
        Issue.record("\(precision) KV must be refused for Flint")
      } catch {
        print("QUALITY flint kv-\(precision.rawValue) refused: \(error.localizedDescription)")
        #expect("\(error.localizedDescription)".contains("attention sinks"))
      }
    }
  }
}
