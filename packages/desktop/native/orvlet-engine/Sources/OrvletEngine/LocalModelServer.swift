// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: text, embedding and Apple speech routes, cached prompt tokens in
// usage, more concurrent connections, the embedding model chosen in settings, Orvlet wording; the
// typed decisions route and LAN sharing's no-load header (specs/orvlet-engine-decisions.md,
// specs/orvlet-engine-lan-sharing.md).

import Foundation

/// A local, loopback-only HTTP endpoint that speaks the two API dialects agent
/// tools already know, so a model loaded in this app can serve them without an
/// adapter per tool: ChatGPT-style clients speak OpenAI's `/v1/chat/completions`,
/// Claude Code speaks Anthropic's `/v1/messages`.
///
/// Nothing is exposed off the machine. The listener binds `127.0.0.1` only and
/// requests require the local API key and exact loopback Host. Browser-origin
/// requests are refused. Locality alone does not authorize inference.
///
/// The model is injected as a `LocalModelResponding`, so this file owns transport
/// and dialect and knows nothing about MLX.
public protocol LocalModelResponding: Sendable {
  /// Identifiers of the models in memory now; the first is the default when a
  /// request names none.
  func modelIdentifiers() async -> [String]
  /// Every model a request may name, loaded or not, the default first. A model
  /// that is not loaded is loaded when a request names it.
  func modelListing() async -> [LocalModelListing]
  func complete(
    model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?
  ) async throws -> LocalChatCompletion
  /// Incremental text deltas for a streaming request. An error thrown before the
  /// first delta becomes an HTTP error; one after becomes a terminal error frame.
  func stream(
    model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?
  ) async throws -> LocalModelStream
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream
  /// True for a model that writes a reasoning span before every answer whatever the request says (Flint); its
  /// reasoning is then delivered apart from the answer even when the request did not ask for thinking.
  func alwaysReasons(model: String) async -> Bool
  /// True for a family whose generation prompt opens the reasoning span (Flint, LFM2.5): reasoning that is still open when
  /// a turn is cut at its length limit stays in the reasoning field and is never copied into the answer (row 2461).
  func keepsUnfinishedReasoning(model: String) async -> Bool
  /// Seconds an idle model stays loaded (0 = no limit), or nil when the responder does not unload idle models (row 2713).
  func keepAliveSeconds() async -> Int?
  /// Resident pinned FIM sidecar model identifier when co-resident (row 3360, specs/orvlet-engine.md, "FIM sidecar slot").
  func fimSidecarModelIdentifier() async -> String?
}

public extension LocalModelResponding {
  func alwaysReasons(model: String) async -> Bool { false }
  func keepAliveSeconds() async -> Int? { nil }
  func keepsUnfinishedReasoning(model: String) async -> Bool { false }
  func fimSidecarModelIdentifier() async -> String? { nil }
  /// Without on-request loading, what is served is what is loaded.
  func modelListing() async -> [LocalModelListing] {
    await modelIdentifiers().map { LocalModelListing(id: $0, loaded: true) }
  }
  func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
    guard !request.needsDirectGeneration else { throw LocalAPIInputError.invalid("This responder does not support function tools, stop sequences, structured output or log-probabilities.") }
    return try await complete(model: model, messages: request.messages, maxTokens: request.maxTokens, temperature: request.temperature)
  }
  func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
    guard !request.needsDirectGeneration else { throw LocalAPIInputError.invalid("This responder does not support function tools, stop sequences, structured output or log-probabilities.") }
    return try await stream(model: model, messages: request.messages, maxTokens: request.maxTokens, temperature: request.temperature)
  }
}

/// One model `/v1/models` lists.
public struct LocalModelListing: Sendable, Equatable {
  public let id: String
  /// In memory now. A request naming a model that is not waits while it loads.
  public let loaded: Bool
  /// "mlx" or "gguf", when known.
  public let format: String?
  /// The context the loaded model serves, when it is loaded.
  public let contextTokens: Int?
  /// For a preset's alias: the model it names (specs/orvlet-engine-runtime-parity.md).
  public var aliasOf: String? = nil
  /// Whether requests for it may carry images (specs/orvlet-engine-vision.md).
  public var vision = false
  /// Whether requests for it may carry function tools (specs/orvlet-engine.md, `supports_tools`), when known.
  public var tools: Bool? = nil
  /// Whether the model can reason: its chat template carries thinking, the fact the engine
  /// catalog already tags as the "reasoning" capability, listed here so a generic
  /// OpenAI-compatible client discovers it from `/v1/models` too.
  public var reasoning = false
  /// The template-derived reasoning controls `/v1/models` advertises (row 2022).
  var reasoningControls: EngineReasoningControls? = nil

  public init(id: String, loaded: Bool, format: String? = nil, contextTokens: Int? = nil) {
    self.id = id; self.loaded = loaded; self.format = format; self.contextTokens = contextTokens
  }
}

public enum LocalModelStreamEvent: Sendable {
  case text(String)
  /// A complete, validated proposal. The API never executes this tool.
  case toolCall(LocalToolCall)
  case completion(LocalChatCompletion)
  /// Log-probabilities of tokens generated since the last event (they precede their text).
  case logprobs([LocalTokenLogprob])
  /// Reasoning text generated since the last event, while thinking
  /// (specs/orvlet-engine-cache-and-reasoning.md).
  case reasoning(String)
  /// Prompt processing so far, when the request asked for it (`return_progress`).
  case promptProgress(LocalPromptProgress)
}

/// Prompt processing progress (specs/orvlet-engine-runtime-parity.md, "Prompt progress").
public struct LocalPromptProgress: Sendable, Equatable {
  /// Positions done so far, the cached ones included.
  public let processed: Int
  public let total: Int
  /// Positions served from the kept prompt cache.
  public let cached: Int
  /// Milliseconds since prompt processing began.
  public let elapsedMs: Int

  var wire: [String: Any] { ["total": total, "cache": cached, "processed": processed, "time_ms": elapsedMs] }
}

/// The connection owns cancellation and waits for the provider before releasing it.
public struct LocalModelStream: Sendable {
  public let events: AsyncThrowingStream<LocalModelStreamEvent, Error>
  public let cancel: @Sendable () -> Void
  public let wait: @Sendable () async -> Void

  public init(events: AsyncThrowingStream<LocalModelStreamEvent, Error>,
    cancel: @escaping @Sendable () -> Void = {}, wait: @escaping @Sendable () async -> Void = {}) {
    self.events = events; self.cancel = cancel; self.wait = wait
  }
}

public struct LocalChatMessage: Sendable, Equatable {
  public enum Role: String, Sendable {
    case system, user, assistant, tool
  }
  public let role: Role
  public internal(set) var content: String
  public let toolCalls: [LocalToolCall]
  public let toolCallID: String?
  public let toolResultIsError: Bool
  /// The reasoning an assistant turn returned as `reasoning_content`, sent back so a model whose template
  /// reads it keeps its earlier thinking in the history (specs/orvlet-engine-flint-chat-protocol-row-2038.md).
  public var reasoning: String?
  /// Images of a user message, placed before its text (specs/orvlet-engine-vision.md).
  public var images: [LocalImageInput] = []
  /// A video of a user message (specs/orvlet-engine-vision.md, "Video input").
  public var videos: [LocalVideoInput] = []
  /// Inline audio from an OpenAI user message (specs/orvlet-engine-audio-input.md).
  public var audios: [LocalAudioInput] = []

  public init(role: Role, content: String, toolCalls: [LocalToolCall] = [], toolCallID: String? = nil,
    toolResultIsError: Bool = false) {
    self.role = role
    self.content = content
    self.toolCalls = toolCalls; self.toolCallID = toolCallID; self.toolResultIsError = toolResultIsError
  }
}

/// Context shift of one request: shifts made, tokens they discarded, prompt tokens truncated.
public struct LocalContextShift: Sendable, Equatable {
  public let shifts: Int
  public let discarded: Int
  public let truncated: Int
  public var happened: Bool { shifts > 0 || truncated > 0 }
}

public struct LocalChatCompletion: Sendable, Equatable {
  /// Internal emitted nonterminal IDs; never serialized by ordinary HTTP/status.
  var qualificationTokenIDs: [Int]? = nil
  /// Row 2023: scored prompt tokens (first entry nil), set only for a request that asked.
  var promptLogprobs: [LocalTokenLogprob?]? = nil
  public let text: String
  public let promptTokens: Int
  public let outputTokens: Int
  public let finishReason: String
  public let toolCalls: [LocalToolCall]
  /// The stop sequence that ended the answer, which the text does not include.
  public let stopSequence: String?
  /// Prompt tokens served from the previous request's key/value cache (included in promptTokens).
  public let cachedPromptTokens: Int
  /// Per-token log-probabilities, when the request asked for them.
  public var logprobs: [LocalTokenLogprob]?
  /// The model's reasoning, apart from the answer, when the request asked for thinking.
  public var reasoning: String?
  /// Tokens the model spent on `reasoning` (row 2536); nil when the backend did not count them.
  public var reasoningTokens: Int?
  /// What GGUF context shift did for this request (specs/orvlet-engine-context-shift.md).
  public var contextShift: LocalContextShift?
  public var predictionUsage: LocalPredictionUsage?
  public var draftUsage: LocalDraftUsage?
  var dccdUsage: NativeDraftConditionedDecoding.Usage?
  /// MLX prompt-history lookup counters for this request (specs/orvlet-engine-prompt-lookup-v153.md).
  public var promptLookupUsage: LocalPromptLookupUsage?
  /// GGUF self-speculation or target-native MTP counters for this request
  /// (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md).
  public var selfSpeculationUsage: LocalSelfSpeculationUsage?
  /// The ring group that served this answer (`mlx-ring-serve`,
  /// specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md); nil for a local answer.
  public var distributedUsage: LocalDistributedUsage?
  /// Produced on a batch-invariant load (row 1691): the same tokens and log-probabilities whatever
  /// other requests shared its forwards.
  public var batchInvariant = false
  /// Reason why an open `<think>` block was closed automatically (`"thinking_budget"` or `"loop_guard"`, row 1703).
  public var thinkingClosedBy: String?
  /// Tool-call grammar status for a request that offered tools: `armed`, `armed:schema_outside_subset` or
  /// `skipped:<cause>` (specs/orvlet-engine-flint-grammar-row-2041.md, "Reporting").
  public var toolGrammar: String?
  /// Tool names the model emitted that the request did not declare.
  public var undeclaredToolNames: [String] = []

  public init(text: String, promptTokens: Int, outputTokens: Int, finishReason: String = "stop", toolCalls: [LocalToolCall] = [],
    stopSequence: String? = nil, cachedPromptTokens: Int = 0) {
    self.cachedPromptTokens = cachedPromptTokens
    self.text = text
    self.promptTokens = promptTokens
    self.outputTokens = outputTokens
    self.finishReason = finishReason
    self.toolCalls = toolCalls
    self.stopSequence = stopSequence
  }
}

public final class LocalModelServer: @unchecked Sendable {
  public enum Failure: Error, CustomStringConvertible {
    case couldNotListen(port: UInt16, reason: String)
    case alreadyRunning
    case notRunning
    case invalidAccessToken

    public var description: String {
      switch self {
      case .couldNotListen(let port, let reason):
        "Could not listen on 127.0.0.1:\(port): \(reason)"
      case .alreadyRunning: "The local model endpoint is already running."
      case .notRunning: "The local model endpoint is not running."
      case .invalidAccessToken: "The local API requires a 256-bit access key."
      }
    }
  }

  private let responder: any LocalModelResponding
  private let embeddingResponder: (any LocalEmbeddingResponding)?
  private let rerankResponder: (any LocalQwenRerankResponding)?
  private let transcriptionResponder: (any LocalTranscriptionResponding)?
  private let speechResponder: (any LocalSpeechSynthesisResponding)?
  /// Whisper transcription and `/v1/realtime` (specs/voice-silero-whisper-v153-row1124.md).
  private let whisperResponder: (any LocalWhisperResponding)?
  /// Speaker diarization and voiceprints (specs/speakerkit-voiceprint-diarization-v153-row-1190.md).
  private let diarizationResponder: (any SpeakerDiarizationResponding)?
  /// `/v1/images/generations` (LocalImageAPI.swift, specs/orvlet-engine-images.md).
  let imageResponder: (any LocalImageResponding)?
  private let accessToken: String
  /// The rotatable token (row 2284). When set it replaces `accessToken` for every request.
  var accessTokenHolder: EngineAccessToken?
  /// Browser origins the user trusted (row 2375): exact `scheme://host[:port]` matches may call the API with the key.
  /// Replaced by a configure request (a running engine takes the Settings list at once), so reads and writes share a lock.
  private let trustedOriginsLock = NSLock()
  private var trustedOriginsStorage: Set<String> = []
  var trustedOrigins: Set<String> {
    get { trustedOriginsLock.lock(); defer { trustedOriginsLock.unlock() }; return trustedOriginsStorage }
    set { trustedOriginsLock.lock(); defer { trustedOriginsLock.unlock() }; trustedOriginsStorage = newValue }
  }
  /// The engine log, for warnings that are not tied to a request record (row 2259).
  var engineLog: EngineLog?
  private var warnedFields = Set<String>()
  private let onRequest: @Sendable (LocalAPIRequestRecord) async -> Void
  /// Request metrics, the engine log and the monitor routes (EngineMonitor.swift).
  private let monitor: EngineMonitor?
  /// Prompt cache, slot and parser routes (EngineCacheAPI.swift); the responder when it offers them.
  private let cacheControl: (any EngineCacheControlling)?
  /// Running chat requests' reasoning controls (`POST /v1/chat/completions/control`).
  let requestControls = EngineRequestControls()
  /// Automatic overflow compaction for API chat requests (row 2017); off unless an option or request
  /// turns it on.
  let compactionOptions: EngineAPICompactionOptions
  let compaction: EngineAPIContextCompactor
  /// Server-run web research (row 2021); off unless an option or request turns it on.
  let researchOptions: EngineAPIResearchOptions
  let researchTransport: EngineAPIResearchTransport
  /// Stored Responses API responses, in memory only (ResponseStore.swift).
  let responseStore = ResponseStore()
  /// Durable background Responses (BackgroundResponses.swift); nil without a state directory.
  let backgroundStore: BackgroundResponseStore?
  let backgroundTasks = BackgroundTaskRegistry()
  /// Running chat requests by id, for `POST /v1/mtplx/cancel/{request_id}` (EngineRequestCancellation.swift).
  let cancellations = EngineCancellationRegistry()
  /// MCP tools through the API (specs/engine-api-mcp-tools.md): the key table that says which named
  /// key forwarded a request, and the broker that asks Main to run a tool. Set before `start`.
  var apiKeyTable: EngineKeyTable?
  var apiToolBroker: EngineAPIToolBroker?
  /// Videos through the engine port (row 1630): relays `/v1/videos` to Main's media-creation hand-off.
  var apiVideoBroker: EngineAPIVideoBroker?
  /// Cross-request token-ID suffix Recall service (`--recall`, `GET/DELETE /v1/recall`; row 1702);
  /// nil while Recall is off.
  var recall: NativeRecallServiceRow1702?
  /// The key gateway's in-process secret; without it a forwarded key id is not trusted.
  var apiGatewaySecret: String?
  /// How long a Responses WebSocket may sit without a message while no response runs (tests shorten it).
  var webSocketIdleSeconds: Double = EngineWebSocket.idleSeconds
  /// The port that was asked for. Kept for the failure message, which is more
  /// useful naming what the caller wanted than what the kernel gave.
  private let port: UInt16
  /// Ports tried in order; an address-in-use result advances to the next (specs/orvlet-engine-loopback-port-selection-v153-row-537.md).
  private let portCandidates: [UInt16]
  /// Where `/v1/3d/generations` may write `url` output (`{stateDirectory}/scenes3d`); nil allows only inline output.
  private let stateDirectory: String?
  /// Production asks the kernel for a port and publishes it in `ready`. Fixed ports such as 8000
  /// collide with runtimes Orvlet itself probes (specs/orvlet-engine-loopback-port-selection-v153-row-537.md).
  static let automaticLoopbackPortCandidates: [UInt16] = [0]
  /// The port actually bound, read back from the socket.
  ///
  /// A requested port of `0` asks the kernel for any free port, and the Host check
  /// and the published endpoint must name the port that is *listening* rather than
  /// the one that was requested — otherwise every request to an ephemeral server
  /// is refused as a loopback violation. This is also what lets a caller avoid the
  /// collision class entirely instead of guessing at a free port.
  private var boundPort: UInt16 = 0
  /// A pipe whose read end the accept loop polls alongside the listener.
  ///
  /// `close()` does not promise to wake a thread blocked in `accept()` — on Darwin
  /// it is documented as undefined — and a loop left blocked on a closed descriptor
  /// is worse than useless: the number is handed out again, so the loop can accept
  /// the *next* server's connection and consume it. Polling a pipe the stop path
  /// writes to means the loop is never left blocked on a descriptor it no longer
  /// owns. Found from a test that failed about one full-suite run in three and
  /// never once in isolation.
  private var wakeup: (read: Int32, write: Int32) = (-1, -1)
  /// Signalled by the accept loop as it exits.
  private let loopExited = DispatchSemaphore(value: 0)
  private let lock = NSLock()
  private let shutdownLock = NSRecursiveLock()
  private var listener: Int32 = -1
  private var acceptTask: Task<Void, Never>?
  /// The fixed worker pool: `connectionLimit` workers serve normal connections and two more serve the
  /// control reserve. Accepted connections beyond a busy worker wait in a bounded queue and are only
  /// refused with a retryable 503 when that queue is full (row 2538).
  static let defaultConnectionLimit = 16
  static let defaultConnectionQueueLimit = 64
  let connectionLimit: Int
  /// How many accepted connections may wait for a worker before the server refuses one.
  let connectionQueueLimit: Int
  /// How long an accepted connection may stay silent before it is closed (5 s in production; tests
  /// raise it so a parked worker is deterministic under load).
  let connectionIdleTimeoutSeconds: Double
  private let capacity: DispatchSemaphore
  /// At saturation, at most two more connections, which may only cancel a request
  /// (specs/orvlet-engine-request-cancellation.md, "Bounded admission and cleanup").
  private let controlReserve = DispatchSemaphore(value: 2)
  /// Wakes a worker waiting for a permit; the workers themselves are fixed OS threads.
  private let permitAvailable = DispatchSemaphore(value: 0)
  private let queueCondition = NSCondition()
  private var queuedClients: [QueuedClient] = []
  private var workerThreads: [Thread] = []
  private var workerGroup = DispatchGroup()
  private var workersStopping = false
  private var workerGeneration = 0
  /// One accepted connection. A kept-alive connection waiting for its next request holds no permit
  /// (specs/orvlet-engine.md, "Connections").
  private struct ClientRecord {
    let fd: Int32
    let expectedPort: UInt16
    var task: Task<Void, Never>
    let reserved: Bool
    var holdsPermit = true
    var idleSince: ContinuousClock.Instant?
    var requestIndex = 0
  }
  private struct QueuedClient {
    let fd: Int32
    let id: UUID
    let expectedPort: UInt16
    let followUp: Bool
    let generation: Int
  }
  private var clients: [UUID: ClientRecord] = [:]
  /// Idle kept-alive connections kept open at most; the oldest is closed beyond it.
  static let maximumIdleConnections = 32
  private var stoppingListener = false
  /// Inference requests (chat, completions, messages, responses, embeddings) in flight: running or waiting for the
  /// engine. A request past `maximumInFlightInference` is refused with a 503 (row 2262).
  private var inFlightInference = 0
  /// The engine is shutting down (row 2264): health answers 503 `stopping` and new inference requests are refused.
  private var draining = false
  static let maximumInFlightInference = 9
  /// When this server started listening; `/health` reports uptime from it (row 2713).
  let startedAt = Date()
  /// Single-flight cancellation controller for rapid keystroke `/v1/fim/completions` requests
  /// (`specs/orvlet-engine-wisp21-eagle3.md`, Section 6).
  private let workspaceFIMIndexes = WorkspaceFIMIndexes()
  private let fimSingleFlight = NativeWisp21SingleFlightController()

