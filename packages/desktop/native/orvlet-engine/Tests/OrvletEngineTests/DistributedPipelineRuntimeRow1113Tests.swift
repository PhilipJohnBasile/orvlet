// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1113 runtime contracts: the wire envelope, the coordinator/worker loop over a real TLS-PSK
/// loopback link with a real partially loaded Qwen3 checkpoint, numerical parity with the
/// single-node graph, owner isolation, transport loss and bounded recovery
/// (specs/orvlet-engine-distributed-pipeline-v153-row-1113.md). The model-backed cases run only
/// when `ORVLET_PIPELINE_TEST_MODEL_DIR` names a Qwen3 dense safetensors directory.
@Suite(.serialized) struct DistributedPipelineRuntimeRow1113Tests {
  init() { MetalLibraryAnchor.register }

  private static let digest = String(repeating: "c", count: 64)
  private static var modelDirectory: URL? {
    ProcessInfo.processInfo.environment["ORVLET_PIPELINE_TEST_MODEL_DIR"].map { URL(fileURLWithPath: $0) }
  }

  private static func header(sequence: UInt64 = 1, fromRank: Int = 0, toRank: Int = 1, bytes: UInt64 = 8) -> DistributedActivationFrame.Header {
    .init(clusterID: "cluster-a", generationID: "gen-1", modelDigest: digest, planDigest: digest, sequence: sequence,
      fromRank: fromRank, toRank: toRank, firstLayer: 0, endLayerExclusive: 2, dtype: .float16, shape: [1, 2, 2],
      payloadByteCount: bytes)
  }

