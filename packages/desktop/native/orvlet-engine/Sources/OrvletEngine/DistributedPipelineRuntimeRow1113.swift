// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Network

/// Shared conversions between MLX arrays and bounded activation frames.
enum DistributedPipelineActivations {
  static func dtype(of array: MLXArray) throws -> DistributedActivationDType {
    switch array.dtype {
    case .float16: .float16
    case .bfloat16: .bfloat16
    case .float32: .float32
    default: throw CoreFailure(code: "unsupported_model", message: "Pipeline activations must be float16, bfloat16 or float32.")
    }
  }

  static func mlxDType(_ dtype: DistributedActivationDType) -> DType {
    switch dtype {
    case .float16: .float16
    case .bfloat16: .bfloat16
    case .float32: .float32
    }
  }

  static func payload(_ array: MLXArray) -> (shape: [UInt32], data: Data) {
    (array.shape.map { UInt32($0) }, array.asData(access: .copy).data)
  }

  static func array(_ frame: DistributedActivationFrame) -> MLXArray {
    MLXArray(frame.payload, frame.header.shape.map { Int($0) }, dtype: mlxDType(frame.header.dtype))
  }
}

/// `orvlet-engine pipeline-worker`: one rank of a user-started cluster session. It listens on one
/// loopback/private IPv4 endpoint with the cluster PSK, accepts one coordinator at a time, loads
/// only its acknowledged layer range, and executes activations for the current generation.
/// It never sees prompts or tokens, never samples, and never runs tools.
final class DistributedPipelineWorkerRow1113: @unchecked Sendable {
  struct Options: Sendable {
    let modelDirectory: URL
    let nodeID: String
    let clusterID: String
    let listenHost: String
    let listenPort: UInt16
    let credential: DistributedInferenceTLSPSK
    var helloTimeoutSeconds: Double = 30
    var activationTimeoutSeconds: Double = 120
    var idleTimeoutSeconds: Double = 3600
  }

  static let maximumSessions = 1

  private let options: Options
  private let write: @Sendable (String) -> Void
  private let configuration: DistributedQwen3StageConfiguration
  private let manifest: DistributedPipelineModelManifest
  private var listener: NWListener?
  private var cachedStage: (planDigest: String, stage: DistributedQwen3Stage, loadedBytes: UInt64)?
  private let lock = NSLock()
  private var activeSessions = 0
  private var activeLinks: [ObjectIdentifier: DistributedPipelineLink] = [:]
  /// Called after each admitted activation with the running count (tests inject link loss here).
  var onActivation: (@Sendable (UInt64) -> Void)?

  init(options: Options, write: @escaping @Sendable (String) -> Void) throws {
    self.options = options
    self.write = write
    configuration = try DistributedQwen3StageConfiguration.load(directory: options.modelDirectory)
    manifest = try DistributedPipelineModelManifest.load(directory: options.modelDirectory, configuration: configuration)
  }

  var modelDigest: String { manifest.digest }