  /// What `/health` reports besides liveness: whether a request is being served, how many wait behind it, and
  /// whether the engine is stopping.
  var admissionState: (inFlight: Int, queued: Int, stopping: Bool) {
    lock.lock(); defer { lock.unlock() }
    return (inFlightInference, max(0, inFlightInference - 1), draining)
  }

  /// The top-level fields a chat request is read for or refused on (row 2259). Any other field is ignored.
  static let knownChatFields: Set<String> = [
    "add_generation_prompt", "cache_salt", "chat_template_kwargs", "dry_allowed_length", "dry_base", "dry_multiplier",
    "dry_penalty_last_n", "dry_sequence_breakers", "enable_thinking", "frequency_penalty", "function_call", "functions",
    "guided_regex", "logprobs", "loop_guard", "lora", "max_completion_tokens", "max_image_tokens", "max_tokens", "messages", "metadata", "min_p",
    "constrained_mode", "context_length", "copyProposalInjection", "draft_depth", "draft_max_tokens", "draft_width", "kv_precision", "kv_size_tokens",
    "model", "n", "n_keep", "orvlet_compaction", "orvlet_draft_training_excluded", "orvlet_one_shot", "orvlet_prompt_cache_eligible", "orvlet_research", "orvlet_speculation", "output_config", "output_format", "parallel_tool_calls",
    "prediction", "presence_penalty", "prompt_cache_key", "prompt_cache_retention", "reasoning_control", "reasoning_loop", "reasoning_effort", "repetition_penalty",
    "response_format", "return_load_progress", "return_progress", "seed", "stop", "stop_sequences", "stream", "stream_options",
    "system", "temperature", "thinking", "thinking_budget", "thinking_reserve", "tool_choice", "tools", "top_k",
    "top_logprobs", "top_p", "ttl",
  ]

  /// Logs one warning per distinct unsupported field name for this server's lifetime, then serves the request with the
  /// field ignored (row 2259). Only the field name is logged, never its value.
  private func warnUnsupportedFields(in body: Data, route: String) {
    guard let log = engineLog, let object = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else { return }
    let fresh = lock.withLock { () -> [String] in
      object.keys.filter { !Self.knownChatFields.contains($0) && !LocalSamplingControls.fields.contains($0) && warnedFields.count < 256 && warnedFields.insert($0).inserted }.sorted()
    }
    for name in fresh { log.warn("api.unsupported_field", ["field": .string(name), "route": .string(route)]) }
  }

