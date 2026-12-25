// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2178: a multi-Mac layer split is kept only while its measured decode is at least 80% of the
/// head's own solo rate; below that the head drops the stages, answers the measured prompt alone and
/// serves the rest of the session on one Mac
/// (specs/orvlet-engine-distributed-split-revert-row-2178.md). The model-backed cases run only when
/// `ORVLET_PIPELINE_TEST_MODEL_DIR` names a Qwen3 dense safetensors directory; the peer is a real
/// loopback TLS-PSK worker on this Mac (a simulated second Mac).
@Suite(.serialized) struct DistributedSplitRevertRow2178Tests {
  init() { MetalLibraryAnchor.register }

  private static var modelDirectory: URL? {
    ProcessInfo.processInfo.environment["ORVLET_PIPELINE_TEST_MODEL_DIR"].map { URL(fileURLWithPath: $0) }
  }

  @Test func policyRevertsOnlyBelowEightyPercentOfSolo() throws {
    func ratio(_ decision: DistributedSplitRevertPolicy.Decision) -> Double? {
      if case .revert(let value) = decision { return value }
      if case .keep(let value, _) = decision { return value }
      return nil
    }
    let below = DistributedSplitRevertPolicy.decision(solo: 100, split: 79)
    #expect(ratio(below).map { abs($0 - 0.79) < 1e-12 } == true)
    guard case .revert = below else { Issue.record("79% must revert"); return }
    // Exactly 80% keeps: the row reverts only below 80%.
    let boundary = DistributedSplitRevertPolicy.decision(solo: 100, split: 80)
    #expect(ratio(boundary).map { abs($0 - 0.8) < 1e-12 } == true)
    guard case .keep(_, let boundaryReason) = boundary else { Issue.record("80% must keep"); return }
    #expect(boundaryReason == nil)
    let above = DistributedSplitRevertPolicy.decision(solo: 100, split: 81)
    guard case .keep = above else { Issue.record("81% must keep"); return }
    // Unusable measurements never drop a split.
    for (solo, split) in [(0.0, 10.0), (-1.0, 10.0), (Double.nan, 10.0), (10.0, Double.infinity),
      (10.0, Double.nan), (10.0, 0.0), (10.0, -3.0)] {
      guard case .keep(let value, let reason) = DistributedSplitRevertPolicy.decision(solo: solo, split: split) else {
        Issue.record("unusable measurement \(solo)/\(split) must keep the split"); continue
      }
      #expect(value == nil)
      #expect(reason != nil)
    }
  }

  // MARK: - Real Qwen3 checkpoint over a real loopback TLS-PSK worker (simulated peer)

