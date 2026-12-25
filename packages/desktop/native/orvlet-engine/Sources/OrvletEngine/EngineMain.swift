// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Dispatch
import Foundation

/// The `orvlet-engine` process (specs/orvlet-engine.md, "Lifecycle").
public enum OrvletEngineMain {
  public static let version = "0.1.0"
  /// Long-context stability default (#3370): idle Metal residency refresh interval in milliseconds.
  public static let residencyRefreshEnvironmentKey = "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS"
  public static let defaultResidencyRefreshIntervalMs = "1000"
  /// How long the engine may take to stop after end of input or SIGTERM before it exits anyway.
  static let stopDeadlineSeconds = 3.0
  /// How long running requests may finish after a stop begins before they end with a terminal error frame (row 2264).
  static let drainSeconds = 1.0

  /// Pure-CPU helper resolving `MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS` with `1000` default when unset (#3370).
  public static func resolvedResidencyRefreshIntervalMs(environment: [String: String]) -> String {
    environment[residencyRefreshEnvironmentKey] ?? defaultResidencyRefreshIntervalMs
  }

  /// Sets `MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS=1000` in the process environment only when unset (#3370).
  @discardableResult
  public static func configureDefaultResidencyRefreshEnvironment() -> Bool {
    if getenv("MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS") == nil {
      return setenv("MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS", defaultResidencyRefreshIntervalMs, 0) == 0
    }
    return true
  }

