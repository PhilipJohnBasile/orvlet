// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Exercises the adjacent topology sidecar through the real GGUF model load and generation path.
@Suite(.serialized) struct GGUFDeviceTopologyModelV153Row1275Tests {
  @Test func aCpuPlacedLayerLoadsGeneratesAndReloadsWhenTheSidecarChanges() async throws {
    guard let configuredFolder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GGUF_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_GGUF_FOLDER for native CPU/Metal topology acceptance")
      return
    }

    let source = try Self.firstChatModel(in: URL(fileURLWithPath: configuredFolder))
    let artifactSet = try GGUFArtifactSet.inspect(source)
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("gguf-topology-model-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }

    for artifact in artifactSet.urls {
      try FileManager.default.linkItem(at: artifact, to: folder.appendingPathComponent(artifact.lastPathComponent))
    }
    let modelURL = folder.appendingPathComponent(source.lastPathComponent)
    let selected = try await LocalMLXModel.inspect(modelURL)
    let layerCount = try GGUFDeviceTopologyV153Row1275.layerCount(for: selected)
    try #require(layerCount > 1, "The fixture must have at least two decoder layers.")

    let sidecar = GGUFDeviceTopologyV153Row1275.sidecarURL(for: modelURL)
    try Self.writeTopology(sidecar, ranges: [["start": 0, "end": 1]])
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "topology-fixture", path: folder.path)]
    options.stateDirectory = folder.appendingPathComponent("state").path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)

    do {
      let entry = try #require(await host.models().first { $0.format == "gguf" })
      let firstLoad = try await host.load(entry.id, profile: NativeLoadProfile(context: .tokens(512)))
      #expect(firstLoad.model?.id == entry.id)
      let cpuResponse = try await host.complete(model: entry.id, request: LocalInferenceRequest(
        messages: [.init(role: .user, content: "Name one primary color. Reply with only the color.")],
        tools: [], toolChoice: .none, parallelTools: true, maxTokens: 12, temperature: 0))
      #expect(cpuResponse.outputTokens > 0 && !cpuResponse.text.isEmpty)
      let longStarted = ContinuousClock.now
      let cpuLong = try await host.complete(model: entry.id, request: Self.longRequest)
      let cpuLongSeconds = Self.seconds(ContinuousClock.now - longStarted)

      let loadedWithCpu = await host.status()
      #expect(loadedWithCpu.model?.id == entry.id)
      let loadedAtCpu = try #require(loadedWithCpu.model?.loadedAt)
      #expect(loadedWithCpu.model?.cpuLayers == 1, "the load reports the topology's CPU layer")
      let cpuHost = try #require(loadedWithCpu.model?.hostWeightBytes)
      let cpuMetal = try #require(loadedWithCpu.model?.metalWeightBytes)

      // A topology owns placement: combining it with gpuLayers is refused, and the loaded model stays.
      do {
        var conflicting = NativeLoadProfile(context: .tokens(512))
        conflicting.gpuLayers = 4
        _ = try await host.load(entry.id, profile: conflicting)
        Issue.record("A topology with gpuLayers must refuse the requested load.")
      } catch let error as CoreFailure {
        #expect(error.code == "unavailable_capability")
      }

      try Data(#"{"version":1,"cpuLayerRanges":[{"start":0,"end":99}]}"#.utf8).write(to: sidecar)
      do {
        _ = try await host.load(entry.id, profile: NativeLoadProfile(context: .tokens(512)))
        Issue.record("An out-of-bounds topology must refuse the requested load.")
      } catch let error as CoreFailure {
        #expect(error.code == "invalid_input")
      }
      #expect((await host.status()).model?.loadedAt == loadedAtCpu,
        "A refused sidecar edit must leave the already loaded model intact.")

      try Self.writeTopology(sidecar, ranges: [["start": 1, "end": 2]])
      try await Task.sleep(for: .milliseconds(20))
      _ = try await host.load(entry.id, profile: NativeLoadProfile(context: .tokens(512)))
      let reloadedWithDifferentCpuLayer = await host.status()
      let loadedAtChangedTopology = try #require(reloadedWithDifferentCpuLayer.model?.loadedAt)
      #expect(loadedAtChangedTopology > loadedAtCpu, "A changed sidecar must bypass the same-model fast path.")

      try FileManager.default.removeItem(at: sidecar)
      try await Task.sleep(for: .milliseconds(20))
      _ = try await host.load(entry.id, profile: NativeLoadProfile(context: .tokens(512)))
      let metalLoaded = await host.status()
      #expect((try #require(metalLoaded.model?.loadedAt)) > loadedAtChangedTopology,
        "Removing the sidecar must restore the default all-Metal placement on reload.")
      #expect(metalLoaded.model?.cpuLayers == 0)
      let metalHost = try #require(metalLoaded.model?.hostWeightBytes)
      let metalMetal = try #require(metalLoaded.model?.metalWeightBytes)
      // The CPU-placed block's weights moved from the Metal buffer to a host buffer.
      #expect(cpuHost > metalHost && cpuMetal < metalMetal,
        "host \(cpuHost) vs \(metalHost), Metal \(cpuMetal) vs \(metalMetal)")
      let moved = Int64(cpuHost) - Int64(metalHost), freed = Int64(metalMetal) - Int64(cpuMetal)
      #expect(abs(moved - freed) <= 1 << 20, "the bytes leaving Metal arrive on the host (within rounding)")
      let metalResponse = try await host.complete(model: entry.id, request: LocalInferenceRequest(
        messages: [.init(role: .user, content: "Name one primary color. Reply with only the color.")],
        tools: [], toolChoice: .none, parallelTools: true, maxTokens: 12, temperature: 0))
      #expect(metalResponse.outputTokens > 0 && !metalResponse.text.isEmpty)
      #expect(cpuResponse.text == metalResponse.text, "CPU/Metal placement must preserve deterministic greedy output.")
      let metalLongStarted = ContinuousClock.now
      let metalLong = try await host.complete(model: entry.id, request: Self.longRequest)
      let metalLongSeconds = Self.seconds(ContinuousClock.now - metalLongStarted)
      #expect(cpuLong.outputTokens >= 32, "the long comparison generates a real sequence")
      #expect(cpuLong.text == metalLong.text, "a 64-token greedy sequence is identical under both placements")
      let evidence: [String: Any] = ["model": entry.id, "cpuLayersFirstLoad": 1,
        "cpuHostWeightBytes": cpuHost, "cpuMetalWeightBytes": cpuMetal,
        "defaultHostWeightBytes": metalHost, "defaultMetalWeightBytes": metalMetal,
        "outputTokens": [cpuResponse.outputTokens, metalResponse.outputTokens], "outputsEqual": cpuResponse.text == metalResponse.text,
        "longOutputTokens": [cpuLong.outputTokens, metalLong.outputTokens], "longOutputsEqual": cpuLong.text == metalLong.text,
        "longSeconds": [cpuLongSeconds, metalLongSeconds],
        "thermalState": metalLoaded.conditions.thermalState, "lowPowerMode": metalLoaded.conditions.lowPowerMode,
        "processFootprintBytes": metalLoaded.memory.processFootprintBytes ?? 0]
      print("ROW1275_EVIDENCE " + String(decoding: try JSONSerialization.data(withJSONObject: evidence, options: [.sortedKeys]), as: UTF8.self))
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
  }

  @Test func aMeasuredSweepRecommendsOnlyAnUnchangedFittingMapAndThePresetMapTakesPrecedence() async throws {
    guard let configuredFolder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GGUF_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_GGUF_FOLDER for the layer map sweep")
      return
    }
    let source = try Self.firstChatModel(in: URL(fileURLWithPath: configuredFolder))
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("gguf-topology-tune-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    for artifact in try GGUFArtifactSet.inspect(source).urls {
      try FileManager.default.linkItem(at: artifact, to: folder.appendingPathComponent(artifact.lastPathComponent))
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "topology-tune", path: folder.path)]
    options.stateDirectory = folder.appendingPathComponent("state").path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    do {
      let entry = try #require(await host.models().first { $0.format == "gguf" })
      let profile = NativeLoadProfile(context: .tokens(512))
      _ = try await host.load(entry.id, profile: profile)
      let before = try #require(await host.status().model)
      let defaultMetal = try #require(before.metalWeightBytes)

      // A Metal cap just below the default placement excludes it. A CPU map may then win only if its
      // output matched the default placement on every run; otherwise nothing is recommended.
      var settings = EngineGGUFTopologyTuner.Settings()
      settings.runs = 3
      settings.metalBudgetBytes = defaultMetal - 1
      let capped = try await host.tuneGGUFTopology(id: UUID(), model: entry.id, settings: settings)
      #expect(capped.candidates.count >= 3 && capped.candidates[0].cpuLayerRanges.isEmpty)
      #expect(capped.candidates.allSatisfy { $0.refused == nil && $0.samples.count == 3 }, "every map has three runs")
      #expect(capped.candidates[0].fits == false && capped.candidates[0].outputMatchesBaseline == true)
      #expect(capped.candidates.dropFirst().allSatisfy { $0.fits && $0.metalWeightBytes < defaultMetal && $0.hostWeightBytes > (before.hostWeightBytes ?? 0) })
      if let recommended = capped.recommended {
        let winner = try #require(capped.candidates.first { $0.cpuLayerRanges == recommended })
        #expect(!recommended.isEmpty && winner.fits && winner.outputMatchesBaseline == true)
      } else {
        #expect(capped.candidates.dropFirst().allSatisfy { $0.outputMatchesBaseline == false },
          "nothing is recommended only when every fitting map changed the output")
      }
      #expect(capped.conditions != nil && capped.device == NativeMTPTuningBinding.currentDevice && capped.modelIdentity?.count == 64)
      let path = try #require(capped.receiptPath)
      let saved = try String(contentsOfFile: path, encoding: .utf8)
      #expect(!saved.contains("Topology trial") && !saved.contains("outputDigest"), "no prompt, answer or digest is stored")
      let restored = try #require(await host.status().model)
      #expect(restored.cpuLayers == 0 && restored.metalWeightBytes == defaultMetal, "the original placement is restored")

      // With the Engine's own Metal budget the default placement fits, so a map is always recommended.
      settings.metalBudgetBytes = nil
      let open = try await host.tuneGGUFTopology(id: UUID(), model: entry.id, settings: settings)
      let recommended = try #require(open.recommended, "the default placement fits the Engine's budget")
      let winner = try #require(open.candidates.first { $0.cpuLayerRanges == recommended })
      #expect(winner.fits && winner.outputMatchesBaseline == true)
      #expect(open.candidates.allSatisfy { !$0.fits || $0.outputMatchesBaseline == false ||
        $0.medianGenerationTokensPerSecond <= winner.medianGenerationTokensPerSecond }, "the winner is the fastest eligible map")

      // Applying a map is a preset map with its binding; it takes precedence over a sidecar.
      try Data(#"{"version":1,"cpuLayerRanges":[{"start":1,"end":2}]}"#.utf8)
        .write(to: GGUFDeviceTopologyV153Row1275.sidecarURL(for: folder.appendingPathComponent(source.lastPathComponent)))
      let binding = { (ranges: [GGUFLayerRange]) in NativeGGUFTopologyTuningBinding(device: open.device ?? "",
        modelIdentity: open.modelIdentity ?? "", cpuLayerRanges: ranges, measuredAt: open.createdAt) }
      var applied = profile
      applied.cpuLayerRanges = recommended
      applied.topologyTuning = binding(recommended)
      _ = try await host.load(entry.id, profile: applied)
      let placed = try #require(await host.status().model)
      #expect(placed.cpuLayers == winner.cpuLayers && placed.metalWeightBytes == winner.metalWeightBytes,
        "the recommended map, not the sidecar's block 1, is placed")
      #expect(placed.topologySource == (recommended.isEmpty ? nil : "preset") && placed.topologyTuningStale == nil)
      let measured = capped.candidates[1]
      applied.cpuLayerRanges = measured.cpuLayerRanges
      applied.topologyTuning = binding(measured.cpuLayerRanges)
      _ = try await host.load(entry.id, profile: applied)
      let mapped = try #require(await host.status().model)
      #expect(mapped.cpuLayers == measured.cpuLayers && mapped.topologySource == "preset")
      #expect(mapped.metalWeightBytes == measured.metalWeightBytes && mapped.hostWeightBytes == measured.hostWeightBytes,
        "a preset map loads with the buffers the sweep measured")

      // A binding from another Mac is not used: default placement (the sidecar is not consulted either).
      var stale = applied
      stale.topologyTuning = NativeGGUFTopologyTuningBinding(device: "Another Apple chip / 1",
        modelIdentity: open.modelIdentity ?? "", cpuLayerRanges: measured.cpuLayerRanges, measuredAt: open.createdAt)
      _ = try await host.load(entry.id, profile: stale)
      let fallback = try #require(await host.status().model)
      #expect(fallback.cpuLayers == 0 && fallback.topologyTuningStale == "device" && fallback.topologySource == nil)

      // Without a preset map the sidecar applies again.
      _ = try await host.load(entry.id, profile: profile)
      let filed = try #require(await host.status().model)
      #expect(filed.cpuLayers == 1 && filed.topologySource == "file")
      let describe = { (receipt: EngineGGUFTopologyTuner.Receipt) -> [String: Any] in
        ["recommended": receipt.recommended.map { $0.map { [$0.start, $0.end] } } as Any, "budget": receipt.metalBudgetBytes,
         "candidates": receipt.candidates.map { ["map": $0.cpuLayerRanges.map { [$0.start, $0.end] }, "cpuLayers": $0.cpuLayers,
           "metal": $0.metalWeightBytes, "host": $0.hostWeightBytes, "fits": $0.fits, "median": $0.medianGenerationTokensPerSecond,
           "matches": $0.outputMatchesBaseline as Any, "sampleMatches": $0.samples.map { $0.matchesBaseline as Any },
           "rates": $0.samples.map(\.generationTokensPerSecond)] as [String: Any] },
         "worstThermal": receipt.conditions?.worstThermalState ?? -1, "minimumDutyCycle": receipt.conditions?.minimumDutyCycle ?? -1,
         "withheld": receipt.conditions?.recommendationWithheld ?? []]
      }
      let evidence: [String: Any] = ["capped": describe(capped), "open": describe(open), "model": entry.id,
        "placedRecommended": ["cpuLayers": placed.cpuLayers ?? -1, "metal": placed.metalWeightBytes ?? 0],
        "placedMeasured": ["cpuLayers": mapped.cpuLayers ?? -1, "metal": mapped.metalWeightBytes ?? 0, "host": mapped.hostWeightBytes ?? 0]]
      print("ROW1275_TUNE " + String(decoding: try JSONSerialization.data(withJSONObject: evidence, options: [.sortedKeys]), as: UTF8.self))
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
  }

  private static let longRequest = LocalInferenceRequest(
    messages: [.init(role: .user, content: "Write the numbers from one to forty in English words, separated by commas.")],
    tools: [], toolChoice: .none, parallelTools: true, maxTokens: 64, temperature: 0)

  private static func seconds(_ duration: Duration) -> Double {
    Double(duration.components.seconds) + Double(duration.components.attoseconds) / 1e18
  }

  private static func firstChatModel(in folder: URL) throws -> URL {
    let candidates = try TestModelHomeFiles.ggufFiles(in: folder)
    for url in candidates.sorted(by: { $0.path < $1.path }) where (try? GGUFModelMetadata.inspect(url)) != nil {
      return url
    }
    throw CoreFailure(code: "invalid_input", message: "The configured fixture folder has no supported chat GGUF.")
  }

  private static func writeTopology(_ url: URL, ranges: [[String: Int]]) throws {
    try JSONSerialization.data(withJSONObject: ["version": 1, "cpuLayerRanges": ranges], options: [.sortedKeys]).write(to: url)
  }
}