  /// Row 2469: a peer that never becomes ready is stopped and named; other failures pass through unchanged.
  @Test func aPeerThatTimesOutIsStoppedAndNamed() async throws {
    var stopped = 0
    do {
      _ = try await DistributedPipelineCoordinatorRow1113.attributingTimeout(to: "peer-b", seconds: 30, stop: { stopped += 1 }) {
        throw DistributedPipelineLink.Failure.timeout
      } as Int
      Issue.record("a timeout must throw")
    } catch let failure as CoreFailure {
      #expect(failure.code == "peer_timeout")
      #expect(failure.message.contains("peer-b") && failure.message.contains("30 seconds"))
    }
    #expect(stopped == 1)
    await #expect(throws: DistributedPipelineLink.Failure.tooLarge) {
      _ = try await DistributedPipelineCoordinatorRow1113.attributingTimeout(to: "peer-b", seconds: 30, stop: { stopped += 1 }) {
        throw DistributedPipelineLink.Failure.tooLarge
      } as Int
    }
    #expect(stopped == 1, "only a timeout stops the peer")
    let value = try await DistributedPipelineCoordinatorRow1113.attributingTimeout(to: "peer-b", seconds: 30, stop: { stopped += 1 }) { 7 }
    #expect(value == 7 && stopped == 1)
  }

  @Test func envelopeRoundTripsAndBindsPayloadToItsHeader() throws {
    let payload = Data(repeating: 7, count: 8)
    let envelope = DistributedPipelineEnvelope(kind: .activation, frame: Self.header())
    let wire = try DistributedPipelineEnvelope.encode(envelope, payload: payload)
    let headerLength = Int(wire.prefix(4).withUnsafeBytes { UInt32(littleEndian: $0.loadUnaligned(as: UInt32.self)) })
    let decoded = try DistributedPipelineEnvelope.decodeHeader(wire.subdata(in: 4..<(4 + headerLength)))
    #expect(decoded == envelope)
    #expect(try decoded.activationFrame(payload: payload).payload == payload)
    #expect(throws: DistributedActivationFrame.Failure.payloadLengthMismatch) { try decoded.activationFrame(payload: Data(count: 6)) }
    #expect(throws: DistributedPipelineEnvelope.Failure.unexpectedPayload) {
      try DistributedPipelineEnvelope.encode(.init(kind: .hello), payload: payload)
    }
    #expect(throws: DistributedPipelineEnvelope.Failure.unexpectedPayload) {
      try DistributedPipelineEnvelope.encode(.init(kind: .activation, frame: Self.header(bytes: 6)), payload: payload)
    }
    #expect(throws: DistributedPipelineEnvelope.Failure.malformed) { try DistributedPipelineEnvelope.decodeHeader(Data("{}".utf8)) }
  }

  @Test func planAcceptsOnlyTheLastRankOutputAtTheSink() throws {
    let plan = try DistributedPipelinePlan.make(modelDigest: Self.digest, layerWeightBytes: Array(repeating: 1, count: 4),
      nodes: [.init(id: "host", layerCapacityBytes: 2), .init(id: "peer", layerCapacityBytes: 2)])
    func output(fromRank: Int, toRank: Int, first: Int, end: Int) -> DistributedActivationFrame.Header {
      .init(clusterID: "cluster-a", generationID: "gen-1", modelDigest: plan.modelDigest, planDigest: plan.planDigest,
        sequence: 1, fromRank: fromRank, toRank: toRank, firstLayer: first, endLayerExclusive: end, dtype: .float16,
        shape: [1], payloadByteCount: 2)
    }
    #expect(plan.validatesOutput(output(fromRank: 1, toRank: 2, first: 2, end: 4)))
    #expect(!plan.validatesOutput(output(fromRank: 0, toRank: 1, first: 0, end: 2)))
    #expect(!plan.validatesOutput(output(fromRank: 1, toRank: 2, first: 0, end: 4)))
    #expect(plan.rank(of: "peer") == 1)
    #expect(plan.rank(of: "stranger") == nil)
  }

  @Test func commandParsingKeepsSecretsInFilesAndBoundsEndpoints() throws {
    let values = try EnginePipelineCommandRow1113.parse(["--peer", "b@127.0.0.1:5000@10", "--peer", "c@10.0.0.2:5001@20",
      "--prompt", "--not-a-flag", "--chat"], usage: "u", repeated: ["peer"])
    let peers = try values["peer"]!.split(separator: "\u{1F}").map { try EnginePipelineCommandRow1113.peer(String($0)) }
    #expect(peers.map(\.nodeID) == ["b", "c"])
    #expect(peers[1].host == "10.0.0.2" && peers[1].port == 5001 && peers[1].layerCapacityBytes == 20)
    #expect(values["prompt"] == "--not-a-flag")
    #expect(values["chat"] == "")
    #expect(throws: CoreFailure.self) { try EnginePipelineCommandRow1113.hostPort("127.0.0.1:80") }
    #expect(throws: CoreFailure.self) { try EnginePipelineCommandRow1113.peer("b@127.0.0.1:5000") }
    #expect(throws: CoreFailure.self) { try EnginePipelineCommandRow1113.parse(["positional"], usage: "u") }
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("row1113-\(UUID().uuidString).psk")
    try (String(repeating: "ab", count: 32) + "\n").write(to: file, atomically: true, encoding: .utf8)
    defer { try? FileManager.default.removeItem(at: file) }
    #expect(try DistributedPipelineCredentialFile.read(path: file.path, identity: "cluster-a").identity == "cluster-a")
  }

  @Test func onlyQwen3DenseIsAdmittedBeforeAnyWeightIsRead() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("row1113-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    try Data(#"{"model_type":"llama","hidden_size":8,"num_hidden_layers":2}"#.utf8).write(to: directory.appendingPathComponent("config.json"))
    #expect(throws: CoreFailure.self) { try DistributedQwen3StageConfiguration.load(directory: directory) }
    try Data(#"{"model_type":"qwen3","hidden_size":8,"num_hidden_layers":2,"intermediate_size":16,"num_attention_heads":2,"num_key_value_heads":1,"vocab_size":32,"quantization":{"group_size":64,"bits":4,"mode":"zebra"}}"#.utf8)
      .write(to: directory.appendingPathComponent("config.json"))
    #expect(throws: CoreFailure.self) { try DistributedQwen3StageConfiguration.load(directory: directory) }
  }

  // MARK: - Real checkpoint over a real loopback TLS-PSK link

  private struct Cluster {
    let worker: DistributedPipelineWorkerRow1113
    let port: UInt16
    let credential: DistributedInferenceTLSPSK
    let events: Events
  }

  private final class Events: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = []
    func append(_ line: String) { lock.withLock { lines.append(line) } }
    var all: [String] { lock.withLock { lines } }
  }

  private func startWorker(directory: URL, clusterID: String = "cluster-a", nodeID: String = "peer") throws -> Cluster {
    let credential = try DistributedInferenceTLSPSK.generate(identity: clusterID)
    let events = Events()
    let worker = try DistributedPipelineWorkerRow1113(options: .init(modelDirectory: directory, nodeID: nodeID,
      clusterID: clusterID, listenHost: "127.0.0.1", listenPort: 0, credential: credential)) { events.append($0) }
    let port = try worker.start()
    return Cluster(worker: worker, port: port, credential: credential, events: events)
  }

  private func options(_ cluster: Cluster, directory: URL, maxTokens: Int = 12, clusterID: String = "cluster-a",
    credential: DistributedInferenceTLSPSK? = nil, reference: Bool = false) -> DistributedPipelineCoordinatorRow1113.Options {
    var options = DistributedPipelineCoordinatorRow1113.Options(modelDirectory: directory, clusterID: clusterID, nodeID: "host",
      layerCapacityBytes: 200_000_000, peers: [.init(nodeID: "peer", host: "127.0.0.1", port: cluster.port, layerCapacityBytes: 200_000_000)],
      credential: credential ?? cluster.credential, prompt: "The capital of France is", maxTokens: maxTokens)
    options.reference = reference
    options.activationTimeoutSeconds = 30
    // These cases measure the split itself; row 2178 owns the measured split-versus-solo revert.
    options.revertSlowSplit = false
    return options
  }

  @Test func twoRankLoopbackGenerationMatchesTheSingleNodeGraph() async throws {
    guard let directory = Self.modelDirectory else { return }
    let cluster = try startWorker(directory: directory)
    defer { cluster.worker.stop() }
    let receipt = try await DistributedPipelineCoordinatorRow1113(options: options(cluster, directory: directory, reference: true)).run()
    #expect(receipt.nodes.count == 2)
    #expect(receipt.nodes[0].firstLayer == 0 && receipt.nodes[1].endLayerExclusive > receipt.nodes[0].endLayerExclusive)
    #expect(receipt.nodes[1].loadedWeightBytes > 0 && receipt.nodes[1].loadedWeightBytes < receipt.nodes[0].loadedWeightBytes + receipt.nodes[1].loadedWeightBytes)
    #expect(receipt.generatedTokens.count >= 1)
    #expect(receipt.activationFramesSent == receipt.generatedTokens.count)
    let reference = try #require(receipt.reference)
    #expect(reference.tokensMatched == reference.tokensCompared)
    #expect(reference.maximumLogitDifference < 0.05, "max |Δlogit| \(reference.maximumLogitDifference)")
    #expect(cluster.events.all.contains { $0.contains("\"event\":\"released\"") && $0.contains("\"reason\":\"generationEnd\"") })
    #expect(!cluster.events.all.contains { $0.contains("France") })
  }

  @Test func workerRefusesAForeignClusterAndAWrongKeyFailsClosed() async throws {
    guard let directory = Self.modelDirectory else { return }
    let cluster = try startWorker(directory: directory)
    defer { cluster.worker.stop() }
    await #expect(throws: CoreFailure.self) {
      try await DistributedPipelineCoordinatorRow1113(options: options(cluster, directory: directory, clusterID: "cluster-b",
        credential: try DistributedInferenceTLSPSK(identity: "cluster-b", keyHex: cluster.credential.invitationKey))).run()
    }
    #expect(cluster.events.all.contains { $0.contains("\"event\":\"refused\"") && $0.contains("different cluster") })
    let wrongKey = try DistributedInferenceTLSPSK.generate(identity: "cluster-a")
    await #expect(throws: (any Error).self) {
      try await DistributedPipelineCoordinatorRow1113(options: options(cluster, directory: directory, credential: wrongKey)).run()
    }
    #expect(!cluster.events.all.contains { $0.contains("\"event\":\"session\"") })
  }

  @Test func linkLossFailsTheGenerationAndAFreshSessionRecovers() async throws {
    guard let directory = Self.modelDirectory else { return }
    let cluster = try startWorker(directory: directory)
    defer { cluster.worker.stop() }
    cluster.worker.onActivation = { count in if count == 3 { cluster.worker.dropSessions() } }
    let started = Date()
    await #expect(throws: (any Error).self) {
      try await DistributedPipelineCoordinatorRow1113(options: options(cluster, directory: directory, maxTokens: 64)).run()
    }
    #expect(Date().timeIntervalSince(started) < 60)
    #expect(cluster.events.all.contains { $0.contains("\"event\":\"released\"") && $0.contains("link closed") })
    cluster.worker.onActivation = nil
    let receipt = try await DistributedPipelineCoordinatorRow1113(options: options(cluster, directory: directory, maxTokens: 4)).run()
    #expect(receipt.generatedTokens.count >= 1)
    #expect(receipt.nodes[1].loadSeconds < 0.5, "a retained stage is reused after link loss")
  }

  // MARK: - Row 1278: recovery wired into the live pipeline session

  private func startWorkers(directory: URL, nodeIDs: [String]) throws -> (workers: [DistributedPipelineWorkerRow1113],
    ports: [UInt16], events: [Events], credential: DistributedInferenceTLSPSK) {
    let credential = try DistributedInferenceTLSPSK.generate(identity: "cluster-a")
    var workers: [DistributedPipelineWorkerRow1113] = [], ports: [UInt16] = [], events: [Events] = []
    for nodeID in nodeIDs {
      let log = Events()
      let worker = try DistributedPipelineWorkerRow1113(options: .init(modelDirectory: directory, nodeID: nodeID,
        clusterID: "cluster-a", listenHost: "127.0.0.1", listenPort: 0, credential: credential)) { log.append($0) }
      ports.append(try worker.start())
      workers.append(worker)
      events.append(log)
    }
    return (workers, ports, events, credential)
  }

  private func sessionOptions(directory: URL, nodeIDs: [String], ports: [UInt16], credential: DistributedInferenceTLSPSK,
    capacity: UInt64, maxTokens: Int = 16) -> DistributedPipelineCoordinatorRow1113.Options {
    var options = DistributedPipelineCoordinatorRow1113.Options(modelDirectory: directory, clusterID: "cluster-a", nodeID: "host",
      layerCapacityBytes: capacity, peers: zip(nodeIDs, ports).map { .init(nodeID: $0, host: "127.0.0.1", port: $1, layerCapacityBytes: capacity) },
      credential: credential, prompt: "unused", maxTokens: maxTokens)
    options.recover = true
    options.livenessSeconds = 10
    options.activationTimeoutSeconds = 30
    // Row 1278 recovery is measured on the split; row 2178's revert has its own suite.
    options.revertSlowSplit = false
    return options
  }

  @Test func recoverySessionReplacesALostWorkerOverTheSurvivors() async throws {
    guard let directory = Self.modelDirectory else { return }
    let cluster = try startWorkers(directory: directory, nodeIDs: ["peer-a", "peer-b"])
    defer { for worker in cluster.workers { worker.stop() } }
    // peer-b disappears (listener and session gone, as when its process dies) mid-generation.
    let lost = cluster.workers[1]
    lost.onActivation = { count in if count == 3 { lost.stop() } }
    var options = sessionOptions(directory: directory, nodeIDs: ["peer-a", "peer-b"], ports: cluster.ports,
      credential: cluster.credential, capacity: 200_000_000, maxTokens: 24)
    options.reference = true
    let receipt = try await DistributedPipelineCoordinatorRow1113(options: options)
      .runSession(prompts: ["The capital of France is", "The capital of France is"])

    #expect(receipt.requests.map(\.outcome) == ["failed", "completed"])
    #expect(receipt.requests[0].code == "peer_lost")
    #expect(receipt.requests[0].placementGeneration == 1 && receipt.requests[1].placementGeneration == 2)
    #expect((receipt.requests[0].tokensBeforeFailure ?? 0) >= 1)
    let recovery = try #require(receipt.recoveries.first)
    #expect(recovery.lostPeer == "peer-b" && recovery.decision == "committed" && recovery.proposedGeneration == 2)
    #expect(receipt.placements.map(\.generation) == [1, 2])
    #expect(receipt.placements[0].assignments.map(\.nodeID) == ["host", "peer-a", "peer-b"])
    let replaced = receipt.placements[1]
    #expect(replaced.assignments.map(\.nodeID) == ["host", "peer-a"])
    #expect(replaced.replacedAfterLossOf == "peer-b")
    #expect(replaced.assignments.first?.firstLayer == 0 && replaced.assignments.last?.endLayerExclusive == 28)
    #expect(replaced.planDigest != receipt.placements[0].planDigest)
    let second = try #require(receipt.requests[1].receipt)
    #expect(second.nodes.map(\.nodeID) == ["host", "peer-a"])
    #expect(second.planDigest == replaced.planDigest)
    let reference = try #require(second.reference)
    #expect(reference.tokensMatched == reference.tokensCompared, "the re-placed model generates the single-node tokens")
    // The survivor released the interrupted generation and took its new range on the same link.
    #expect(cluster.events[0].all.contains { $0.contains("\"reason\":\"cancel\"") })
    #expect(cluster.events[0].all.contains { $0.contains("\"event\":\"session\"") && $0.contains("\"placementGeneration\":2") })
  }

  @Test func recoveryIsUnavailableWhenTheSurvivorsCannotHoldTheModel() async throws {
    guard let directory = Self.modelDirectory else { return }
    let cluster = try startWorkers(directory: directory, nodeIDs: ["peer-a", "peer-b"])
    defer { for worker in cluster.workers { worker.stop() } }
    let lost = cluster.workers[1]
    lost.onActivation = { count in if count == 2 { lost.stop() } }
    // Three nodes hold the model; any two of them do not.
    let manifest = try DistributedPipelineModelManifest.load(directory: directory,
      configuration: try DistributedQwen3StageConfiguration.load(directory: directory))
    let layers = UInt64(manifest.layerWeightBytes.count)
    let largest = manifest.layerWeightBytes.max()!
    // Room for ceil(layers / 3) layers per node: three nodes fit, two do not.
    let capacity = largest * ((layers + 2) / 3) + 1_000_000
    #expect(capacity * 2 < manifest.layerWeightBytes.reduce(0, +))
    let options = sessionOptions(directory: directory, nodeIDs: ["peer-a", "peer-b"], ports: cluster.ports,
      credential: cluster.credential, capacity: capacity)
    let receipt = try await DistributedPipelineCoordinatorRow1113(options: options)
      .runSession(prompts: ["The capital of France is", "Hello", "Hello again"])
    #expect(receipt.requests.map(\.outcome) == ["failed", "refused", "refused"])
    #expect(receipt.recoveries.first?.decision == "unavailable")
    #expect(receipt.recoveries.first?.reason == "insufficientCapacity")
    #expect(receipt.placements.count == 1)
    #expect(receipt.requests[1].code == "recovery_unavailable")
  }

  @Test func recoveryIsUnavailableWhenTooFewNodesSurvive() async throws {
    guard let directory = Self.modelDirectory else { return }
    let cluster = try startWorkers(directory: directory, nodeIDs: ["peer-a"])
    defer { for worker in cluster.workers { worker.stop() } }
    let lost = cluster.workers[0]
    lost.onActivation = { count in if count == 2 { lost.stop() } }
    let options = sessionOptions(directory: directory, nodeIDs: ["peer-a"], ports: cluster.ports,
      credential: cluster.credential, capacity: 400_000_000)
    let receipt = try await DistributedPipelineCoordinatorRow1113(options: options).runSession(prompts: ["Hi", "Hi"])
    #expect(receipt.requests.map(\.outcome) == ["failed", "refused"])
    #expect(receipt.recoveries.first?.decision == "unavailable")
  }
}