  /// Starts the engine and returns; the caller then parks the main thread (`dispatchMain`).
  public static func start(arguments allArguments: [String] = CommandLine.arguments) {
    // The serving profile (row 3357) is fixed for the process and must reach MLX before it
    // initializes: `fast` may enable TF32, `exact` (the default) keeps full float32 below.
    do {
      EngineServingProfile.active = try EngineServingProfile.parse(arguments: Array(allArguments.dropFirst()))
    } catch {
      fail(LocalModelServer.message(for: error), status: 2)
    }
    var arguments = EngineServingProfile.removingFlag(from: allArguments)
    // Row 3454: `--strict-thinking` enables premature-EOS suppression inside unclosed `<think>`
    // spans across requests unless explicitly overridden per request.
    do {
      StrictThinkingEosGuard.processDefaultEnabled = try StrictThinkingEosGuard.parse(
        arguments: Array(arguments.dropFirst()))
    } catch {
      fail(LocalModelServer.message(for: error), status: 2)
    }
    arguments = StrictThinkingEosGuard.removingFlag(from: arguments)
    if !EngineServingProfile.active.configureProcessEnvironment() {
      fail("could not configure the fast serving profile before initializing MLX", status: 2)
    }
    // MLX caches this precision policy on first use. Keep an explicit process choice intact.
    if getenv("MLX_ENABLE_TF32") == nil, setenv("MLX_ENABLE_TF32", "0", 0) != 0 {
      fail("could not configure full float32 precision before initializing MLX", status: 2)
    }
    if !configureDefaultResidencyRefreshEnvironment() {
      fail("could not configure default Metal residency refresh interval before initializing MLX", status: 2)
    }
    signal(SIGPIPE, SIG_IGN)
    if arguments.count == 2, arguments[1] == "--validate-chat-template" { ChatTemplateValidation.worker() }
    if arguments.count > 1, arguments[1] == "profile-coreml" { runCoreMLProfile(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "coreml-artifact-check" {
      runCoreMLArtifactCheck(Array(arguments.dropFirst(2)))
    }
    if arguments.count > 1, arguments[1] == "metal-kernel" { runMetalKernel(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == EngineCustomMetalKernelSupervisor.workerArgument {
      runMetalKernelWorker(Array(arguments.dropFirst(2)))
    }
    if arguments.count > 1, arguments[1] == "bandwidth-reference" { runBandwidthReference(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "attention-op" { runBoundedAttention(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "ane-chat" { runANEChat(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "hybrid-ane-bench" { runHybridANEBench(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "tensor-bridge" { runTensorBridge(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "video-read" {
      VideoDocumentReader.start(Array(arguments.dropFirst(2)))
      return
    }
    if arguments.contains("--version") {
      print("orvlet-engine \(version)")
      exit(0)
    }
    if arguments.count > 1, arguments[1] == "bench" { runBench(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "vision-ask" { EngineVisionAskCommand.run(Array(arguments.dropFirst(2))) }
    // Row 2843: bare `chip-profile` prints the per-chip table this Mac resolves to, plus the whole
    // table with each row's source. Row 3010: with options (--brand ...) it evaluates the named
    // chip: profile, policy, tuned defaults and the Balanced power policy at each thermal state.
    if arguments.count > 1, arguments[1] == "chip-profile" {
      if arguments.count > 2 {
        exit(EngineChipProfileCommand.run(Array(arguments.dropFirst(2))) { print($0) })
      }
      let data = (try? JSONSerialization.data(withJSONObject: ChipTuning.report(), options: [.prettyPrinted, .sortedKeys]))
        ?? Data("{}".utf8)
      print(String(decoding: data, as: UTF8.self))
      exit(0)
    }
    if arguments.count > 1, arguments[1] == "quant-regression" { EngineRegressionCommands.run("quant-regression", Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "divergence-canary" { EngineRegressionCommands.run("divergence-canary", Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "kv-needle" { EngineRegressionCommands.run("kv-needle", Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "cluster-worker" { ClusterWorkerCommand.run(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "quantize" { runQuantize(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "imatrix" { runImatrix(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "compare" { runCompare(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "tensor-ranks" { runTensorRanks(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "quality" { runQuality(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "steering-direction" { runSteeringDirection(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "quantize-mlx" { runQuantizeMLX(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "ocr" {
      exit(EngineOCRCommand.run(Array(arguments.dropFirst(2))) { print($0) })
    }
    if arguments.count > 1, arguments[1] == "gemma4-ssd-budget" {
      exit(EngineGemma4BudgetCommand.run(Array(arguments.dropFirst(2))) { print($0) })
    }
    if arguments.count > 1, arguments[1] == "gemma4-pack" {
      exit(EngineGemma4PackCommand.run(Array(arguments.dropFirst(2))) { print($0) })
    }
    if arguments.count > 1, arguments[1] == "mtp-head-report" {
      exit(EngineMTPHeadCommand.run(Array(arguments.dropFirst(2))) { print($0) })
    }
    if arguments.count > 1, arguments[1] == "import-modelopt" {
      exit(EngineModelOptImportCommand.run(Array(arguments.dropFirst(2))) { print($0) })
    }
    if arguments.count > 1, arguments[1] == "lowbit-report" { runLowBitReport(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "expert-entropy-study" { runExpertEntropyStudy(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "convert-gguf-mlx" { runConvertGGUFToMLX(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "safetensors-slice" { runSafetensorsSlice(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "pipeline-worker" || arguments[1] == "pipeline-run" {
      runPipeline(role: arguments[1], Array(arguments.dropFirst(2)))
    }
    if arguments.count > 1, arguments[1] == "mlx-ring-check" || arguments[1] == "mlx-ring-generate" {
      runMLXRing(arguments[1], Array(arguments.dropFirst(2)))
    }
    if arguments.count > 1, ["mlx-tp-generate", "mlx-tp-serve"].contains(arguments[1]) {
      runMLXTensorParallel(Array(arguments.dropFirst(2)), serve: arguments[1] == "mlx-tp-serve")
    }
    if arguments.count > 1, arguments[1] == "mlx-ring-serve" { runMLXRingServe(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "diffusion-train" || arguments[1] == "diffusion-eval" {
      runDiffusionAdapter(arguments[1], Array(arguments.dropFirst(2)))
    }
    if arguments.count > 1, arguments[1] == "kernel-contract" { runKernelContract(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "lora-merge" { runLoRAMerge(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "lora-merge-check" { runLoRAMerge(Array(arguments.dropFirst(2)), check: true) }
    if arguments.count > 1, arguments[1] == "lora-concat" { runLoRAConcat(Array(arguments.dropFirst(2))) }
    if arguments.count > 1, arguments[1] == "deepseek-v41-inspect" { runDeepseekV41Inspect(Array(arguments.dropFirst(2))) }
    // stdout carries only control messages. Keep a private descriptor for them and point fd 1 at
    // stderr, so a library that prints cannot corrupt the protocol.
    let protocolFD = dup(STDOUT_FILENO)
    guard protocolFD >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else {
      fail("could not set up the control channel", status: 2)
    }
    let writer = ControlWriter(handle: FileHandle(fileDescriptor: protocolFD, closeOnDealloc: true))
    let reader = LineReader(handle: FileHandle.standardInput)

    // hello must arrive promptly; an engine nobody talks to exits.
    let helloReceived = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var helloLine: Data?
    Thread.detachNewThread {
      helloLine = try? reader.next()
      helloReceived.signal()
    }
    guard helloReceived.wait(timeout: .now() + EngineControl.helloTimeoutSeconds) == .success else {
      fail("no hello from the supervisor within \(Int(EngineControl.helloTimeoutSeconds)) s", status: 2)
    }
    guard let line = helloLine else { fail("control input closed before hello", status: 2) }
    let hello: EngineControl.Hello
    do { hello = try EngineControl.parseHello(line) } catch {
      fail(LocalModelServer.message(for: error), status: 2)
    }
    let options = hello.options ?? EngineOptions()
    // Row 2637: the image pixel ceiling in force from the first request; `configure` changes it live.
    if let pixels = options.imageMaxPixels, !EngineImageDesktopRange.isValid(pixels) {
      fail("imageMaxPixels must be from \(EngineImageDesktopRange.minimumPixels) to \(EngineImageDesktopRange.maximumPixels)", status: 2)
    }
    do { try EngineImageLimits.setModelPixels(options.imageMaxPixels ?? EngineImageLimits.defaultModelPixels) }
    catch { fail(LocalModelServer.message(for: error), status: 2) }
    let hardwareProfile = AppleSiliconHardwareProfile.detectCurrent()
    _ = hardwareProfile.applyRecommendedEnvironmentIfUnset()
    let effectiveWiredLimit = hardwareProfile.resolvedWiredLimitBytes(explicitOptionBytes: options.wiredLimitBytes)
    let governor = EngineGovernor()
    do {
      let controls = try EngineMLXMemoryControlsV153Row1186(
        memoryLimitBytes: options.memoryLimitBytes, cacheLimitBytes: options.cacheLimitBytes,
        wiredLimitBytes: effectiveWiredLimit)
      try controls.apply(to: governor)
    } catch {
      fail(LocalModelServer.message(for: error), status: 2)
    }
    // Local telemetry and the structured log (specs/orvlet-engine.md, "Engine monitor").
    let log = EngineLog(directory: options.stateDirectory.map {
      URL(fileURLWithPath: $0, isDirectory: true).appendingPathComponent("logs", isDirectory: true)
    })
    log.redact(hello.token)
    // Row 2659: the settings in effect, and any that cannot do anything, once per start.
    let effective = EngineEffectiveFlags.report(
      environment: ProcessInfo.processInfo.environment, residencyHeartbeatEnabled: options.residencyHeartbeat)
    log.info("engine.effective_flags", ["line": .string(effective.line)])
    for notice in effective.notices {
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] \(notice)\n".utf8))
      log.warn("engine.flag_notice", ["notice": .string(notice)])
    }
    // A setting another setting silently disables is refused: the start stops before ready (row 2659).
    if !effective.refusals.isEmpty {
      for refusal in effective.refusals {
        try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] \(refusal)\n".utf8))
        log.error("engine.flag_refused", ["refusal": .string(refusal)])
      }
      fail("refusing to start: " + effective.refusals.joined(separator: " "), status: 2)
    }
    // The bearer token also lives in an owner-only file and can be rotated without a restart (row 2284).
    let accessToken = try? EngineAccessToken(initial: hello.token, directory: options.stateDirectory.map { URL(fileURLWithPath: $0, isDirectory: true) })
    accessToken?.log = log
    EngineAccessToken.active = accessToken
    var rotatableSource: (@Sendable () -> String)?
    if let holder = accessToken { rotatableSource = { holder.current } }
    let tokenSource = rotatableSource
    let monitor = EngineMonitor(log: log, onActivity: { activity in
      writer.send(type: "event", key: "activity", value: activity, extra: ["event": "activity"])
    })
    let host = EngineModelHost(governor: governor, options: options) { status in
      monitor.observe(status)
      writer.send(type: "event", key: "status", value: status, extra: ["event": "status"])
    }
    monitor.attach(host)
    Task { await host.setCacheSaveFailureNotice { reason in
      log.warn("prompt_cache.save_failed", ["reason": .string(reason)])
    } }
    Task { await host.setStartupNotice { line in
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] \(line)\n".utf8))
      log.info("engine.option_inert", ["line": .string(line)])
    } }
    // Load events (specs/orvlet-engine-load-progress.md); the log keeps evictions and cancellations only.
    let loadProgressAttached = DispatchSemaphore(value: 0)
    Task {
      await host.setLoadProgressHandler { event in
        if event.phase == .evicting, let victim = event.evictedModel {
          log.info("model.evicted", ["model": .string(victim), "for": .string(event.model)])
        } else if event.phase == .cancelled {
          log.info("model.load_cancelled", ["model": .string(event.model)])
        }
        writer.send(type: "event", key: "loadProgress", value: event, extra: ["event": "loadProgress"])
      }
      loadProgressAttached.signal()
    }
    loadProgressAttached.wait()
    let hub = EngineHub(options: options, host: host, log: log) { downloads in
      writer.send(type: "event", key: "downloads", value: downloads, extra: ["event": "downloads"])
    }
    // Neural speech is installed only by the user's Download action (specs/neural-voice-synthesis.md).
    // Speaker diarization is installed only by the user's Download action
    // (specs/speakerkit-voiceprint-diarization-v153-row-1190.md).
    let speech = EngineSpeechHost(neural: EngineNeuralSpeech.make(options: options),
      qwen: EngineQwenASR(governor: governor, turns: host), diarization: EngineSpeakerDiarization.make(options: options),
      allowPersonalVoice: options.allowPersonalVoice)
    let reranker = NativeQwenReranker(governor: governor, turns: host)
    // Image generation (specs/orvlet-engine-images.md).
    let images = EngineImageHost(governor: governor, host: host, options: options)
    // A user-chosen Whisper checkpoint and Silero VAD model (specs/voice-silero-whisper-v153-row1124.md).
    let whisper = EngineWhisperHost(governor: governor, turns: host)
    let server = LocalModelServer(responder: host, port: 0, accessToken: hello.token, embeddingResponder: host, rerankResponder: reranker,
      transcriptionResponder: speech, speechResponder: speech, imageResponder: images, whisperResponder: whisper, diarizationResponder: speech, monitor: monitor,
      portCandidates: LocalModelServer.automaticLoopbackPortCandidates, stateDirectory: options.stateDirectory,
      backgroundTTLSeconds: options.backgroundResponseTTLSeconds.map { min(max($0, 60), 604_800) }
        ?? BackgroundResponseStore.defaultTTLSeconds,
      // Row 2017: API-wide compaction, also enabled per request with `orvlet_compaction`.
      compaction: EngineAPICompactionOptions(enabled: options.apiCompaction),
      // Row 2021: server-run research, also enabled per request with `orvlet_research`.
      research: EngineAPIResearchOptions(enabled: options.apiResearch, provider: options.researchProvider ?? "searxng",
        endpoint: options.researchEndpoint ?? "",
        allowLoopbackForTesting: ProcessInfo.processInfo.environment["ORVLET_ENGINE_RESEARCH_ALLOW_LOOPBACK"] == "1"),
      // Per-request metrics, only while a file is chosen in Settings (row 2268).
      onRequest: { record in EngineMetricsFile.append(record, to: await host.options.metricsFile) })
    server.accessTokenHolder = accessToken
    server.trustedOrigins = Set(options.trustedOrigins ?? [])
    EngineControlExtras.applyTrustedOrigins = { [server] origins in server.trustedOrigins = Set(origins) }
    server.engineLog = log
    let attached = DispatchSemaphore(value: 0)
    Task { await host.attachImages(images); attached.signal() }
    attached.wait()
    do { try server.start() } catch {
      fail("could not listen on 127.0.0.1: \(error)", status: 3)
    }
    guard let port = server.endpoint?.port else { fail("the listener reported no port", status: 3) }
    // The Host reads embedding tensors from a private shared-memory ring
    // (specs/orvlet-engine-tensor-ipc-row-1191.md). Without it the Host uses /v1/embeddings.
    let staleRings = TensorIPCRingV153.removeStaleDirectories()
    if staleRings > 0 { log.info("tensor_ipc.stale_removed", ["count": .int(staleRings)]) }
    let tensorRing: TensorIPCRingV153?
    do {
      let ring = try TensorIPCRingV153(port: port, token: hello.token, responder: host)
      ring.start()
      tensorRing = ring
    } catch {
      tensorRing = nil
      log.warn("tensor_ipc.unavailable", ["reason": .string(LocalModelServer.message(for: error))])
    }
    // LAN sharing listens only while the user shares (specs/orvlet-engine-lan-sharing.md).
    let lan = EngineLANSharing(upstreamPort: UInt16(port), upstreamToken: hello.token, responder: host,
      embeddingResponder: host, log: log, tokenSource: tokenSource)
    // API keys for other programs on this Mac listen only while a key is set (specs/orvlet-engine-api-keys.md).
    let apiKeys = EngineAPIKeyService(upstreamPort: UInt16(port), upstreamToken: hello.token, responder: host,
      embeddingResponder: host, log: log, onKeyUsed: { id in
        writer.send(["type": "event", "event": "keyUsed", "keyUsed": ["id": id]])
      }, tokenSource: tokenSource)
    // MCP tools through the API ask Main; the engine never runs a tool (specs/engine-api-mcp-tools.md).
    let toolBroker = EngineAPIToolBroker(send: { writer.send($0) })
    server.apiKeyTable = apiKeys.table
    server.apiToolBroker = toolBroker
    // Videos on the engine port are made by the desktop Host's media jobs, through Main (row 1630).
    let videoBroker = EngineAPIVideoBroker(send: { writer.send($0) })
    server.apiVideoBroker = videoBroker
    // Recall is opt-in (row 1702): no store exists unless --recall or the hello option asks for one.
    do {
      if let recall = try NativeRecallConfigurationRow1702.parse(arguments: arguments, options: options) {
        server.recall = try NativeRecallServiceRow1702(recall)
        log.info("recall.enabled", ["persistent": .bool(recall.directory != nil), "readOnly": .bool(recall.readOnly),
          "gib": .string(String(recall.gib))])
      }
    } catch {
      fail(LocalModelServer.message(for: error), status: 2)
    }
    server.apiGatewaySecret = apiKeys.gatewaySecret
    lan.gatewaySecret = apiKeys.gatewaySecret
    if let secret = apiKeys.gatewaySecret { log.redact(secret) }
    else { log.warn("apikeys.no_secret", ["reason": .string("the system's random generator failed; forwarded key ids are not trusted")]) }
    let stopper = Stopper(server: server, host: host, hub: hub, log: log, lan: lan, apiKeys: apiKeys, tensorRing: tensorRing)
    installSignalHandlers(stopper)
    writer.send([
      "type": "ready", "protocol": EngineControl.protocolVersion, "pid": Int(getpid()), "port": port,
      "version": version,
      "servingProfile": EngineServingProfile.active.rawValue,
      "mlxEnableTF32": ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] ?? "unset",
      "capabilities": ["openai-chat", "anthropic-messages", "embeddings", "transcription", "speech", "neural-speech", "mlx", "gguf",
        "prompt-reuse", "model-library", "prompt-cache-keys", "cache-slots", "reasoning-control", "parsers",
        "decisions", "lan-sharing", "responses", "token-utilities", "rerank", "presets", "draft-models", "benchmark", "quantization-matrix",
        "images", "adapters", "quantize", "quantize-mlx", "convert-gguf-mlx", "model-library-folders", "chat-template-editor", "api-keys", "agent-keys", "api-mcp-tools", "load-progress", "gguf-topology-tune",
        "recall", "thinking-budget-loop-guard", "kernel-contract", "lora-merge", "lora-concat", "deepseek-v41", "access-key-rotation", "draft-head-self-training"]
        + EngineControlExtras.capabilities + (tensorRing == nil ? [] : ["tensor-ipc"]),
    ])
    try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] \(version) listening on 127.0.0.1:\(port)\n".utf8))
    log.info("engine.started", ["version": .string(version), "port": .int(port), "pid": .int(Int(getpid()))])
    // Power modes and GPU capture (specs/orvlet-engine-power-and-diagnostics.md).
    EngineControlExtras.start(options: options, log: log) { event, value in
      writer.send(type: "event", key: event, value: value, extra: ["event": event])
    }
    let configureRegistry = EngineConfigureRequestRegistry()
    // Hidden weight clones a crashed load left behind (specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md).
    Task.detached(priority: .utility) {
      let removed = await host.removeStaleWeightMapClones()
      if !removed.isEmpty { log.info("weights.stale_clones_removed", ["count": .int(removed.count)]) }
    }
    // A mode change made while the engine was not running (specs/orvlet-engine-cache-and-reasoning.md,
    // "Encrypted cold snapshots"): remove the cold snapshots of the other mode. Cold snapshots
    // unused for 14 days are removed too (row 2234, "Cold snapshot expiry and backups").
    Task.detached(priority: .utility) {
      do { try await host.enforcePromptCacheTierMode() } catch { log.warn("prompt_cache.mode_wipe_failed") }
      await host.expireColdSnapshots()
    }

    Thread.detachNewThread {
      while true {
        let next: Data?
        do { next = try reader.next() } catch is LineReader.Oversized {
          // One message too long is refused alone; the engine keeps serving.
          writer.send(["type": "error", "error": ["code": "protocol", "message": "A control message exceeded 64 KiB and was refused."]])
          continue
        } catch {
          try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] \(LocalModelServer.message(for: error))\n".utf8))
          next = nil
        }
        guard let next else { break }
        do {
          let request = try EngineControl.parseRequest(next)
          let operation = request.method == "configure" ? configureRegistry.begin(requestID: request.id) : nil
          if request.method == "configure", operation == nil {
            writer.send(["type": "response", "id": request.id, "ok": false,
              "error": ["code": "duplicate_configure_request", "message": "The configure request id is already active or awaiting acknowledgement."]])
            continue
          }
          let task = Task {
            await handle(request, host: host, hub: hub, writer: writer, stopper: stopper, monitor: monitor,
              lan: lan, apiKeys: apiKeys, toolBroker: toolBroker, videoBroker: videoBroker, speech: speech,
              configureRegistry: configureRegistry, configureOperation: operation)
          }
          operation?.attach(task)
        } catch {
          writer.send(["type": "error", "error": ["code": "protocol", "message": LocalModelServer.message(for: error)]])
        }
      }
      stopper.stop(reason: "control input closed")
    }
  }

  static func handle(_ request: EngineControl.Request, host: EngineModelHost, hub: EngineHub, writer: ControlWriter,
    stopper: Stopper, monitor: EngineMonitor? = nil, lan: EngineLANSharing? = nil, apiKeys: EngineAPIKeyService? = nil,
    toolBroker: EngineAPIToolBroker? = nil, videoBroker: EngineAPIVideoBroker? = nil, speech: EngineSpeechHost? = nil,
    configureRegistry: EngineConfigureRequestRegistry? = nil, configureOperation: EngineConfigureOperation? = nil) async {
    func reply<T: Encodable>(_ value: T) {
      writer.send(type: "response", key: "result", value: value, extra: ["id": request.id, "ok": true])
    }
    do {
      switch request.method {
      case "chatTemplate", "previewChatTemplate", "saveChatTemplate", "resetChatTemplate", "reloadChatTemplate":
        guard let model = request.params?.model, !model.isEmpty else {
          throw CoreFailure(code: "invalid_input", message: "Choose a model for the template editor.")
        }
        if request.method == "chatTemplate" { reply(try await host.chatTemplateView(model)) }
        else if request.method == "reloadChatTemplate" { reply(try await host.reloadChatTemplate(model)) }
        else {
          guard let edit = request.params?.templateEdit else {
            throw CoreFailure(code: "invalid_input", message: "A template edit needs its source, revision and base fingerprint.")
          }
          if request.method == "previewChatTemplate" { reply(try await host.previewChatTemplate(model, edit: edit)) }
          else { reply(try await host.saveChatTemplate(model, edit: edit, reset: request.method == "resetChatTemplate")) }
        }
      case "status":
        reply(await host.status())
      case "flintDrafter":
        guard request.params == nil else {
          throw CoreFailure(code: "invalid_input", message: "flintDrafter accepts no arguments.")
        }
        reply(await host.flintDrafterStatus())
      case "monitor":
        guard let monitor else { throw CoreFailure(code: "unavailable_capability", message: "This engine has no monitor.") }
        let limit = min(max(request.params?.logLimit ?? 200, 0), EngineLog.recentCapacity)
        let snapshot = await monitor.snapshot(logLimit: limit)
        if let status = snapshot.status { monitor.observe(status) }
        reply(snapshot)
      case "clearMLXBufferCache":
        guard request.params == nil else {
          throw CoreFailure(code: "invalid_input", message: "Buffer-cache clear accepts no arguments.")
        }
        reply(try await host.clearMLXBufferCache())
      case "resetDraftHeadSelfTraining":
        reply(try await host.resetDraftHeadSelfTraining(model: request.params?.model))
      case "bandwidthReference":
        // Row 1110's controlled reference read (specs/orvlet-engine-effective-bandwidth-v153-row-1110.md).
        guard request.params == nil else {
          throw CoreFailure(code: "invalid_input", message: "bandwidthReference accepts no arguments.")
        }
        reply(try await host.measureBandwidthReference())
      case "gpuCapture":
        // An MLX model only: a llama.cpp trace of one request can reach tens of gigabytes.
        if await host.status().model?.format.lowercased() == "gguf" {
          throw CoreFailure(code: "unsupported",
            message: "GPU capture records MLX models only, and a GGUF model is loaded. Load an MLX model and capture again.")
        }
        guard let result = try EngineControlExtras.handle(request) else {
          throw CoreFailure(code: "invalid_input", message: "Unknown control method \(request.method).")
        }
        reply(result)
      case "clearCache":
        // Clear cache on the Engine page (specs/orvlet-engine-cache-and-reasoning.md): all partitions,
        // or one by id. Never waits for a turn or loads anything.
        var partition: PromptCachePartition?
        if let id = request.params?.id {
          guard let named = PromptCachePartition(id: id) else {
            throw CoreFailure(code: "invalid_input", message: "A partition id is 'default' or 'pc-' followed by 16 hexadecimal characters.")
          }
          partition = named
        }
        let result = try await host.clearPromptCache(partition)
        writer.send(["type": "response", "id": request.id, "ok": true,
          "result": ["cleared": result.cleared, "tokens": result.tokens]])
      case "cancelConfigure":
        guard let configureRequestId = request.params?.configureRequestId,
          !configureRequestId.isEmpty, configureRequestId.utf8.count <= 128,
          let configureRegistry else {
          throw CoreFailure(code: "invalid_input", message: "cancelConfigure needs a valid configureRequestId.")
        }
        reply(await configureRegistry.cancel(requestID: configureRequestId))
      case "ackConfigureOutcome":
        guard let configureRequestId = request.params?.configureRequestId,
          !configureRequestId.isEmpty, configureRequestId.utf8.count <= 128,
          let configureRegistry else {
          throw CoreFailure(code: "invalid_input", message: "ackConfigureOutcome needs a valid configureRequestId.")
        }
        guard configureRegistry.acknowledge(requestID: configureRequestId) else {
          throw CoreFailure(code: "invalid_input", message: "The configure outcome is not ready for acknowledgement.")
        }
        reply(EngineConfigureAcknowledgement(configureRequestId: configureRequestId, acknowledged: true))
      case "listModels":
        reply(await host.models(refresh: request.params?.refresh ?? false))
      case "load":
        let residency = try EngineControl.loadResidency(request.params)
        let slotRole = try EngineControl.loadSlotRole(request.params)
        if let alias = try EngineControl.validatePresetLoad(request.params) {
          let table = await host.presetTable()
          let resolved = table.resolve(alias)
          guard resolved.alias != nil, let preset = table.preset(model: resolved.model, alias: alias) else {
            throw CoreFailure(code: "model_not_found", message: "No preset alias named '\(alias)'. Presets are in Settings → Local models → Orvlet Engine → Presets.")
          }
          if slotRole == .fimSidecar {
            let outcome = try await host.loadFIMSidecar(resolved.model, profile: preset.profile, alias: alias)
            reply(outcome.status)
          } else {
            reply(try await host.load(resolved.model, profile: preset.profile, alias: alias, residency: residency))
          }
          break
        }
        guard let model = request.params?.model, !model.isEmpty else {
          throw CoreFailure(code: "invalid_input", message: "load needs a model.")
        }
        let profile = try EngineControl.loadProfile(request.params)
        if slotRole == .fimSidecar {
          let outcome = try await host.loadFIMSidecar(model, profile: profile)
          reply(outcome.status)
        } else {
          reply(try await host.load(model, profile: profile, residency: residency))
        }
      case "unloadFIMSidecar":
        reply(try await host.unloadFIMSidecar())
      case "loadedModels":
        reply(await host.residentSlots())
      case "fusedDecodeSources":
        reply(try await host.fusedDecodeSources())
      case "unload":
        if let model = request.params?.model,
          model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.utf8.count > 2048 {
          throw CoreFailure(code: "invalid_input", message: "unload takes an optional model id.")
        }
        reply(try await host.unload(model: request.params?.model))
      case "cancelLoad":
        // Answered at once; the load holds the exclusive turn (specs/orvlet-engine-load-progress.md).
        let model = request.params?.model
        if let model, model.isEmpty || model.utf8.count > 2048 {
          throw CoreFailure(code: "invalid_input", message: "cancelLoad takes an optional model id.")
        }
        let result = await host.cancelLoad(model: model)
        var answer: [String: Any] = ["cancelled": result.cancelled]
        if let cancelled = result.model { answer["model"] = cancelled }
        writer.send(["type": "response", "id": request.id, "ok": true, "result": answer])
      case "samplingDefaults":
        guard let model = request.params?.model, !model.isEmpty else { throw CoreFailure(code: "invalid_input", message: "samplingDefaults needs a model.") }
        reply(try await host.samplingDefaults(model: model))
      case "tuneModel":
        reply(try await host.startModelTuning(model: request.params?.model, goal: request.params?.tuningGoal, budget: request.params?.tuningBudget))
      case "qualityRun":
        reply(try await host.runQualityCategory(model: request.params?.model, category: request.params?.qualityCategory, configJSON: request.params?.qualityConfig, maxTokensScale: request.params?.runs))
      case "qualitySearch":
        reply(try await host.searchQuality(model: request.params?.model, category: request.params?.qualityCategory,
          budgetSeconds: request.params?.qualityBudgetSeconds, repeats: request.params?.qualityRepeats,
          tolerance: request.params?.qualityTolerance, thinking: request.params?.qualityThinking,
          thinkingBudget: request.params?.qualityThinkingBudget, maxTokensScale: request.params?.runs))
      case "tuneStatus":
        reply(await host.modelTuning)
      case "tuneCancel":
        reply(["cancelled": await host.cancelModelTuning()])
      case "tuneResult":
        reply(try await host.modelTuningResult(model: request.params?.model))
      case "tuneHistory":
        reply(try await host.selfTuningHistory(model: request.params?.model))
      case "tuneAB":
        // Row 2763: one frozen-state A/B of a named candidate against the setting in force.
        reply(try await host.startSelfTuningAB(model: request.params?.model, candidate: request.params?.tuningCandidate))
      case "tuneCanary":
        reply(try await host.startSelfTuningCanary(model: request.params?.model))
      case "learnedResidency":
        // Row 2767: what was recorded for the loaded model and what its learned plan would do.
        reply(try await host.learnedResidencyStatus(model: request.params?.model))
      case "tuneApply":
        reply(try await host.applyModelTuning(model: request.params?.model, goal: request.params?.tuningGoal))
      case "tuneRevert":
        reply(try await host.revertModelTuning(model: request.params?.model))
      case "tuneMTPDepth":
        guard let value = request.params?.id, let id = UUID(uuidString: value),
          let model = request.params?.model, !model.isEmpty, model.utf8.count <= 2048 else {
          throw CoreFailure(code: "invalid_input", message: "tuneMTPDepth needs a UUID and the loaded model.")
        }
        var settings = EngineMTPDepthAutotuner.Settings()
        if let value = request.params?.promptTokens { settings.promptTokens = value }
        if let value = request.params?.maxTokens { settings.maxTokens = value }
        if let value = request.params?.runs { settings.runs = value }
        settings.includeInexactDepths = request.params?.includeInexactDepths
        reply(try await host.tuneMTPDepth(id: id, model: model, settings: settings))
      case "calibrateDraftTree":
        // specs/orvlet-engine-dynamic-draft-trees.md, "Calibration".
        guard let model = request.params?.model, !model.isEmpty, model.utf8.count <= 2048 else {
          throw CoreFailure(code: "invalid_input", message: "calibrateDraftTree needs the loaded model.")
        }
        var settings = NativeDraftTreeCalibration.Settings()
        if let value = request.params?.runs { settings.repeats = value }
        reply(try await host.calibrateDraftTree(model: model, settings: settings))
      case "tuneGGUFTopology":
        // specs/orvlet-engine-gguf-device-topology-v153-row-1275.md, "Recommend a layer map".
        guard let value = request.params?.id, let id = UUID(uuidString: value),
          let model = request.params?.model, !model.isEmpty, model.utf8.count <= 2048 else {
          throw CoreFailure(code: "invalid_input", message: "tuneGGUFTopology needs a UUID and the loaded model.")
        }
        var settings = EngineGGUFTopologyTuner.Settings()
        if let value = request.params?.promptTokens { settings.promptTokens = value }
        if let value = request.params?.maxTokens { settings.maxTokens = value }
        if let value = request.params?.runs { settings.runs = value }
        if let value = request.params?.metalBudgetBytes { settings.metalBudgetBytes = value }
        reply(try await host.tuneGGUFTopology(id: id, model: model, settings: settings))
      case "cancelGGUFTopology":
        guard let value = request.params?.id, let id = UUID(uuidString: value) else {
          throw CoreFailure(code: "invalid_input", message: "cancelGGUFTopology needs the sweep UUID.")
        }
        writer.send(["type": "response", "id": request.id, "ok": true,
          "result": ["cancelled": await host.cancelGGUFTopology(id: id)]])
      case "cancelMTPDepth":
        guard let value = request.params?.id, let id = UUID(uuidString: value) else {
          throw CoreFailure(code: "invalid_input", message: "cancelMTPDepth needs the sweep UUID.")
        }
        writer.send(["type": "response", "id": request.id, "ok": true,
          "result": ["cancelled": await host.cancelMTPDepth(id: id)]])
      case "benchmark":
        // specs/orvlet-engine-runtime-parity.md, "Benchmark"; the receipt is saved in the engine's folder.
        var settings = EngineBenchmark.Settings()
        if let value = request.params?.promptTokens { settings.promptTokens = value }
        if let value = request.params?.maxTokens { settings.maxTokens = value }
        if let value = request.params?.runs { settings.runs = value }
        if let value = request.params?.followUp { settings.followUp = value }
        if let value = request.params?.pairs { settings.pairs = value }
        if let value = request.params?.workload { settings.workload = value }
        if let value = request.params?.cancelAfterChunks { settings.cancelAfterChunks = value }
        if let value = request.params?.producerFaultAfterTokens { settings.producerFaultAfterTokens = value }
        if let value = request.params?.qualificationTokenIDs { settings.qualificationTokenIDs = value }
        if let ids = request.params?.qualificationInputTokenIDs {
          if let count = request.params?.promptTokens, count != ids.count {
            throw EngineBenchmark.invalid("promptTokens must match the literal input count.")
          }
          settings.qualificationInputTokenIDs = ids
          settings.promptTokens = ids.count
        }
        var calibration: (HubModelDetails, EnginePlanMeasurements.Snapshot)?
        if let target = request.params?.planCalibration {
          try target.validate()
          guard settings == EngineBenchmark.Settings() else { throw EngineBenchmark.invalid("Plan calibration uses the standard benchmark workload only.") }
          let details = try await hub.details(source: target.source, repository: target.repository, format: "mlx", card: true, revision: target.revision)
          calibration = (details, try await host.preparePlanCalibration(target: details, model: request.params?.model))
        }
        var receipt = try await EngineBenchmark.run(host: host, model: request.params?.model, settings: settings)
        if let (details, snapshot) = calibration { receipt.planCalibration = try await host.calibratePlan(receipt: receipt, target: details, snapshot: snapshot) }
        if let directory = await host.options.stateDirectory {
          let completed = receipt
          receipt.receiptPath = try await Task.detached(priority: .utility) { try EngineBenchmark.save(completed, stateDirectory: directory).path }.value
        }
        reply(receipt)
      case "quantizationMatrix":
        // specs/quantization-matrix-v153-row-1097.md; the receipt is saved next to benchmark receipts.
        guard let ids = request.params?.modelIds, request.params?.model == nil else {
          throw EngineBenchmark.invalid("quantizationMatrix needs modelIds: one Q4_K_M, one Q8_0 and one BF16 model.")
        }
        var settings = EngineBenchmark.Settings()
        if let value = request.params?.promptTokens { settings.promptTokens = value }
        if let value = request.params?.maxTokens { settings.maxTokens = value }
        if let value = request.params?.runs { settings.runs = value }
        var receipt = try await host.quantizationMatrix(modelIDs: ids, settings: settings,
          profile: try EngineControl.loadProfile(request.params))
        if let directory = await host.options.stateDirectory {
          receipt.receiptPath = try EngineModelHost.saveQuantizationMatrix(receipt, stateDirectory: directory).path
        }
        reply(receipt)
      case "configure":
        guard let configureOperation else {
          throw CoreFailure(code: "protocol", message: "The configure request was not registered.")
        }
        do {
          guard let options = request.params?.options else {
            throw CoreFailure(code: "invalid_input", message: "configure needs options.")
          }
          try await host.configure(options, request: configureOperation)
          await hub.configure(options)
          await speech?.setAllowPersonalVoice(options.allowPersonalVoice)
          EngineControlExtras.configure(options)
          configureOperation.finish(.completed(request.id, status: await host.status()))
        } catch {
          configureOperation.finish(configureOperation.outcomeForFailure(error))
        }
        guard let outcome = configureOperation.outcome else {
          throw CoreFailure(code: "protocol", message: "The configure request ended without a terminal outcome.")
        }
        reply(outcome)
      case "searchModels":
        let params = request.params
        reply(try await hub.search(source: params?.source ?? .huggingface, query: params?.query ?? "",
          format: params?.format ?? "mlx", author: params?.author, task: params?.task, sort: params?.sort))
      case "modelDetails":
        guard let repository = request.params?.repository else {
          throw CoreFailure(code: "invalid_input", message: "modelDetails needs a repository.")
        }
        var details = try await hub.details(source: request.params?.source ?? .huggingface, repository: repository,
          format: request.params?.format ?? "mlx", card: true, revision: request.params?.revision)
        let projection = await EnginePlanMeasurements.savedProjection(details: details, stateDirectory: await host.options.stateDirectory)
        details.measuredPlanSpeeds = projection.measured
        details.calibratedPlanSpeeds = projection.calibrated
        reply(details)
      case "listDownloads":
        reply(try await hub.downloads.list())
      case "startDownload":
        guard let repository = request.params?.repository else {
          throw CoreFailure(code: "invalid_input", message: "startDownload needs a repository.")
        }
        reply(try await hub.startDownload(source: request.params?.source ?? .huggingface, repository: repository,
          format: request.params?.format ?? "mlx", variant: request.params?.variant,
          acceptLicense: request.params?.acceptLicense, revision: request.params?.revision,
          withProjector: request.params?.withProjector == true, files: request.params?.files, acceptCompanionLicense: request.params?.acceptCompanionLicense, expectedRevision: request.params?.expectedRevision, runPlan: request.params?.runPlan))
      case "upgradeModel":
        guard let repository = request.params?.repository, let folder = request.params?.id else {
          throw CoreFailure(code: "invalid_input", message: "upgradeModel needs a repository and the installed folder name (id).")
        }
        reply(try await hub.upgradeModel(source: request.params?.source ?? .huggingface, repository: repository, folder: folder,
          format: request.params?.format ?? "mlx", revision: request.params?.revision, acceptCompanionLicense: request.params?.acceptCompanionLicense, expectedRevision: request.params?.expectedRevision))
      case "rollbackModel":
        guard let folder = request.params?.id else { throw CoreFailure(code: "invalid_input", message: "rollbackModel needs the installed folder name (id).") }
        reply(try await hub.rollbackModel(folder: folder))
      case "datasetsList":
        reply(try await hub.requireDatasets().list())
      case "datasetDownload":
        guard let repository = request.params?.repository else { throw CoreFailure(code: "invalid_input", message: "datasetDownload needs a repository.") }
        reply(try await hub.requireDatasets().download(repository: repository, revision: request.params?.revision, name: request.params?.datasetName))
      case "datasetImport":
        guard let path = request.params?.datasetPath, let name = request.params?.datasetName else {
          throw CoreFailure(code: "invalid_input", message: "datasetImport needs a file path and a name.")
        }
        reply(try await hub.requireDatasets().importFile(path: path, name: name))
      case "datasetSample":
        guard let name = request.params?.datasetName, let count = request.params?.sampleCount else {
          throw CoreFailure(code: "invalid_input", message: "datasetSample needs a name and a count.")
        }
        reply(try await hub.requireDatasets().sample(name: name, count: count, seed: request.params?.sampleSeed ?? 0))
      case "datasetDelete":
        guard let name = request.params?.datasetName else { throw CoreFailure(code: "invalid_input", message: "datasetDelete needs a name.") }
        try await hub.requireDatasets().delete(name)
        reply(try await hub.requireDatasets().list())
      case "pauseDownload":
        reply(try await hub.downloads.pause(try downloadID(request)))
      case "pauseAllDownloads":
        try await hub.downloads.pauseAll()
        reply(try await hub.downloads.list())
      case "resumeDownload":
        reply(try await hub.downloads.resume(try downloadID(request)))
      case "cancelDownload":
        reply(try await hub.downloads.cancel(try downloadID(request)))
      case "removeDownload":
        reply(try await hub.downloads.remove(try downloadID(request)))
      case "modelSignature":
        guard let model = request.params?.model else { throw ModelArtifactSignature.invalid("Choose a model to inspect its signature.") }
        reply(try await host.modelSignature(model, fingerprint: request.params?.signatureFingerprint, decision: request.params?.signatureDecision))
      case "deleteModel":
        guard let model = request.params?.model, !model.isEmpty else {
          throw CoreFailure(code: "invalid_input", message: "deleteModel needs a model.")
        }
        reply(try await hub.deleteModel(model))
      case "lanSharingStart", "lanSharingStop", "lanSharingStatus", "lanSharingPasskeySessions":
        guard let lan else { throw CoreFailure(code: "unavailable_capability", message: "This engine cannot share on the network.") }
        switch request.method {
        case "lanSharingStart":
          guard let parameters = request.params?.lan else {
            throw CoreFailure(code: "invalid_input", message: "lanSharingStart needs lan settings.")
          }
          reply(try lan.start(parameters))
        case "lanSharingPasskeySessions":
          guard let parameters = request.params?.lanPasskey else {
            throw CoreFailure(code: "invalid_input", message: "lanSharingPasskeySessions needs lanPasskey.")
          }
          reply(try lan.updatePasskeySessions(parameters))
        case "lanSharingStop": reply(lan.stop())
        default: reply(lan.status())
        }
      case "apiVideosResult":
        guard let videoBroker, let result = request.params?.apiVideosResult else {
          throw CoreFailure(code: "invalid_input", message: "apiVideosResult needs apiVideosResult.")
        }
        videoBroker.resolve(result)
        writer.send(["type": "response", "id": request.id, "ok": true, "result": [:]])
      case "apiToolsResult":
        guard let toolBroker, let result = request.params?.apiToolsResult else {
          throw CoreFailure(code: "invalid_input", message: "apiToolsResult needs apiToolsResult.")
        }
        toolBroker.resolve(result)
        writer.send(["type": "response", "id": request.id, "ok": true, "result": [:]])
      case "apiKeysSet", "agentKeysSet", "apiKeysStatus", "agentKeysStatus":
        guard let apiKeys else { throw CoreFailure(code: "unavailable_capability", message: "This engine has no API keys.") }
        switch request.method {
        case "apiKeysSet":
          guard let parameters = request.params?.apiKeys else { throw CoreFailure(code: "invalid_input", message: "apiKeysSet needs apiKeys.") }
          reply(try apiKeys.setNamed(parameters))
        case "agentKeysSet":
          guard let parameters = request.params?.agentKeys else { throw CoreFailure(code: "invalid_input", message: "agentKeysSet needs agentKeys.") }
          reply(try apiKeys.setAgent(parameters))
        default: reply(apiKeys.status())
        }
      case "promptCacheKeySet":
        // The cold-tier sealing key (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold
        // snapshots"): kept in memory only; absent or null drops it. Never logged or echoed.
        var key: PromptCacheSealingKey?
        if let parameter = request.params?.promptCacheKey {
          guard let parsed = PromptCacheSealingKey(keyId: parameter.keyId, base64Key: parameter.key) else {
            throw CoreFailure(code: "invalid_input", message: "promptCacheKey needs a 16-character hexadecimal keyId and a 32-byte base64 key.")
          }
          key = parsed
        }
        try await host.setPromptCacheSealingKey(key)
        reply(await host.promptCacheEncryptionStatus)
      case "flintCheckpoints":
        // Row 2161: the loaded Flint model's retained prefill checkpoints (Settings → Engine).
        guard let parameter = request.params?.flintCheckpoints else {
          guard let status = await host.flintCheckpointStatus() else {
            throw CoreFailure(code: "unavailable_capability", message: "The loaded model is not a Flint model, so it keeps no prefill checkpoints.")
          }
          reply(status)
          return
        }
        if let maximum = parameter.maximumCheckpoints, !(1...NativeFlintPrefixCheckpoints.defaultMaximumCheckpoints).contains(maximum) {
          throw CoreFailure(code: "invalid_input", message: "maximumCheckpoints must be between 1 and 64.")
        }
        if let cap = parameter.memoryCapBytes, cap > 64 << 30 {
          throw CoreFailure(code: "invalid_input", message: "memoryCapBytes must be at most 64 GiB.")
        }
        reply(try await host.configureFlintCheckpoints(enabled: parameter.enabled, maximumCheckpoints: parameter.maximumCheckpoints,
          memoryCapBytes: parameter.memoryCapBytes, clear: parameter.clear ?? false))
      case "requestFlow":
        // A recent request's measured flow (specs/orvlet-engine-request-flow-row-1591.md).
        guard let monitor else { throw CoreFailure(code: "unavailable_capability", message: "This engine has no monitor.") }
        guard let id = request.params?.requestId, UUID(uuidString: id) != nil else {
          throw CoreFailure(code: "invalid_input", message: "requestFlow needs a request id.")
        }
        guard let flow = monitor.metrics.flow(id: id) else {
          throw CoreFailure(code: "not_found", message: "The engine holds no measured flow for that request.")
        }
        reply(flow)
      case "rotateAccessToken":
        // A new bearer token (row 2284): the old one stops working at once, the engine's own gateways switch, and the
        // Host's tensor ring (derived from the old token) closes; embeddings then use /v1/embeddings.
        guard let holder = EngineAccessToken.active else {
          throw CoreFailure(code: "unavailable_capability", message: "This engine keeps no rotatable key.")
        }
        let next = try holder.rotate()
        stopper.closeTensorRing()
        writer.send(["type": "response", "id": request.id, "ok": true, "result": ["token": next]])
      case "shutdown":
        writer.send(["type": "response", "id": request.id, "ok": true, "result": [:]])
        stopper.stop(reason: "shutdown requested")
      default:
        guard let result = try EngineControlExtras.handle(request) else {
          throw CoreFailure(code: "invalid_input", message: "Unknown control method \(request.method).")
        }
        reply(result)
      }
    } catch {
      let code = (error as? CoreFailure)?.code ?? (error is CancellationError ? "cancelled" : "failed")
      writer.send(["type": "response", "id": request.id, "ok": false,
        "error": ["code": code, "message": LocalModelServer.message(for: error)]])
    }
  }

  /// `orvlet-engine bench …`: runs without the control channel and exits. The receipt goes to the real
  /// stdout; fd 1 points at stderr meanwhile, so a library that prints cannot corrupt it.
  static func runBench(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      status = await EngineBenchCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) }
      done.signal()
    }
    done.wait()
    exit(status)
  }

  /// `orvlet-engine steering-direction …` (row 2167): builds a single-slot Flint direction file from
  /// contrast chats. No control channel; the receipt goes to the real stdout.
  static func runSteeringDirection(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      status = await EngineSteeringDirectionCommand.run(arguments) { text in
        handle.write(Data((text + "\n").utf8))
      }
      done.signal()
    }
    done.wait()
    exit(status)
  }

  /// `orvlet-engine quantize …` (specs/train-and-export.md): like `bench`, no control channel; the
  /// receipt goes to the real stdout.
  static func runQuantize(_ arguments: [String]) -> Never {    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    exit(EngineQuantizeCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) })
  }

  /// `orvlet-engine quality …` (rows 2907-2919): the tuner's quality suite against any OpenAI-compatible server; no control channel.
  static func runQuality(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      status = await EngineQualityCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) }
      done.signal()
    }
    done.wait()
    exit(status)
  }

  /// `orvlet-engine imatrix …` (specs/orvlet-engine-imatrix-quantization-row-2805.md): like `quantize`, no control channel.
  static func runImatrix(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    exit(EngineImatrixCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) })
  }

  /// `orvlet-engine compare …` (row 2803): KL divergence and task score of a quantization against its reference; no control channel.
  static func runCompare(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    exit(EngineCompareCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) })
  }

  /// `orvlet-engine tensor-ranks …` (row 2803): per-tensor bit ranking from an importance matrix; no control channel.
  static func runTensorRanks(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    exit(EngineTensorRanksCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) })
  }

  /// `orvlet-engine safetensors-slice …` (specs/orvlet-engine-safetensors-loading-v153-row-1194.md):
  /// no control channel; the receipt goes to the real stdout.
  static func runSafetensorsSlice(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    exit(EngineSafetensorsSliceCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) })
  }

  /// `orvlet-engine pipeline-worker …` / `pipeline-run …`
  /// (specs/orvlet-engine-distributed-pipeline-v153-row-1113.md): no control channel; status lines
  /// and the receipt go to the real stdout. Nothing listens unless this explicit command starts it.
  static func runPipeline(role: String, _ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let write: @Sendable (String) -> Void = { text in handle.write(Data((text + "\n").utf8)) }
    if role == "pipeline-worker" { exit(EnginePipelineCommandRow1113.runWorker(arguments, write: write)) }
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      status = await EnginePipelineCommandRow1113.runCoordinator(arguments, write: write)
      done.signal()
    }
    done.wait()
    exit(status)
  }

  /// `orvlet-engine mlx-ring-check …` / `mlx-ring-generate …`
  /// (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md): no control channel; status
  /// lines and the receipt go to the real stdout. Nothing listens unless this explicit command runs.
  static func runMLXRing(_ command: String, _ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let write: @Sendable (String) -> Void = { text in handle.write(Data((text + "\n").utf8)) }
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      status = await EngineMLXRingCommandRow1187.run(command, arguments, write: write)
      done.signal()
    }
    done.wait()
    exit(status)
  }

  /// `orvlet-engine mlx-ring-serve …` (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md,
  /// "Ring API server"): a resident ring group; rank 0 serves the OpenAI-compatible API on 127.0.0.1
  /// once every rank has joined and loaded. Status lines go to the real stdout. The process ends with
  /// `_exit` (see `runMLXTensorParallel`): after a lost peer MLX's ring threads may still be blocked.
  static func runMLXRingServe(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let write: @Sendable (String) -> Void = { text in handle.write(Data((text + "\n").utf8)) }
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      status = await EngineMLXRingServeCommandRow1187.run(arguments, write: write)
      done.signal()
    }
    done.wait()
    fflush(nil)
    _exit(status)
  }

  /// Runs distributed generation or the Engine API on row 1633's authenticated ring.
  static func runMLXTensorParallel(_ arguments: [String], serve: Bool) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let write: @Sendable (String) -> Void = { text in handle.write(Data((text + "\n").utf8)) }
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      if serve {
        status = await EngineMLXTensorParallelServeCommandRow1633.run(arguments, write: write)
      } else {
        status = await EngineMLXTensorParallelCommandRow1633.run(arguments, write: write)
      }
      done.signal()
    }
    done.wait()
    // The receipt or failure line is already written (unbuffered). After a lost peer, MLX's ring
    // threads may still be blocked on a dead socket; running static destructors under them can
    // crash the process after the failure line, so the status is returned without them.
    fflush(nil)
    _exit(status)
  }

  /// `orvlet-engine diffusion-train …` / `diffusion-eval …` (specs/diffusion-adapter-training-row-1559.md):
  /// no control channel; the receipt goes to the real stdout and fd 1 points at stderr meanwhile.
  static func runDiffusionAdapter(_ command: String, _ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Thread.detachNewThread {
      let write = { (text: String) in handle.write(Data((text + "\n").utf8)) }
      status = command == "diffusion-train"
        ? EngineDiffusionAdapterCommandRow1559.runTrain(arguments, write: write)
        : EngineDiffusionAdapterCommandRow1559.runEval(arguments, write: write)
      done.signal()
    }
    done.wait()
    exit(status)
  }

  /// `orvlet-engine quantize-mlx …` (specs/train-and-export.md, "MLX quantize"): no control channel;
  /// the receipt goes to the real stdout.
  /// `orvlet-engine convert-gguf-mlx` (specs/vmlx-model-conversions.md): one JSON receipt on stdout.
  static func runConvertGGUFToMLX(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      status = await EngineGGUFToMLXCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) }
      done.signal()
    }
    done.wait()
    exit(status)
  }

  /// Row 1718: the entropy-coded expert pack study (specs/expert-pack-entropy-study-row1718.md).
  static func runExpertEntropyStudy(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let status = EngineExpertEntropyStudy.main(arguments) { text in handle.write(Data((text + "\n").utf8)) }
    exit(status)
  }

  static func runQuantizeMLX(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      status = await EngineMLXQuantizeCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) }
      done.signal()
    }
    done.wait()
    exit(status)
  }

  /// `orvlet-engine lowbit-report …` (specs/low-bit-mlx-1bit-ternary-row-1971.md): like `bench`,
  /// no control channel; the JSON receipt goes to the real stdout.
  static func runLowBitReport(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      status = await EngineLowBitReportCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) }
      done.signal()
    }
    done.wait()
    exit(status)
  }

  /// One-shot Core ML profiling uses the existing command and the real stdout receipt descriptor.
  static func runCoreMLProfile(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      status = await EngineCoreMLProfileCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) }
      done.signal()
    }
    done.wait()
    exit(status)
  }

  static func runCoreMLArtifactCheck(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      status = await EngineCoreMLArtifactCheckCommand.run(arguments) { data in handle.write(data) }
      done.signal()
    }
    done.wait()
    exit(status)
  }

  /// `orvlet-engine bandwidth-reference`: row 1110's controlled reference read, without the control
  /// channel; the receipt goes to the real stdout.
  static func runBandwidthReference(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    exit(EngineBandwidthReferenceCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) })
  }

  /// `orvlet-engine attention-op`: row 1195's bounded attention operator; the receipt goes to the
  /// real stdout. SIGINT/SIGTERM request cancellation before the next chunk.
  static func runBoundedAttention(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    var sources: [DispatchSourceSignal] = []
    for number in [SIGINT, SIGTERM] {
      signal(number, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
      source.setEventHandler { EngineBoundedAttentionCommand.cancelRequested.store(true, ordering: .relaxed) }
      source.resume()
      sources.append(source)
    }
    let status = EngineBoundedAttentionCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) }
    sources.forEach { $0.cancel() }
    exit(status)
  }

  /// `orvlet-engine ane-chat`: row 2523's Neural Engine chat for converted dense Qwen3; one JSON receipt on stdout.
  static func runANEChat(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    exit(EngineANEChatCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) })
  }

  /// `orvlet-engine hybrid-ane-bench`: reproducible synthetic A/B benchmark for the hybrid ANE+GPU pipeline.
  static func runHybridANEBench(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    exit(EngineHybridANEBenchCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) })
  }

  /// Apple tensor bridge measurement (specs/orvlet-engine-apple-tensor-bridge.md): one JSON receipt.
  static func runTensorBridge(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    exit(EngineAppleTensorBridgeCommand.run(arguments) { text in handle.write(Data((text + "\n").utf8)) })
  }

  /// Inline Metal is an explicit stdin developer command, outside the persistent inference Host.
  /// This process validates and supervises; a separate worker compiles and runs the kernel.
  static func runMetalKernel(_ arguments: [String]) -> Never {
    guard arguments.isEmpty else { fail("usage: orvlet-engine metal-kernel < request.json", status: 2) }
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let supervisor = EngineCustomMetalKernelSupervisor(
      executable: Bundle.main.executableURL ?? URL(fileURLWithPath: CommandLine.arguments[0]))
    var sources: [DispatchSourceSignal] = []
    for number in [SIGINT, SIGTERM] {
      signal(number, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
      source.setEventHandler { supervisor.cancel() }
      source.resume()
      sources.append(source)
    }
    let status = supervisor.run(input: .standardInput, output: handle, errorOutput: .standardError)
    sources.forEach { $0.cancel() }
    exit(status)
  }

  /// The supervised kernel process. It reads the request the supervisor already validated.
  ///
  /// It never outlives its supervisor: a kqueue process source on the parent (NOTE_EXIT) ends the
  /// worker as soon as the supervisor exits for any reason, including SIGKILL. It also enforces the
  /// request deadline itself, one second after the supervisor's, so an endless kernel stops even if
  /// the supervisor cannot.
  static func runMetalKernelWorker(_ arguments: [String]) -> Never {
    guard arguments.isEmpty else { fail("usage: orvlet-engine metal-kernel < request.json", status: 2) }
    let parent = getppid()
    let parentExit = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .global())
    parentExit.setEventHandler { _exit(EngineCustomMetalKernelSupervisor.cancelledStatus) }
    parentExit.resume()
    // The supervisor may have died before the watch was armed; then this process was reparented.
    if parent <= 1 || getppid() != parent { _exit(EngineCustomMetalKernelSupervisor.cancelledStatus) }
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let status = withExtendedLifetime(parentExit) {
      EngineCustomMetalKernel.run(output: handle) { request in
        let milliseconds = (request.timeoutMilliseconds ?? EngineCustomMetalKernel.defaultTimeoutMilliseconds)
          + EngineCustomMetalKernelSupervisor.workerDeadlineGraceMilliseconds
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(milliseconds)) {
          FileHandle.standardError.write(Data("orvlet-engine metal-kernel: The kernel exceeded its deadline; the worker stopped itself.\n".utf8))
          _exit(EngineCustomMetalKernelSupervisor.timeoutStatus)
        }
      }
    }
    exit(status)
  }

  static func downloadID(_ request: EngineControl.Request) throws -> String {
    guard let id = request.params?.id, !id.isEmpty, id.utf8.count <= 64 else {
      throw CoreFailure(code: "invalid_input", message: "Name the download.")
    }
    return id
  }

  static func installSignalHandlers(_ stopper: Stopper) {
    for number in [SIGTERM, SIGINT, SIGHUP] {
      signal(number, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
      source.setEventHandler { stopper.stop(reason: "signal \(number)") }
      source.resume()
      stopper.retain(source)
    }
  }

  /// `orvlet-engine kernel-contract [--json] [--tamper-control]` (row 1704): the five-gate contract
  /// over the engine's registered Metal kernels and the planted controls. Exit 1 when any registered
  /// kernel fails a gate or any control passes the gate it must fail.
  static func runKernelContract(_ arguments: [String]) -> Never {
    let unknown = arguments.filter { !["--json", "--tamper-control"].contains($0) }
    guard unknown.isEmpty else { fail("usage: orvlet-engine kernel-contract [--json] [--tamper-control]", status: 2) }
    let report: NativeKernelContractRow1704.Report
    do {
      let runner = try NativeKernelContractRow1704.MetalRunner()
      report = NativeKernelContractRow1704.run(
        NativeKernelContractRow1704.defaultSpecs(tamperedControl: arguments.contains("--tamper-control")), runner: runner)
    } catch {
      fail(LocalModelServer.message(for: error), status: 1)
    }
    if arguments.contains("--json") {
      if let data = try? JSONSerialization.data(withJSONObject: NativeKernelContractRow1704.json(report), options: [.sortedKeys, .prettyPrinted]),
        let text = String(data: data, encoding: .utf8) { print(text) }
    } else {
      print("kernel-contract on \(report.device.name):")
      for result in report.results {
        let role = result.expectedFailureGate.map { "control for \($0.rawValue)" } ?? "registered kernel"
        print("  \(result.passedContract ? "ok  " : "FAIL") \(result.name) (\(role))")
        for gate in result.gates {
          print("        \(gate.gate.rawValue): \(gate.applicable ? (gate.passed ? "pass" : "fail") : "n/a") - \(gate.detail)")
        }
      }
      print(report.passed ? "kernel-contract passed" : "kernel-contract FAILED")
    }
    exit(report.passed ? 0 : 1)
  }

  /// `orvlet-engine lora-merge MODEL ADAPTER OUT [...]` and `lora-merge-check MODEL ADAPTER OUT`
  /// (row 1705): progress on stderr, the JSON record on stdout.
  static func runLoRAMerge(_ arguments: [String], check: Bool = false) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      do {
        let progress: (String) -> Void = { line in
          try? FileHandle.standardError.write(contentsOf: Data(("[lora-merge] " + line + "\n").utf8))
        }
        let record = check ? try await NativeLoRAAffineFoldRow1705.runCheck(arguments, log: progress)
          : try await NativeLoRAAffineFoldRow1705.runMerge(arguments, log: progress)
        let data = try JSONSerialization.data(withJSONObject: record, options: [.prettyPrinted, .sortedKeys])
        handle.write(data + Data([0x0A]))
        status = check && record["passed"] as? Bool != true ? 1 : 0
      } catch {
        try? FileHandle.standardError.write(contentsOf: Data(("[orvlet-engine] " + LocalModelServer.message(for: error) + "\n").utf8))
        status = 1
      }
      done.signal()
    }
    done.wait()
    exit(status)
  }

  /// `orvlet-engine lora-concat OUT ADAPTER1 ADAPTER2 [ADAPTER3] [ADAPTER4] [--weights w1,w2,...] [--alpha A]`:
  /// lossless orthogonal rank concatenation of 2–4 LoRA adapters; progress on stderr, JSON on stdout.
  static func runLoRAConcat(_ arguments: [String]) -> Never {
    let output = dup(STDOUT_FILENO)
    guard output >= 0, dup2(STDERR_FILENO, STDOUT_FILENO) >= 0 else { fail("could not set up the output", status: 2) }
    let handle = FileHandle(fileDescriptor: output, closeOnDealloc: true)
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var status: Int32 = 1
    Task.detached {
      do {
        let progress: (String) -> Void = { line in
          try? FileHandle.standardError.write(contentsOf: Data(("[lora-concat] " + line + "\n").utf8))
        }
        let record = try await NativeLoRAAffineFoldRow1705.runConcat(arguments, log: progress)
        let data = try JSONSerialization.data(withJSONObject: record, options: [.prettyPrinted, .sortedKeys])
        handle.write(data + Data([0x0A]))
        status = 0
      } catch {
        try? FileHandle.standardError.write(contentsOf: Data(("[orvlet-engine] " + LocalModelServer.message(for: error) + "\n").utf8))
        status = 1
      }
      done.signal()
    }
    done.wait()
    exit(status)
  }

  static func runDeepseekV41Inspect(_ arguments: [String]) -> Never {
    guard let configPath = arguments.first else {
      fail("usage: orvlet-engine deepseek-v41-inspect <config.json>", status: 2)
    }
    do {
      let data = try Data(contentsOf: URL(fileURLWithPath: configPath))
      let contract = try NativeDeepseekV41Contract.decode(data)
      let summary = try NativeDeepseekV41Mini.selfTest(contract: contract)
      let out: [String: Any] = [
        "ok": true,
        "numHiddenLayers": contract.numHiddenLayers,
        "hiddenSize": contract.hiddenSize,
        "vocabSize": contract.vocabSize,
        "kvHoldingLayers": contract.kvHoldingLayers,
        "consumerLayers": contract.consumerLayers,
        "selfTestLogitFinite": summary,
      ]
      let json = try JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
      if let text = String(data: json, encoding: .utf8) { print(text) }
      exit(0)
    } catch {
      fail(LocalModelServer.message(for: error), status: 1)
    }
  }

  static func fail(_ message: String, status: Int32) -> Never {
    try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] \(message)\n".utf8))
    exit(status)
  }
}

/// Stops the engine once: the listener closes, running requests are cancelled and joined, the model
/// is released, and the process exits. A stop that does not finish in time exits anyway.
final class Stopper: @unchecked Sendable {
  private let server: LocalModelServer
  private let host: EngineModelHost
  private let hub: EngineHub
  private let log: EngineLog?
  private let lan: EngineLANSharing?
  private let apiKeys: EngineAPIKeyService?
  private let tensorRing: TensorIPCRingV153?
  private let lock = NSLock()
  private var stopping = false
  private var sources: [any DispatchSourceSignal] = []