  /// Starts listening and returns the bound port. Connections are served until `stop()`.
  func start() throws -> UInt16 {
    guard let host = IPv4Address(options.listenHost),
      options.listenHost == "127.0.0.1" || DistributedInferenceNode.isAllowedLocalIPv4(options.listenHost) else {
      throw CoreFailure(code: "invalid_input", message: "A pipeline worker listens only on 127.0.0.1 or a private/Tailscale IPv4 address.")
    }
    let parameters = DistributedInferenceTLSPSKV153Row1197.parameters(using: options.credential)
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(host), port: NWEndpoint.Port(rawValue: options.listenPort) ?? .any)
    let listener = try NWListener(using: parameters)
    let settled = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var ready = false
    listener.stateUpdateHandler = { state in
      switch state {
      case .ready: ready = true; settled.signal()
      case .failed, .cancelled: settled.signal()
      default: break
      }
    }
    listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
    listener.start(queue: DistributedPipelineLink.queue)
    guard settled.wait(timeout: .now() + 5) == .success, ready, let port = listener.port?.rawValue else {
      listener.cancel()
      throw CoreFailure(code: "busy_service", message: "Could not listen on \(options.listenHost):\(options.listenPort).")
    }
    listener.stateUpdateHandler = nil
    self.listener = listener
    emit(["event": "listening", "host": options.listenHost, "port": Int(port), "nodeID": options.nodeID,
      "modelDigest": manifest.digest, "layerCount": configuration.hiddenLayers])
    return port
  }

  /// Stops accepting coordinators and drops every active session (as on SIGTERM or link loss on
  /// a physical cluster); each dropped session releases its generation state.
  func stop() {
    listener?.cancel()
    listener = nil
    dropSessions()
  }

  func dropSessions() {
    let links = lock.withLock { Array(activeLinks.values) }
    for link in links { link.close() }
  }

  private func accept(_ connection: NWConnection) {
    let admitted = lock.withLock { () -> Bool in
      guard activeSessions < Self.maximumSessions else { return false }
      activeSessions += 1
      return true
    }
    guard admitted else {
      emit(["event": "rejected", "reason": "a coordinator session is already active"])
      connection.cancel()
      return
    }
    let link = DistributedPipelineLink(connection: connection)
    lock.withLock { activeLinks[ObjectIdentifier(link)] = link }
    Task.detached { [self] in
      do {
        try await link.waitReady(timeoutSeconds: options.helloTimeoutSeconds)
        try await serve(link)
      } catch {
        emit(["event": "session_failed", "message": describePipelineError(error)])
      }
      link.close()
      lock.withLock {
        activeLinks[ObjectIdentifier(link)] = nil
        activeSessions -= 1
      }
    }
  }

  /// The worker's admitted placement on one link: the plan, its rank and the loaded stage.
  private struct Admitted {
    let hello: DistributedPipelineEnvelope.Hello
    let plan: DistributedPipelinePlan
    let rank: Int
    let assignment: DistributedPipelinePlan.Assignment
    let stage: DistributedQwen3Stage
  }

  /// Validates a hello, loads (or reuses) the stage for its range and answers `ack`. Nil when the
  /// hello was refused (the refusal was sent). Used for the first hello and, between generations, for
  /// a row 1278 re-placement on the same link.
  private func admit(_ hello: DistributedPipelineEnvelope.Hello, on link: DistributedPipelineLink) async throws -> Admitted? {
    let plan = hello.plan
    do {
      try plan.validate()
    } catch {
      try await refuse(link, "The partition plan is invalid.")
      return nil
    }
    guard hello.protocolVersion == DistributedPipelineEnvelope.protocolVersion else {
      try await refuse(link, "Unsupported pipeline protocol version.")
      return nil
    }
    guard hello.clusterID == options.clusterID, hello.workerNodeID == options.nodeID else {
      try await refuse(link, "The hello names a different cluster or node.")
      return nil
    }
    guard hello.modelDigest == manifest.digest, plan.modelDigest == manifest.digest else {
      try await refuse(link, "The coordinator's model digest does not match this worker's checkpoint.")
      return nil
    }
    guard plan.layerCount == configuration.hiddenLayers, let rank = plan.rank(of: options.nodeID), rank >= 1 else {
      try await refuse(link, "This node is not a worker rank of the plan.")
      return nil
    }
    let assignment = plan.assignments[rank]
    let started = Date()
    let stage: DistributedQwen3Stage
    let loadedBytes: UInt64
    var reused = false
    if let cached = cachedStage, cached.planDigest == plan.planDigest {
      stage = cached.stage
      loadedBytes = cached.loadedBytes
      reused = true
    } else {
      cachedStage = nil
      stage = try DistributedQwen3Stage(configuration: configuration, firstLayer: assignment.firstLayer,
        endLayerExclusive: assignment.endLayerExclusive, coordinator: false)
      loadedBytes = try stage.loadWeights(manifest: manifest)
      cachedStage = (plan.planDigest, stage, loadedBytes)
    }
    var ack = DistributedPipelineEnvelope.Ack(nodeID: options.nodeID, rank: rank, modelDigest: manifest.digest,
      planDigest: plan.planDigest, firstLayer: assignment.firstLayer, endLayerExclusive: assignment.endLayerExclusive,
      loadedWeightBytes: loadedBytes, loadSeconds: Date().timeIntervalSince(started))
    ack.placementGeneration = hello.placementGeneration
    try await link.send(.init(kind: .ack, ack: ack), timeoutSeconds: 10)
    var fields: [String: Any] = ["event": "session", "clusterID": hello.clusterID, "rank": rank, "firstLayer": assignment.firstLayer,
      "endLayerExclusive": assignment.endLayerExclusive, "loadedWeightBytes": Int(loadedBytes), "reusedStage": reused,
      "loadSeconds": ack.loadSeconds, "planDigest": plan.planDigest]
    if let generation = hello.placementGeneration { fields["placementGeneration"] = Int(generation) }
    emit(fields)
    return Admitted(hello: hello, plan: plan, rank: rank, assignment: assignment, stage: stage)
  }

  private func serve(_ link: DistributedPipelineLink) async throws {
    let (first, _) = try await link.receive(timeoutSeconds: options.helloTimeoutSeconds)
    guard first.kind == .hello, let firstHello = first.hello else {
      try await refuse(link, "The first message must be hello.")
      return
    }
    guard var admitted = try await admit(firstHello, on: link) else { return }

    var generation: (id: String, caches: [KVCache], nextSequence: UInt64, admitted: UInt64)?
    defer {
      if let generation {
        emit(["event": "released", "generationID": generation.id, "reason": "link closed", "activationsAdmitted": Int(generation.admitted)])
      }
    }
    while true {
      let timeout = generation == nil ? options.idleTimeoutSeconds : options.activationTimeoutSeconds
      let (message, payload) = try await link.receive(timeoutSeconds: timeout)
      let plan = admitted.plan, rank = admitted.rank, assignment = admitted.assignment, stage = admitted.stage
      let hello = admitted.hello
      switch message.kind {
      case .hello:
        // Row 1278: a re-placement arrives only between generations; never under a running one.
        guard generation == nil, let next = message.hello else {
          try await refuse(link, "A new placement cannot replace the plan while a generation is running.")
          return
        }
        guard let replaced = try await admit(next, on: link) else { return }
        admitted = replaced
      case .generationBegin:
        guard generation == nil, let id = message.generationID else {
          try await refuse(link, "A generation is already running.")
          return
        }
        MLX.Memory.peakMemory = 0
        generation = (id, stage.newCaches(), 1, 0)
        emit(["event": "generation_started", "generationID": id])
      case .activation:
        guard var current = generation, let header = message.frame, header.generationID == current.id,
          header.clusterID == hello.clusterID, plan.validates(header), header.toRank == rank,
          header.sequence == current.nextSequence else {
          try await refuse(link, "Rejected a stale, misrouted or out-of-order activation.")
          return
        }
        let frame = try message.activationFrame(payload: payload)
        let input = DistributedPipelineActivations.array(frame)
        let output = stage(input, caches: current.caches)
        eval(output)
        let (shape, data) = DistributedPipelineActivations.payload(output)
        let reply = DistributedActivationFrame.Header(clusterID: hello.clusterID, generationID: current.id,
          modelDigest: plan.modelDigest, planDigest: plan.planDigest, sequence: header.sequence, fromRank: rank,
          toRank: rank + 1, firstLayer: assignment.firstLayer, endLayerExclusive: assignment.endLayerExclusive,
          dtype: try DistributedPipelineActivations.dtype(of: output), shape: shape, payloadByteCount: UInt64(data.count))
        current.nextSequence += 1
        current.admitted += 1
        generation = current
        try await link.send(.init(kind: .output, frame: reply), payload: data, timeoutSeconds: options.activationTimeoutSeconds)
        onActivation?(current.admitted)
      case .generationEnd, .cancel:
        guard let current = generation, message.generationID == current.id else {
          try await refuse(link, "No such generation to release.")
          return
        }
        generation = nil
        let released = DistributedPipelineEnvelope.Released(generationID: current.id, activationsAdmitted: current.admitted,
          peakMemoryBytes: MLX.Memory.peakMemory)
        try await link.send(.init(kind: .released, released: released), timeoutSeconds: 10)
        emit(["event": "released", "generationID": current.id, "reason": message.kind.rawValue,
          "activationsAdmitted": Int(current.admitted), "peakMemoryBytes": released.peakMemoryBytes])
      default:
        try await refuse(link, "Unexpected message \(message.kind.rawValue).")
        return
      }
    }
  }

  private func refuse(_ link: DistributedPipelineLink, _ message: String) async throws {
    emit(["event": "refused", "message": message])
    try? await link.send(.init(kind: .error, error: message), timeoutSeconds: 5)
  }

  private func emit(_ fields: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]) else { return }
    write(String(decoding: data, as: UTF8.self))
  }
}

/// `orvlet-engine pipeline-run`: the coordinator. It owns the plan, tokenization, sampling,
/// generation ids, sequence numbers, cancellation and the final output; workers only receive
/// activations. There is no single-node fallback: a lost peer fails the generation.
struct DistributedPipelineCoordinatorRow1113 {
  /// Row 2469: a peer that never takes the plan or never finishes loading is stopped after the timeout, and the failure names
  /// that peer, so one bad runner is the reported cause and never stalls the others' error.
  static func attributingTimeout<T>(to nodeID: String, seconds: Double, stop: () -> Void,
    _ operation: () async throws -> T) async throws -> T {
    do { return try await operation() } catch DistributedPipelineLink.Failure.timeout {
      stop()
      throw CoreFailure(code: "peer_timeout", message: "Peer \(nodeID) did not become ready within \(Int(seconds)) seconds, so it was stopped and left out of the plan.")
    }
  }

  struct Peer: Sendable {
    let nodeID: String
    let host: String
    let port: UInt16
    let layerCapacityBytes: UInt64
  }

  struct Options: Sendable {
    let modelDirectory: URL
    let clusterID: String
    let nodeID: String
    let layerCapacityBytes: UInt64
    let peers: [Peer]
    let credential: DistributedInferenceTLSPSK
    let prompt: String
    let maxTokens: Int
    var chat = false
    var reference = false
    var connectTimeoutSeconds: Double = 20
    var loadTimeoutSeconds: Double = 600
    var activationTimeoutSeconds: Double = 120
    /// Row 1278: re-place over the survivors after a lost worker (`runSession`).
    var recover = false
    /// Row 1278: a worker that does not answer an activation within this window is lost.
    var livenessSeconds: Double = 30
    /// Row 1278: one JSON progress line per event (standard error in the CLI).
    var progress: (@Sendable (String) -> Void)? = nil
    /// Row 2178: compare the split's measured decode with the head-only rate and drop the stages
    /// when the split runs below 80% of it. On by default; `--keep-split` opts out.
    var revertSlowSplit = true
    /// Row 2178: a previously measured head-only decode rate. When nil the head measures it itself
    /// once per session. A declared rate is recorded as such in the receipt.
    var soloTokensPerSecond: Double? = nil
    /// Row 2178: tokens the head-only baseline decodes when it measures the rate itself.
    var soloBaselineTokens = 24
  }

  struct Receipt: Codable, Sendable {
    struct Node: Codable, Sendable {
      let nodeID: String
      let rank: Int
      let firstLayer: Int
      let endLayerExclusive: Int
      let loadedWeightBytes: UInt64
      let loadSeconds: Double
      var peakMemoryBytes: Int?
    }

