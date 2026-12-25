// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2151 real-weight gate: with the residency heartbeat on, the first prefill after 10 s idle is
/// at most 50 ms slower than a warm prefill of the same length, and a seeded greedy decode emits the
/// same tokens with the heartbeat on and off. The model folder is
/// `ORVLET_ENGINE_TEST_KEEPWARM_FOLDER` (Qwen3-8B-4bit in this Mac's library); the test never
/// downloads and skips without it. `ORVLET_ROW2151_RECEIPT` receives one JSON object per run.
///
/// The heartbeat is switched by the process environment
/// (`ORVLET_ENGINE_RESIDENCY_HEARTBEAT=1`), so the two arms are two invocations of this test on the
/// same build, each writing its own receipt file.
@Suite(.serialized) struct EngineResidencyHeartbeatRow2151Tests {
  init() { MetalLibraryAnchor.register }

  private static let idleSeconds = 10.0
  private static let promptTokens = 512

  private func seconds(_ duration: Duration) -> Double {
    Double(duration.components.seconds) + Double(duration.components.attoseconds) / 1e18
  }

  @Test func firstPrefillAfterTenSecondsIdleStaysWarm() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let folder = environment["ORVLET_ENGINE_TEST_KEEPWARM_FOLDER"], !folder.isEmpty else {
      print("skipped: set ORVLET_ENGINE_TEST_KEEPWARM_FOLDER")
      return
    }
    let heartbeatOn = environment["ORVLET_ENGINE_RESIDENCY_HEARTBEAT"] == "1"
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.promptReuse = false
    options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "keepwarm", path: folder)]
    options.residencyHeartbeat = heartbeatOn
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let target = try #require(await host.models().first { $0.libraryFolderId == "keepwarm" })
    _ = try await host.load(target.id)

    func prefill(_ label: String) async throws -> Double {
      let messages = [LocalChatMessage(role: .user,
        content: EngineBenchmark.prompt(tokens: Self.promptTokens, nonce: "\(label)-\(UUID().uuidString)"))]
      let started = ContinuousClock.now
      let (run, _) = try await EngineBenchmark.measure(host: host, model: target.id, messages: messages,
        maxTokens: 1, qualificationTokenIDs: true, thinking: false)
      let wall = seconds(started.duration(to: .now))
      let prefill = run.stages?.prefillMs
      report([
        "arm": heartbeatOn ? "heartbeat" : "no-heartbeat", "phase": label,
        "wallSeconds": wall, "prefillMilliseconds": prefill ?? NSNull(),
        "promptTokens": run.promptTokens, "cachedTokens": run.cachedTokens,
        "cachePolicy": run.cachePolicy ?? NSNull(),
      ])
      return prefill ?? wall * 1000
    }

    // Load warm-up, then the warm reference: a prefill on a machine that just prefilled.
    _ = try await prefill("load-warmup")
    var warm: [Double] = []
    var cold: [Double] = []
    for round in 0..<3 {
      warm.append(try await prefill("warm-\(round)"))
      try await Task.sleep(for: .seconds(Self.idleSeconds))
      cold.append(try await prefill("post-idle-\(round)"))
    }
    let medianWarm = warm.sorted()[1]
    let medianCold = cold.sorted()[1]
    let extra = medianCold - medianWarm

    // The same decode on this arm, for the cross-arm token identity below.
    var request = LocalInferenceRequest(messages: [.init(role: .user,
      content: "Write one short sentence about a river.")], tools: [], toolChoice: .none,
      parallelTools: false, maxTokens: 32, temperature: 0)
    request.thinking = false
    request.qualificationTokenIDsRequested = true
    request.sampling.seed = 2151
    let completion = try await host.complete(model: target.id, request: request)
    let tokens = completion.qualificationTokenIDs ?? []

    let heartbeat = await host.residencyHeartbeatStatistics()
    report([
      "arm": heartbeatOn ? "heartbeat" : "no-heartbeat", "phase": "summary",
      "warmPrefillMilliseconds": warm, "postIdlePrefillMilliseconds": cold,
      "medianWarmMilliseconds": medianWarm, "medianPostIdleMilliseconds": medianCold,
      "extraMilliseconds": extra, "idleSeconds": Self.idleSeconds,
      "beats": heartbeat?.beats ?? 0, "meanBeatMilliseconds": heartbeat?.meanGpuMilliseconds ?? 0,
      "maximumBeatMilliseconds": heartbeat?.maximumGpuMilliseconds ?? 0,
      "wiredDropBytes": heartbeat?.wiredDropBytes ?? 0,
      "lastBeat": heartbeat?.lastBeat.map { beat in
        ["gpuMilliseconds": beat.gpuMilliseconds, "activeBytes": beat.activeBytes,
         "cachedBytes": beat.cachedBytes, "systemWiredBytes": beat.systemWiredBytes ?? 0,
         "systemFreeBytes": beat.systemFreeBytes ?? 0]
      } ?? NSNull(),
      "decodeTokens": tokens,
    ])

    if heartbeatOn {
      // The heartbeats must have run during the idle windows, and stayed out of the turns.
      #expect((heartbeat?.beats ?? 0) >= 10)
      #expect(extra <= 50, "post-idle prefill was \(extra) ms slower than warm (limit 50 ms)")
    } else {
      #expect(heartbeat == nil)
    }
    _ = try await host.unload()
  }

  private func report(_ object: [String: Any]) {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ROW2151_RECEIPT"] else {
      print("row2151 \(object)")
      return
    }
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data()
    let line = data + Data("\n".utf8)
    if let handle = FileHandle(forWritingAtPath: path) {
      handle.seekToEndOfFile()
      handle.write(line)
      try? handle.close()
    } else {
      try? line.write(to: URL(fileURLWithPath: path))
    }
  }
}