  init(server: LocalModelServer, host: EngineModelHost, hub: EngineHub, log: EngineLog? = nil, lan: EngineLANSharing? = nil,
    apiKeys: EngineAPIKeyService? = nil, tensorRing: TensorIPCRingV153? = nil) {
    self.server = server; self.host = host; self.hub = hub; self.log = log; self.lan = lan; self.apiKeys = apiKeys
    self.tensorRing = tensorRing
  }

  /// Closes the Host tensor ring (its generation is derived from the access token, which just changed).
  func closeTensorRing() { tensorRing?.stop() }

  func retain(_ source: any DispatchSourceSignal) { lock.withLock { sources.append(source) } }

  func stop(reason: String) {
    let first = lock.withLock { () -> Bool in
      defer { stopping = true }
      return !stopping
    }
    guard first else { return }
    try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] stopping: \(reason)\n".utf8))
    log?.info("engine.stopping", ["reason": .string(reason)])
    DispatchQueue.global().asyncAfter(deadline: .now() + OrvletEngineMain.stopDeadlineSeconds) {
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] stop deadline reached; exiting\n".utf8))
      _exit(0)
    }
    Task.detached { [server, host, hub, lan, apiKeys, tensorRing] in
      // Devices on the network and other programs are cut off first, and Bonjour registrations withdrawn.
      lan?.stop(reason: "engine stopping")
      apiKeys?.stop(reason: "engine stopping")
      // The Host's tensor ring closes its clients and removes its private directory.
      tensorRing?.stop()
      // Transfers stop first so unfinished downloads are saved as paused.
      await hub.shutdown()
      // Health reports `stopping`; running requests finish or end with a terminal error frame (row 2264).
      await server.drain(seconds: OrvletEngineMain.drainSeconds)
      try? await server.finish()
      await host.shutdown()
      exit(0)
    }
  }
}