    struct Reference: Codable, Sendable {
      let tokensCompared: Int
      let tokensMatched: Int
      let maximumLogitDifference: Double
      let maximumLogitDifferenceByStep: [Double]
    }

    let clusterID: String
    let generationID: String
    let modelDigest: String
    let planDigest: String
    let architecture: String
    let promptTokens: Int
    let generatedTokens: [Int]
    let text: String
    let finishReason: String
    let timeToFirstTokenSeconds: Double
    let prefillTokensPerSecond: Double
    let decodeTokensPerSecond: Double
    let activationFramesSent: Int
    let activationBytesSent: Int
    let activationBytesReceived: Int
    let nodes: [Node]
    var reference: Reference?
    /// Row 2178: what the head did when the split ran below its own solo rate.
    var splitRevert: SplitRevert?
    /// Row 2178: the user-visible notice that the stages were dropped (also in `splitRevert`).
    var notice: String?
  }

  /// Row 2178: the split was dropped after a real measurement. The receipt this record belongs to
  /// was served by the head alone; `nodes` has one entry and `planDigest` is `"solo"`.
  struct SplitRevert: Codable, Sendable {
    let soloTokensPerSecond: Double
    let splitTokensPerSecond: Double
    let ratio: Double
    let threshold: Double
    /// `measured` (the head decoded it) or `declared` (the caller supplied `--solo-tokens-per-second`).
    let soloSource: String
    let comparedSplitTokens: Int
    let matchedSplitTokens: Int
    let notice: String
  }

  let options: Options

  /// Row 1278 (`--recover`): every placement, request outcome and recovery decision of one session.
  struct SessionReceipt: Codable, Sendable {
    struct Placement: Codable, Sendable {
      let generation: UInt64
      let planDigest: String
      let assignments: [DistributedPipelinePlan.Assignment]
      /// The lost peer whose recovery produced this placement; nil for the first placement.
      let replacedAfterLossOf: String?
    }

    struct Request: Codable, Sendable {
      let index: Int
      /// `completed`, `failed` (the request ran and was interrupted) or `refused` (not run).
      var outcome: String
      let placementGeneration: UInt64
      var code: String?
      var message: String?
      /// Tokens sampled before an interruption; they are reported, never resumed.
      var tokensBeforeFailure: Int?
      var receipt: Receipt?
    }

    struct Recovery: Codable, Sendable {
      let lostPeer: String
      let observedGeneration: UInt64
      /// `committed`, `unavailable` or `ignored`.
      let decision: String
      var reason: String?
      var proposedGeneration: UInt64?
      var proposedAssignments: [DistributedPipelinePlan.Assignment]?
      let durationSeconds: Double
    }

    let clusterID: String
    let modelDigest: String
    let architecture: String
    let livenessSeconds: Double
    var placements: [Placement] = []
    var requests: [Request] = []
    var recoveries: [Recovery] = []
    /// Row 2178: the head-only decode rate the split was compared with, and its source.
    var soloBaseline: SoloBaseline? = nil
    /// Row 2178: the split was dropped after the first completed split request.
    var splitRevert: Revert? = nil
    /// Row 2178: the user-visible notice (nil when the split was kept).
    var notice: String? = nil
  }

  /// Row 2178: one head-only baseline measurement, or why it could not be taken.
  struct SoloBaseline: Codable, Sendable {
    let source: String
    var tokensPerSecond: Double? = nil
    var tokens: Int? = nil
    var loadSeconds: Double? = nil
    var unavailable: String? = nil
  }

  /// Row 2178: the split-versus-solo decision of a session.
  struct Revert: Codable, Sendable {
    let requestIndex: Int
    let soloTokensPerSecond: Double
    let splitTokensPerSecond: Double
    let ratio: Double
    let threshold: Double
    let soloSource: String
    let comparedSplitTokens: Int
    let matchedSplitTokens: Int
    let notice: String
  }

  /// A worker whose link closed, failed, refused or missed the liveness window.
  struct PeerLost: Error, CustomStringConvertible {
    let nodeID: String
    let failure: CoreFailure
    var description: String { failure.message }
  }

  private final class Worker {
    let peer: Peer
    var rank: Int
    let link: DistributedPipelineLink
    var ack: DistributedPipelineEnvelope.Ack?
    init(peer: Peer, rank: Int, link: DistributedPipelineLink) {
      self.peer = peer
      self.rank = rank
      self.link = link
    }
  }

  /// One coordinator session: the current placement (plan, generation, worker links and this
  /// node's stage). Requests run one at a time on the committed placement.
  private final class Session {
    let options: Options
    let configuration: DistributedQwen3StageConfiguration
    let manifest: DistributedPipelineModelManifest
    var plan: DistributedPipelinePlan
    var placementGeneration: UInt64 = 1
    var workers: [Worker] = []
    var stage: DistributedQwen3Stage?
    var ownLoadedBytes: UInt64 = 0
    var ownLoadSeconds: Double = 0
    var tokenizer: (any MLXLMCommon.Tokenizer)?
    /// Tokens sampled by the request that was running when a peer was lost.
    var interruptedTokens = 0
    /// Row 2178: the head-only server after a slow split was dropped.
    var solo: DistributedSoloSession?
    /// Row 2178: at most one decision per session, after the first completed split request.
    var revertDecisionMade = false

    /// Row 2178: whether requests are served by the head alone.
    var servingSolo: Bool { solo != nil }

    init(options: Options) throws {
      self.options = options
      configuration = try DistributedQwen3StageConfiguration.load(directory: options.modelDirectory)
      manifest = try DistributedPipelineModelManifest.load(directory: options.modelDirectory, configuration: configuration)
      let nodes = [DistributedPipelinePlan.Node(id: options.nodeID, layerCapacityBytes: options.layerCapacityBytes)]
        + options.peers.map { DistributedPipelinePlan.Node(id: $0.nodeID, layerCapacityBytes: $0.layerCapacityBytes) }
      do {
        plan = try DistributedPipelinePlan.make(modelDigest: manifest.digest, layerWeightBytes: manifest.layerWeightBytes, nodes: nodes)
      } catch {
        throw CoreFailure(code: "resource_pressure", message: "No contiguous layer plan fits the declared capacities (\(error)).")
      }
    }

    var receiveTimeout: Double {
      options.recover ? min(options.activationTimeoutSeconds, options.livenessSeconds) : options.activationTimeoutSeconds
    }

    func close() {
      for worker in workers { worker.link.close() }
      solo = nil
    }

    /// Row 2178: the head-only baseline. A declared rate is recorded as `declared`; otherwise the
    /// head loads the whole checkpoint, decodes `tokens` tokens on the first prompt and releases it.
    /// A failure is recorded, never turned into a revert: a split is kept unless a real measurement
    /// says it is slow.
    func measureBaseline(prompt: String, tokens: Int) async -> SoloBaseline {
      if let declared = options.soloTokensPerSecond {
        return SoloBaseline(source: "declared", tokensPerSecond: declared)
      }
      // Diagnostic fault injection for the row's own test: prove that an unusable baseline never
      // drops a working split without needing a checkpoint the head cannot load. `getenv` is read
      // per call so a test can set it after the process started.
      if let raw = getenv("ORVLET_PIPELINE_SOLO_BASELINE"), String(cString: raw) == "unavailable" {
        return SoloBaseline(source: "measured",
          unavailable: "forced unavailable by ORVLET_PIPELINE_SOLO_BASELINE")
      }
      do {
        let measurement = try await DistributedSoloSession.load(directory: options.modelDirectory,
          maxTokens: max(tokens, 2), chat: options.chat)
        let result = try await measurement.generate(prompt: prompt)
        var baseline = SoloBaseline(source: "measured", tokensPerSecond: result.decodeTokensPerSecond,
          tokens: result.generatedTokens.count, loadSeconds: measurement.loadSeconds)
        if result.generatedTokens.count < 2 || result.decodeTokensPerSecond <= 0 {
          baseline.tokensPerSecond = nil
          baseline.unavailable = "the head-only decode emitted fewer than two tokens"
        }
        return baseline
      } catch {
        return SoloBaseline(source: "measured", unavailable: describePipelineError(error))
      }
    }

