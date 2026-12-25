// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The tuner's speculative candidates on a real checkpoint (specs/engine-model-tuning.md, "Speculative modes"): each candidate is loaded and
/// measured exactly as a tuning job does, and its greedy token ids must equal the default setting's on every prompt.
/// Opt-in: `ORVLET_ENGINE_TEST_TV2_SPEC_FOLDER` names the checkpoint folder (added read-only as a library folder);
/// `ORVLET_ENGINE_TEST_TV2_SPEC_FLINT=1` adds the kernel-off candidates; `ORVLET_ENGINE_TEST_TV2_SPEC_RECEIPT` names a JSON file for the table.
@Suite(.serialized) struct EngineModelTunerSpeculationRealTests {
  init() { MetalLibraryAnchor.register }

  static var folder: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_TV2_SPEC_FOLDER"] }

  @Test(.enabled(if: folder != nil), .timeLimit(.minutes(60)))
  func speculativeCandidatesKeepGreedyOutputIdentical() async throws {
    let folder = try #require(Self.folder)
    let environment = ProcessInfo.processInfo.environment
    var options = EngineOptions()
    options.home = environment["ORVLET_ENGINE_TEST_TV2_SPEC_HOME"] ?? "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "tv2spec", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models(refresh: true).first {
      URL(fileURLWithPath: $0.path).standardizedFileURL.path == URL(fileURLWithPath: folder).standardizedFileURL.path
    })
    let flint = environment["ORVLET_ENGINE_TEST_TV2_SPEC_FLINT"] == "1"
    // A model that always reasons never runs prompt lookup, so the tuner must not offer it; the kernel-off rows below document why.
    if flint { #expect(await host.alwaysReasons(model: entry.id)) }
    var knobs: [EngineModelTuner.Knobs] = [EngineModelTuner.Knobs()]
    if flint {
      knobs += [2, 4, 8].map { EngineModelTuner.Knobs(promptLookupTokens: $0, flintKernel: false) }
    } else {
      knobs += [0, 2, 4, 8].map { EngineModelTuner.Knobs(promptLookupTokens: $0) }
    }
    // A short literal-prompt context keeps the run quick; the tuner's 16K prompt measures prefill, which speculation does not change.
    var rows: [[String: Any]] = []
    var baseline: EngineModelTuner.Measurement?
    for candidate in knobs {
      let measurement = try await host.measureTuningCandidate(id: entry.id, alias: nil, base: NativeLoadProfile(), knobs: candidate,
        plan: EngineModelTuner.Plan(contexts: [1024], outputTokens: EngineModelHost.tuningOutputTokens))
      if baseline == nil { baseline = measurement }
      let identical = EngineModelTuner.passesGuard(candidate: measurement.tokens, baseline: baseline!.tokens)
      let score = EngineModelTuner.score(measurement, goal: .fastest)
      rows.append(["knobs": candidate.summary, "identical": identical,
        "shortDecode": measurement.shortDecodeTokensPerSecond ?? 0, "editDecode": measurement.editDecodeTokensPerSecond ?? 0,
        "chatDecode": measurement.chatDecodeTokensPerSecond ?? 0, "score": score])
      print("TV2_SPEC \(candidate.summary): identical=\(identical) short \(measurement.shortDecodeTokensPerSecond ?? 0) edit \(measurement.editDecodeTokensPerSecond ?? 0) chat \(measurement.chatDecodeTokensPerSecond ?? 0)")
      #expect(identical, "\(candidate.summary) changed the greedy output")
      // Acceptance on the two chat prompts: proposed and accepted prompt-lookup tokens of one greedy run each.
      for (name, prompt) in [("edit", EngineModelHost.tuningEditPrompt), ("chat", EngineModelHost.tuningChatPrompt)] {
        let run = try await EngineBenchmark.measure(host: host, model: entry.id, messages: [.init(role: .user, content: prompt)], maxTokens: 160).run
        let proposed = run.promptLookupProposedTokens ?? 0, accepted = run.promptLookupAcceptedTokens ?? 0
        let rate = proposed > 0 ? Double(accepted) / Double(proposed) : 0
        rows[rows.count - 1]["\(name)Proposed"] = proposed; rows[rows.count - 1]["\(name)Accepted"] = accepted
        print("TV2_SPEC   \(name): proposed \(proposed) accepted \(accepted) acceptance \(String(format: "%.2f", rate)) output \(run.outputTokens) tokens")
      }
    }
    if let path = environment["ORVLET_ENGINE_TEST_TV2_SPEC_RECEIPT"] {
      try JSONSerialization.data(withJSONObject: ["folder": folder, "rows": rows], options: [.prettyPrinted, .sortedKeys]).write(to: URL(fileURLWithPath: path))
    }
  }
}