  private func admitInference() -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard !draining, inFlightInference < Self.maximumInFlightInference else { return false }
    inFlightInference += 1
    return true
  }

  private func releaseInference() {
    lock.lock(); inFlightInference = max(0, inFlightInference - 1); lock.unlock()
  }

  /// Routes whose requests run on the engine and so count towards admission.
  private static func isInference(method: String, route: String) -> Bool {
    method == "POST"
      && ["/v1/chat/completions", "/v1/completions", FIMCompletionsAPI.route, "/v1/messages", "/v1/embeddings"]
        .contains(route)
  }

  /// Starts a graceful stop (row 2264): health reports `stopping`, new inference requests get a 503, and requests
  /// already running get up to `seconds` to finish; any still running then end with a terminal error frame.
  /// The listener is left open so health stays reachable; `finish()` closes it afterwards.
  public func drain(seconds: Double) async {
    lock.withLock { draining = true }
    let deadline = ContinuousClock.now.advanced(by: .milliseconds(Int(max(0, seconds) * 1_000)))
    while ContinuousClock.now < deadline, admissionState.inFlight > 0 { try? await Task.sleep(for: .milliseconds(20)) }
    if admissionState.inFlight > 0 {
      cancellations.cancelAll()
      // A non-streaming or unregistered request stops through its connection's task.
      for task in pendingClients() { task.cancel() }
      let grace = ContinuousClock.now.advanced(by: .milliseconds(300))
      while ContinuousClock.now < grace, admissionState.inFlight > 0 { try? await Task.sleep(for: .milliseconds(10)) }
    }
  }

  init(responder: any LocalModelResponding, port: UInt16, accessToken: String,
    embeddingResponder: (any LocalEmbeddingResponding)? = nil,
    rerankResponder: (any LocalQwenRerankResponding)? = nil,
    transcriptionResponder: (any LocalTranscriptionResponding)? = nil,
    speechResponder: (any LocalSpeechSynthesisResponding)? = nil,
    imageResponder: (any LocalImageResponding)? = nil,
    whisperResponder: (any LocalWhisperResponding)? = nil,
    diarizationResponder: (any SpeakerDiarizationResponding)? = nil,
    monitor: EngineMonitor? = nil, portCandidates: [UInt16]? = nil, stateDirectory: String? = nil,
    backgroundTTLSeconds: Int = BackgroundResponseStore.defaultTTLSeconds, connectionLimit: Int = LocalModelServer.defaultConnectionLimit,
    connectionQueueLimit: Int = LocalModelServer.defaultConnectionQueueLimit,
    connectionIdleTimeoutSeconds: Double = 5,
    compaction: EngineAPICompactionOptions = EngineAPICompactionOptions(),
    research: EngineAPIResearchOptions = EngineAPIResearchOptions(),
    onRequest: @escaping @Sendable (LocalAPIRequestRecord) async -> Void = { _ in }) {
    self.monitor = monitor
    self.connectionLimit = max(1, connectionLimit)
    self.connectionQueueLimit = max(0, connectionQueueLimit)
    self.connectionIdleTimeoutSeconds = max(0.1, connectionIdleTimeoutSeconds)
    capacity = DispatchSemaphore(value: max(1, connectionLimit))
    self.responder = responder
    self.compactionOptions = compaction
    self.compaction = EngineAPIContextCompactor(options: compaction)
    self.researchOptions = research
    researchTransport = EngineAPIResearchTransport(allowLoopbackForTesting: research.allowLoopbackForTesting)
    cacheControl = responder as? any EngineCacheControlling
    self.embeddingResponder = embeddingResponder
    self.rerankResponder = rerankResponder
    self.transcriptionResponder = transcriptionResponder
    self.speechResponder = speechResponder
    self.imageResponder = imageResponder
    self.whisperResponder = whisperResponder
    self.diarizationResponder = diarizationResponder
    self.port = port
    self.portCandidates = portCandidates.flatMap { $0.isEmpty ? nil : $0 } ?? [port]
    self.stateDirectory = stateDirectory
    backgroundStore = stateDirectory.map { BackgroundResponseStore(stateDirectory: $0, ttlSeconds: backgroundTTLSeconds) }
    self.accessToken = accessToken
    self.onRequest = onRequest
  }

  /// What an agent tool should be pointed at. Absent until `start()` succeeds.
  public var endpoint: URL? {
    lock.lock()
    defer { lock.unlock() }
    return listener >= 0 ? URL(string: "http://127.0.0.1:\(boundPort)/v1") : nil
  }

  public var isRunning: Bool {
    lock.lock()
    defer { lock.unlock() }
    return listener >= 0
  }

  public func start() throws {
    guard LocalAPIKeyStore.valid(accessToken) else { throw Failure.invalidAccessToken }
    lock.lock()
    defer { lock.unlock() }
    guard listener < 0, !stoppingListener else { throw Failure.alreadyRunning }
    var socketFD: Int32 = -1
    for (index, candidate) in portCandidates.enumerated() {
      switch Self.listenOnLoopback(candidate) {
      case .success(let descriptor):
        socketFD = descriptor
      case .failure(let failure):
        if failure.code == EADDRINUSE, index + 1 < portCandidates.count { continue }
        throw Failure.couldNotListen(port: candidate, reason: String(cString: strerror(failure.code)))
      }
      break
    }
    guard socketFD >= 0 else { throw Failure.couldNotListen(port: port, reason: "no loopback port candidate") }
    // What the kernel actually assigned, which differs from `port` when 0 was
    // requested. Read before the accept loop starts so no connection can be
    // checked against a stale value.
    var assigned = sockaddr_in()
    var assignedLength = socklen_t(MemoryLayout<sockaddr_in>.size)
    let named = withUnsafeMutablePointer(to: &assigned) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        getsockname(socketFD, $0, &assignedLength)
      }
    }
    guard named == 0, assigned.sin_port != 0 else {
      let reason = String(cString: strerror(errno))
      close(socketFD)
      throw Failure.couldNotListen(port: port, reason: reason)
    }
    // The wakeup pipe is created before the loop starts, so `stop` can always
    // reach it.
    var pipeFDs: [Int32] = [-1, -1]
    guard pipe(&pipeFDs) == 0 else {
      let reason = String(cString: strerror(errno))
      close(socketFD)
      throw Failure.couldNotListen(port: port, reason: reason)
    }
    _ = fcntl(pipeFDs[0], F_SETFD, FD_CLOEXEC)
    _ = fcntl(pipeFDs[1], F_SETFD, FD_CLOEXEC)
    wakeup = (pipeFDs[0], pipeFDs[1])
    boundPort = UInt16(bigEndian: assigned.sin_port)
    listener = socketFD
    let read = pipeFDs[0]
    let owner = self
    // Fixed worker pool: the normal permits plus the two control-reserve permits, one OS thread per
    // worker. Accepted connections wait in `queuedClients` until a worker has a permit for them.
    queueCondition.lock()
    workersStopping = false
    queuedClients.removeAll()
    workerGeneration += 1
    let generation = workerGeneration
    queueCondition.unlock()
    workerGroup = DispatchGroup()
    let group = workerGroup
    workerThreads = (0..<(self.connectionLimit + 2)).map { index in
      let thread = Thread { [weak owner] in owner?.workerLoop(index, generation: generation, group: group) }
      thread.name = "orvlet-engine-connection-\(index)"
      thread.qualityOfService = .userInitiated
      group.enter()
      thread.start()
      return thread
    }
    acceptTask = Task.detached(priority: .utility) {
      owner.acceptLoop(socketFD, wake: read)
    }
    // Restart reconciliation for durable background responses runs off the accept path.
    if backgroundStore != nil {
      Task { await owner.reconcileBackgroundResponses() }
    }
  }

  /// Non-terminal background records after a restart (specs/openai-responses-hosted-tools.md):
  /// expired ones expire, MCP ones are marked interrupted instead of replaying a local tool
  /// effect, and the rest are re-queued under a new generation and regenerated.
  private func reconcileBackgroundResponses() async {
    guard let backgroundStore else { return }
    let now = Int(Date().timeIntervalSince1970)
    for record in await backgroundStore.nonTerminalRecords() {
      if now >= record.expiresAt {
        _ = await backgroundStore.expireIfNeeded(record.id, now: now, partial: backgroundStore.partial(record.id))
        continue
      }
      if record.usesMCP {
        var failed: [String: Any] = ["id": record.id, "object": "response", "created_at": record.createdAt,
          "status": "failed", "model": record.model, "background": true, "output": [Any](),
          "error": ["code": "interrupted",
            "message": "The engine restarted while this background response was running local tools; it was not replayed, so no tool effect is duplicated."]]
        if let partial = backgroundStore.partial(record.id),
          let snapshot = try? JSONSerialization.jsonObject(with: partial) as? [String: Any] {
          failed["output"] = snapshot["output"] ?? [Any]()
          if let text = snapshot["output_text"] { failed["output_text"] = text }
        }
        if let data = try? JSONSerialization.data(withJSONObject: failed, options: [.sortedKeys]) {
          await backgroundStore.finish(record.id, generation: record.generation, status: "failed", response: data)
        }
        continue
      }
      guard let resumed = await backgroundStore.beginGeneration(record.id) else { continue }
      let journal = backgroundStore.makeJournal(resumed.id)
      let api = ResponsesAPI(responder: responder, store: responseStore,
        backgroundStore: backgroundStore, backgroundTasks: backgroundTasks, allowsModelLoad: true,
        headers: [:], keyTable: apiKeyTable, toolBroker: apiToolBroker)
      let task = Task {
        await api.runBackground(id: resumed.id, generation: resumed.generation, created: resumed.createdAt,
          requestData: resumed.request, journal: journal)
      }
      backgroundTasks.register(resumed.id, task: task, journal: journal)
    }
  }

  struct ListenFailure: Error { let code: Int32 }

  /// A listening loopback socket on `port` (0 asks the kernel), or the failing errno.
  private static func listenOnLoopback(_ port: UInt16) -> Result<Int32, ListenFailure> {
    // A nonzero port is taken only when no server holds it on any address: SO_REUSEADDR below
    // would otherwise let loopback shadow a server listening on 0.0.0.0 or ::.
    if port != 0, let busy = wildcardOccupancy(port) { return .failure(.init(code: busy)) }
    let socketFD = socket(AF_INET, SOCK_STREAM, 0)
    guard socketFD >= 0 else { return .failure(.init(code: errno)) }
    var yes: Int32 = 1
    _ = fcntl(socketFD, F_SETFD, FD_CLOEXEC)
    _ = setsockopt(socketFD, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout.size(ofValue: yes)))
    var address = sockaddr_in(
      sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
      sin_port: port.bigEndian, sin_addr: in_addr(s_addr: in_addr_t(INADDR_LOOPBACK).bigEndian),
      sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
    let bound = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        bind(socketFD, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    guard bound == 0, listen(socketFD, 16) == 0 else {
      let code = errno
      close(socketFD)
      return .failure(.init(code: code))
    }
    return .success(socketFD)
  }

  /// EADDRINUSE when another socket holds `port` on 0.0.0.0 or ::, probed without SO_REUSEADDR;
  /// nil when both probes bind (they are closed immediately). Other probe errors are ignored here
  /// and the real loopback bind reports them.
  static func wildcardOccupancy(_ port: UInt16) -> Int32? {
    let v4 = socket(AF_INET, SOCK_STREAM, 0)
    if v4 >= 0 {
      defer { close(v4) }
      var address = sockaddr_in(
        sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
        sin_port: port.bigEndian, sin_addr: in_addr(s_addr: INADDR_ANY), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
      let bound = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(v4, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
      }
      if bound != 0, errno == EADDRINUSE { return EADDRINUSE }
    }
    let v6 = socket(AF_INET6, SOCK_STREAM, 0)
    if v6 >= 0 {
      defer { close(v6) }
      var address = sockaddr_in6()
      address.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
      address.sin6_family = sa_family_t(AF_INET6)
      address.sin6_port = port.bigEndian
      address.sin6_addr = in6addr_any
      let bound = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(v6, $0, socklen_t(MemoryLayout<sockaddr_in6>.size)) }
      }
      if bound != 0, errno == EADDRINUSE { return EADDRINUSE }
    }
    return nil
  }

  /// The accept loop runs synchronously on purpose: it only accepts and parks connections. The
  /// fixed workers below do the request work.
  private func acceptLoop(_ socketFD: Int32, wake: Int32) {
    // Signalled however the loop leaves, so `stop` can wait for it rather than
    // closing a descriptor a live loop is still reading.
    defer { loopExited.signal() }
    var yes: Int32 = 1
    while true {
      // Wait for a connection *or* the stop signal, so the loop is never parked on
      // a descriptor that may be recycled underneath it.
      var fds = [
        pollfd(fd: socketFD, events: Int16(POLLIN), revents: 0),
        pollfd(fd: wake, events: Int16(POLLIN), revents: 0),
      ]
      let ready = fds.withUnsafeMutableBufferPointer { poll($0.baseAddress, 2, -1) }
      if ready < 0 {
        if errno == EINTR { continue }
        break
      }
      if fds[1].revents != 0 { break }  // the stop path wrote to the pipe
      if fds[0].revents == 0 { continue }
      let client = accept(socketFD, nil, nil)
      if client < 0 {
        if errno == EINTR { continue }
        break
      }
      _ = fcntl(client, F_SETFD, FD_CLOEXEC)
      // A generation can take minutes; the socket timeouts bound reading the
      // request and writing the reply, never the model itself.
      var timeout = timeval(tv_sec: 5, tv_usec: 0)
      _ = setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
      var sendTimeout = timeval(tv_sec: 300, tv_usec: 0)
      _ = setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &sendTimeout, socklen_t(MemoryLayout.size(ofValue: sendTimeout)))
      _ = setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout.size(ofValue: yes)))
      lock.lock()
      let stillListening = listener == socketFD
      let id = UUID(), expectedPort = boundPort
      lock.unlock()
      guard stillListening else { close(client); continue }
      // Park the connection in the bounded queue. Only when that queue is full is it refused, with
      // a retryable 503 instead of a reset (rows 2247, 2538).
      guard enqueue(client: client, id: id, expectedPort: expectedPort) else {
        refuseOverloaded(client: client)
        continue
      }
    }
  }

  /// Adds one accepted connection to the bounded queue, or returns false when it is full or the
  /// server is stopping.
  private func enqueue(client: Int32, id: UUID, expectedPort: UInt16) -> Bool {
    queueCondition.lock()
    defer { queueCondition.unlock() }
    guard !workersStopping, queuedClients.count < connectionQueueLimit else { return false }
    queuedClients.append(QueuedClient(fd: client, id: id, expectedPort: expectedPort, followUp: false, generation: workerGeneration))
    queueCondition.signal()
    return true
  }

  /// A kept-alive connection's next request arrived: it rejoins the work queue. These follow-ups do
  /// not consume a new-connection queue slot; the 32-idle-connection cap bounds them, and closing a
  /// readable kept-alive connection would be the reset the row forbids.
  private func enqueueFollowUp(fd: Int32, id: UUID, expectedPort: UInt16, generation: Int) {
    lock.lock()
    if var record = clients[id], !record.holdsPermit {
      record.idleSince = nil
      clients[id] = record
    }
    lock.unlock()
    queueCondition.lock()
    guard !workersStopping, workerGeneration == generation else {
      queueCondition.unlock()
      finishedClient(id)
      return
    }
    queuedClients.append(QueuedClient(fd: fd, id: id, expectedPort: expectedPort, followUp: true, generation: generation))
    queueCondition.signal()
    queueCondition.unlock()
  }

  /// One fixed worker: take the next parked connection, wait for a normal (or, at saturation, a
  /// control-reserve) permit, serve one request, then take the next connection. A kept-alive
  /// connection is handed to an idle watcher instead of holding the worker.
  private func workerLoop(_ index: Int, generation: Int, group: DispatchGroup) {
    defer { group.leave() }
    while true {
      queueCondition.lock()
      while queuedClients.isEmpty && !workersStopping && workerGeneration == generation { queueCondition.wait() }
      if workersStopping || workerGeneration != generation {
        queueCondition.unlock()
        return
      }
      let job = queuedClients.removeFirst()
      queueCondition.unlock()
      serveQueuedClient(job, worker: index)
    }
  }

  private func takePermit() -> Bool? {
    while true {
      if capacity.wait(timeout: .now()) == .success { return false }
      if controlReserve.wait(timeout: .now()) == .success { return true }
      _ = permitAvailable.wait(timeout: .now() + .milliseconds(100))
      lock.lock(); let running = listener >= 0; lock.unlock()
      if !running { return nil }
    }
  }

  private func releasePermit(reserved: Bool) {
    (reserved ? controlReserve : capacity).signal()
    permitAvailable.signal()
  }

  private func serveQueuedClient(_ job: QueuedClient, worker: Int) {
    _ = worker
    if job.followUp {
      lock.lock()
      guard let record = clients[job.id], listener >= 0 else {
        lock.unlock()
        finishedClient(job.id)
        return
      }
      let index = record.requestIndex
      let reserved = record.reserved
      let done = DispatchSemaphore(value: 0)
      let task = Task.detached(priority: .userInitiated) { [self] in
        defer { done.signal() }
        await requestCycle(fd: job.fd, id: job.id, expectedPort: job.expectedPort, reserved: reserved, followUp: true, index: index, generation: job.generation)
      }
      var updated = record
      updated.task = task
      clients[job.id] = updated
      lock.unlock()
      done.wait()
      return
    }

    guard let reserved = takePermit() else { close(job.fd); return }
    lock.lock()
    guard listener >= 0 else {
      lock.unlock(); close(job.fd); releasePermit(reserved: reserved); return
    }
    let done = DispatchSemaphore(value: 0)
    let task = Task.detached(priority: .userInitiated) { [self] in
      defer { done.signal() }
      await requestCycle(fd: job.fd, id: job.id, expectedPort: job.expectedPort, reserved: reserved, followUp: false, index: 0, generation: job.generation)
    }
    clients[job.id] = ClientRecord(fd: job.fd, expectedPort: job.expectedPort, task: task, reserved: reserved)
    lock.unlock()
    done.wait()
  }

  /// Serves exactly one request on a connection. A kept-alive connection is released back to the
  /// idle set (no worker, no permit) and a lightweight watcher re-queues it when its next request
  /// arrives, so idle connections never consume a worker slot.
  private func requestCycle(fd: Int32, id: UUID, expectedPort: UInt16, reserved: Bool, followUp: Bool, index: Int, generation: Int) async {
    let trace = LocalAPIRequestTrace()
    let meter = monitor?.metrics.makeMeter(id: trace.id)
    trace.meter = meter
    // The last allowed request says Connection: close.
    let state = HTTPConnection.State(last: index == HTTPConnection.maximumRequests - 1)
    ReplyDelivery.begin(fd)
    let keep = await HTTPConnection.$current.withValue(state) {
      await EngineRequestMeter.$current.withValue(meter) {
        await handle(client: fd, id: id, expectedPort: expectedPort, trace: trace, reserved: reserved, followUp: followUp)
      }
    }
    // Nil: a kept-alive connection closed or stayed idle; there was no request to record.
    guard let keep else { finishedClient(id); return }
    let receipt = trace.receipt()
    monitor?.record(receipt)
    await onRequest(receipt)
    guard keep, !Task.isCancelled else { finishedClient(id); return }
    advanceRequestIndex(id, index: index)
    // Waiting for the next request holds no permit and, unlike the old per-connection task, no
    // worker either: the watcher re-queues the connection only when it becomes readable.
    becomeIdle(id)
    Task.detached(priority: .utility) { [self] in
      if await Self.waitReadable(fd, seconds: connectionIdleTimeoutSeconds) {
        enqueueFollowUp(fd: fd, id: id, expectedPort: expectedPort, generation: generation)
      } else {
        finishedClient(id)
      }
    }
  }

  /// A connection past every worker and the bounded queue gets a short 503 instead of a reset. The
  /// reply takes the shape of the API the request names, so the request line is peeked off the
  /// accept path.
  private func refuseOverloaded(client: Int32) {
    DispatchQueue.global().async {
      var timeout = timeval(tv_sec: 1, tv_usec: 0)
      _ = setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
      var peek = [UInt8](repeating: 0, count: 512)
      let count = recv(client, &peek, peek.count, MSG_PEEK)
      let line = count > 0 ? String(decoding: peek[0..<count], as: UTF8.self).split(separator: "\r\n", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? "" : ""
      let parts = line.split(separator: " ")
      let family = APIErrorFamily(route: parts.count >= 2 ? String(parts[1]) : "")
      let body = (try? JSONSerialization.data(withJSONObject: family.overloadBody(message: "The Orvlet Engine is at its connection limit. Retry shortly."), options: [.sortedKeys])) ?? Data("{}".utf8)
      let reply = "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nRetry-After: 1\r\nConnection: close\r\n\r\n"
      _ = (Data(reply.utf8) + body).withUnsafeBytes { send(client, $0.baseAddress, $0.count, Int32(MSG_DONTWAIT)) }
      shutdown(client, SHUT_WR)
      // Unread request bytes would turn the close into a reset that discards the reply: read them out first.
      var sink = [UInt8](repeating: 0, count: 8192)
      while recv(client, &sink, sink.count, 0) > 0 {}
      close(client)
    }
  }

  public func stop() throws {
    shutdownLock.lock()
    defer { shutdownLock.unlock() }
    // Background generations stop with the engine; their durable records stay
    // non-terminal on disk for the next start to reconcile.
    backgroundTasks.cancelAll()
    lock.lock()
    guard listener >= 0 else { lock.unlock(); throw Failure.notRunning }
    let ownedListener = listener
    listener = -1; boundPort = 0; stoppingListener = true
    // Wake the loop before its descriptors can be recycled.
    let wake = wakeup
    wakeup = (-1, -1)
    let running = acceptTask
    for client in clients.values {
      client.task.cancel()
      // Shutdown while the ownership lock is held; cleanup cannot close/reuse
      // this descriptor between collecting it and shutting it down.
      shutdown(client.fd, SHUT_RDWR)
    }
    acceptTask = nil
    lock.unlock()
    // Parked connections hold descriptors but no task, so stop has to close them itself; workers
    // waiting for a permit wake and see the listener gone.
    queueCondition.lock()
    workersStopping = true
    workerGeneration += 1
    let abandoned = queuedClients
    queuedClients.removeAll()
    queueCondition.broadcast()
    queueCondition.unlock()
    lock.lock()
    for job in abandoned {
      if let record = clients.removeValue(forKey: job.id) {
        ReplyDelivery.end(record.fd)
        close(record.fd)
        if record.holdsPermit { releasePermit(reserved: record.reserved) }
      } else {
        close(job.fd)
      }
    }
    lock.unlock()
    for _ in 0..<4 { permitAvailable.signal() }
    // Ask the loop to leave, then **wait for it**. Closing the listener before the
    // loop has stopped reading it is what let a stopped server steal the next
    // server's connection: the descriptor number is handed out again, and a loop
    // still parked on it accepts — and answers — traffic that belongs to the new
    // socket. Waiting makes that impossible rather than unlikely.
    if wake.write >= 0 {
      var byte: UInt8 = 0
      _ = write(wake.write, &byte, 1)
    }
    shutdown(ownedListener, SHUT_RDWR)
    let exited = running == nil || loopExited.wait(timeout: .now() + 5) == .success
    // If the owner has not exited, preserve its descriptors instead of making
    // them available for reuse while it might still touch them.
    if exited {
      if wake.write >= 0 { close(wake.write) }
      if wake.read >= 0 { close(wake.read) }
      close(ownedListener)
      lock.lock(); stoppingListener = false; lock.unlock()
    }
    running?.cancel()
    // A loop that would not leave is reported rather than silently ignored: the
    // caller must not believe the port is free when something still holds it.
    guard exited else { throw Failure.alreadyRunning }
    // Workers wake on the queue close and on their attached connection's task ending. Give them a
    // bounded time; a wedged worker must not make Stop look successful while it still owns a socket.
    _ = workerGroup.wait(timeout: .now() + 5)
    workerThreads.removeAll()
  }

  private func cancelClient(_ id: UUID) {
    lock.lock()
    let task = clients[id]?.task
    lock.unlock()
    task?.cancel()
  }

  /// Returns true once the client has closed its end of the connection, and
  /// false when the watch itself is cancelled.
  ///
  /// A client that gives up (an agent's Esc, a timeout, a closed lid) used to
  /// leave its generation running to max_tokens, holding the engine so the chat
  /// and every later request were refused as busy. A stream noticed only when a
  /// write failed, which never happens during a long prefill; a non-streaming
  /// request never noticed at all. The check never blocks: it polls with a zero
  /// timeout and sleeps between polls, so a watch holds no thread.
  /// True once `client` has bytes to read; false when it closed, the wait was cancelled or `seconds`
  /// passed. Polls with a zero timeout and sleeps between polls, so the wait holds no thread.
  static func waitReadable(_ client: Int32, seconds: Double) async -> Bool {
    let deadline = ContinuousClock.now.advanced(by: .milliseconds(Int(seconds * 1000)))
    var byte: UInt8 = 0
    while !Task.isCancelled, ContinuousClock.now < deadline {
      var descriptor = pollfd(fd: client, events: Int16(POLLIN), revents: 0)
      if poll(&descriptor, 1, 0) > 0 {
        let peeked = recv(client, &byte, 1, Int32(MSG_PEEK | MSG_DONTWAIT))
        if peeked > 0 { return true }
        if peeked == 0 || descriptor.revents & Int16(POLLHUP | POLLERR | POLLNVAL) != 0 { return false }
      }
      do { try await Task.sleep(for: .milliseconds(5)) } catch { return false }
    }
    return false
  }

  static func waitForHangup(_ client: Int32) async -> Bool {
    var byte: UInt8 = 0
    while !Task.isCancelled {
      var descriptor = pollfd(fd: client, events: Int16(POLLIN), revents: 0)
      if poll(&descriptor, 1, 0) > 0 {
        if descriptor.revents & Int16(POLLHUP | POLLERR | POLLNVAL) != 0 { return true }
        // Readable with nothing to read is the peer's FIN. Bytes sent after the
        // request are left in place; they are not a hangup.
        let peeked = recv(client, &byte, 1, Int32(MSG_PEEK | MSG_DONTWAIT))
        if peeked == 0 { return true }
        if peeked < 0, errno != EAGAIN, errno != EWOULDBLOCK, errno != EINTR { return true }
      }
      do { try await Task.sleep(for: .milliseconds(50)) } catch { return false }
    }
    return false
  }

  private func finishedClient(_ id: UUID) {
    lock.lock()
    if let client = clients.removeValue(forKey: id) {
      ReplyDelivery.end(client.fd)
      close(client.fd)
      if client.holdsPermit { releasePermit(reserved: client.reserved) }
    }
    lock.unlock()
  }

  /// Connections being served now from the normal pool and from the control reserve.
  var connectionCounts: (normal: Int, reserved: Int) {
    lock.lock(); defer { lock.unlock() }
    let active = clients.values.filter(\.holdsPermit)
    let reserved = active.filter(\.reserved).count
    return (active.count - reserved, reserved)
  }

  /// Records that the connection's next request is `index + 1`; synchronous so the lock is never
  /// taken directly from an async context.
  private func advanceRequestIndex(_ id: UUID, index: Int) {
    lock.lock()
    defer { lock.unlock() }
    guard var record = clients[id] else { return }
    record.requestIndex = index + 1
    clients[id] = record
  }

  /// A kept-alive connection starts waiting for its next request: it gives its permit back, and the
  /// oldest idle connections beyond the idle limit are closed.
  private func becomeIdle(_ id: UUID) {
    lock.lock(); defer { lock.unlock() }
    guard var record = clients[id], record.holdsPermit, !record.reserved else { return }
    record.holdsPermit = false
    record.idleSince = .now
    clients[id] = record
    releasePermit(reserved: false)
    let idle = clients.filter { $0.value.idleSince != nil }.sorted { $0.value.idleSince! < $1.value.idleSince! }
    for (_, oldest) in idle.dropLast(Self.maximumIdleConnections) { shutdown(oldest.fd, SHUT_RDWR) }
  }

  /// A kept-alive connection's next request arrived: it takes a permit, or is refused when all are busy.
  private func leaveIdle(_ id: UUID) -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard var record = clients[id] else { return false }
    if record.holdsPermit { return true }
    guard capacity.wait(timeout: .now()) == .success else { return false }
    record.holdsPermit = true
    record.idleSince = nil
    clients[id] = record
    return true
  }

  private func pendingClients() -> [Task<Void, Never>] {
    lock.lock(); defer { lock.unlock() }
    return clients.values.map(\.task)
  }

  public func finish() async throws {
    // The socket-loop join may block; never perform it on the UI executor.
    try await Task.detached { [self] in try stopForFinish() }.value
    for task in pendingClients() { await task.value }
  }

  private func stopForFinish() throws {
    shutdownLock.lock()
    defer { shutdownLock.unlock() }
    if isRunning { try stop() }
    lock.lock(); let incomplete = stoppingListener; lock.unlock()
    if incomplete { throw Failure.alreadyRunning }
  }

  // MARK: - Routing

  /// Serves one request. Returns whether the connection may carry another (keep-alive), or nil when a
  /// kept-alive connection closed or stayed idle before sending one.
  private func handle(client: Int32, id: UUID, expectedPort: UInt16, trace: LocalAPIRequestTrace, reserved: Bool = false,
    followUp: Bool = false) async -> Bool? {
    guard !Task.isCancelled else { return followUp ? nil : false }
    // Wait for the request's first bytes without holding a thread: the header read below blocks, and
    // idle connections (kept alive, or opened and silent) must not occupy the concurrency pool.
    guard await Self.waitReadable(client, seconds: connectionIdleTimeoutSeconds) else {
      if followUp { return nil }
      trace.json(client, status: 400, ["error": ["message": "Malformed HTTP request."]])
      return false
    }
    if followUp, !leaveIdle(id) {
      trace.json(client, status: 503, ["error": ["type": "server_error", "message": "The Orvlet Engine is at its connection limit. Retry shortly."]],
        headers: ["Retry-After": "1"])
      return false
    }
    // Headers are read without holding a thread, within a total deadline and size (readHead).
    guard let head = await HTTPRequest.readHead(from: client) else {
      if followUp { return nil }
      trace.json(client, status: 400, ["error": ["message": "Malformed HTTP request."]])
      return false
    }
    var request = head
    // A HEAD reply never carries a body, whatever its status.
    HTTPConnection.current?.head = request.method == "HEAD"
    guard !Task.isCancelled else { return false }
    trace.method = ["GET", "POST", "OPTIONS", "HEAD", "PUT", "DELETE"].contains(request.method) ? request.method : "OTHER"
    trace.route = ["/health", EngineBrowserChatAPI.route, "/v1/models", "/v1/chat/completions", "/v1/completions", FIMCompletionsAPI.route, "/v1/messages", "/v1/embeddings",
      "/v1/audio/transcriptions", "/v1/audio/alignments", "/v1/audio/speech", "/v1/audio/voices", "/v1/images/generations", LMStudioChatAPI.route,
      NeuralSpeechAPI.statusRoute, NeuralSpeechAPI.installRoute, NeuralSpeechAPI.cancelRoute,
      EngineLoraAdaptersAPI.route, EngineContextAdmissionAPI.route, "/v1/3d/generations", "/v1/recall", EngineRealtimeTranscription.route].first {
      request.path == $0 || request.path == $0 + "/"
    } ?? SpeakerDiarizationAPI.route(for: request.path)
      ?? EngineAssetExportAPI.route(for: request.path)
      ?? EngineMonitor.route(for: request.path) ?? EngineMonitor.flowRoute(for: request.path)
      ?? OllamaCompatibleAPI.route(for: request.path)
      ?? EngineCacheAPI.route(for: request.path)
      ?? (SystemOneAPI.matches(request.path) ? SystemOneAPI.route : nil)
      ?? (SystemOneTournamentAPI.matches(request.path) ? SystemOneTournament.route : nil)
      ?? (TypedDecisionAPI.matches(request.path) ? TypedDecisionAPI.route : nil)
      ?? EngineUtilityAPI.route(for: request.path) ?? ResponsesAPI.route(for: request.path)
      ?? EngineAPIVideoBroker.gatewayPattern(request.path)
      ?? (request.path.hasPrefix(EngineCancellationRegistry.routePrefix) ? EngineCancellationRegistry.route : nil) ?? "Unknown endpoint"
    guard request.headers["host"] == "127.0.0.1:\(expectedPort)" || request.headers["host"] == "localhost:\(expectedPort)"
    else {
      trace.json(client, status: 403, ["error": ["message": "Use the loopback endpoint address."]])
      return false
    }
    // Native clients use a key. Web pages do not receive ambient access to local inference.
    if let origin = request.headers["origin"] {
      // A web page gets no ambient access: only an origin on the user's trusted list may call, and it still needs the key.
      guard trustedOrigins.contains(origin) || EngineBrowserChatAPI.isOwnOrigin(origin, port: expectedPort) else {
        trace.json(client, status: 403, ["error": ["message": "This browser origin is not on the trusted list. Add it in Settings to let a web page call the local API."]])
        return false
      }
      HTTPConnection.current?.allowOrigin = origin
      if request.method == "OPTIONS" {
        trace.json(client, status: 200, [:], headers: [
          "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS", "Access-Control-Max-Age": "600",
          "Access-Control-Allow-Headers": "authorization, content-type, x-api-key, x-orvlet-stage-profile"])
        return false
      }
    }
    // The browser chat page is static and carries no data, so it loads without a key and asks for one after a 401 (row 2830).
    if (request.method == "GET" || request.method == "HEAD"), EngineBrowserChatAPI.matches(request.path) {
      trace.page(client, EngineBrowserChatAPI.html, headers: EngineBrowserChatAPI.headers)
      return false
    }
    guard authenticated(request.headers) else {
      trace.json(client, status: 401, ["error": ["message": "A valid local API key is required. Use Authorization: Bearer or x-api-key."]])
      return false
    }
    // A connection admitted from the control reserve may only cancel, and is refused before its body
    // is read or any inference is admitted.
    guard !reserved || (request.method == "POST" && trace.route == EngineCancellationRegistry.route) else {
      trace.json(client, status: 503, ["error": ["type": "server_error", "message": "The Orvlet Engine is at its connection limit; only request cancellation is admitted now."]],
        headers: ["Retry-After": "2"])
      return false
    }
    // A client may ask for this request's model stages to be measured (row 1591).
    if request.headers["x-orvlet-stage-profile"] == "1" { trace.meter?.requestStageProfile() }
    // Authenticate and bound uploads before allocating or waiting for their body.
    let limit = trace.route == "/v1/audio/transcriptions" ? LocalTranscriptionRequest.maximumBodyBytes
      : trace.route == "/v1/audio/alignments" ? LocalTranscriptAlignmentRequest.maximumBodyBytes
      : trace.route == SpeakerDiarizationAPI.diarizeRoute ? SpeakerDiarizationRequest.maximumBodyBytes
      : trace.route == "/v1/audio/speech" ? LocalSpeechSynthesisRequest.maximumBodyBytes
      : trace.route == "/v1/images/generations" ? ImageGenerationRequest.maximumBodyBytes
      : trace.route == SystemOneAPI.route ? SystemOneRequest.maximumBodyBytes
      : trace.route == "/api/embed" ? 196_608
      : trace.route == EngineCacheAPI.warmRoute ? LocalAPIRequest.maximumBodyBytes
      : trace.route == EngineLoraAdaptersAPI.route ? EngineLoraAdaptersAPI.maximumBodyBytes
      : trace.route == EngineContextAdmissionAPI.route ? 4096
      : trace.route == "/v1/3d/generations" ? Row5673DGenerationRequest.maximumBodyBytes
      : trace.route.hasPrefix(EngineAPIVideoBroker.routePrefix) ? EngineAPIVideoBroker.maximumBodyBytes
      : ["/v1/chat/completions", "/v1/messages"].contains(trace.route) ? EngineImageLimits.maximumChatBodyBytes
      : LocalAPIRequest.maximumBodyBytes
    guard request.declaredLength <= limit else {
      trace.json(client, status: 413, ["error": ["message": "Request body exceeds this endpoint's limit."]]); return false
    }
    if let expectation = request.headers["expect"] {
      guard expectation.lowercased() == "100-continue" else {
        trace.json(client, status: 400, ["error": ["message": "Unsupported HTTP expectation."]]); return false
      }
      guard HTTPReply.write(client, Data("HTTP/1.1 100 Continue\r\n\r\n".utf8)) else { return false }
    }
    var bodyOversize = false
    guard let complete = await request.readBody(from: client, limit: limit, oversize: &bodyOversize) else {
      if bodyOversize {
        trace.json(client, status: 413, ["error": ["message": "Request body exceeds this endpoint's limit."]]); return false
      }
      trace.json(client, status: 400, ["error": ["message": "Incomplete HTTP request body."]]); return false
    }
    request = complete
    // Bounded admission (row 2262): the tenth request is refused, and none is admitted once the engine is stopping.
    let countsAsInference = Self.isInference(method: request.method, route: trace.route)
    if countsAsInference {
      guard admitInference() else {
        let stopping = admissionState.stopping
        trace.json(client, status: 503, ["error": ["type": "server_error", "code": stopping ? "engine_stopping" : "engine_busy",
          "message": stopping ? "The Orvlet Engine is stopping." : "The Orvlet Engine has \(Self.maximumInFlightInference) requests in flight. Retry shortly."]],
          headers: ["Retry-After": "2"])
        return false
      }
    }
    defer { if countsAsInference { releaseInference() } }
    // From here the request is complete and any work is on the client's behalf,
    // so a client that hangs up cancels it rather than leaving it to run.
    let hangup = Task.detached { [self] in
      guard await Self.waitForHangup(client) else { return }
      cancelClient(id)
    }
    // Keep-alive when the client asks for it (HTTP/1.1 unless `Connection: close`, HTTP/1.0 with
    // `Connection: keep-alive`), the request was read exactly and it is not a protocol upgrade.
    let connection = request.headers["connection"]?.lowercased() ?? ""
    let keepAlive = !reserved && !request.overread && request.headers["upgrade"] == nil && !(HTTPConnection.current?.last ?? true)
      && (request.version == "HTTP/1.1" ? !connection.contains("close") : connection.contains("keep-alive"))
    HTTPConnection.current?.requested = keepAlive
    // The request's place in line (specs/orvlet-engine-serving.md, "Priorities").
    let priority: EngineRequestPriority
    do {
      // Cache warming and the imprint routes (row 2019) read a priority too and default to
      // background: they are never interactive work the user is waiting on.
      let cacheSide = request.method == "POST" && [EngineCacheAPI.warmRoute, EngineCacheAPI.draftRoute,
        EngineCacheAPI.imprintRoute, EngineCacheAPI.imprintPreloadRoute, EngineCacheAPI.imprintDeleteRoute].contains(
        EngineCacheAPI.route(for: request.path))
      priority = EngineRequestPriority.readsPriority(method: request.method, path: request.path) || cacheSide
        ? try EngineRequestPriority.requested(headers: request.headers, body: request.body) ?? (cacheSide ? .background : .interactive)
        : .interactive
    } catch {
      trace.json(client, status: 400, ["error": ["message": LocalModelServer.message(for: error), "type": "invalid_request_error"]])
      hangup.cancel()
      await hangup.value
      return false
    }
    // The caller (owner, API key, LAN peer), which scopes cache partitions and gateway slot caps.
    let caller = EngineCallerScope.caller(headers: request.headers, secret: apiGatewaySecret)
    return await NativeRecallServiceRow1702.$active.withValue(recall) {
    await EngineLoraAdapterScope.$localHTTP.withValue(true) {
    await EngineCallerScope.$current.withValue(caller) { await EngineRequestPriority.$current.withValue(priority) { await { () async -> Bool in
    switch (request.method, request.path) {
    case ("GET", "/health"), ("GET", "/health/"):
      // Listener liveness only: no discovery, model admission or inference readiness claim.
      let state = admissionState
      var health: [String: Any] = ["status": state.stopping ? "stopping" : "ok", "service": "orvlet-engine",
        "version": OrvletEngineMain.version, "busy": state.inFlight > 0, "queued": state.queued, "in_flight": state.inFlight,
        "stopping": state.stopping, "uptime_seconds": Int(Date().timeIntervalSince(startedAt))]
      if let keepAlive = await responder.keepAliveSeconds() { health["keep_alive_seconds"] = keepAlive }
      trace.json(client, status: state.stopping ? 503 : 200, health)
    case ("GET", "/v1/models"), ("GET", "/v1/models/"):
      await serveModels(client, trace: trace)
    case ("GET", "/v1/recall"), ("GET", "/v1/recall/"):
      trace.json(client, status: 200, recall?.statusJSON() ?? NativeRecallServiceRow1702.disabledStatus)
    case ("DELETE", "/v1/recall"), ("DELETE", "/v1/recall/"):
      guard let recall else {
        trace.json(client, status: 200, ["enabled": false, "cleared": false, "tokenCount": 0])
        break
      }
      do {
        try recall.clear()
        trace.json(client, status: 200, ["enabled": true, "cleared": true, "tokenCount": recall.statusJSON()["tokenCount"] ?? 0])
      } catch {
        trace.json(client, status: 409, ["error": ["type": "conflict", "message": Self.message(for: error)]])
      }
    case ("POST", "/v1/chat/completions"), ("POST", "/v1/chat/completions/"):
      await serveChat(client, body: request.body, anthropic: false, trace: trace,
        allowsModelLoad: LANGateway.allowsModelLoad(request.headers), headers: request.headers, connection: id)
    case ("POST", "/v1/messages"), ("POST", "/v1/messages/"):
      await serveChat(client, body: request.body, anthropic: true, trace: trace,
        allowsModelLoad: LANGateway.allowsModelLoad(request.headers), headers: request.headers, connection: id)
    case (_, _) where trace.route == EngineCancellationRegistry.route:
      // Cancel one running chat request by its id (specs/orvlet-engine-request-cancellation.md).
      guard request.method == "POST" else {
        trace.json(client, status: 405, ["error": ["type": "invalid_request_error", "message": "\(request.method) is not allowed here."]]); break
      }
      guard request.query == nil, let requestID = EngineCancellationRegistry.pathID(request.path) else {
        trace.json(client, status: 400, ["error": ["type": "invalid_request_error",
          "message": "The request id must be [A-Za-z0-9][A-Za-z0-9_.:-]*, at most 105 characters, with no encoded characters or query string."]]); break
      }
      // An id sent as a hint was prefixed with chatcmpl-; the path may name it either way.
      var named = requestID, result = cancellations.cancel(requestID)
      if !result.cancelled, !requestID.hasPrefix("chatcmpl-"), !requestID.hasPrefix("msg_") {
        let prefixed = EngineCancellationRegistry.prefixed(requestID)
        let retried = cancellations.cancel(prefixed)
        if retried.cancelled { named = prefixed; result = retried }
      }
      trace.json(client, status: 200, ["ok": result.cancelled, "request_id": named, "cancelled": result.cancelled,
        "active_requests": result.active])
    case (_, _) where trace.route == EngineAssetExportAPI.route:
      // Local export of generated images and 3D scenes (row 2690, specs/orvlet-engine-asset-export-row2690.md).
      guard request.method == "GET" else {
        trace.json(client, status: 405, ["error": ["message": "Assets are read with GET."]], headers: ["Allow": "GET"])
        return false
      }
      if request.path == EngineAssetExportAPI.route || request.path == EngineAssetExportAPI.route + "/" {
        trace.json(client, status: 200, EngineAssetExportAPI.list(stateDirectory: stateDirectory))
      } else {
        switch EngineAssetExportAPI.read(path: request.path, stateDirectory: stateDirectory) {
        case .file(let data, let mime): trace.binary(client, data, type: mime)
        case .invalid: trace.json(client, status: 400, ["error": ["message": "Name an asset as /v1/assets/{images|scenes3d}/{file name}."]])
        case .missing: trace.json(client, status: 404, ["error": ["message": "No such asset."]])
        }
      }
    case ("POST", "/v1/3d/generations"), ("POST", "/v1/3d/generations/"):
      // Bounded low-poly GLB scenes from a chat model (specs/orvlet-engine-row567-3d-generation.md).
      do {
        let parsed = try Row5673DGenerationRequest(body: request.body)
        trace.model = parsed.model
        let result = try await Row5673DAPI.generate(request: parsed, stateDirectory: stateDirectory,
          allowsModelLoad: LANGateway.allowsModelLoad(request.headers)) { [responder] model, inference in
          try await responder.complete(model: model, request: inference)
        }
        trace.json(client, status: 200, result.response)
      } catch { replyError(client, error: error, anthropic: false, trace: trace) }
    case (_, _) where trace.route == EngineLoraAdaptersAPI.route:
      // llama.cpp-compatible adapter list and API defaults (specs/orvlet-engine-lora-adapters.md).
      let outcome = await EngineLoraAdaptersAPI.serve(client, method: request.method, body: request.body,
        manager: responder as? any EngineLoraAdapterManaging)
      trace.status = outcome.status; trace.outcome = outcome.result
    case (_, _) where trace.route == LMStudioChatAPI.route:
      // LM Studio-style stateful chat (specs/lmstudio-stateful-chat.md); it writes its own reply.
      let outcome = await LMStudioChatAPI(responder: responder, store: responseStore,
        headers: APIMCPTools.trustedHeaders(request.headers, secret: apiGatewaySecret), keyTable: apiKeyTable,
        toolBroker: apiToolBroker).serve(client, method: request.method, body: request.body,
        allowsModelLoad: LANGateway.allowsModelLoad(request.headers))
      trace.status = outcome.status; trace.outcome = outcome.result
      if let model = outcome.model { trace.model = model }
      if let completion = outcome.completion { trace.completion = completion }
    case (_, _) where trace.route == CompletionsAPI.route:
      // Raw text completions (specs/orvlet-engine-runtime-parity.md, "Raw completions"); they write their own reply.
      let outcome = await CompletionsAPI(responder: responder).serve(client, method: request.method, body: request.body,
        allowsModelLoad: LANGateway.allowsModelLoad(request.headers))
      trace.status = outcome.status; trace.outcome = outcome.result
      if let model = outcome.model { trace.model = model }
      if let completion = outcome.completion { trace.completion = completion }
    case (_, _) where trace.route == FIMCompletionsAPI.route:
      // Structured Fill-in-the-Middle completions (specs/orvlet-engine-wisp21-eagle3.md).
      let outcome = await FIMCompletionsAPI(responder: responder, indexes: workspaceFIMIndexes, singleFlight: fimSingleFlight).serve(
        client, method: request.method, body: request.body,
        allowsModelLoad: LANGateway.allowsModelLoad(request.headers))
      trace.status = outcome.status; trace.outcome = outcome.result
      if let model = outcome.model { trace.model = model }
      if let completion = outcome.completion { trace.completion = completion }
    case _ where trace.route == SystemOneTournament.route:
      let outcome = await SystemOneTournamentAPI(responder: responder).serve(client, method: request.method, body: request.body,
        allowsModelLoad: LANGateway.allowsModelLoad(request.headers))
      trace.status = outcome.status; trace.outcome = outcome.result
      if let model = outcome.model { trace.model = model }
      if let completion = outcome.completion { trace.completion = completion }
    case _ where trace.route == SystemOneAPI.route:
      let outcome = await SystemOneAPI(responder: responder).serve(client, method: request.method, body: request.body,
        allowsModelLoad: LANGateway.allowsModelLoad(request.headers))
      trace.status = outcome.status; trace.outcome = outcome.result
      if let model = outcome.model { trace.model = model }
      if let completion = outcome.completion { trace.completion = completion }
    case _ where trace.route == TypedDecisionAPI.route:
      // Typed decisions (specs/orvlet-engine-decisions.md); they write their own reply.
      let outcome = await TypedDecisionAPI(responder: responder).serve(client, method: request.method, body: request.body)
      trace.status = outcome.status; trace.outcome = outcome.result
      if let model = outcome.model { trace.model = model }
      if let completion = outcome.completion { trace.completion = completion }
    case ("POST", "/v1/embeddings"), ("POST", "/v1/embeddings/"):
      await serveEmbeddings(client, body: request.body, trace: trace)
    case ("POST", "/v1/audio/transcriptions"), ("POST", "/v1/audio/transcriptions/"):
      await serveTranscription(client, body: request.body, contentType: request.headers["content-type"], trace: trace)
    case ("POST", "/v1/audio/alignments"), ("POST", "/v1/audio/alignments/"):
      await serveAlignment(client, body: request.body, contentType: request.headers["content-type"], trace: trace)
    case ("POST", "/v1/audio/speech"), ("POST", "/v1/audio/speech/"):
      await serveSpeech(client, body: request.body, trace: trace)
    case ("POST", "/v1/images/generations"), ("POST", "/v1/images/generations/"):
      await serveImages(client, body: request.body, trace: trace)
    case (_, _) where SpeakerDiarizationAPI.route(for: request.path) != nil:
      // Speaker diarization, its model and voiceprints (specs/speakerkit-voiceprint-diarization-v153-row-1190.md).
      let reply = await SpeakerDiarizationAPI.serve(method: request.method, path: request.path, body: request.body,
        contentType: request.headers["content-type"], responder: diarizationResponder, caller: EngineCallerScope.current, client: client)
      if reply.streamed { trace.outcome = .completed; break } else if let text = reply.text { trace.text(client, text) } else { trace.json(client, status: reply.status, reply.body) }
    case (_, _) where NeuralSpeechAPI.routes.contains(trace.route):
      // The neural speech model's state, download and removal (specs/neural-voice-synthesis.md).
      let reply = await NeuralSpeechAPI.serve(method: request.method, route: trace.route,
        neural: await speechResponder?.neuralSpeech(), caller: EngineCallerScope.current, body: request.body)
      trace.json(client, status: reply.status, reply.body)
    case ("GET", "/v1/audio/voices"), ("GET", "/v1/audio/voices/"):
      let voices = await speechResponder?.voices() ?? []
      trace.json(client, status: 200, ["object": "list", "data": voices.map(\.json)])
    case ("GET", "/v1/audio/personal-voice/status"):
      let state = await speechResponder?.personalVoiceAuthorization() ?? NativeSpeechSynthesis.personalVoiceAuthorizationState().rawValue
      trace.json(client, status: 200, ["authorization": state])
    case ("POST", "/v1/audio/personal-voice/authorize"):
      guard EngineCallerScope.current == nil else {
        trace.json(client, status: 403, ["error": ["type": "permission_denied", "code": "permission_denied",
          "message": "Only Orvlet on this Mac can request Apple Personal Voice authorization."]])
        break
      }
      let state = await speechResponder?.requestPersonalVoiceAuthorization() ?? NativeSpeechSynthesis.PersonalVoiceAuthorizationState.denied.rawValue
      trace.json(client, status: 200, ["authorization": state])
    case (_, _) where monitor != nil && EngineMonitor.flowRoute(for: request.path) != nil:
      // A recent request's measured flow (specs/orvlet-engine-request-flow-row-1591.md).
      guard request.method == "GET" else {
        trace.json(client, status: 405, ["error": ["message": "Use GET for a request flow."]]); break
      }
      let reply = monitor!.flowReply(path: request.path)
      trace.json(client, status: reply.status, reply.body)
    case ("GET", _) where monitor != nil && EngineMonitor.route(for: request.path) != nil:
      switch await monitor!.reply(route: trace.route) {
      case .json(let object): trace.json(client, status: 200, object)
      case .text(let text): trace.text(client, text)
      }
    case _ where trace.route == EngineContextAdmissionAPI.route:
      let reply = await EngineContextAdmissionAPI.serve(method: request.method, body: request.body,
        engine: responder as? any EngineContextAdmitting)
      trace.json(client, status: reply.status, reply.body)
    case _ where EngineCacheAPI.route(for: request.path) != nil:
      // Cache, slot, control and parser routes (specs/orvlet-engine-cache-and-reasoning.md).
      let reply = await EngineCacheAPI.serve(method: request.method, path: request.path, route: trace.route,
        body: request.body, engine: cacheControl, controls: requestControls)
      trace.json(client, status: reply.status, reply.body)
    case _ where OllamaCompatibleAPI.route(for: request.path) != nil:
      // Ollama-compatible routes (specs/orvlet-engine-structured-output.md); they write their own reply.
      let outcome = await OllamaCompatibleAPI(responder: responder, embeddings: embeddingResponder).serve(client, method: request.method, route: trace.route, body: request.body)
      trace.status = outcome.status; trace.outcome = outcome.result
      trace.providerPromptTokens = outcome.embeddingPromptTokens
      if let model = outcome.model { trace.model = model }
      if let completion = outcome.completion { trace.completion = completion }
    case ("GET", _) where trace.route == "/v1/responses" && request.headers["upgrade"] != nil:
      // The Responses API's WebSocket mode (specs/orvlet-engine-runtime-parity.md, "WebSocket mode").
      guard let accept = EngineWebSocket.accept(headers: request.headers) else {
        trace.json(client, status: 400, ["error": ["type": "invalid_request_error",
          "message": "A WebSocket upgrade needs Upgrade: websocket, Connection: Upgrade, Sec-WebSocket-Version: 13 and a valid Sec-WebSocket-Key."]])
        break
      }
      guard HTTPReply.write(client, EngineWebSocket.handshakeReply(accept: accept)) else { trace.outcome = .cancelled; break }
      let outcome = await ResponsesAPI(responder: responder, store: responseStore,
        allowsModelLoad: LANGateway.allowsModelLoad(request.headers)).serveWebSocket(EngineWebSocket(client: client, idleSeconds: webSocketIdleSeconds),
        begin: { [monitor] in
          let response = LocalAPIRequestTrace()
          response.method = "WEBSOCKET"; response.route = "/v1/responses"
          response.meter = monitor?.metrics.makeMeter(id: response.id)
          return response
        },
        end: { [self] response, outcome in
          response.status = outcome.status; response.outcome = outcome.result
          if let model = outcome.model { response.model = model }
          if let completion = outcome.completion { response.completion = completion }
          let receipt = response.receipt()
          monitor?.record(receipt)
          await onRequest(receipt)
        })
      trace.status = 101; trace.outcome = outcome.result
      if let model = outcome.model { trace.model = model }
      if let completion = outcome.completion { trace.completion = completion }
    case ("GET", _) where trace.route == EngineRealtimeTranscription.route && request.headers["upgrade"] != nil:
      // Streaming Whisper transcription with Silero VAD (specs/voice-silero-whisper-v153-row1124.md).
      guard let whisperResponder else {
        trace.json(client, status: 400, ["error": ["type": "invalid_request_error", "message": "This engine cannot stream transcription."]])
        break
      }
      guard let model = EngineRealtimeTranscription.model(fromQuery: request.query) else {
        trace.json(client, status: 400, ["error": ["type": "invalid_request_error",
          "message": "Name one Whisper checkpoint by its absolute folder path: /v1/realtime?model=<path>."]])
        break
      }
      guard let accept = EngineWebSocket.accept(headers: request.headers) else {
        trace.json(client, status: 400, ["error": ["type": "invalid_request_error",
          "message": "A WebSocket upgrade needs Upgrade: websocket, Connection: Upgrade, Sec-WebSocket-Version: 13 and a valid Sec-WebSocket-Key."]])
        break
      }
      guard HTTPReply.write(client, EngineWebSocket.handshakeReply(accept: accept)) else { trace.outcome = .cancelled; break }
      await EngineRealtimeTranscription.serve(
        socket: EngineWebSocket(client: client, idleSeconds: webSocketIdleSeconds), model: model, whisper: whisperResponder,
        chat: responder, speech: speechResponder)
      trace.status = 101
    case _ where EngineUtilityAPI.route(for: request.path) != nil || ResponsesAPI.route(for: request.path) != nil:
      // Token utilities, rerank and the Responses API (specs/orvlet-engine-runtime-parity.md); they write their own reply.
      let outcome = EngineUtilityAPI.route(for: request.path) != nil
        ? await serveUtility(client, method: request.method, route: trace.route, body: request.body,
          headers: request.headers, connection: id)
        : await ResponsesAPI(responder: responder, store: responseStore,
          backgroundStore: backgroundStore, backgroundTasks: backgroundTasks, allowsModelLoad: LANGateway.allowsModelLoad(request.headers),
          headers: APIMCPTools.trustedHeaders(request.headers, secret: apiGatewaySecret), keyTable: apiKeyTable, toolBroker: apiToolBroker)
          .serve(client, method: request.method, route: trace.route,
          path: request.path, query: request.query, body: request.body)
      trace.status = outcome.status; trace.outcome = outcome.result
      if let model = outcome.model { trace.model = model }
      if let completion = outcome.completion { trace.completion = completion }
      if outcome.status == 499 { trace.errorCode = "request_cancelled" }
    case _ where EngineAPIVideoBroker.matches(request.path):
      // OpenAI-shaped videos, handed to the desktop Host's media jobs through Main (row 1630).
      await EngineAPIVideoBroker.serve(client, trace: trace, broker: apiVideoBroker, keyTable: apiKeyTable,
        method: request.method, path: request.path, query: request.query,
        headers: APIMCPTools.trustedHeaders(request.headers, secret: apiGatewaySecret), body: request.body)
    case _ where trace.route != "Unknown endpoint":
      trace.json(client, status: 405, ["error": ["message": "\(request.method) is not allowed here."]])
    default:
      trace.json(
        client, status: 404,
        ["error": ["message": "Unknown endpoint \(request.method) \(request.path).", "type": "invalid_request_error"]])
    }
    // Joined, not just cancelled, so the watch never outlives the descriptor.
    hangup.cancel()
    await hangup.value
    return HTTPConnection.keepsOpen && trace.outcome != .cancelled && trace.status != 101
    }() } }
    }
    }
  }

  private func serveModels(_ client: Int32, trace: LocalAPIRequestTrace) async {
    let listing = await responder.modelListing()
    let created = Int(Date().timeIntervalSince1970)
    // `loaded` says whether naming the model waits for a load, as LM Studio's
    // and Ollama's listings of downloaded models do.
    var models: [[String: Any]] = listing.map { entry in
      var capabilities = ["chat"]
      if entry.vision { capabilities.append("vision") }
      if entry.reasoning { capabilities.append("reasoning") }
      capabilities.append("3d_generation")
      var model: [String: Any] = ["id": entry.id, "object": "model", "created": created, "owned_by": "orvlet-engine",
        "capabilities": capabilities, "loaded": entry.loaded]
      if let format = entry.format { model["format"] = format }
      if let context = entry.contextTokens { model["context_length"] = context; model["max_model_len"] = context }
      if let controls = entry.reasoningControls { model["reasoning"] = controls.wire }
      if let target = entry.aliasOf { model["alias_of"] = target }
      if let tools = entry.tools { model["supports_tools"] = tools }
      return model
    }
    for id in await embeddingResponder?.embeddingModelIdentifiers() ?? [] {
      models.append(["id": id, "object": "model", "created": created, "owned_by": "orvlet-engine",
        "capabilities": ["embeddings"]])
    }
    if let id = await transcriptionResponder?.transcriptionModel() {
      models.append(["id": id, "object": "model", "created": created, "owned_by": "orvlet-engine",
        "capabilities": ["transcription"], "response_formats": ["json", "text", "verbose_json", "srt", "vtt"]])
    }
    let neuralPhase = await speechResponder?.neuralSpeech()?.status().phase
    if neuralPhase == .installed {
      models.append(["id": NeuralSpeechModel.modelID, "object": "model", "created": created, "owned_by": "orvlet-engine",
        "capabilities": ["speech"], "response_formats": ["wav", "pcm"], "voice_count": NeuralSpeechModel.voices.count,
        "voices_endpoint": NeuralSpeechAPI.statusRoute, "sample_rate": NativeSpeechAudio.sampleRate])
    }
    if let voices = await speechResponder?.voices(), !voices.isEmpty {
      models.append(["id": NativeSpeechSynthesis.modelID, "object": "model", "created": created, "owned_by": "orvlet-engine",
        "capabilities": ["speech"], "response_formats": ["wav", "pcm"], "voice_count": voices.count,
        "voices_endpoint": "/v1/audio/voices", "sample_rate": NativeSpeechAudio.sampleRate])
    }
    if let image = await imageResponder?.imageModelListing() {
      models.append(["id": image.id, "object": "model", "created": created, "owned_by": "orvlet-engine",
        "capabilities": ["images"], "family": image.family.rawValue, "loaded": image.loaded])
    }
    trace.json(client, status: 200, [
      "object": "list",
      "data": models,
    ])
  }

  // MARK: - Model protocol

  private func serveSpeech(_ client: Int32, body: Data, trace: LocalAPIRequestTrace) async {
    var streamStarted = false
    do {
      let request = try LocalSpeechSynthesisRequest(body: body)
      guard request.isNeural || request.model == NativeSpeechSynthesis.modelID else {
        trace.json(client, status: 404, ["error": ["type": "invalid_request_error", "code": "model_not_found",
          "message": "This endpoint speaks with the model '\(NativeSpeechSynthesis.modelID)' (Apple voices: GET /v1/audio/voices) or '\(NeuralSpeechModel.modelID)' (neural voices: GET \(NeuralSpeechAPI.statusRoute))."]]); return
      }
      let appleVoices = request.isNeural ? 1 : (await speechResponder?.voices().count ?? 0)
      guard let speechResponder, appleVoices > 0 else {
        throw CoreFailure(code: "unavailable_capability", message: "No installed Apple speech voices are available to this engine.")
      }
      trace.model = request.model
      if request.streaming {
        guard HTTPReply.beginBinaryStream(client, contentType: "application/octet-stream") else {
          trace.status = 200; trace.outcome = .cancelled; return
        }
        streamStarted = true
        let delivered = SpeechStreamDelivered()
        let audio = try await speechResponder.synthesizeStream(request) { chunk in
          delivered.note(HTTPReply.chunk(client, chunk))
        }
        try Task.checkCancellation()
        _ = HTTPReply.write(client, Data("0\r\n\r\n".utf8))
        trace.audioSeconds = audio.duration
        trace.status = 200
        trace.outcome = delivered.value ? .completed : .cancelled
        return
      }
      let audio = try await speechResponder.synthesize(request)
      try Task.checkCancellation()
      trace.audioSeconds = audio.duration
      trace.binary(client, audio.data(format: request.format), type: request.format == "wav" ? "audio/wav" : "application/octet-stream")
    } catch {
      if streamStarted {
        // The 200 and chunked headers are already on the wire; a JSON error would corrupt the
        // stream. End it cleanly and record the failure.
        _ = HTTPReply.write(client, Data("0\r\n\r\n".utf8))
        trace.status = 200
        trace.outcome = .failed
        trace.errorCode = (error as? CoreFailure)?.code ?? "provider_failure"
      } else {
        replyError(client, error: error, anthropic: false, trace: trace)
      }
    }
  }

  private func serveTranscription(_ client: Int32, body: Data, contentType: String?, trace: LocalAPIRequestTrace) async {
    do {
      let request = try LocalTranscriptionRequest(body: body, contentType: contentType)
      if request.diarize {
        // Speakers plus word timings (specs/speakerkit-voiceprint-diarization-v153-row-1190.md, row 2647).
        guard EngineCallerScope.current == nil else {
          throw CoreFailure(code: "permission_denied", message: "Only Orvlet on this Mac can request speaker diarization.")
        }
        let whisperModel = WhisperCheckpoint.directory(fromModel: request.model) != nil
        guard request.model == AppleSpeechTranscriber.modelID || whisperModel else {
          throw CoreFailure(code: "invalid_input", message: "Speaker diarization is available with the on-device model '\(AppleSpeechTranscriber.modelID)' or a local Whisper checkpoint.")
        }
        guard let diarizationResponder else { throw SpeakerDiarizationModel.unavailable("This Orvlet Engine has no speaker diarization.") }
        let whisper = whisperResponder
        if whisperModel, whisper == nil { throw CoreFailure(code: "unavailable_capability", message: "This engine cannot run Whisper.") }
        trace.model = whisperModel ? "whisper" : request.model
        let language = request.language, speakers = request.speakers, model = request.model
        // Row 2633: with stream=true the reply is an event stream: the speakers first, a segment as each speaker run is
        // transcribed (Whisper) or all of them at the end (on-device), then the same body as the blocking reply.
        let streaming = request.streaming
        let stream = EventStreamStart(client: client)
        let result: (transcript: LocalTranscript, report: SpeakerDiarizationReport, segments: [SpeakerTranscriptSegment],
          words: [LocalTranscriptWord])
        do {
          result = try await request.withUploadedAudio { file in
            if whisperModel, let whisper {
              // Whisper has no word timings: each speaker run is transcribed on its own.
              return try await SpeakerTurnTranscription.whisper(file: file, model: model, language: language, speakers: speakers,
                diarization: diarizationResponder, whisper: whisper,
                onDiarized: { report in
                  guard streaming, stream.begin() else { return }
                  HTTPReply.event(client, payload: ["type": "transcript.diarization", "speakers": report.json["speakers"] ?? 0,
                    "turns": report.json["segments"] ?? []], name: "transcript.diarization")
                },
                onSegment: { segment in
                  guard streaming else { return }
                  HTTPReply.event(client, payload: ["type": "transcript.segment", "segment": segment.json], name: "transcript.segment")
                })
            }
            return try await diarizationResponder.transcribeWithSpeakers(file: file, language: language, speakers: speakers, exclusive: false)
          }
          try Task.checkCancellation()
        } catch {
          // A failure after the stream began is an error event, never a fabricated completion.
          guard stream.began, !(error is CancellationError) else { throw error }
          HTTPReply.event(client, payload: ["type": "error", "error": ["type": "server_error", "message": Self.message(for: error)]], name: "error")
          HTTPReply.endEventStream(client, includeDone: false)
          trace.outcome = .failed
          return
        }
        trace.audioSeconds = result.transcript.duration
        let cues = TranscriptCues.from(words: result.words) ?? TranscriptCues.from(segments: result.segments) ?? []
        let timed = LocalTimedTranscript(transcript: result.transcript, words: result.words, cues: cues)
        if request.isSubtitle {
          trace.text(client, try request.subtitles(timed),
            contentType: request.format == "vtt" ? "text/vtt; charset=utf-8" : "application/x-subrip; charset=utf-8")
          return
        }
        var response = try request.response(result.transcript, timed: timed)
        let report = result.report.json
        response["diarization"] = ["id": report["id"]!, "model": report["model"]!, "speakers": report["speakers"]!,
          "turns": report["segments"]!, "overlap_seconds": report["overlap_seconds"]!,
          "suggestions_available": report["suggestions_available"]!]
        response["segments"] = result.segments.map(\.json)
        // How words reached speakers: by word timing (on-device) or by transcribing each speaker run (Whisper).
        response["speaker_assignment"] = whisperModel ? "speaker_runs" : "word_timings"
        if streaming {
          guard stream.begin() else { throw CancellationError() }
          if !whisperModel {
            HTTPReply.event(client, payload: ["type": "transcript.diarization", "speakers": report["speakers"] ?? 0, "turns": report["segments"] ?? []],
              name: "transcript.diarization")
            for segment in result.segments { HTTPReply.event(client, payload: ["type": "transcript.segment", "segment": segment.json], name: "transcript.segment") }
          }
          HTTPReply.event(client, payload: ["type": "transcript.text.done", "response": response], name: "transcript.text.done")
          HTTPReply.endEventStream(client, includeDone: false)
          trace.outcome = .completed
          return
        }
        trace.json(client, status: 200, response)
        return
      }
      if request.model.hasPrefix(EngineQwenASR.prefix) {
        guard EngineCallerScope.current == nil else {
          throw CoreFailure(code: "invalid_input", message: "Only the local owner can select a Qwen3-ASR checkpoint folder.")
        }
        _ = try EngineQwenASR.languageName(request.language)
        _ = try EngineQwenASR.directory(model: request.model)
      }
      if WhisperCheckpoint.directory(fromModel: request.model) != nil {
        // A user-chosen Whisper checkpoint (specs/voice-silero-whisper-v153-row1124.md, "File transcription").
        guard let whisperResponder else { throw CoreFailure(code: "unavailable_capability", message: "This engine cannot run Whisper.") }
        trace.model = "whisper"
        let language = request.language, model = request.model, needsTimings = request.needsTimings
        let (result, timed) = try await request.withUploadedAudio { file -> (LocalTranscript, LocalTimedTranscript?) in
          let transcript = try await whisperResponder.transcribe(file: file, model: model, language: language)
          guard needsTimings else { return (transcript, nil) }
          // Forced alignment of the recognizable text; a word not heard keeps a null range and export
          // refuses, so nothing is guessed (specs/local-transcript-alignment.md).
          let alignment = try await whisperResponder.align(file: file, model: model, transcript: transcript.text, language: language)
          let words = alignment.words.map { LocalTranscriptWord(text: $0.text, start: $0.start, end: $0.end) }
          let cues = TranscriptCues.from(words: words) ?? []
          return (transcript, LocalTimedTranscript(transcript: transcript, words: words, cues: cues))
        }
        try Task.checkCancellation()
        trace.audioSeconds = result.duration
        if request.isSubtitle {
          guard let timed else { throw LocalAPIInputError.invalid("Subtitle export needs word timings.") }
          trace.text(client, try request.subtitles(timed),
            contentType: request.format == "vtt" ? "text/vtt; charset=utf-8" : "application/x-subrip; charset=utf-8")
        } else if request.format == "text" { trace.text(client, result.text) }
        else { trace.json(client, status: 200, try request.response(result, timed: timed)) }
        return
      }
      guard let transcriptionResponder else {
        throw CoreFailure(code: "unavailable_capability", message: "This engine cannot transcribe audio.")
      }
      guard await transcriptionResponder.supportsTranscriptionModel(request.model) else {
        trace.json(client, status: 404, ["error": ["type": "invalid_request_error", "code": "model_not_found",
          "message": "The requested transcription model is unavailable."]]); return
      }
      trace.model = request.model.hasPrefix(EngineQwenASR.prefix) ? NativeQwenASRModel.modelID : request.model
      let language = request.language, model = request.model, needsTimings = request.needsTimings
      let (result, timed) = try await request.withUploadedAudio { file -> (LocalTranscript, LocalTimedTranscript?) in
        guard needsTimings else { return (try await transcriptionResponder.transcribe(file: file, model: model, language: language), nil) }
        let timed = try await transcriptionResponder.transcribeTimed(file: file, model: model, language: language)
        return (timed.transcript, timed)
      }
      try Task.checkCancellation()
      trace.audioSeconds = result.duration
      if request.isSubtitle {
        guard let timed else { throw LocalAPIInputError.invalid("Subtitle export needs word timings.") }
        trace.text(client, try request.subtitles(timed),
          contentType: request.format == "vtt" ? "text/vtt; charset=utf-8" : "application/x-subrip; charset=utf-8")
      } else if request.format == "text" { trace.text(client, result.text) }
      else { trace.json(client, status: 200, try request.response(result, timed: timed)) }
    } catch { replyError(client, error: error, anthropic: false, trace: trace) }
  }

  private func serveAlignment(_ client: Int32, body: Data, contentType: String?, trace: LocalAPIRequestTrace) async {
    do {
      let request = try LocalTranscriptAlignmentRequest(body: body, contentType: contentType)
      let model = request.model, language = request.language
      let result: SpeechTranscriptAlignmentResult
      if WhisperCheckpoint.directory(fromModel: model) != nil {
        // Forced alignment with a user-chosen Whisper checkpoint (specs/local-transcript-alignment.md).
        guard let whisperResponder else { throw CoreFailure(code: "unavailable_capability", message: "This engine cannot run Whisper.") }
        trace.model = "whisper"
        result = try await request.withUploadedAudio { file in
          try await whisperResponder.align(file: file, model: model, transcript: request.transcript, language: language)
        }
      } else {
        guard let transcriptionResponder, let supported = await transcriptionResponder.transcriptionModel() else {
          throw CoreFailure(code: "unavailable_capability", message: "This engine cannot align an audio transcript.")
        }
        guard model == supported else {
          throw CoreFailure(code: "model_not_found",
            message: "This endpoint aligns audio with the model '\(supported)' or a Whisper checkpoint folder.")
        }
        trace.model = model
        result = try await request.withUploadedAudio { file in
          try await transcriptionResponder.align(file: file, transcript: request.transcript, language: language)
        }
      }
      try Task.checkCancellation()
      trace.audioSeconds = result.duration
      if request.format == .json {
        trace.json(client, status: 200, result.json(model: model))
      } else {
        let text = try result.exported(request.format, model: model)
        let contentType: String
        switch request.format {
        case .json: contentType = "application/json; charset=utf-8"
        case .srt: contentType = "application/x-subrip; charset=utf-8"
        case .vtt: contentType = "text/vtt; charset=utf-8"
        case .tsv: contentType = "text/tab-separated-values; charset=utf-8"
        }
        trace.text(client, text, contentType: contentType)
      }
    } catch { replyError(client, error: error, anthropic: false, trace: trace) }
  }

  private func serveEmbeddings(_ client: Int32, body: Data, trace: LocalAPIRequestTrace) async {
    do {
      let request = try LocalEmbeddingRequest(body: body)
      guard let embeddingResponder, let configured = await embeddingResponder.configuredEmbeddingModel() else {
        throw CoreFailure(code: "unavailable_capability",
          message: "No embedding model is chosen. Choose one in Orvlet: Settings → Model library → Use for embeddings.")
      }
      guard request.model == configured else {
        trace.json(client, status: 404, ["error": ["type": "invalid_request_error", "code": "model_not_found",
          "message": "This endpoint serves the embedding model '\(configured)' chosen in Orvlet's settings, not '\(request.model)'."]]); return
      }
      guard await embeddingResponder.embeddingModelIdentifiers().contains(configured) else {
        trace.json(client, status: 404, ["error": ["type": "invalid_request_error", "code": "model_not_found",
          "message": "The embedding model '\(configured)' chosen in Orvlet's settings is not a sentence encoder on this Mac. Choose another in Settings → Model library."]]); return
      }
      trace.model = request.model
      let (result, descriptor) = try await embeddingResponder.embed(model: request.model, inputs: request.inputs,
        options: .init(profile: request.profile))
      try Task.checkCancellation()
      guard request.dimensions == nil || request.dimensions == descriptor.dimensions else {
        throw LocalAPIInputError.invalid("This model produces \(descriptor.dimensions) dimensions. Dimension reduction is not supported.")
      }
      let response = try request.response(result, descriptor: descriptor)
      trace.providerPromptTokens = result.promptTokens
      trace.json(client, status: 200, response)
    } catch { replyError(client, error: error, anthropic: false, trace: trace) }
  }

  private func serveUtility(_ client: Int32, method: String, route: String, body: Data,
    headers: [String: String], connection: UUID) async -> EngineRouteOutcome {
    var cancellation: EngineCancellationRegistry.Handle?
    if method == "POST", EngineUtilityAPI.cancellableTextTaskRoutes.contains(route) {
      do {
        guard body.count <= LocalAPIRequest.maximumBodyBytes,
          (try? JSONSerialization.jsonObject(with: body) as? [String: Any]) != nil else {
          throw LocalAPIInputError.invalid("A JSON object body is required.")
        }
        let hint = LANGateway.allowsModelLoad(headers) ? try EngineCancellationRegistry.headerHint(headers: headers) : nil
        let id = hint ?? "chatcmpl-" + UUID().uuidString.lowercased()
        guard let handle = cancellations.register(id, cancel: { [weak self] in self?.cancelClient(connection) }) else {
          return EngineWire.json(client, status: 409, ["error": ["type": "invalid_request_error", "code": "duplicate_request_id",
            "message": "Another running request has this id. Use a fresh id for each request."]])
        }
        cancellation = handle
      } catch { return EngineWire.failure(client, error, anthropic: false) }
    }
    defer { if let cancellation { cancellations.unregister(cancellation) } }
    return await EngineUtilityAPI(tokens: responder as? any LocalTokenUtilityResponding, embeddings: embeddingResponder,
      reranker: rerankResponder, cancellation: cancellation).serve(client, method: method, route: route, body: body)
  }

  private func serveChat(_ client: Int32, body: Data, anthropic: Bool, trace: LocalAPIRequestTrace,
    allowsModelLoad: Bool = true, headers: [String: String] = [:], connection: UUID? = nil) async {
    var request: LocalAPIRequest
    let hint: String?
    do {
      request = try LocalAPIRequest(body: body, anthropic: anthropic)
      warnUnsupportedFields(in: body, route: anthropic ? "/v1/messages" : "/v1/chat/completions")
      // Only the authenticated gateway may correlate a forwarded request. It strips client-supplied
      // headers and assigns its own ID independently of any client metadata.
      if !allowsModelLoad {
        let prefix = anthropic ? "msg_" : "chatcmpl-"
        if APIMCPTools.authenticatesGateway(headers, secret: apiGatewaySecret),
          let id = headers[EngineCancellationRegistry.hintHeader], id.hasPrefix(prefix),
          EngineCancellationRegistry.validHint(id) {
          hint = id
        } else {
          hint = nil
        }
      } else {
        hint = anthropic ? nil : try EngineCancellationRegistry.hint(headers: headers, body: body)
      }
    } catch { replyError(client, error: error, anthropic: anthropic, trace: trace); return }
    // LAN sharing forwards with a header that forbids loading or replacing a model (it can only
    // restrict, and only token-authenticated requests reach here; specs/orvlet-engine-lan-sharing.md).
    if !allowsModelLoad { request.inference.allowsModelLoad = false }
    let id = hint ?? (anthropic ? "msg_" : "chatcmpl-") + UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(24)
    // Registered before the first await, so a request can be cancelled while it waits for its turn.
    guard let cancellation = cancellations.register(id, cancel: { [weak self] in
      if let connection { self?.cancelClient(connection) }
    }) else {
      let details = ["type": "invalid_request_error", "code": "duplicate_request_id",
        "message": "Another running request has the id \(id). Use a fresh id for each request."]
      trace.json(client, status: 409, anthropic ? ["type": "error", "error": details] : ["error": details])
      return
    }
    defer { cancellations.unregister(cancellation) }
    let listing = await responder.modelListing()
    let model: String
    switch request.resolveModel(in: listing) {
    case .resolved(let name): model = name
    case .noneLoaded:
      replyError(client, error: LocalAPIInputError.invalid("No model is loaded in the Orvlet Engine and none is available. Add an MLX or GGUF chat model, then retry."), anthropic: anthropic, trace: trace)
      return
    case .unnamed:
      replyError(client, error: LocalAPIInputError.invalid("No model is loaded in the Orvlet Engine, so name one: GET /v1/models lists the models on this Mac, and the one a request names is loaded for it."), anthropic: anthropic, trace: trace)
      return
    case .unknown(let requested):
      let details = ["message": "This endpoint does not serve '\(requested)'. It serves: \(Self.names(listing)).",
        "type": anthropic ? "not_found_error" : "invalid_request_error", "code": "model_not_found"]
      trace.json(client, status: 404, anthropic ? ["type": "error", "error": details] : ["error": details])
      return
    }
    trace.model = model
    let created = Int(Date().timeIntervalSince1970)
    // The control route finds this request by its id or partition while it runs.
    let control = EngineReasoningControl(completionID: String(id), partition: request.inference.cachePartition)
    requestControls.register(control)
    defer { requestControls.unregister(control) }
    await EngineReasoningControl.$current.withValue(control) {
      await serveChat(client, request: request, model: model, id: String(id), created: created, anthropic: anthropic, trace: trace,
        cancellation: cancellation)
    }
  }

  /// Row 2017: folds older turns into a deterministic memory note when the rendered prompt leaves no
  /// room for the answer. Returns the report the reply carries; `request` is rewritten in place.
  /// Measurement failures are swallowed: generation then reports the real failure.
  private func compacted(_ request: inout LocalInferenceRequest, model: String,
    keepRecentTurns: Int? = nil, attempt: Int = 1, force: Bool = false, noteByteLimit: Int? = nil,
    onProgress: (@Sendable (EngineAPICompactionProgress) -> Void)? = nil) async -> EngineAPICompactionReport? {
    guard let recovered = await compactionCandidate(request, model: model, keepRecentTurns: keepRecentTurns,
      attempt: attempt, force: force, noteByteLimit: noteByteLimit, onProgress: onProgress) else { return nil }
    request = recovered.request
    return recovered.report
  }

  /// One compaction attempt that leaves `request` untouched, so the overflow recovery can retry with
  /// the original conversation when generation still reports a prompt that does not fit.
  private func compactionCandidate(_ request: LocalInferenceRequest, model: String,
    keepRecentTurns: Int? = nil, attempt: Int = 1, force: Bool = false, noteByteLimit: Int? = nil,
    onProgress: (@Sendable (EngineAPICompactionProgress) -> Void)? = nil)
    async -> (request: LocalInferenceRequest, report: EngineAPICompactionReport)? {
    guard compactionOptions.enabled || request.compactionRequested else { return nil }
    guard let utilities = responder as? any LocalTokenUtilityResponding else { return nil }
    let context: Int
    do {
      // The first render loads the model, so the listing then names its served window.
      _ = try await utilities.renderPrompt(model: model, request: request)
      guard let served = await responder.modelListing().first(where: { $0.id == model })?.contextTokens,
        served > 0 else { return nil }
      context = served
    } catch { return nil }
    let reserve = max(1, min(request.maxTokens ?? 256, max(1, context / 4)))
    do {
      guard let prepared = try await compaction.prepare(request, contextTokens: context, reserve: reserve,
        keepRecentTurns: keepRecentTurns, attempt: attempt, force: force, noteByteLimit: noteByteLimit,
        onProgress: onProgress,
        measure: { trial in try await utilities.renderPrompt(model: model, request: trial).tokens }) else { return nil }
      engineLog?.info("api.compacted", ["model": .string(model), "folded_turns": .int(prepared.report.foldedTurns),
        "compactions": .int(prepared.report.compactions), "context_window": .int(context),
        "context_used": .int(prepared.report.contextUsed), "attempt": .int(attempt)])
      return (prepared.request, prepared.report)
    } catch { return nil }
  }

  /// True when generation refused the prompt because it is larger than the model's window.
  private static func isContextOverflow(_ error: Error) -> Bool {
    (error as? CoreFailure)?.code == "context_too_large"
  }

  private func serveChat(_ client: Int32, request: LocalAPIRequest, model: String, id: String, created: Int,
    anthropic: Bool, trace: LocalAPIRequestTrace, cancellation: EngineCancellationRegistry.Handle) async {
    var request = request
    do {
      if let research = try await EngineAPIResearch.augment(&request.inference, options: researchOptions,
        transport: researchTransport) {
        engineLog?.info("api.research", ["provider": .string(research.provider), "sources": .int(research.sources.count),
          "filtered_lines": .int(research.filteredLines)])
      }
    } catch {
      replyError(client, error: CoreFailure(code: "provider_failure", message: String(describing: error)),
        anthropic: anthropic, trace: trace)
      return
    }
    // Row 2638: a streamed request that may be compacted gets its event stream early, so the client
    // sees each compaction step before the answer's first token.
    let progress = !anthropic && request.stream && (compactionOptions.enabled || request.inference.compactionRequested)
      ? CompactionProgressStreamWriter(client: client, id: String(id), created: created, model: model,
        includeUsage: request.includeUsage) : nil
    // The recovery retries from the conversation the client sent, not from the already compacted
    // prompt: an aggressive second pass can shrink the note further.
    let originalInference = request.inference
    var compaction = await compacted(&request.inference, model: model,
      onProgress: { step in progress?.receive(step) })
    if request.stream {
      let recover: (@Sendable (LocalInferenceRequest) async -> (request: LocalInferenceRequest, report: EngineAPICompactionReport)?)?
      if compactionOptions.enabled || request.inference.compactionRequested {
        let knownWindow = compaction?.contextWindow ?? 0
        recover = { [weak self] _ in
          progress?.receive(EngineAPICompactionProgress(phase: .retrying, attempt: 2, foldedTurns: 0,
            contextWindow: knownWindow, contextUsed: nil))
          return await self?.compactionCandidate(originalInference, model: model, keepRecentTurns: 0, attempt: 2,
            force: true, noteByteLimit: 256, onProgress: { step in progress?.receive(step) })
        }
      } else {
        recover = nil
      }
      await serveStream(client, model: model, request: request.inference, id: String(id), created: created,
        anthropic: anthropic, includeUsage: request.includeUsage, trace: trace, cancellation: cancellation,
        compaction: compaction, streamAlreadyStarted: progress?.started == true, recover: recover)
      progress?.close()
      return
    }
    do {
      var completion: LocalChatCompletion
      do {
        completion = try await responder.complete(model: model, request: request.inference)
      } catch {
        // Row 2638: a prompt the model reports as over its window is compacted again, all older turns
        // folded, and retried once instead of ending the turn. Only when compaction is allowed.
        guard Self.isContextOverflow(error),
          compactionOptions.enabled || request.inference.compactionRequested,
          let recovered = await compactionCandidate(originalInference, model: model, keepRecentTurns: 0,
            attempt: 2, force: true, noteByteLimit: 256)
        else { throw error }
        request.inference = recovered.request
        compaction = recovered.report
        completion = try await responder.complete(model: model, request: request.inference)
      }
      let ownsReasoning = await responder.keepsUnfinishedReasoning(model: model)
      try request.inference.validateCompletion(completion)
      // A cancellation that won the race means no successful answer is sent.
      guard cancellation.claimCompletion() else { throw CancellationError() }
      trace.completion = completion
      if anthropic {
        // Reasoning is a thinking block before the text; an empty answer next to reasoning or tool calls has no text block (row 2214).
        var blocks: [[String: Any]] = []
        if let reasoning = completion.reasoning, !reasoning.isEmpty {
          blocks.append(["type": "thinking", "thinking": reasoning, "signature": EngineThinkingSignature.signature(for: reasoning)])
        }
        if !(completion.text.isEmpty && (!completion.toolCalls.isEmpty || !blocks.isEmpty)) { blocks.append(["type": "text", "text": completion.text]) }
        blocks += try completion.toolCalls.map { try $0.anthropicBlock }
        var answer: [String: Any] = ["id": id, "type": "message", "role": "assistant", "model": model,
          "content": blocks, "stop_reason": anthropicStop(completion), "stop_sequence": completion.stopSequence.map { $0 as Any } ?? NSNull(),
          "usage": ["input_tokens": completion.promptTokens - completion.cachedPromptTokens,
            "cache_read_input_tokens": completion.cachedPromptTokens, "output_tokens": completion.outputTokens,
            "thinking_tokens": completion.thinkingTokenCount],
          "orvlet_timings": completion.orvletTimings(meter: trace.meter)]
        if var report = compaction { report.contextUsed = completion.promptTokens; answer["orvlet_compaction"] = report.wire }
        trace.json(client, status: 200, answer)
      } else {
        var message: [String: Any] = ["role": "assistant", "content": request.inference.answerText(completion, promptOwnsReasoning: ownsReasoning)]
        if let reasoning = completion.reasoning { message["reasoning_content"] = reasoning }
        if !completion.toolCalls.isEmpty {
          message["tool_calls"] = completion.toolCalls.map(\.wire)
          if request.inference.answerText(completion, promptOwnsReasoning: ownsReasoning).isEmpty { message["content"] = NSNull() }
        }
        var answer: [String: Any] = ["id": id, "object": "chat.completion", "created": created, "model": model,
          "choices": [Self.choice(["index": 0, "message": message, "finish_reason": completion.finishReason], completion.logprobs)],
          "usage": completion.openAIUsageWithDCCD()]
        // Server timings in llama.cpp's shape (specs/orvlet-engine-runtime-parity.md, "Server timings").
        if let timings = trace.meter?.llamaTimings(completion) { answer["timings"] = timings }
        if var report = compaction { report.contextUsed = completion.promptTokens; answer["orvlet_compaction"] = report.wire }
        trace.json(client, status: 200, answer)
      }
    } catch {
      if cancellation.isCancelled { replyCancelled(client, anthropic: anthropic, trace: trace) }
      else { replyError(client, error: error, anthropic: anthropic, trace: trace) }
    }
  }

  /// The answer to an explicitly cancelled request before its stream began: 499 `request_cancelled`.
  private func replyCancelled(_ client: Int32, anthropic: Bool, trace: LocalAPIRequestTrace) {
    let details = ["type": "request_cancelled", "code": "request_cancelled", "message": "The request was cancelled."]
    trace.json(client, status: 499, anthropic ? ["type": "error", "error": details] : ["error": details])
    trace.errorCode = "request_cancelled"
    trace.outcome = .cancelled
  }

  /// Ends a stream that has already sent its headers with an error frame; otherwise answers with the
  /// ordinary HTTP refusal. `started` includes progress events written before generation began.
  private func replyStreamFailure(_ client: Int32, error: Error, anthropic: Bool, trace: LocalAPIRequestTrace,
    cancellation: EngineCancellationRegistry.Handle, started: Bool) async {
    if started {
      trace.status = 200
      trace.outcome = Task.isCancelled || error is CancellationError || cancellation.isCancelled ? .cancelled : .failed
      trace.errorCode = cancellation.isCancelled ? "request_cancelled" : Self.errorCode(for: error)
      let details: [String: Any] = cancellation.isCancelled
        ? ["type": "request_cancelled", "code": "request_cancelled", "message": "The request was cancelled."]
        : ["type": "server_error", "code": (error as? CoreFailure)?.code ?? "provider_failure", "message": Self.message(for: error)]
      _ = HTTPReply.event(client, payload: ["error": details])
      HTTPReply.endEventStream(client, includeDone: false)
      return
    }
    if cancellation.isCancelled { replyCancelled(client, anthropic: anthropic, trace: trace) }
    else { replyError(client, error: error, anthropic: anthropic, trace: trace) }
  }

  private func serveStream(_ client: Int32, model: String, request: LocalInferenceRequest,
    id: String, created: Int, anthropic: Bool, includeUsage: Bool, trace: LocalAPIRequestTrace,
    cancellation: EngineCancellationRegistry.Handle, compaction: EngineAPICompactionReport? = nil,
    streamAlreadyStarted: Bool = false,
    recover: (@Sendable (LocalInferenceRequest) async -> (request: LocalInferenceRequest, report: EngineAPICompactionReport)?)? = nil) async {
    var request = request
    var compaction = compaction
    var stream: LocalModelStream?
    // Load progress for a request that opted in (specs/orvlet-engine-load-progress.md): the event stream
    // begins when its model starts loading, and a failed write cancels this request's load.
    let loadStream = !anthropic && request.returnLoadProgress
      ? LoadProgressStreamWriter(client: client, id: id, created: created, model: model, includeUsage: includeUsage,
        began: streamAlreadyStarted) : nil
    do {
      if let loadStream {
        let responder = self.responder
        let generationRequest = request
        let inner = Task {
          try await EngineLoadObserver.$current.withValue({ event in loadStream.receive(event) }) {
            try await responder.stream(model: model, request: generationRequest)
          }
        }
        loadStream.onBroken { inner.cancel() }
        stream = try await withTaskCancellationHandler { try await inner.value } onCancel: { inner.cancel() }
        loadStream.close()
      } else {
        stream = try await responder.stream(model: model, request: request)
      }
    } catch {
      // Row 2638: an overflow the first attempt did not foresee (a window smaller than the one the
      // listing reported, or a prompt the tokenizer measured short) is compacted again and retried
      // once before it becomes the turn's failure.
      if let recover, Self.isContextOverflow(error), let recovered = await recover(request) {
        request = recovered.request
        compaction = recovered.report
        do { stream = try await responder.stream(model: model, request: request) }
        catch { loadStream?.close(); await replyStreamFailure(client, error: error, anthropic: anthropic,
          trace: trace, cancellation: cancellation, started: streamAlreadyStarted || (loadStream?.started ?? false)); return }
      } else {
        loadStream?.close()
        await replyStreamFailure(client, error: error, anthropic: anthropic, trace: trace,
          cancellation: cancellation, started: streamAlreadyStarted || (loadStream?.started ?? false))
        return
      }
    }
    loadStream?.close()
    guard let stream else {
      await replyStreamFailure(client, error: CoreFailure(code: "empty_stream", message: "The provider returned no stream."),
        anthropic: anthropic, trace: trace, cancellation: cancellation, started: streamAlreadyStarted)
      return
    }
    let reasoningExpected = request.thinking == false
      ? false
      : (request.thinking == true ? true : await responder.alwaysReasons(model: model))
    let ownsReasoning = await responder.keepsUnfinishedReasoning(model: model)
    await withTaskCancellationHandler {
      var started = streamAlreadyStarted || loadStream?.started == true
      if started { trace.status = 200 }
      do {
        var iterator = stream.keepaliveEvents().makeAsyncIterator()
        func send(_ payload: [String: Any], event: String? = nil) throws {
          guard HTTPReply.event(client, payload: payload, name: event) else { throw CancellationError() }
        }
        func chunk(_ choices: [[String: Any]], usage: [String: Any]? = nil) -> [String: Any] {
          var payload: [String: Any] = ["id": id, "object": "chat.completion.chunk", "created": created, "model": model, "choices": choices]
          if includeUsage { payload["usage"] = usage.map { $0 as Any } ?? NSNull() }
          return payload
        }
        var preambleSent = false
        // The head and the opening frame go out with the first event, or with the first keepalive when
        // prefill outlasts the idle interval (specs/orvlet-engine-stream-keepalive-row-2213.md).
        func openStream() throws {
          try Task.checkCancellation()
          if !started {
            guard HTTPReply.beginEventStream(client) else { throw CancellationError() }
          }
          started = true
          trace.status = 200
          guard !preambleSent else { return }
          preambleSent = true
          if anthropic {
            var start: [String: Any] = ["type": "message_start", "message": ["id": id, "type": "message", "role": "assistant", "model": model,
              "content": [], "stop_reason": NSNull(), "stop_sequence": NSNull(),
              "usage": ["input_tokens": 0, "output_tokens": 0]]]
            if let compaction { start["orvlet_compaction"] = compaction.wire }
            try send(start, event: "message_start")
          } else {
            var preamble = chunk([["index": 0, "delta": ["role": "assistant"], "finish_reason": NSNull()]])
            if let compaction { preamble["orvlet_compaction"] = compaction.wire }
            try send(preamble)
          }
        }
        func keepalive() throws {
          try openStream()
          if anthropic { try send(["type": "ping"], event: "ping") }
          else { try send(chunk([["index": 0, "delta": [String: Any](), "finish_reason": NSNull()]])) }
        }
        var first: LocalModelStreamEvent?
        while first == nil {
          guard let item = try await iterator.next() else {
            throw CoreFailure(code: "empty_stream", message: "The provider closed without a completion receipt.")
          }
          try Task.checkCancellation()
          switch item {
          case .event(let event): first = event
          case .tick: try keepalive()
          }
        }
        try openStream()
        var completion: LocalChatCompletion?, text = "", reasoning = "", proposals: [LocalToolCall] = []
        var streamedLogprobs: [LocalTokenLogprob] = [], pendingLogprobs: [LocalTokenLogprob] = []
        // Anthropic content blocks in order: an optional thinking block (reasoning), then text, then tool calls.
        var blockCount = 0, openThinking: Int?, openText: Int?
        func closeThinking() throws {
          if let index = openThinking {
            // The signature covers the whole thinking block, so it is sent before the block closes
            // (row 2204); a follow-up can resend the block and have it verified.
            try send(["type": "content_block_delta", "index": index,
              "delta": ["type": "signature_delta", "signature": EngineThinkingSignature.signature(for: reasoning)]],
              event: "content_block_delta")
            try send(["type": "content_block_stop", "index": index], event: "content_block_stop")
            openThinking = nil
          }
        }
        func consume(_ event: LocalModelStreamEvent) throws {
          guard completion == nil else { throw CoreFailure(code: "invalid_stream", message: "The provider emitted content after completion.") }
          switch event {
          case .text(let delta):
            text += delta
            guard text.utf8.count <= LocalAPIRequest.maximumResponseBytes else { throw CoreFailure(code: "invalid_stream", message: "The provider exceeded the response limit.") }
            if anthropic {
              try closeThinking()
              if openText == nil {
                openText = blockCount; blockCount += 1
                try send(["type": "content_block_start", "index": openText!, "content_block": ["type": "text", "text": ""]], event: "content_block_start")
              }
              try send(["type": "content_block_delta", "index": openText!, "delta": ["type": "text_delta", "text": delta]], event: "content_block_delta")
            } else {
              try send(chunk([Self.choice(["index": 0, "delta": ["content": delta], "finish_reason": NSNull()], pendingLogprobs.isEmpty ? nil : pendingLogprobs)]))
              pendingLogprobs.removeAll()
            }
            if !delta.isEmpty { trace.firstText() }
          case .toolCall(let call):
            guard proposals.count < 64 else { throw CoreFailure(code: "invalid_stream", message: "The provider returned too many tool calls.") }
            proposals.append(call)
          case .completion(let receipt): completion = receipt
          case .reasoning(let delta):
            guard reasoningExpected else { throw CoreFailure(code: "invalid_stream", message: "The provider sent reasoning that was not requested.") }
            reasoning += delta
            guard reasoning.utf8.count <= LocalAPIRequest.maximumResponseBytes else { throw CoreFailure(code: "invalid_stream", message: "The provider exceeded the reasoning limit.") }
            if anthropic {
              // Reasoning is a thinking block (row 2214), so the same turn reads the same on every route.
              if openThinking == nil {
                openThinking = blockCount; blockCount += 1
                try send(["type": "content_block_start", "index": openThinking!, "content_block": ["type": "thinking", "thinking": "", "signature": ""]], event: "content_block_start")
              }
              try send(["type": "content_block_delta", "index": openThinking!, "delta": ["type": "thinking_delta", "thinking": delta]], event: "content_block_delta")
            } else {
              try send(chunk([["index": 0, "delta": ["reasoning_content": delta], "finish_reason": NSNull()]]))
            }
            if !delta.isEmpty { trace.firstText() }
          case .logprobs(let entries):
            guard !anthropic, request.logprobs != nil else { throw CoreFailure(code: "invalid_stream", message: "The provider sent log-probabilities that were not requested.") }
            streamedLogprobs += entries; pendingLogprobs += entries
          case .promptProgress(let progress):
            // llama.cpp's prompt_progress chunk, before any text (specs/orvlet-engine-runtime-parity.md).
            guard !anthropic, request.returnProgress else { break }
            var payload = chunk([])
            payload["prompt_progress"] = progress.wire
            try send(payload)
          }
        }
        try consume(first!)
        while let item = try await iterator.next() {
          try Task.checkCancellation()
          switch item {
          case .event(let event): try consume(event)
          case .tick: try keepalive()
          }
        }
        try Task.checkCancellation()
        guard let completion else { throw CoreFailure(code: "incomplete_stream", message: "The provider stopped without a completion receipt.") }
        guard completion.text == text, completion.toolCalls == proposals, (completion.reasoning ?? "") == reasoning,
          request.logprobs == nil || (completion.logprobs ?? []) == streamedLogprobs else {
          throw CoreFailure(code: "invalid_stream", message: "The streamed content does not match its completion receipt.")
        }
        do {
          try request.validateCompletion(completion)
        } catch {
          // Row 2977: a post-generation validation failure (an incomplete tool call emitted at
          // max_tokens, a malformed tool-call close, a mismatched structured answer) still owes the
          // client its exact usage metrics when include_usage was requested and the model produced
          // completion tokens. Emit the usage chunk before surfacing the error so a benchmark can
          // account the turn without losing prompt/completion/cached token counts; the outer error
          // path then sends the terminal error frame and ends the stream without [DONE], as before.
          if includeUsage, completion.outputTokens > 0 {
            _ = try? send(chunk([], usage: completion.openAIUsageWithDCCD()))
          }
          throw error
        }
        // A cancellation that won the race means no successful ending is sent.
        guard cancellation.claimCompletion() else { throw CancellationError() }
        if anthropic {
          try closeThinking()
          if let index = openText { try send(["type": "content_block_stop", "index": index], event: "content_block_stop") }
        }
        // An empty answer after reasoning carries the reasoning as content on the OpenAI route (row 2261).
        if !anthropic, case let filler = request.answerText(completion, promptOwnsReasoning: ownsReasoning), filler != completion.text {
          try send(chunk([["index": 0, "delta": ["content": filler], "finish_reason": NSNull()]]))
        }
        // Proposals are exposed only after the entire turn passes validation.
        // JSON argument fragments are not runnable before their closing frame.
        for (index, call) in proposals.enumerated() {
          if anthropic {
            let blockIndex = index + blockCount
            try send(["type": "content_block_start", "index": blockIndex,
              "content_block": ["type": "tool_use", "id": call.id, "name": call.name, "input": [:]]], event: "content_block_start")
            try send(["type": "content_block_delta", "index": blockIndex,
              "delta": ["type": "input_json_delta", "partial_json": call.arguments]], event: "content_block_delta")
            try send(["type": "content_block_stop", "index": blockIndex], event: "content_block_stop")
          } else {
            var item = call.wire; item["index"] = index
            try send(chunk([["index": 0, "delta": ["tool_calls": [item]], "finish_reason": NSNull()]]))
          }
        }
        if anthropic {
          try send(["type": "message_delta", "delta": ["stop_reason": anthropicStop(completion), "stop_sequence": completion.stopSequence.map { $0 as Any } ?? NSNull()],
            "usage": ["input_tokens": completion.promptTokens - completion.cachedPromptTokens,
              "cache_read_input_tokens": completion.cachedPromptTokens, "output_tokens": completion.outputTokens,
              "thinking_tokens": completion.thinkingTokenCount],
            "orvlet_timings": completion.orvletTimings(meter: trace.meter)], event: "message_delta")
          try send(["type": "message_stop"], event: "message_stop")
        } else {
          if !pendingLogprobs.isEmpty {
            try send(chunk([Self.choice(["index": 0, "delta": [:], "finish_reason": NSNull()], pendingLogprobs)]))
          }
          var final = chunk([["index": 0, "delta": [:], "finish_reason": completion.finishReason]])
          if let timings = trace.meter?.llamaTimings(completion) { final["timings"] = timings }
          try send(final)
          if includeUsage { try send(chunk([], usage: completion.openAIUsageWithDCCD())) }
        }
        guard HTTPReply.endEventStream(client, includeDone: !anthropic) else { throw CancellationError() }
        trace.completion = completion
        trace.outcome = .completed
      } catch {
        trace.outcome = Task.isCancelled || error is CancellationError ? .cancelled : .failed
        trace.recordError(error, status: trace.outcome == .cancelled ? 499 : Self.status(for: error))
        if cancellation.isCancelled {
          // Explicit cancellation: a terminal error frame, never a fabricated completion or [DONE].
          if started {
            let details = ["type": "request_cancelled", "code": "request_cancelled", "message": "The request was cancelled."]
            _ = HTTPReply.event(client, payload: anthropic ? ["type": "error", "error": details] : ["error": details],
              name: anthropic ? "error" : nil)
            HTTPReply.endEventStream(client, includeDone: false)
            trace.errorCode = "request_cancelled"; trace.outcome = .cancelled
          } else { replyCancelled(client, anthropic: anthropic, trace: trace) }
        } else if !Task.isCancelled && !(error is CancellationError) {
          if started {
            var details: [String: Any] = ["type": anthropic ? "api_error" : "server_error", "message": Self.message(for: error, anthropic: anthropic)]
            // A stable code (for example a ring group's `peer_lost`) also reaches a stream already under way.
            if let code = Self.wireCode(for: error) { details["code"] = code }
            details.merge(Self.failureDiagnostics(for: error)) { _, new in new }
            let payload: [String: Any] = anthropic ? ["type": "error", "error": details] : ["error": details]
            _ = HTTPReply.event(client, payload: payload, name: anthropic ? "error" : nil)
            HTTPReply.endEventStream(client, includeDone: false)
          } else { replyError(client, error: error, anthropic: anthropic, trace: trace) }
        }
      }
      stream.cancel()
      await stream.wait()
    } onCancel: { stream.cancel() }
  }

  private func anthropicStop(_ completion: LocalChatCompletion) -> String {
    completion.finishReason == "length" ? "max_tokens" : !completion.toolCalls.isEmpty ? "tool_use"
      : (completion.finishReason == "tool_call_in_reasoning" || completion.finishReason == "invalid_tool_call") ? completion.finishReason
      : completion.stopSequence != nil ? "stop_sequence" : "end_turn"
  }

  /// Extra wire fields a refusal can name without exposing a call (row 2226). Empty for every other failure.
  static func failureDiagnostics(for error: Error) -> [String: Any] {
    (error as? CoreFailure)?.wireDiagnostics ?? [:]
  }

  private func replyError(_ client: Int32, error: Error, anthropic: Bool, trace: LocalAPIRequestTrace) {
    let status = Self.status(for: error)
    let type = status == 400 ? "invalid_request_error"
      : status == 404 ? (anthropic ? "not_found_error" : "invalid_request_error")
      : status == 403 ? "permission_error"
      : anthropic ? (Self.isBusy(error) ? "overloaded_error" : "api_error") : "server_error"
    var details: [String: Any] = ["type": type, "message": Self.message(for: error, anthropic: anthropic)]
    trace.recordError(error, status: status)
    if status == 404 { details["code"] = "model_not_found" }
    if let code = Self.wireCode(for: error) { details["code"] = code }
    details.merge(Self.failureDiagnostics(for: error)) { _, new in new }
    trace.json(client, status: status, anthropic ? ["type": "error", "error": details] : ["error": details],
      headers: status == 503 ? ["Retry-After": String(Self.retryAfterSeconds(for: error))] : [:])
    if Task.isCancelled || error is CancellationError { trace.outcome = .cancelled }
  }

  /// The models a refusal names, bounded: a Mac with many downloads would
  /// otherwise send every one of them in each error.
  static func names(_ listing: [LocalModelListing], limit: Int = 20) -> String {
    let shown = listing.prefix(limit).map(\.id).joined(separator: ", ")
    return listing.count > limit ? shown + " and \(listing.count - limit) more (GET /v1/models)" : shown
  }

  /// How long a 503 asks a client to wait. A model the memory governor refused does not fit two
  /// seconds later.
  static func retryAfterSeconds(for error: Error) -> Int {
    (error as? CoreFailure)?.code == "resource_pressure" ? 30 : 2
  }

  /// How a failure is reported: 400 for a request the client must change, 503
  /// with Retry-After for a condition that passes on its own, 502 only when the
  /// model itself failed. A busy engine, memory pressure or a model swapped
  /// under the request used to reach clients as 502, which OpenAI and Anthropic
  /// SDKs treat as a server fault rather than something to wait out.
  static func status(for error: Error) -> Int {
    if error is LocalAPIInputError { return 400 }
    if NativeChatInput.jinjaErrorMessage(error) != nil || NativeChatInput.jinjaExceptionMessage(error) != nil { return 400 }
    switch (error as? CoreFailure)?.code {
    case "invalid_input", "context_too_large", "unavailable_capability", NativeChatInput.rejectedCode,
      NativeChatInput.toolsUnsupportedCode: return 400
    case "model_not_found": return 404
    case "load_cancelled": return 409
    case "permission_denied", "model_signature": return 403
    case "busy_service", "resource_pressure", "provider_changed", "engine_retired", "engine_stopping": return 503
    // A ring group that lost a peer or disagrees cannot serve; nothing falls back to a local answer
    // (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md, "Ring API server").
    case "peer_lost", "rank_mismatch", "config_mismatch": return 503
    default: return 502
    }
  }

  /// The sentence a client shows. `String(describing:)` of a CoreFailure is its
  /// Swift structure (`CoreFailure(code: "...", message: "...")`), which agent
  /// clients printed verbatim.
  static func message(for error: Error, anthropic: Bool = false) -> String {
    if anthropic, let failure = error as? CoreFailure, failure.code == "context_too_large",
      let prompt = failure.promptTokens, let context = failure.contextTokens {
      return "prompt is too long: \(prompt) tokens > \(context) maximum"
    }
    if let failure = error as? CoreFailure { return failure.message }
    // The isolated template renderer replies with this text; the marker lets the engine recognize
    // the rejection (specs/orvlet-engine.md, "Role alternation").
    if let template = NativeChatInput.jinjaExceptionMessage(error) { return NativeChatInput.jinjaMarker + template }
    return String(describing: error)
  }

  /// An OpenAI choice, with `logprobs` when the request asked for them.
  static func choice(_ base: [String: Any], _ logprobs: [LocalTokenLogprob]?) -> [String: Any] {
    guard let logprobs else { return base }
    var choice = base
    choice["logprobs"] = LocalTokenLogprob.wire(logprobs)
    return choice
  }

  /// The `error.code` a JSON error body carries for a failure the client can act on by its code
  /// (specs/orvlet-engine.md, "Role alternation"), or nil.
  static func wireCode(for error: Error) -> String? {
    let code = (error as? CoreFailure)?.code
    // Ring failures (row 1187) and a tensor-parallel request's expired step or SIGTERM (row 1633,
    // specs/orvlet-engine-distributed-tensor-parallel-row-1633.md, "Failure") name their code.
    if let code, ["peer_lost", "rank_mismatch", "config_mismatch", "timeout", "cancelled"].contains(code) { return code }
    if code == "context_too_large" { return "context_length_exceeded" }
    return code == NativeChatInput.rejectedCode || code == NativeChatInput.toolsUnsupportedCode ? code : nil
  }

  /// A failure's code for the engine monitor; never its message, which may quote the request.
  static func errorCode(for error: Error) -> String {
    if error is CancellationError { return "cancelled" }
    if error is LocalAPIInputError { return "invalid_input" }
    if NativeChatInput.jinjaErrorMessage(error) != nil { return "chat_template_error" }
    if NativeChatInput.jinjaExceptionMessage(error) != nil { return NativeChatInput.rejectedCode }
    return (error as? CoreFailure)?.code ?? "failed"
  }

  private static func isBusy(_ error: Error) -> Bool {
    (error as? CoreFailure)?.code == "busy_service"
  }

  private func authenticated(_ headers: [String: String]) -> Bool {
    let authorization = headers["authorization"]
    let parts = authorization?.split(separator: " ", omittingEmptySubsequences: false)
    if let parts, parts.count != 2 || parts[0].lowercased() != "bearer" { return false }
    let bearer = parts.map { String($0[1]) }
    let apiKey = headers["x-api-key"]
    if let bearer, let apiKey, bearer != apiKey { return false }
    guard let supplied = bearer ?? apiKey else { return false }
    if let holder = accessTokenHolder { return holder.matches(supplied) }
    guard supplied.utf8.count == accessToken.utf8.count else { return false }
    return zip(supplied.utf8, accessToken.utf8).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
  }

}