    /// Row 2178: drop the stages and load the whole checkpoint on the head. The decision was already
    /// made from a measurement; this only installs the head-only server.
    func revertToSolo() async throws {
      for worker in workers { worker.link.close() }
      workers = []
      stage = nil
      solo = try await DistributedSoloSession.load(directory: options.modelDirectory, maxTokens: options.maxTokens,
        chat: options.chat)
    }

    /// Row 2178: one greedy request served by the head alone. `planDigest` is `"solo"` because no
    /// layer plan participated.
    func generateSolo(prompt: String) async throws -> Receipt {
      guard let solo else {
        throw CoreFailure(code: "unavailable_capability", message: "The head has no solo server.")
      }
      let result = try await solo.generate(prompt: prompt)
      let total = manifest.layerWeightBytes.reduce(0, +)
      return Receipt(clusterID: options.clusterID, generationID: UUID().uuidString.lowercased(),
        modelDigest: manifest.digest, planDigest: "solo", architecture: DistributedQwen3StageConfiguration.supportedModelType,
        promptTokens: result.promptTokens, generatedTokens: result.generatedTokens, text: result.text,
        finishReason: result.finishReason, timeToFirstTokenSeconds: result.timeToFirstTokenSeconds,
        prefillTokensPerSecond: result.prefillTokensPerSecond, decodeTokensPerSecond: result.decodeTokensPerSecond,
        activationFramesSent: 0, activationBytesSent: 0, activationBytesReceived: 0,
        nodes: [.init(nodeID: options.nodeID, rank: 0, firstLayer: 0, endLayerExclusive: manifest.layerWeightBytes.count,
          loadedWeightBytes: total, loadSeconds: solo.loadSeconds, peakMemoryBytes: MLX.Memory.peakMemory)])
    }