  private final class Events: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = []
    func append(_ line: String) { lock.withLock { lines.append(line) } }
    var all: [String] { lock.withLock { lines } }
  }

  private struct Cluster {
    let worker: DistributedPipelineWorkerRow1113
    let port: UInt16
    let credential: DistributedInferenceTLSPSK
    let events: Events
  }

  private func startWorker(directory: URL) throws -> Cluster {
    let credential = try DistributedInferenceTLSPSK.generate(identity: "cluster-a")
    let events = Events()
    let worker = try DistributedPipelineWorkerRow1113(options: .init(modelDirectory: directory, nodeID: "peer",
      clusterID: "cluster-a", listenHost: "127.0.0.1", listenPort: 0, credential: credential)) { events.append($0) }
    return Cluster(worker: worker, port: try worker.start(), credential: credential, events: events)
  }

  private func sessionOptions(_ cluster: Cluster, directory: URL, soloRate: Double? = nil,
    revertSlowSplit: Bool = true, maxTokens: Int = 16) -> DistributedPipelineCoordinatorRow1113.Options {
    var options = DistributedPipelineCoordinatorRow1113.Options(modelDirectory: directory, clusterID: "cluster-a",
      nodeID: "host", layerCapacityBytes: 512_000_000,
      peers: [.init(nodeID: "peer", host: "127.0.0.1", port: cluster.port, layerCapacityBytes: 512_000_000)],
      credential: cluster.credential, prompt: "unused", maxTokens: maxTokens)
    options.recover = true
    options.livenessSeconds = 10
    options.activationTimeoutSeconds = 30
    options.revertSlowSplit = revertSlowSplit
    options.soloTokensPerSecond = soloRate
    return options
  }

  @Test func revertsASlowSplitToTheHeadAndServesLaterPromptsAlone() async throws {
    guard let directory = Self.modelDirectory else { return }
    let cluster = try startWorker(directory: directory)
    defer { cluster.worker.stop() }
    // A declared rate no split can reach forces the row's decision deterministically.
    let options = sessionOptions(cluster, directory: directory, soloRate: 1_000_000)
    let receipt = try await DistributedPipelineCoordinatorRow1113(options: options)
      .runSession(prompts: ["The capital of France is", "The capital of Germany is"])
    let layers = try DistributedPipelineModelManifest.load(directory: directory,
      configuration: try DistributedQwen3StageConfiguration.load(directory: directory)).layerWeightBytes.count

    #expect(receipt.requests.map(\.outcome) == ["completed", "completed"])
    let baseline = try #require(receipt.soloBaseline)
    #expect(baseline.source == "declared" && baseline.tokensPerSecond == 1_000_000)
    let revert = try #require(receipt.splitRevert)
    #expect(revert.requestIndex == 0)
    #expect(revert.threshold == 0.8 && revert.ratio < 0.8)
    #expect(revert.soloSource == "declared" && revert.splitTokensPerSecond > 0)
    #expect(revert.comparedSplitTokens > 0)
    #expect(revert.matchedSplitTokens <= revert.comparedSplitTokens)
    #expect(receipt.notice?.contains("head-only") == true)
    for request in receipt.requests {
      let served = try #require(request.receipt)
      #expect(served.planDigest == "solo")
      #expect(served.nodes.map(\.nodeID) == ["host"])
      #expect(served.nodes[0].firstLayer == 0 && served.nodes[0].endLayerExclusive == layers)
      #expect(served.activationFramesSent == 0 && served.activationBytesSent == 0)
      #expect(served.splitRevert != nil && served.notice != nil)
    }
    // The peer served the first (measured) generation only; the second prompt never reached it.
    let started = cluster.events.all.filter { $0.contains("\"event\":\"generation_started\"") }
    #expect(started.count == 1)
  }

  @Test func keepsASplitAtOrAboveTheThreshold() async throws {
    guard let directory = Self.modelDirectory else { return }
    let cluster = try startWorker(directory: directory)
    defer { cluster.worker.stop() }
    let options = sessionOptions(cluster, directory: directory, soloRate: 1e-9)
    let receipt = try await DistributedPipelineCoordinatorRow1113(options: options)
      .runSession(prompts: ["The capital of France is", "The capital of Germany is"])

    #expect(receipt.requests.map(\.outcome) == ["completed", "completed"])
    #expect(receipt.splitRevert == nil && receipt.notice == nil)
    for request in receipt.requests {
      let served = try #require(request.receipt)
      #expect(served.nodes.map(\.nodeID) == ["host", "peer"])
      #expect(served.activationFramesSent > 0)
      #expect(served.planDigest != "solo")
    }
  }

  @Test func anUnavailableBaselineKeepsTheSplit() async throws {
    guard let directory = Self.modelDirectory else { return }
    let cluster = try startWorker(directory: directory)
    defer { cluster.worker.stop() }
    setenv("ORVLET_PIPELINE_SOLO_BASELINE", "unavailable", 1)
    defer { unsetenv("ORVLET_PIPELINE_SOLO_BASELINE") }
    let options = sessionOptions(cluster, directory: directory)
    let receipt = try await DistributedPipelineCoordinatorRow1113(options: options)
      .runSession(prompts: ["The capital of France is"])
    let baseline = try #require(receipt.soloBaseline)
    #expect(baseline.unavailable != nil && baseline.tokensPerSecond == nil)
    #expect(receipt.splitRevert == nil)
    let served = try #require(receipt.requests.first?.receipt)
    #expect(served.nodes.count == 2)
  }

  @Test func keepSplitFlagSkipsTheBaselineAndKeepsTheStages() async throws {
    guard let directory = Self.modelDirectory else { return }
    let cluster = try startWorker(directory: directory)
    defer { cluster.worker.stop() }
    let options = sessionOptions(cluster, directory: directory, soloRate: 1_000_000, revertSlowSplit: false)
    let receipt = try await DistributedPipelineCoordinatorRow1113(options: options)
      .runSession(prompts: ["The capital of France is"])
    #expect(receipt.soloBaseline == nil)
    #expect(receipt.splitRevert == nil)
    let served = try #require(receipt.requests.first?.receipt)
    #expect(served.nodes.count == 2)
  }
}