// MARK: - Request decoding

/// What a request's `model` field resolved to.
///
/// Separate outcomes rather than an optional, because "nothing is loaded" and "you
/// asked for a model this endpoint does not serve" need different statuses and
/// different sentences — and the second one needs to say what *is* available.
enum ModelResolution {
  case resolved(String)
  /// Nothing is loaded and nothing can be.
  case noneLoaded
  /// No model was named and none is loaded, but some can be loaded on request.
  case unnamed
  case unknown(String)
}

// MARK: - HTTP plumbing

private struct HTTPRequest {
  let method: String
  let path: String
  let headers: [String: String]
  let body: Data
  let declaredLength: Int
  let deadline: ContinuousClock.Instant
  /// The body arrives with `Transfer-Encoding: chunked` (row 2232): `declaredLength` is 0 until `readBody` decodes it.
  var chunked = false
  /// The percent-encoded query string, when the target had one.
  var query: String? = nil
  /// `HTTP/1.1` or `HTTP/1.0`.
  var version = "HTTP/1.1"
  /// More bytes arrived than this request declared (a pipelined request): the connection closes after it.
  var overread = false

  /// The longest a request's header may take to arrive, and its largest size.
  static let headerSeconds = 10
  static let maximumHeaderBytes = 64 * 1024