    func progress(_ fields: [String: Any]) {
      guard let progress = options.progress,
        let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]) else { return }
      progress(String(decoding: data, as: UTF8.self))
    }

    /// Dials every peer and admits generation 1's plan before any prompt content exists.
    func connect() async throws {
      let interfaces = DistributedPlanLink.localInterfaces()
      let warnings = options.peers.flatMap { peer in
        DistributedPlanLink(label: "Peer \(peer.nodeID)", address: peer.host,
          interface: interfaces[peer.host]).warnings
      }
      progress(["event": "plan", "planDigest": plan.planDigest, "mtpEnabled": false, "linkWarnings": warnings])
      for (index, peer) in options.peers.enumerated() {
        let link = try await DistributedPipelineLink.connect(host: peer.host, port: peer.port, credential: options.credential,
          timeoutSeconds: options.connectTimeoutSeconds)
        workers.append(Worker(peer: peer, rank: index + 1, link: link))
      }
      let admission = try DistributedPipelineAdmission(plan: plan, clusterID: options.clusterID, generationID: "placement-1")
      for worker in workers {
        let ack = try await hello(worker, plan: plan, generation: placementGeneration)
        try await admission.acknowledge(nodeID: ack.nodeID, modelDigest: ack.modelDigest, planDigest: ack.planDigest)
      }
      try loadOwnStage()
      try await admission.begin()
      await admission.cancel(generationID: "placement-1")
    }

    /// Sends one hello and validates the worker's ack against `plan`'s assignment for it.
    func hello(_ worker: Worker, plan: DistributedPipelinePlan, generation: UInt64) async throws -> DistributedPipelineEnvelope.Ack {
      var hello = DistributedPipelineEnvelope.Hello(protocolVersion: DistributedPipelineEnvelope.protocolVersion,
        clusterID: options.clusterID, modelDigest: manifest.digest, plan: plan, workerNodeID: worker.peer.nodeID)
      if options.recover { hello.placementGeneration = generation }
      let reply: DistributedPipelineEnvelope = try await DistributedPipelineCoordinatorRow1113.attributingTimeout(to: worker.peer.nodeID, seconds: options.loadTimeoutSeconds,
        stop: { worker.link.close() }) {
        try await worker.link.send(.init(kind: .hello, hello: hello), timeoutSeconds: min(10, options.loadTimeoutSeconds))
        return try await worker.link.receive(timeoutSeconds: options.loadTimeoutSeconds).envelope
      }
      guard reply.kind == .ack, let ack = reply.ack else {
        throw CoreFailure(code: "peer_refused", message: "Peer \(worker.peer.nodeID) refused the plan: \(reply.error ?? reply.kind.rawValue)")
      }
      guard let rank = plan.rank(of: worker.peer.nodeID) else {
        throw CoreFailure(code: "peer_mismatch", message: "Peer \(worker.peer.nodeID) is not in the plan.")
      }
      let assignment = plan.assignments[rank]
      guard ack.nodeID == worker.peer.nodeID, ack.rank == rank, ack.firstLayer == assignment.firstLayer,
        ack.endLayerExclusive == assignment.endLayerExclusive else {
        throw CoreFailure(code: "peer_mismatch", message: "Peer \(worker.peer.nodeID) acknowledged a different layer range.")
      }
      worker.rank = rank
      worker.ack = ack
      return ack
    }

    func loadOwnStage() throws {
      let own = plan.assignments[0]
      let started = Date()
      stage = nil
      let next = try DistributedQwen3Stage(configuration: configuration, firstLayer: own.firstLayer,
        endLayerExclusive: own.endLayerExclusive, coordinator: true)
      ownLoadedBytes = try next.loadWeights(manifest: manifest)
      ownLoadSeconds = Date().timeIntervalSince(started)
      stage = next
    }

    func loadedTokenizer() async throws -> any MLXLMCommon.Tokenizer {
      if let tokenizer { return tokenizer }
      let loaded = try await NativeMLXTokenizerLoader().load(from: options.modelDirectory)
      tokenizer = loaded
      return loaded
    }

    /// Runs one request on the committed placement. A worker failure throws `PeerLost` after the
    /// generation was cancelled on every reachable worker; nothing is resumed.
    func generate(prompt: String) async throws -> Receipt {
      guard let stage else { throw CoreFailure(code: "unavailable_capability", message: "No placement is committed.") }
      let plan = self.plan
      let generationID = UUID().uuidString.lowercased()
      let admission = try DistributedPipelineAdmission(plan: plan, clusterID: options.clusterID, generationID: generationID)
      for worker in workers {
        guard let ack = worker.ack else { throw CoreFailure(code: "peer_mismatch", message: "Peer \(worker.peer.nodeID) is not admitted.") }
        try await admission.acknowledge(nodeID: ack.nodeID, modelDigest: ack.modelDigest, planDigest: ack.planDigest)
      }
      try await admission.begin()
      interruptedTokens = 0
      var generated: [Int] = []
      do {
        let tokenizer = try await loadedTokenizer()
        let promptTokens: [Int]
        if options.chat {
          promptTokens = try tokenizer.applyChatTemplate(messages: [["role": "user", "content": prompt]])
        } else {
          promptTokens = tokenizer.encode(text: prompt)
        }
        guard !promptTokens.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The prompt tokenized to nothing.") }

        for worker in workers {
          do {
            try await worker.link.send(.init(kind: .generationBegin, generationID: generationID), timeoutSeconds: 10)
          } catch {
            throw PeerLost(nodeID: worker.peer.nodeID, failure: CoreFailure(code: "peer_lost",
              message: "Peer \(worker.peer.nodeID) was lost: \(describePipelineError(error))"))
          }
        }
        progress(["event": "generation_started", "generationID": generationID, "placementGeneration": Int(placementGeneration)])
        MLX.Memory.peakMemory = 0
        var caches = stage.newCaches()
        var sequence: UInt64 = 1
        var framesSent = 0
        var bytesSent = 0
        var bytesReceived = 0
        let timeout = receiveTimeout
        let workers = self.workers

        func forward(_ tokens: [Int]) async throws -> MLXArray {
          var hidden = stage(stage.embed(MLXArray(tokens.map { Int32($0) })[.newAxis, .ellipsis]), caches: caches)
          eval(hidden)
          for worker in workers {
            let completed = plan.assignments[worker.rank - 1]
            let (shape, data) = DistributedPipelineActivations.payload(hidden)
            let header = DistributedActivationFrame.Header(clusterID: options.clusterID, generationID: generationID,
              modelDigest: plan.modelDigest, planDigest: plan.planDigest, sequence: sequence, fromRank: worker.rank - 1,
              toRank: worker.rank, firstLayer: completed.firstLayer, endLayerExclusive: completed.endLayerExclusive,
              dtype: try DistributedPipelineActivations.dtype(of: hidden), shape: shape, payloadByteCount: UInt64(data.count))
            let frame = DistributedActivationFrame(header: header, payload: data)
            try await admission.admit(frame)
            let reply: DistributedPipelineEnvelope
            let payload: Data
            do {
              try await worker.link.send(.init(kind: .activation, frame: header), payload: data, timeoutSeconds: timeout)
              (reply, payload) = try await worker.link.receive(timeoutSeconds: timeout)
            } catch {
              throw PeerLost(nodeID: worker.peer.nodeID, failure: CoreFailure(code: "peer_lost",
                message: "Peer \(worker.peer.nodeID) was lost: \(describePipelineError(error))"))
            }
            framesSent += 1
            bytesSent += data.count
            guard reply.kind == .output, let output = reply.frame else {
              throw PeerLost(nodeID: worker.peer.nodeID, failure: CoreFailure(code: "peer_lost",
                message: "Peer \(worker.peer.nodeID) failed the generation: \(reply.error ?? reply.kind.rawValue)"))
            }
            guard output.generationID == generationID, output.clusterID == options.clusterID, output.sequence == sequence,
              output.fromRank == worker.rank, (worker.rank + 1 < plan.assignments.count ? plan.validates(output) : plan.validatesOutput(output))
            else { throw CoreFailure(code: "peer_mismatch", message: "Peer \(worker.peer.nodeID) returned a misrouted activation.") }
            let returned = try reply.activationFrame(payload: payload)
            bytesReceived += payload.count
            hidden = DistributedPipelineActivations.array(returned)
          }
          sequence += 1
          return hidden
        }

        let eos = Set([tokenizer.eosTokenId, tokenizer.unknownTokenId].compactMap { $0 })
        let prefillStarted = Date()
        var hidden = try await forward(promptTokens)
        var logitsByStep: [MLXArray] = []
        var finish = "length"
        func sample(_ hidden: MLXArray) -> Int {
          let logits = stage.logits(hidden[0..., (-1)..., 0...])
          let next = argMax(logits[0, -1, 0...]).item(Int.self)
          if options.reference { logitsByStep.append(logits[0, -1, 0...]) }
          return next
        }
        var next = sample(hidden)
        let firstTokenSeconds = Date().timeIntervalSince(prefillStarted)
        generated.append(next)
        interruptedTokens = generated.count
        progress(["event": "token", "generationID": generationID, "tokens": generated.count])
        let decodeStarted = Date()
        while generated.count < options.maxTokens, !eos.contains(next) {
          hidden = try await forward([next])
          next = sample(hidden)
          generated.append(next)
          interruptedTokens = generated.count
          progress(["event": "token", "generationID": generationID, "tokens": generated.count])
        }
        if eos.contains(next) { finish = "stop" }
        let decodeSeconds = Date().timeIntervalSince(decodeStarted)
        caches.removeAll()

        let own = plan.assignments[0]
        var nodeReceipts = [Receipt.Node(nodeID: options.nodeID, rank: 0, firstLayer: own.firstLayer,
          endLayerExclusive: own.endLayerExclusive, loadedWeightBytes: ownLoadedBytes, loadSeconds: ownLoadSeconds,
          peakMemoryBytes: MLX.Memory.peakMemory)]
        for worker in workers {
          let reply: DistributedPipelineEnvelope
          do {
            try await worker.link.send(.init(kind: .generationEnd, generationID: generationID), timeoutSeconds: 10)
            (reply, _) = try await worker.link.receive(timeoutSeconds: 30)
          } catch {
            throw PeerLost(nodeID: worker.peer.nodeID, failure: CoreFailure(code: "peer_lost",
              message: "Peer \(worker.peer.nodeID) was lost: \(describePipelineError(error))"))
          }
          guard reply.kind == .released, let released = reply.released, released.generationID == generationID,
            released.activationsAdmitted == UInt64(framesSent / workers.count) else {
            throw CoreFailure(code: "peer_mismatch", message: "Peer \(worker.peer.nodeID) did not release the generation.")
          }
          let ack = worker.ack!
          nodeReceipts.append(.init(nodeID: ack.nodeID, rank: ack.rank, firstLayer: ack.firstLayer,
            endLayerExclusive: ack.endLayerExclusive, loadedWeightBytes: ack.loadedWeightBytes, loadSeconds: ack.loadSeconds,
            peakMemoryBytes: released.peakMemoryBytes))
        }
        await admission.cancel(generationID: generationID)

        let decoded = generated.filter { !eos.contains($0) }
        var receipt = Receipt(clusterID: options.clusterID, generationID: generationID, modelDigest: manifest.digest,
          planDigest: plan.planDigest, architecture: DistributedQwen3StageConfiguration.supportedModelType,
          promptTokens: promptTokens.count, generatedTokens: generated, text: tokenizer.decode(tokenIds: decoded),
          finishReason: finish, timeToFirstTokenSeconds: firstTokenSeconds,
          prefillTokensPerSecond: Double(promptTokens.count) / max(firstTokenSeconds, 1e-9),
          decodeTokensPerSecond: generated.count > 1 ? Double(generated.count - 1) / max(decodeSeconds, 1e-9) : 0,
          activationFramesSent: framesSent, activationBytesSent: bytesSent, activationBytesReceived: bytesReceived,
          nodes: nodeReceipts)
        if options.reference {
          receipt.reference = try await DistributedPipelineCoordinatorRow1113.compareWithSingleNode(directory: options.modelDirectory,
            promptTokens: promptTokens, generated: generated, pipelineLogits: logitsByStep)
        }
        return receipt
      } catch {
        // Cancellation is generation-scoped and bounded. Without recovery a failed run closes every
        // link (row 1113). With recovery each reachable survivor releases this generation's caches and
        // keeps its link for a re-placement; a survivor that does not answer is lost too.
        let lost = (error as? PeerLost)?.nodeID
        for worker in workers {
          if !options.recover || worker.peer.nodeID == lost {
            try? await worker.link.send(.init(kind: .cancel, generationID: generationID), timeoutSeconds: 2)
            worker.link.close()
            continue
          }
          do {
            try await worker.link.send(.init(kind: .cancel, generationID: generationID), timeoutSeconds: 2)
            let (reply, _) = try await worker.link.receive(timeoutSeconds: 10)
            if reply.kind != .released { worker.link.close() }
          } catch {
            worker.link.close()
          }
        }
        await admission.cancel(generationID: generationID)
        throw error
      }
    }

    /// Row 1278: re-places the model over the survivors through the recovery actor. Returns the
    /// recorded decision; on `committed` the session's plan, generation and workers are replaced.
    func recover(lostPeer: String, coordinator recovery: DistributedShardRecoveryCoordinatorV153Row1278) async
      -> SessionReceipt.Recovery {
      let started = Date()
      let observed = placementGeneration
      let lostWorker = workers.first { $0.peer.nodeID == lostPeer }
      lostWorker?.link.close()
      var survivors = workers.filter { $0.peer.nodeID != lostPeer }
      var candidates = [DistributedShardRecoveryPolicyV153Row1278.Candidate(
        node: .init(id: options.nodeID, layerCapacityBytes: options.layerCapacityBytes),
        verifiedModelDigest: manifest.digest, isLive: true)]
      for worker in workers {
        candidates.append(.init(node: .init(id: worker.peer.nodeID, layerCapacityBytes: worker.peer.layerCapacityBytes),
          verifiedModelDigest: worker.ack?.modelDigest ?? "", isLive: worker.peer.nodeID != lostPeer))
      }
      candidates = candidates.filter { DistributedPipelinePlan.validDigest($0.verifiedModelDigest) }
      progress(["event": "peer_lost", "peer": lostPeer, "placementGeneration": Int(observed)])
      let decision = await recovery.peerTimedOut(peerID: lostPeer, observedGeneration: observed, candidates: candidates)
      func finish(_ decision: String, reason: String? = nil, proposed: DistributedShardRecoveryPolicyV153Row1278.Placement? = nil)
        -> SessionReceipt.Recovery {
        var record = SessionReceipt.Recovery(lostPeer: lostPeer, observedGeneration: observed, decision: decision,
          durationSeconds: Date().timeIntervalSince(started))
        record.reason = reason
        record.proposedGeneration = proposed?.generation
        record.proposedAssignments = proposed?.plan.assignments
        var fields: [String: Any] = ["event": "recovery_" + decision, "peer": lostPeer]
        if let reason { fields["reason"] = reason }
        if let proposed { fields["placementGeneration"] = Int(proposed.generation) }
        progress(fields)
        return record
      }
      switch decision {
      case .ignored(let reason):
        return finish("ignored", reason: String(describing: reason))
      case .unavailable(let reason):
        workers = []
        stage = nil
        for worker in survivors { worker.link.close() }
        return finish("unavailable", reason: String(describing: reason))
      case .proposed(let placement):
        progress(["event": "recovery_proposed", "placementGeneration": Int(placement.generation)])
        let next = placement.plan
        // Survivors whose link did not survive the cancel cannot take a range: the proposal fails closed.
        survivors.sort { (next.rank(of: $0.peer.nodeID) ?? Int.max) < (next.rank(of: $1.peer.nodeID) ?? Int.max) }
        guard next.assignments.first?.nodeID == options.nodeID,
          Set(next.assignments.dropFirst().map(\.nodeID)) == Set(survivors.map(\.peer.nodeID)) else {
          await recovery.rejectReady(peerID: next.assignments.first?.nodeID ?? options.nodeID, generation: placement.generation)
          workers = []
          stage = nil
          for worker in survivors { worker.link.close() }
          return finish("unavailable", reason: "peerRejected", proposed: placement)
        }
        do {
          plan = next
          try loadOwnStage()
          let own = next.assignments[0]
          var result = await recovery.acknowledgeReady(peerID: options.nodeID, generation: placement.generation,
            modelDigest: manifest.digest, planDigest: next.planDigest, firstLayer: own.firstLayer,
            endLayerExclusive: own.endLayerExclusive, loadedWeightBytes: own.weightBytes,
            layerCapacityBytes: options.layerCapacityBytes)
          for worker in survivors {
            let ack = try await hello(worker, plan: next, generation: placement.generation)
            guard ack.placementGeneration == placement.generation else {
              await recovery.rejectReady(peerID: worker.peer.nodeID, generation: placement.generation)
              throw CoreFailure(code: "peer_mismatch", message: "Peer \(worker.peer.nodeID) acknowledged another placement generation.")
            }
            result = await recovery.acknowledgeReady(peerID: worker.peer.nodeID, generation: placement.generation,
              modelDigest: ack.modelDigest, planDigest: ack.planDigest, firstLayer: ack.firstLayer,
              endLayerExclusive: ack.endLayerExclusive, loadedWeightBytes: ack.loadedWeightBytes,
              layerCapacityBytes: worker.peer.layerCapacityBytes)
            guard result != .rejected else {
              throw CoreFailure(code: "peer_mismatch", message: "Peer \(worker.peer.nodeID)'s readiness did not match its assignment.")
            }
          }
          guard result == .committed, case .available(let committed) = await recovery.status(),
            committed.generation == placement.generation else {
            throw CoreFailure(code: "peer_mismatch", message: "The replacement placement did not commit.")
          }
          workers = survivors
          placementGeneration = placement.generation
          return finish("committed", proposed: placement)
        } catch {
          if case .preparing = await recovery.status() {
            await recovery.rejectReady(peerID: options.nodeID, generation: placement.generation)
          }
          workers = []
          stage = nil
          for worker in survivors { worker.link.close() }
          return finish("unavailable", reason: describePipelineError(error), proposed: placement)
        }
      }
    }
  }

  func run() async throws -> Receipt {
    let session = try Session(options: options)
    defer { session.close() }
    do {
      try await session.connect()
      // Row 2178: the head measures (or is told) its own solo rate before the split serves, then one
      // request decides. A slow split is dropped and the same prompt is answered by the head alone.
      let baseline = options.revertSlowSplit
        ? await session.measureBaseline(prompt: options.prompt, tokens: options.soloBaselineTokens) : nil
      let split = try await session.generate(prompt: options.prompt)
      guard let baseline, baseline.unavailable == nil, let soloRate = baseline.tokensPerSecond else { return split }
      guard case .revert(let ratio) = DistributedSplitRevertPolicy.decision(solo: soloRate,
        split: split.decodeTokensPerSecond) else { return split }
      try await session.revertToSolo()
      return try await Self.revertedReceipt(session: session, prompt: options.prompt, split: split,
        baseline: baseline, soloRate: soloRate, ratio: ratio)
    } catch let lost as PeerLost {
      throw lost.failure
    }
  }

  /// Row 2178: the head-only answer that replaces a slow split's, with the measurement and the
  /// user-visible notice attached. The split's tokens are compared with the head's for evidence.
  private static func revertedReceipt(session: Session, prompt: String, split: Receipt,
    baseline: SoloBaseline, soloRate: Double, ratio: Double) async throws -> Receipt {
    let solo = try await session.generateSolo(prompt: prompt)
    let compared = min(split.generatedTokens.count, solo.generatedTokens.count)
    let matched = zip(split.generatedTokens.prefix(compared), solo.generatedTokens.prefix(compared))
      .filter { $0 == $1 }.count
    let notice = "The layer split decoded at \(Int((ratio * 100).rounded()))% of the head-only rate "
      + "(threshold \(Int((DistributedSplitRevertPolicy.threshold * 100).rounded()))%); the head dropped the "
      + "stages and served alone."
    session.progress(["event": "split_reverted", "soloTokensPerSecond": soloRate,
      "splitTokensPerSecond": split.decodeTokensPerSecond, "ratio": ratio,
      "threshold": DistributedSplitRevertPolicy.threshold, "comparedSplitTokens": compared,
      "matchedSplitTokens": matched])
    var receipt = solo
    receipt.splitRevert = .init(soloTokensPerSecond: soloRate, splitTokensPerSecond: split.decodeTokensPerSecond,
      ratio: ratio, threshold: DistributedSplitRevertPolicy.threshold, soloSource: baseline.source,
      comparedSplitTokens: compared, matchedSplitTokens: matched, notice: notice)
    receipt.notice = notice
    return receipt
  }

  /// Row 1278 (`--recover`): runs `prompts` in order on one session. A lost worker fails the running
  /// request visibly, then the session re-places the model over the survivors before the next request.
  func runSession(prompts: [String]) async throws -> SessionReceipt {
    let session = try Session(options: options)
    defer { session.close() }
    var receipt = SessionReceipt(clusterID: options.clusterID, modelDigest: session.manifest.digest,
      architecture: DistributedQwen3StageConfiguration.supportedModelType, livenessSeconds: options.livenessSeconds)
    try await session.connect()
    let approved = Set([options.nodeID] + options.peers.map(\.nodeID))
    let recovery = try DistributedShardRecoveryCoordinatorV153Row1278(initialPlacement: .init(generation: session.placementGeneration,
      approvedPeerIDs: approved, plan: session.plan), layerWeightBytes: session.manifest.layerWeightBytes)
    receipt.placements.append(.init(generation: session.placementGeneration, planDigest: session.plan.planDigest,
      assignments: session.plan.assignments, replacedAfterLossOf: nil))
    session.progress(["event": "placement_committed", "placementGeneration": 1])
    // Row 2178: one head-only baseline for the session, before the first split request is measured.
    let baseline = options.revertSlowSplit
      ? await session.measureBaseline(prompt: prompts.first ?? options.prompt, tokens: options.soloBaselineTokens) : nil
    receipt.soloBaseline = baseline
    if let baseline, baseline.unavailable == nil, let rate = baseline.tokensPerSecond {
      session.progress(["event": "solo_baseline", "source": baseline.source, "tokensPerSecond": rate,
        "tokens": baseline.tokens ?? 0])
    } else if let baseline {
      session.progress(["event": "solo_baseline_unavailable", "reason": baseline.unavailable ?? "unknown"])
    }
    var unavailable: String?
    for (index, prompt) in prompts.enumerated() {
      if let unavailable {
        var refused = SessionReceipt.Request(index: index, outcome: "refused", placementGeneration: session.placementGeneration)
        refused.code = "recovery_unavailable"
        refused.message = "Recovery is unavailable (\(unavailable)); the request was not run."
        receipt.requests.append(refused)
        continue
      }
      if session.servingSolo {
        // Row 2178: the split was already dropped; every later request is served by the head alone.
        var completed = SessionReceipt.Request(index: index, outcome: "completed", placementGeneration: session.placementGeneration)
        do {
          var served = try await session.generateSolo(prompt: prompt)
          if let revert = receipt.splitRevert {
            served.splitRevert = .init(soloTokensPerSecond: revert.soloTokensPerSecond,
              splitTokensPerSecond: revert.splitTokensPerSecond, ratio: revert.ratio,
              threshold: revert.threshold, soloSource: revert.soloSource,
              comparedSplitTokens: revert.comparedSplitTokens,
              matchedSplitTokens: revert.matchedSplitTokens, notice: revert.notice)
            served.notice = revert.notice
          }
          completed.receipt = served
        } catch {
          completed.outcome = "failed"
          completed.code = (error as? CoreFailure)?.code ?? "solo_failed"
          completed.message = describePipelineError(error)
        }
        receipt.requests.append(completed)
        continue
      }
      guard case .available(let current) = await recovery.status(), current.generation == session.placementGeneration else {
        unavailable = "no committed placement"
        var refused = SessionReceipt.Request(index: index, outcome: "refused", placementGeneration: session.placementGeneration)
        refused.code = "recovery_unavailable"
        refused.message = "No placement is committed; the request was not run."
        receipt.requests.append(refused)
        continue
      }
      let generation = session.placementGeneration
      do {
        var completed = SessionReceipt.Request(index: index, outcome: "completed", placementGeneration: generation)
        let split = try await session.generate(prompt: prompt)
        // Row 2178: after the first completed split request, compare its measured decode with the
        // head-only rate. Below 80% the stages are dropped and this prompt is answered by the head.
        if !session.revertDecisionMade, let baseline, baseline.unavailable == nil,
          let soloRate = baseline.tokensPerSecond {
          session.revertDecisionMade = true
          if case .revert(let ratio) = DistributedSplitRevertPolicy.decision(solo: soloRate,
            split: split.decodeTokensPerSecond) {
            try await session.revertToSolo()
            let solo = try await Self.revertedReceipt(session: session, prompt: prompt, split: split,
              baseline: baseline, soloRate: soloRate, ratio: ratio)
            receipt.splitRevert = Revert(requestIndex: index, soloTokensPerSecond: soloRate,
              splitTokensPerSecond: split.decodeTokensPerSecond, ratio: ratio,
              threshold: DistributedSplitRevertPolicy.threshold, soloSource: baseline.source,
              comparedSplitTokens: solo.splitRevert?.comparedSplitTokens ?? 0,
              matchedSplitTokens: solo.splitRevert?.matchedSplitTokens ?? 0,
              notice: solo.notice ?? "The head dropped the stages and served alone.")
            receipt.notice = solo.notice
            completed.receipt = solo
            receipt.requests.append(completed)
            continue
          }
        }
        completed.receipt = split
        receipt.requests.append(completed)
      } catch let lost as PeerLost {
        var failed = SessionReceipt.Request(index: index, outcome: "failed", placementGeneration: generation)
        failed.code = lost.failure.code
        failed.message = lost.failure.message
        failed.tokensBeforeFailure = session.interruptedTokens
        receipt.requests.append(failed)
        let decision = await session.recover(lostPeer: lost.nodeID, coordinator: recovery)
        receipt.recoveries.append(decision)
        if decision.decision == "committed" {
          receipt.placements.append(.init(generation: session.placementGeneration, planDigest: session.plan.planDigest,
            assignments: session.plan.assignments, replacedAfterLossOf: lost.nodeID))
        } else if decision.decision == "unavailable" {
          unavailable = decision.reason ?? "unavailable"
        }
      } catch {
        var failed = SessionReceipt.Request(index: index, outcome: "failed", placementGeneration: generation)
        failed.code = (error as? CoreFailure)?.code ?? "pipeline_failed"
        failed.message = describePipelineError(error)
        failed.tokensBeforeFailure = session.interruptedTokens
        receipt.requests.append(failed)
      }
    }
    return receipt
  }

  /// Teacher-forced single-node replay through mlx-swift-lm's own Qwen3 port on the same tokens.
  static func compareWithSingleNode(directory: URL, promptTokens: [Int], generated: [Int], pipelineLogits: [MLXArray]) async throws -> Receipt.Reference {
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    // Row 2400: evaluated tensors cross into the container's Sendable closure as mlx-swift's
    // immutable MaterializedArray snapshots; MLXArray itself is lazy and not Sendable.
    let pipeline = EngineMaterializedTensorsRow2400.snapshot(pipelineLogits.map { $0.asType(.float32) })
    let (matched, differences) = try await container.perform { context in
      let model = context.model
      let caches = try model.newCache(parameters: nil)
      var differences: [Double] = []
      var matched = 0
      var input = promptTokens
      for step in 0..<generated.count {
        let logits = model(MLXArray(input.map { Int32($0) })[.newAxis, .ellipsis], cache: caches)[0, -1, 0...].asType(.float32)
        let predicted = argMax(logits).item(Int.self)
        if predicted == generated[step] { matched += 1 }
        if step < pipeline.count {
          differences.append(Double(abs(logits - pipeline[step]).max().item(Float.self)))
        }
        input = [generated[step]]
      }
      return (matched, differences)
    }
    return .init(tokensCompared: generated.count, tokensMatched: matched,
      maximumLogitDifference: differences.max() ?? 0, maximumLogitDifferenceByStep: differences)
  }
}