  /// Bytes available now, appended to `buffer` (at most `limit`), waiting without holding a thread.
  /// False when the peer closed, on an error, on cancellation or at the deadline.
  static func receive(_ client: Int32, into buffer: inout Data, limit: Int, deadline: ContinuousClock.Instant) async -> Bool {
    var chunk = [UInt8](repeating: 0, count: max(1, min(limit, 65_536)))
    while !Task.isCancelled, ContinuousClock.now < deadline {
      let count = recv(client, &chunk, chunk.count, Int32(MSG_DONTWAIT))
      if count > 0 { buffer.append(contentsOf: chunk.prefix(count)); return true }
      if count == 0 { return false }
      if errno != EAGAIN, errno != EWOULDBLOCK, errno != EINTR { return false }
      do { try await Task.sleep(for: .milliseconds(2)) } catch { return false }
    }
    return false
  }

  static func readHead(from client: Int32) async -> HTTPRequest? {
    var buffer = Data()
    let headerDeadline = ContinuousClock.now.advanced(by: .seconds(headerSeconds))
    let deadline = ContinuousClock.now.advanced(by: .seconds(30))
    while buffer.range(of: Data("\r\n\r\n".utf8)) == nil {
      guard buffer.count < maximumHeaderBytes else { return nil }
      guard await receive(client, into: &buffer, limit: 8192, deadline: headerDeadline) else { return nil }
    }
    guard let separator = buffer.range(of: Data("\r\n\r\n".utf8)), separator.lowerBound <= 64 * 1024,
      let head = String(data: buffer[..<separator.lowerBound], encoding: .utf8)
    else { return nil }
    let lines = head.components(separatedBy: "\r\n")
    let parts = (lines.first ?? "").split(separator: " ", omittingEmptySubsequences: false)
    guard parts.count == 3, parts[2] == "HTTP/1.1" || parts[2] == "HTTP/1.0",
      parts[1].hasPrefix("/"), !parts[1].hasPrefix("//") else { return nil }
    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { return nil }
      let key = line[..<colon].lowercased()
      let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      guard !key.isEmpty, key.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || "!#$%&'*+-.^_`|~".utf8.contains($0) }),
        !value.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }), headers[key] == nil else { return nil }
      headers[key] = value
    }
    let body = Data(buffer[separator.upperBound...])
    // Chunked bodies (as Envoy and streaming SDKs send them) are decoded in `readBody`, within the endpoint's body
    // limit. Any other transfer coding, or a request that names both a transfer coding and a length (a smuggling
    // vector), is refused.
    var chunked = false
    if let coding = headers["transfer-encoding"] {
      guard coding.lowercased() == "chunked", headers["content-length"] == nil, parts[0] == "POST" || parts[0] == "PUT" else { return nil }
      chunked = true
    }
    let declaredLength: Int
    if chunked {
      declaredLength = 0
    } else if let length = headers["content-length"] {
      guard !length.isEmpty, length.utf8.allSatisfy({ (48...57).contains($0) }), let declared = Int(length) else { return nil }
      declaredLength = declared
    } else {
      guard body.isEmpty, parts[0] != "POST" else { return nil }
      declaredLength = 0
    }
    guard let components = URLComponents(string: String(parts[1])) else { return nil }
    return HTTPRequest(
      method: String(parts[0]), path: components.percentEncodedPath, headers: headers,
      body: body, declaredLength: declaredLength, deadline: deadline, chunked: chunked, query: components.percentEncodedQuery,
      version: String(parts[2]), overread: !chunked && body.count > declaredLength)
  }

  /// Decodes the chunked body that began in `body`, reading more as needed, into at most `limit` bytes.
  /// Nil when malformed or incomplete; `oversize` is set when the decoded body would pass the limit.
  private func readChunkedBody(from client: Int32, limit: Int, oversize: inout Bool) async -> HTTPRequest? {
    var raw = body
    var decoded = Data()
    var cursor = 0
    func take(_ needed: Int) async -> Bool {
      while raw.count - cursor < needed {
        guard await HTTPRequest.receive(client, into: &raw, limit: 65_536, deadline: deadline) else { return false }
      }
      return true
    }
    func line() async -> String? {
      while true {
        if let end = raw[cursor...].range(of: Data("\r\n".utf8)) {
          let text = String(data: raw[cursor..<end.lowerBound], encoding: .utf8)
          cursor = end.upperBound
          return text
        }
        guard raw.count - cursor < 1_024, await HTTPRequest.receive(client, into: &raw, limit: 1_024, deadline: deadline) else { return nil }
      }
    }
    while true {
      guard let sizeLine = await line() else { return nil }
      let hex = sizeLine.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
      guard !hex.isEmpty, hex.count <= 8, hex.utf8.allSatisfy({ (48...57).contains($0) || (65...70).contains($0) || (97...102).contains($0) }),
        let size = Int(hex, radix: 16) else { return nil }
      if size == 0 {
        // Trailers (ignored) end with an empty line.
        var trailerBytes = 0
        while let trailer = await line() {
          if trailer.isEmpty { break }
          trailerBytes += trailer.utf8.count
          guard trailerBytes <= 8_192 else { return nil }
        }
        let overread = raw.count > cursor
        return .init(method: method, path: path, headers: headers, body: decoded, declaredLength: decoded.count,
          deadline: deadline, chunked: true, query: query, version: version, overread: overread)
      }
      guard decoded.count + size <= limit else { oversize = true; return nil }
      guard await take(size + 2) else { return nil }
      decoded.append(raw[cursor..<(cursor + size)])
      guard raw[(cursor + size)..<(cursor + size + 2)] == Data("\r\n".utf8) else { return nil }
      cursor += size + 2
    }
  }

  func readBody(from client: Int32, limit: Int, oversize: inout Bool) async -> HTTPRequest? {
    if chunked { return await readChunkedBody(from: client, limit: limit, oversize: &oversize) }
    var data = body
    data.reserveCapacity(declaredLength)
    while data.count < declaredLength {
      guard await HTTPRequest.receive(client, into: &data, limit: declaredLength - data.count, deadline: deadline) else { return nil }
    }
    return .init(method: method, path: path, headers: headers, body: data.prefix(declaredLength), declaredLength: declaredLength,
      deadline: deadline, query: query, version: version, overread: overread || data.count > declaredLength)
  }
}

/// Whether the response being written keeps its connection open (HTTP/1.1 keep-alive). Set per
/// request by the connection loop; every reply writer names it in its `Connection` header.
enum HTTPConnection {
  /// One request's connection decision; streams change it (they always close).
  final class State: @unchecked Sendable {
    /// The client asked for keep-alive and nothing about the request forbids it.
    var requested = false
    var streamed = false
    /// The trusted browser origin this request came from (row 2375); replies echo it.
    var allowOrigin: String?
    /// A HEAD request: replies carry headers only.
    var head = false
    /// The connection's last allowed request.
    let last: Bool
    init(last: Bool = false) { self.last = last }
  }
  @TaskLocal static var current: State?
  /// Requests one connection may carry.
  static let maximumRequests = 100
  /// A cancelled request (hang-up, cancellation by id, shutdown) always closes its connection.
  /// The `Connection` value, with the `Keep-Alive` hint (clients such as undici stop reusing a
  /// connection before the server's idle timeout, which avoids sending into a closing connection).
  static var header: String {
    (current?.requested ?? false) && !(current?.last ?? true) && !Task.isCancelled
      ? "keep-alive\r\nKeep-Alive: timeout=5, max=\(maximumRequests)" : "close"
  }
  /// A streamed reply (server-sent events, NDJSON) closes its connection: it may yet be cancelled after
  /// its head was sent, and a client must never be told a connection stays open that then closes.
  static func streamHeader() -> String {
    current?.streamed = true
    return "close"
  }
  /// Whether the connection may carry another request after this one.
  static var keepsOpen: Bool {
    (current?.requested ?? false) && !(current?.streamed ?? true) && !(current?.last ?? true) && !Task.isCancelled
  }
  /// `Access-Control-Allow-Origin` for a request from a trusted browser origin (row 2375); empty otherwise.
  static var corsHeaders: String {
    guard let origin = current?.allowOrigin else { return "" }
    return "Access-Control-Allow-Origin: \(origin)\r\nVary: Origin\r\n"
  }
  /// Whether a reply writes its body (never for HEAD).
  static var writesBody: Bool { !(current?.head ?? false) }
}