/// Argument parsing and output for both roles. The receipt or status lines go to the real stdout;
/// the credential is read from a file, never from an argument.
enum EnginePipelineCommandRow1113 {
  static let workerUsage = "Usage: orvlet-engine pipeline-worker --model-dir <dir> --node-id <id> --cluster-id <id> --psk-file <file> --listen <ipv4>:<port>"
  static let runUsage = "Usage: orvlet-engine pipeline-run --model-dir <dir> --node-id <id> --cluster-id <id> --psk-file <file> --capacity <bytes> --peer <id>@<ipv4>:<port>@<capacityBytes> [--peer …] --prompt <text> [--max-tokens <n>] [--chat] [--reference] [--keep-split] [--solo-tokens-per-second <n>] [--recover [--liveness-seconds <s>] [--prompt <text> …]]"

  static func runWorker(_ arguments: [String], write: @escaping @Sendable (String) -> Void) -> Int32 {
    do {
      let values = try parse(arguments, usage: workerUsage)
      guard let modelDir = values["model-dir"], let nodeID = values["node-id"], let clusterID = values["cluster-id"],
        let pskFile = values["psk-file"], let listen = values["listen"] else {
        throw CoreFailure(code: "invalid_input", message: workerUsage)
      }
      let (host, port) = try hostPort(listen)
      let credential = try DistributedPipelineCredentialFile.read(path: pskFile, identity: clusterID)
      let worker = try DistributedPipelineWorkerRow1113(options: .init(modelDirectory: URL(fileURLWithPath: modelDir),
        nodeID: nodeID, clusterID: clusterID, listenHost: host, listenPort: port, credential: credential), write: write)
      _ = try worker.start()
      let stop = DispatchSemaphore(value: 0)
      let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
      signal(SIGTERM, SIG_IGN)
      source.setEventHandler { stop.signal() }
      source.resume()
      stop.wait()
      worker.stop()
      return 0
    } catch {
      write(failureJSON(error))
      return 1
    }
  }