/// Begins one connection's event stream at most once, from whichever callback needs it first (row 2633).
final class EventStreamStart: @unchecked Sendable {
  private let lock = NSLock()
  private let client: Int32
  private var started = false
  init(client: Int32) { self.client = client }
  var began: Bool { lock.withLock { started } }
  func begin() -> Bool {
    lock.withLock {
      if !started { started = HTTPReply.beginEventStream(client) }
      return started
    }
  }
}

/// Whether at least one speech chunk reached a streaming client (written from the audio callback).
private final class SpeechStreamDelivered: @unchecked Sendable {
  private let lock = NSLock()
  private var written = false
  func note(_ ok: Bool) { lock.withLock { written = written || ok } }
  var value: Bool { lock.withLock { written } }
}

enum HTTPReply {  /// `X-Request-Id: <id>` with the id of the request record this reply belongs to (its row in
  /// Recent requests and a GPU trace's `requestId`), so a client can pair its own request with them
  /// (specs/orvlet-engine-power-and-diagnostics.md). Empty without a meter or when the caller set it.
  static func requestIDHeader(excluding headers: [String: String] = [:]) -> String {
    guard let meter = EngineRequestMeter.current,
      !headers.keys.contains(where: { $0.lowercased() == "x-request-id" }) else { return "" }
    return "X-Request-Id: \(EngineGPUCapture.requestID(meter.id))\r\n"
  }