  static func runCoordinator(_ arguments: [String], write: @escaping @Sendable (String) -> Void) async -> Int32 {
    do {
      let values = try parse(arguments, usage: runUsage, repeated: ["peer", "prompt"])
      guard let modelDir = values["model-dir"], let nodeID = values["node-id"], let clusterID = values["cluster-id"],
        let pskFile = values["psk-file"], let capacity = values["capacity"].flatMap(UInt64.init), let prompt = values["prompt"],
        let peerList = values["peer"], !peerList.isEmpty else {
        throw CoreFailure(code: "invalid_input", message: runUsage)
      }
      let peers = try peerList.split(separator: "\u{1F}").map { try peer(String($0)) }
      let maxTokens = values["max-tokens"].flatMap(Int.init) ?? 32
      guard (1...4096).contains(maxTokens) else { throw CoreFailure(code: "invalid_input", message: "--max-tokens must be 1 to 4096.") }
      var options = DistributedPipelineCoordinatorRow1113.Options(modelDirectory: URL(fileURLWithPath: modelDir), clusterID: clusterID,
        nodeID: nodeID, layerCapacityBytes: capacity, peers: peers,
        credential: try DistributedPipelineCredentialFile.read(path: pskFile, identity: clusterID), prompt: prompt, maxTokens: maxTokens)
      options.chat = values["chat"] != nil
      options.reference = values["reference"] != nil
      // Row 2178: a parity run asks whether the split reproduces the single-node graph, so it keeps
      // the split; every other run drops a split that measures below 80% of the head-only rate.
      options.revertSlowSplit = values["keep-split"] == nil && values["reference"] == nil
      if let declared = values["solo-tokens-per-second"] {
        guard let rate = Double(declared), rate.isFinite, rate > 0 else {
          throw CoreFailure(code: "invalid_input", message: "--solo-tokens-per-second must be a positive number.")
        }
        options.soloTokensPerSecond = rate
      }
      let prompts = prompt.split(separator: "\u{1F}", omittingEmptySubsequences: false).map(String.init)
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys, .prettyPrinted, .withoutEscapingSlashes]
      options.progress = { line in FileHandle.standardError.write(Data((line + "\n").utf8)) }
      if values["recover"] != nil {
        // Row 1278: a recovering session over every --prompt, progress lines on standard error.
        options.recover = true
        if let liveness = values["liveness-seconds"] {
          guard let seconds = Double(liveness), (1...600).contains(seconds) else {
            throw CoreFailure(code: "invalid_input", message: "--liveness-seconds must be 1 to 600.")
          }
          options.livenessSeconds = seconds
        }
        let receipt = try await DistributedPipelineCoordinatorRow1113(options: options).runSession(prompts: prompts)
        write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
        return receipt.requests.allSatisfy({ $0.outcome == "completed" }) ? 0 : 3
      }
      guard prompts.count == 1, values["liveness-seconds"] == nil else {
        throw CoreFailure(code: "invalid_input", message: "Several --prompt values and --liveness-seconds need --recover.")
      }
      let receipt = try await DistributedPipelineCoordinatorRow1113(options: options).run()
      write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
      return 0
    } catch {
      write(failureJSON(error))
      return 1
    }
  }

  static func failureJSON(_ error: Error) -> String {
    let code = (error as? CoreFailure)?.code ?? "pipeline_failed"
    let fields: [String: Any] = ["ok": false, "code": code, "message": describePipelineError(error)]
    return String(decoding: (try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys])) ?? Data(), as: UTF8.self)
  }

  /// `--key value` pairs and bare `--flag`s; repeated keys are joined with a unit separator.
  static func parse(_ arguments: [String], usage: String, repeated: Set<String> = []) throws -> [String: String] {
    var values: [String: String] = [:]
    var index = 0
    while index < arguments.count {
      let argument = arguments[index]
      guard argument.hasPrefix("--"), argument.count > 2 else { throw CoreFailure(code: "invalid_input", message: usage) }
      let key = String(argument.dropFirst(2))
      if index + 1 < arguments.count, !arguments[index + 1].hasPrefix("--") || key == "prompt" {
        let value = arguments[index + 1]
        if repeated.contains(key), let existing = values[key] { values[key] = existing + "\u{1F}" + value } else { values[key] = value }
        index += 2
      } else {
        values[key] = ""
        index += 1
      }
    }
    return values
  }

  static func hostPort(_ value: String) throws -> (String, UInt16) {
    let parts = value.split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count == 2, let port = UInt16(parts[1]), port >= 1024 else {
      throw CoreFailure(code: "invalid_input", message: "\(value) is not <ipv4>:<port> with a port of 1024 or more.")
    }
    return (String(parts[0]), port)
  }

  static func peer(_ value: String) throws -> DistributedPipelineCoordinatorRow1113.Peer {
    let parts = value.split(separator: "@", omittingEmptySubsequences: false)
    guard parts.count == 3, let capacity = UInt64(parts[2]), capacity > 0 else {
      throw CoreFailure(code: "invalid_input", message: "--peer needs <id>@<ipv4>:<port>@<capacityBytes>.")
    }
    let (host, port) = try hostPort(String(parts[1]))
    return .init(nodeID: String(parts[0]), host: host, port: port, layerCapacityBytes: capacity)
  }
}

func describePipelineError(_ error: Error) -> String {
  if let failure = error as? CoreFailure { return failure.message }
  return String(describing: error)
}