  @discardableResult
  static func json(_ client: Int32, status: Int, _ object: [String: Any], headers: [String: String] = [:]) -> Bool {
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
    return send(client, status: status, body: data, contentType: "application/json", headers: headers)
  }

  static func send(_ client: Int32, status: Int, body: Data, contentType: String, headers: [String: String] = [:]) -> Bool {
    var header = "HTTP/1.1 \(status) \(reason(status))\r\n"
    header += "Content-Length: \(body.count)\r\nContent-Type: \(contentType)\r\n"
    for (name, value) in headers.sorted(by: { $0.key < $1.key }) { header += "\(name): \(value)\r\n" }
    header += requestIDHeader(excluding: headers)
    header += HTTPConnection.corsHeaders
    header += "Cache-Control: no-store\r\nConnection: \(HTTPConnection.header)\r\n\r\n"
    // Each connection has one writer. Avoid duplicating the complete audio
    // response just to prepend its small HTTP header.
    return write(client, Data(header.utf8)) && (body.isEmpty || !HTTPConnection.writesBody || write(client, body))
  }

  /// Raw bytes (speech audio), chunked, so the caller can start playing before the render ends.
  static func beginBinaryStream(_ client: Int32, contentType: String) -> Bool {
    var header = "HTTP/1.1 200 OK\r\nContent-Type: \(contentType)\r\n" + requestIDHeader() + HTTPConnection.corsHeaders
    header += "Cache-Control: no-store\r\nConnection: \(HTTPConnection.streamHeader())\r\nTransfer-Encoding: chunked\r\n\r\n"
    return write(client, Data(header.utf8))
  }

  /// Server-sent events, chunked, so a client sees each delta as it is produced.
  static func beginEventStream(_ client: Int32) -> Bool {
    var header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n" + requestIDHeader() + HTTPConnection.corsHeaders
    header += "Cache-Control: no-store\r\nConnection: \(HTTPConnection.streamHeader())\r\nTransfer-Encoding: chunked\r\n\r\n"
    return write(client, Data(header.utf8))
  }

  @discardableResult
  static func event(_ client: Int32, payload: [String: Any], name: String? = nil) -> Bool {
    guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else { return false }
    var frame = Data(((name.map { "event: \($0)\n" } ?? "") + "data: ").utf8)
    frame.append(data)
    frame.append(Data("\n\n".utf8))
    return chunk(client, frame)
  }

  @discardableResult
  static func endEventStream(_ client: Int32, includeDone: Bool) -> Bool {
    if includeDone, !chunk(client, Data("data: [DONE]\n\n".utf8)) { return false }
    return write(client, Data("0\r\n\r\n".utf8))
  }

  @discardableResult
  static func chunk(_ client: Int32, _ payload: Data) -> Bool {
    var frame = Data(String(payload.count, radix: 16).utf8)
    frame.append(Data("\r\n".utf8))
    frame.append(payload)
    frame.append(Data("\r\n".utf8))
    return write(client, frame)
  }

  @discardableResult
  static func write(_ client: Int32, _ data: Data) -> Bool {
    !data.isEmpty && ReplyDelivery.write(client, data)
  }

  static func reason(_ status: Int) -> String {
    [
      200: "OK", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found",
      405: "Method Not Allowed", 409: "Conflict", 413: "Content Too Large", 499: "Client Closed Request",
      500: "Internal Server Error", 502: "Bad Gateway",
      503: "Service Unavailable",
    ][status] ?? "Error"
  }
}

/// Mutated only by the owning connection task, including after provider shutdown.
final class LocalAPIRequestTrace {
  let id = UUID(), timestamp = Date()
  let start = ContinuousClock.now
  var method = "UNKNOWN", route = "Malformed request"
  var model: String?, status: Int?
  var outcome = LocalAPIRequestRecord.Outcome.cancelled
  var completion: LocalChatCompletion?
  var providerPromptTokens: Int?, providerOutputTokens: Int?
  var firstTextMilliseconds: Double?
  var audioSeconds: Double?
  var meter: EngineRequestMeter?
  var errorCode: String?
  var errorType: String?
  var errorMessage: String?

  func recordError(_ error: Error, status: Int) {
    let code = LocalModelServer.errorCode(for: error)
    errorCode = code
    if status >= 500 || code == NativeChatInput.rejectedCode || code == "chat_template_error" {
      errorType = String(reflecting: type(of: error))
      errorMessage = LocalModelServer.message(for: error)
    } else {
      errorType = nil
      errorMessage = nil
    }
  }

  func elapsed() -> Double {
    let value = start.duration(to: .now).components
    return Double(value.seconds) * 1000 + Double(value.attoseconds) / 1e15
  }
  func firstText() { if firstTextMilliseconds == nil { firstTextMilliseconds = elapsed() } }
  func json(_ client: Int32, status: Int, _ object: [String: Any], headers: [String: String] = [:]) {
    self.status = status
    outcome = status < 400 ? .completed : status < 500 ? .rejected : .failed
    // Errors speak the requested API's shape (row 2538).
    let shaped = status >= 400 ? APIErrorFamily(route: route).reshape(status: status, object) : object
    if !HTTPReply.json(client, status: status, shaped, headers: headers) { outcome = .cancelled }
  }
  func page(_ client: Int32, _ html: String, headers: [String: String]) {
    status = 200
    outcome = HTTPReply.send(client, status: 200, body: Data(html.utf8), contentType: "text/html; charset=utf-8", headers: headers) ? .completed : .cancelled
  }
  func text(_ client: Int32, _ value: String, contentType: String = "text/plain; charset=utf-8") {
    status = 200
    outcome = HTTPReply.send(client, status: 200, body: Data(value.utf8), contentType: contentType) ? .completed : .cancelled
  }
  func binary(_ client: Int32, _ value: Data, type: String) {
    status = 200
    outcome = HTTPReply.send(client, status: 200, body: value, contentType: type) ? .completed : .cancelled
  }
  func receipt() -> LocalAPIRequestRecord {
    var record = LocalAPIRequestRecord(id: id, timestamp: timestamp, method: method, route: route, model: model, status: status,
      outcome: outcome, promptTokens: completion?.promptTokens ?? providerPromptTokens, outputTokens: completion?.outputTokens ?? providerOutputTokens,
      firstTextMilliseconds: firstTextMilliseconds, durationMilliseconds: elapsed())
    record.audioSeconds = audioSeconds
    record.cachedPromptTokens = completion?.cachedPromptTokens
    if let shift = completion?.contextShift {
      record.contextShifts = shift.shifts; record.discardedTokens = shift.discarded; record.truncatedPromptTokens = shift.truncated
    }
    record.errorCode = outcome == .completed ? nil : errorCode
    if outcome == .failed || errorCode == NativeChatInput.rejectedCode || errorCode == "chat_template_error" {
      record.errorType = errorType
      record.errorMessage = errorMessage
    }
    record.timings = meter?.snapshot
    record.flow = meter?.flowInputs
    record.batchInvariant = completion?.batchInvariant == true ? true : nil
    return record
  }
}

/// Writes `model_load` chunks for a streamed OpenAI chat request that set `return_load_progress`
/// (specs/orvlet-engine-load-progress.md). Load events arrive from the load task; the request's own
/// writes begin only after `close()`, so the client socket has one writer at a time.
final class LoadProgressStreamWriter: @unchecked Sendable {
  private let lock = NSLock()
  private let client: Int32
  private let id: String
  private let created: Int
  private let model: String
  private let includeUsage: Bool
  private var begun = false
  private var closed = false
  private var broken = false
  private var brokenHandler: (@Sendable () -> Void)?

  init(client: Int32, id: String, created: Int, model: String, includeUsage: Bool, began: Bool = false) {
    self.client = client; self.id = id; self.created = created; self.model = model; self.includeUsage = includeUsage
    self.begun = began
  }

  /// Whether the event stream (HTTP 200 and its headers) was already sent.
  var started: Bool { lock.withLock { begun } }

  /// The chunk for one event: no choices, a `model_load` object.
  static func payload(_ event: EngineLoadProgress, id: String, created: Int, model: String, includeUsage: Bool) -> [String: Any] {
    var payload: [String: Any] = ["id": id, "object": "chat.completion.chunk", "created": created, "model": model,
      "choices": [] as [Any], "model_load": event.wire]
    if includeUsage { payload["usage"] = NSNull() }
    return payload
  }

  func receive(_ event: EngineLoadProgress) {
    var notify: (@Sendable () -> Void)?
    lock.withLock {
      guard !closed, !broken else { return }
      // Terminal failures are reported by the request as its stream's error frame.
      if event.phase == .failed || event.phase == .cancelled { return }
      var ok = true
      if !begun { ok = HTTPReply.beginEventStream(client); begun = ok }
      if ok { ok = HTTPReply.event(client, payload: Self.payload(event, id: id, created: created, model: model, includeUsage: includeUsage)) }
      if !ok { broken = true; notify = brokenHandler }
    }
    notify?()
  }

  /// Called when a write fails (the client went away): cancels the request's load.
  func onBroken(_ handler: @escaping @Sendable () -> Void) {
    let fire = lock.withLock { () -> Bool in
      brokenHandler = handler
      return broken
    }
    if fire { handler() }
  }

  func close() { lock.withLock { closed = true } }
}

/// Writes `orvlet_compaction_progress` chunks for a streamed OpenAI chat request whose prompt is being
/// compacted (specs/orvlet-engine.md, row 2638). Like load progress, the first event sends the event
/// stream headers, and the request's answer chunks follow on the same socket.
final class CompactionProgressStreamWriter: @unchecked Sendable {
  private let lock = NSLock()
  private let client: Int32
  private let id: String
  private let created: Int
  private let model: String
  private let includeUsage: Bool
  private var begun = false
  private var closed = false
  private var broken = false

  init(client: Int32, id: String, created: Int, model: String, includeUsage: Bool) {
    self.client = client; self.id = id; self.created = created; self.model = model; self.includeUsage = includeUsage
  }

  var started: Bool { lock.withLock { begun } }

  /// The chunk for one step: no choices, one `orvlet_compaction_progress` object.
  static func payload(_ event: EngineAPICompactionProgress, id: String, created: Int, model: String,
    includeUsage: Bool) -> [String: Any] {
    var payload: [String: Any] = ["id": id, "object": "chat.completion.chunk", "created": created, "model": model,
      "choices": [] as [Any], "orvlet_compaction_progress": event.wire]
    if includeUsage { payload["usage"] = NSNull() }
    return payload
  }

  func receive(_ event: EngineAPICompactionProgress) {
    lock.withLock {
      guard !closed, !broken else { return }
      if !begun { begun = HTTPReply.beginEventStream(client) }
      guard begun else { broken = true; return }
      if !HTTPReply.event(client, payload: Self.payload(event, id: id, created: created, model: model,
        includeUsage: includeUsage)) { broken = true }
    }
  }

  func close() { lock.withLock { closed = true } }
}
