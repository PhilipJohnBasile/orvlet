// Orvlet bridge for Apple's on-device Foundation Models framework.
//
// Serves the system language model (`SystemLanguageModel`) over a loopback
// OpenAI-compatible Chat Completions surface so Orvlet's existing user-configured
// provider path can drive it with a blank API key. Everything runs on this Mac: no
// account, no vendor service, no network egress.
//
// Usage: orvlet-foundation-models [--host 127.0.0.1] [--port 18090] [--auth-stdin]
// Prints "orvlet-foundation-models listening on <host>:<port>" once ready (the bound port, also for
// --port 0) and exits with status 3 when the address cannot be bound.

import Foundation
import FoundationModels
import Network
import Security

// MARK: - Model identity

let bridgeModelId = "apple-foundation-model"
let bridgeOwnedBy = "apple-foundation-models"

// MARK: - Minimal HTTP plumbing

struct HttpRequest {
    let method: String
    let path: String
    let headers: [String: String]
    let body: Data
}

struct HttpResponse {
    let status: Int
    let contentType: String
    let body: Data
    var extraHeaders: [(String, String)] = []
    /// When set, the connection streams these `SSEChunk`s and then closes.
    var stream: (@Sendable (SSEWriter) async -> Void)? = nil
}

/// Whether the client is still reading. A failed write means the peer went away, so a generation
/// that is still running can stop instead of filling a socket nobody reads.
final class ConnectionState: @unchecked Sendable {
    private let lock = NSLock()
    private var broken = false

    var isBroken: Bool {
        lock.lock()
        defer { lock.unlock() }
        return broken
    }

    func markBroken() {
        lock.lock()
        broken = true
        lock.unlock()
    }
}

final class SSEWriter: @unchecked Sendable {
    private let connection: NWConnection
    private let queue: DispatchQueue
    private let state = ConnectionState()
    private var closed = false

    init(connection: NWConnection, queue: DispatchQueue) {
        self.connection = connection
        self.queue = queue
    }

    /// True once a write has failed, which means the client disconnected.
    var isBroken: Bool { state.isBroken }

    func send(_ text: String) {
        guard !closed else { return }
        let state = self.state
        connection.send(content: Data(text.utf8), completion: .contentProcessed { error in
            if error != nil { state.markBroken() }
        })
    }

    func close() {
        guard !closed else { return }
        closed = true
        connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .idempotent)
    }
}

func jsonData(_ object: Any) -> Data {
    (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
}

func errorResponse(_ status: Int, _ message: String, type: String = "invalid_request_error", code: String? = nil) -> HttpResponse {
    var payload: [String: Any] = ["error": ["message": message, "type": type]]
    if let code { payload["error"] = ["message": message, "type": type, "code": code] }
    return HttpResponse(status: status, contentType: "application/json", body: jsonData(payload))
}

// MARK: - OpenAI-compatible request shapes

/// One part of a message body. OpenAI accepts a plain string or an array of typed parts, and the
/// on-device model understands images, so text and image parts are both preserved.
enum MessageContentPart {
    case text(String)
    case imageURL(String)
    case unsupported(String)
}

struct ChatMessage: Decodable {
    let role: String
    let parts: [MessageContentPart]
    let toolCalls: [AssistantToolCall]
    let toolCallId: String?
    let toolName: String?

    struct AssistantToolCall: Decodable {
        let id: String?
        let type: String?
        let function: Function?

        struct Function: Decodable {
            let name: String?
            let arguments: String?
        }
    }

    private enum CodingKeys: String, CodingKey {
        case role, content, tool_calls, tool_call_id, name
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        role = (try? container.decode(String.self, forKey: .role)) ?? ""
        toolCalls = (try? container.decode([AssistantToolCall].self, forKey: .tool_calls)) ?? []
        toolCallId = try? container.decodeIfPresent(String.self, forKey: .tool_call_id)
        toolName = try? container.decodeIfPresent(String.self, forKey: .name)
        if let text = (try? container.decodeIfPresent(String.self, forKey: .content)) ?? nil {
            parts = [.text(text)]
        } else if let raw = (try? container.decodeIfPresent([RawPart].self, forKey: .content)) ?? nil {
            parts = raw.map(\.part)
        } else {
            parts = []
        }
    }

    /// Concatenated text parts; nil when the message carries no text.
    var text: String? {
        let joined = parts.compactMap { part -> String? in
            if case .text(let value) = part { return value }
            return nil
        }.joined()
        return joined.isEmpty ? nil : joined
    }

    var imageURLs: [String] {
        parts.compactMap { part in
            if case .imageURL(let url) = part { return url }
            return nil
        }
    }

    private struct RawPart: Decodable {
        let type: String?
        let text: String?
        let image_url: ImageURL?

        struct ImageURL: Decodable {
            let url: String?
        }

        var part: MessageContentPart {
            switch type {
            case "text":
                return .text(text ?? "")
            case "image_url":
                guard let url = image_url?.url, !url.isEmpty else { return .unsupported("image_url without url") }
                return .imageURL(url)
            default:
                return .unsupported(type ?? "unknown part")
            }
        }
    }
}

struct ChatRequest: Decodable {
    let model: String?
    let messages: [ChatMessage]
    let stream: Bool?
    let tools: [ToolSpec]?
    let response_format: ResponseFormat?
    let stream_options: StreamOptions?
    let temperature: Double?
    let max_tokens: Int?
    let max_completion_tokens: Int?
    let tool_choice: JSONValue?
    let top_p: Double?
    let top_k: Int?
    let seed: Int?
    let reasoning_effort: String?

    struct StreamOptions: Decodable {
        let include_usage: Bool?
    }

    /// OpenAI clients send either the legacy `max_tokens` or the newer `max_completion_tokens`.
    var maximumResponseTokens: Int? {
        if let value = max_completion_tokens, value > 0 { return value }
        if let value = max_tokens, value > 0 { return value }
        return nil
    }

    /// Maps OpenAI `reasoning_effort` onto FoundationModels `ContextOptions.ReasoningLevel` (PCC).
    var reasoningLevel: ContextOptions.ReasoningLevel? {
        switch reasoning_effort?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "low", "light", "minimal":
            return .light
        case "medium", "moderate", "enabled", "on", "auto":
            return .moderate
        case "high", "deep", "xhigh", "max":
            return .deep
        default:
            return nil
        }
    }

    func contextOptions(includeSchemaInPrompt: Bool? = nil) -> ContextOptions {
        ContextOptions(includeSchemaInPrompt: includeSchemaInPrompt, reasoningLevel: reasoningLevel)
    }

    /// `tool_choice` mapped onto the framework's tool calling mode.
    var toolCallingMode: GenerationOptions.ToolCallingMode? {
        let value: String?
        switch tool_choice {
        case .string(let text):
            value = text
        case .object(let object):
            if case .string(let type)? = object["type"] { value = type } else { value = nil }
        default:
            value = nil
        }
        switch value {
        case "none":
            return .disallowed
        case "required", "any":
            return .required
        case "auto":
            return .allowed
        default:
            return nil
        }
    }

    /// Generation options derived from the request parameters. A temperature of zero means greedy
    /// decoding; otherwise `top_k` and `top_p` map onto the framework's sampling modes, and `seed`
    /// reaches the framework's random generator.
    var generationOptions: GenerationOptions {
        var options = GenerationOptions(
            samplingMode: nil,
            temperature: temperature,
            maximumResponseTokens: maximumResponseTokens,
            toolCallingMode: toolCallingMode,
        )
        let seed = self.seed.map { UInt64(bitPattern: Int64($0)) }
        if temperature == 0 {
            options.samplingMode = .greedy
        } else if let topK = top_k, topK > 0 {
            options.samplingMode = .random(top: topK, seed: seed)
        } else if let topP = top_p {
            options.samplingMode = .random(probabilityThreshold: topP, seed: seed)
        } else if let seed {
            // A seed without a threshold still needs a mode; the full probability mass keeps the
            // distribution unchanged while making the run reproducible.
            options.samplingMode = .random(probabilityThreshold: 1, seed: seed)
        }
        return options
    }

    struct ToolSpec: Decodable {
        let type: String?
        let function: Function?
        struct Function: Decodable {
            let name: String
            let description: String?
            let parameters: JSONValue?
        }
    }

    struct ResponseFormat: Decodable {
        let type: String?
        let json_schema: JSONSchemaEnvelope?
        struct JSONSchemaEnvelope: Decodable {
            let name: String?
            let schema: JSONValue?
        }
    }
}

/// Loose JSON value used for tool schemas coming from the client.
enum JSONValue: Decodable {
    case string(String)
    case number(Double)
    case integer(Int)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Int.self) {
            self = .integer(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else {
            self = .null
        }
    }

    var asObject: [String: JSONValue]? {
        if case .object(let value) = self { return value }
        return nil
    }

    var asArray: [JSONValue]? {
        if case .array(let value) = self { return value }
        return nil
    }

    var asString: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    var asInt: Int? {
        switch self {
        case .integer(let value): return value
        case .number(let value): return Int(value)
        default: return nil
        }
    }

    var asDouble: Double? {
        switch self {
        case .number(let value): return value
        case .integer(let value): return Double(value)
        default: return nil
        }
    }

    var asBool: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }

    subscript(key: String) -> JSONValue? {
        asObject?[key]
    }

    var anyValue: Any {
        switch self {
        case .string(let value): return value
        case .number(let value): return value
        case .integer(let value): return value
        case .bool(let value): return value
        case .object(let value): return value.mapValues(\.anyValue)
        case .array(let value): return value.map(\.anyValue)
        case .null: return NSNull()
        }
    }
}

// MARK: - Model registry and availability reporting

let contentTaggingModelId = "apple-foundation-model-content-tagging"
let cloudModelId = "apple-private-cloud-compute"

struct BridgeModelSpec {
    enum Kind {
        case onDeviceGeneral
        case onDeviceContentTagging
        case privateCloudCompute
    }

    let id: String
    let name: String
    let kind: Kind
}

/// Every model the framework exposes on this platform. Orvlet selects one per request by id.
let bridgeModels: [BridgeModelSpec] = [
    BridgeModelSpec(id: bridgeModelId, name: "Apple Foundation Models (on-device)", kind: .onDeviceGeneral),
    BridgeModelSpec(id: contentTaggingModelId, name: "Apple Foundation Models (content tagging)", kind: .onDeviceContentTagging),
    BridgeModelSpec(id: cloudModelId, name: "Apple Private Cloud Compute", kind: .privateCloudCompute),
]

func capabilitiesPayload(_ capabilities: LanguageModelCapabilities) -> [String: Bool] {
    [
        "vision": capabilities.contains(.vision),
        "guidedGeneration": capabilities.contains(.guidedGeneration),
        "reasoning": capabilities.contains(.reasoning),
        "toolCalling": capabilities.contains(.toolCalling),
    ]
}

/// Guardrails are an explicit operator choice. The framework default is never widened silently:
/// permissive content transformations require ORVLET_FM_GUARDRAILS=permissive.
let permissiveGuardrails: Bool = ProcessInfo.processInfo.environment["ORVLET_FM_GUARDRAILS"] == "permissive"

/// Feedback attachments are opt-in and local. The framework's logFeedbackAttachment produces a
/// file the user attaches themselves; the helper never transmits it. Without
/// ORVLET_FM_FEEDBACK=1 the endpoint refuses outright, so nothing can be produced by accident.
let feedbackExportEnabled: Bool = ProcessInfo.processInfo.environment["ORVLET_FM_FEEDBACK"] == "1"

/// The most recent session, so a feedback attachment can describe a real conversation.
final class LastSession: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: LanguageModelSession?

    func remember(_ session: LanguageModelSession) {
        lock.lock()
        stored = session
        lock.unlock()
    }

    func current() -> LanguageModelSession? {
        lock.lock()
        defer { lock.unlock() }
        return stored
    }

    func clear() {
        lock.lock()
        stored = nil
        lock.unlock()
    }
}

let lastSession = LastSession()

func bridgeGuardrails() -> SystemLanguageModel.Guardrails {
    permissiveGuardrails ? .permissiveContentTransformations : .default
}

func onDeviceModel(for spec: BridgeModelSpec) -> SystemLanguageModel {
    switch spec.kind {
    case .onDeviceContentTagging:
        return SystemLanguageModel(useCase: .contentTagging, guardrails: bridgeGuardrails())
    default:
        return SystemLanguageModel(useCase: .general, guardrails: bridgeGuardrails())
    }
}

/// True when this signed helper binary actually holds Apple's managed Private Cloud Compute
/// entitlement (`com.apple.developer.private-cloud-compute`). Without it, `PrivateCloudComputeLanguageModel`
/// reports `isAvailable == true` on macOS 27 but fails inference with `LanguageModelError error -1`.
func hasPrivateCloudComputeEntitlement() -> Bool {
    guard let task = SecTaskCreateFromSelf(nil) else { return false }
    guard let raw = SecTaskCopyValueForEntitlement(
        task,
        "com.apple.developer.private-cloud-compute" as CFString,
        nil
    ) else {
        return false
    }
    return (raw as? Bool) == true
}

/// Reads a model's availability for reporting, without triggering a generation.
func modelPayload(_ spec: BridgeModelSpec) -> [String: Any] {
    var payload: [String: Any] = [
        "id": spec.id,
        "object": "model",
        "created": 0,
        "owned_by": bridgeOwnedBy,
        "name": spec.name,
    ]
    switch spec.kind {
    case .onDeviceGeneral, .onDeviceContentTagging:
        let model = onDeviceModel(for: spec)
        payload["isAvailable"] = model.isAvailable
        if #available(macOS 27.0, *) {
            payload["variantDisplayName"] = model.variant.displayName
        }
        payload["contextSize"] = model.contextSize
        payload["supportedLanguages"] = model.supportedLanguages.compactMap { $0.languageCode?.identifier }
        payload["capabilities"] = capabilitiesPayload(model.capabilities)
        payload["guardrails"] = permissiveGuardrails ? "permissiveContentTransformations" : "default"
        switch model.availability {
        case .available:
            payload["availability"] = "available"
        case .unavailable(let reason):
            payload["availability"] = "unavailable"
            payload["unavailableReason"] = String(describing: reason)
        @unknown default:
            payload["availability"] = "unknown"
        }
    case .privateCloudCompute:
        let model = PrivateCloudComputeLanguageModel()
        let entitled = hasPrivateCloudComputeEntitlement()
        payload["isAvailable"] = model.isAvailable
        payload["entitled"] = entitled
        payload["capabilities"] = capabilitiesPayload(model.capabilities)
        switch model.availability {
        case .available:
            payload["availability"] = "available"
        case .unavailable(let reason):
            payload["availability"] = "unavailable"
            payload["unavailableReason"] = String(describing: reason)
        @unknown default:
            payload["availability"] = "unknown"
        }
        payload["quota"] = quotaPayload(model.quotaUsage)
    }
    return payload
}

/// Private Cloud Compute quota as plain JSON facts, never the framework's debug description.
func quotaPayload(_ usage: PrivateCloudComputeLanguageModel.QuotaUsage) -> [String: Any] {
    var payload: [String: Any] = [:]
    switch usage.status {
    case .belowLimit(let below):
        payload["status"] = below.isApproachingLimit ? "approaching_limit" : "below_limit"
    case .limitReached:
        payload["status"] = "limit_reached"
    @unknown default:
        payload["status"] = "unknown"
    }
    if let resetDate = usage.resetDate {
        payload["resetDate"] = ISO8601DateFormatter().string(from: resetDate)
    }
    return payload
}

/// Resolves at most once, whichever of the work or the timeout finishes first.
final class ResolveOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var resolved = false

    func claim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if resolved { return false }
        resolved = true
        return true
    }
}

/// The context window the framework reports for Private Cloud Compute. The framework reads it
/// asynchronously, so it is only asked while listing models (an explicit user action) and only when
/// the model is available; an answer that does not arrive within two seconds is left out rather
/// than guessed.
func privateCloudContextSize() async -> Int? {
    let model = PrivateCloudComputeLanguageModel()
    guard model.isAvailable else { return nil }
    let once = ResolveOnce()
    let size: Int? = await withCheckedContinuation { continuation in
        Task {
            let value = try? await model.contextSize
            if once.claim() { continuation.resume(returning: value) }
        }
        Task {
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            if once.claim() { continuation.resume(returning: nil) }
        }
    }
    guard let size, size > 0 else { return nil }
    return size
}

/// `/v1/models`: every model, with Private Cloud Compute's context window when the framework reports it.
func modelListPayload() async -> [String: Any] {
    var models = bridgeModels.map(modelPayload)
    if let index = bridgeModels.firstIndex(where: { $0.kind == .privateCloudCompute }),
       let size = await privateCloudContextSize() {
        models[index]["contextSize"] = size
    }
    return ["object": "list", "data": models]
}

func availabilityPayload() -> [String: Any] {
    let onDevice = SystemLanguageModel.default
    var payload: [String: Any] = [
        "service": "orvlet-foundation-models",
        "availability": onDevice.isAvailable ? "available" : "unavailable",
        "isAvailable": onDevice.isAvailable,
        "modelId": bridgeModelId,
        "ownedBy": bridgeOwnedBy,
        "contextSize": onDevice.contextSize,
        "supportedLanguages": onDevice.supportedLanguages.compactMap { $0.languageCode?.identifier },
        "capabilities": capabilitiesPayload(onDevice.capabilities),
        "models": bridgeModels.map(modelPayload),
        "guardrails": permissiveGuardrails ? "permissiveContentTransformations" : "default",
        "feedbackExport": feedbackExportEnabled ? "opt-in" : "disabled",
    ]
    if #available(macOS 27.0, *) {
        payload["variantDisplayName"] = onDevice.variant.displayName
    }
    return payload
}

// MARK: - Prompt assembly and generation

enum BridgeError: Error {
    case noUserMessage
    case modelUnavailable(String?)
    case unsupported(String)
    case generation(String, code: String)
}

/// True when the failure is the model context window rejecting the request.
func isWindowOverflow(_ error: Error) -> Bool {
    if let modelError = error as? LanguageModelError, case .contextSizeExceeded = modelError { return true }
    if let generationError = error as? LanguageModelSession.GenerationError,
       case .exceededContextWindowSize = generationError { return true }
    let description = error.localizedDescription
    return description.contains("maximum allowed") || description.contains("context window")
        || description.contains("context size")
}

/// Tool sets tried in order when the model window rejects the full request: the on-device model
/// accepts 8,192 tokens in total, while a coding agent's tool schemas alone can exceed 30,000. The
/// conversation is never altered - only tool schemas are removed - and every reduction is logged.
/// Set ORVLET_FM_TOOL_FITTING=0 to disable reduction and return the window error instead.
var toolFittingEnabled: Bool = ProcessInfo.processInfo.environment["ORVLET_FM_TOOL_FITTING"] != "0"

/// Remembers the largest tool set the window accepted, per number of requested tools, so a repeated
/// agent prompt does not pay for the failed attempts again.
final class ToolFitCache: @unchecked Sendable {
    private var accepted: [Int: Int] = [:]
    private let lock = NSLock()

    func preferredSubsetCount(for toolCount: Int) -> Int? {
        lock.lock()
        defer { lock.unlock() }
        return accepted[toolCount]
    }

    func record(toolCount: Int, acceptedCount: Int) {
        lock.lock()
        defer { lock.unlock() }
        accepted[toolCount] = acceptedCount
    }

    func clear() {
        lock.lock()
        defer { lock.unlock() }
        accepted.removeAll()
    }
}

let toolFitCache = ToolFitCache()

/// Attempts for a request, richest first: the cached working subset when one is known, then halves.
func toolFitAttempts(_ tools: [any Tool]) -> [[any Tool]] {
    guard toolFittingEnabled, !tools.isEmpty else { return [] }
    var attempts: [[any Tool]] = []
    if let known = toolFitCache.preferredSubsetCount(for: tools.count), known < tools.count {
        attempts.append(Array(tools.prefix(known)))
    }
    var keep = tools.count / 2
    while keep > 0 {
        attempts.append(Array(tools.prefix(keep)))
        keep /= 2
    }
    attempts.append([])
    return attempts
}

extension BridgeError {
    /// OpenAI error code carried by the failure, when it has one.
    var code: String? {
        if case .generation(_, let code) = self { return code }
        return nil
    }
}

func makeTranscript(from messages: [ChatMessage], temporaryFiles: inout [URL]) -> Transcript {
    var entries: [Transcript.Entry] = []
    let instructionTexts = messages
        .filter { $0.role == "system" || $0.role == "developer" }
        .compactMap(\.text)
        .filter { !$0.isEmpty }
    if !instructionTexts.isEmpty {
        entries.append(.instructions(Transcript.Instructions(
            segments: [.text(Transcript.TextSegment(content: instructionTexts.joined(separator: "\n\n")))],
            toolDefinitions: [],
        )))
    }
    let promptIndex = messages.lastIndex { message in
        (message.role == "user" || message.role == "tool")
            && ((message.text?.isEmpty == false) || !message.imageURLs.isEmpty)
    }
    for (index, message) in messages.enumerated() {
        guard index != promptIndex else { continue }
        switch message.role {
        case "tool":
            entries.append(.toolOutput(Transcript.ToolOutput(
                id: message.toolCallId ?? UUID().uuidString,
                toolName: message.toolName ?? "",
                segments: [.text(Transcript.TextSegment(content: message.text ?? ""))],
            )))
        case "user":
            var segments: [Transcript.Segment] = []
            if let text = message.text, !text.isEmpty {
                segments.append(.text(Transcript.TextSegment(content: text)))
            }
            for (index, value) in message.imageURLs.enumerated() {
                guard let url = materializeImage(from: value, temporaryFiles: &temporaryFiles) else {
                    logLine("skipping an image from an earlier turn that could not be resolved")
                    continue
                }
                segments.append(.attachment(Transcript.AttachmentSegment(
                    content: .image(Transcript.ImageAttachment(imageURL: url)),
                    label: "image \(index + 1)"
                )))
            }
            guard !segments.isEmpty else { continue }
            entries.append(.prompt(Transcript.Prompt(segments: segments)))
        case "assistant":
            if !message.toolCalls.isEmpty {
                let calls = message.toolCalls.map { call -> Transcript.ToolCall in
                    let arguments = (try? GeneratedContent(json: call.function?.arguments ?? "{}"))
                        ?? (try! GeneratedContent(json: "{}"))
                    return Transcript.ToolCall(
                        id: call.id ?? UUID().uuidString,
                        toolName: call.function?.name ?? "",
                        arguments: arguments,
                    )
                }
                entries.append(.toolCalls(Transcript.ToolCalls(calls)))
            }
            if let text = message.text, !text.isEmpty {
                entries.append(.response(Transcript.Response(segments: [.text(Transcript.TextSegment(content: text))])))
            }
        default:
            continue
        }
    }
    return Transcript(entries: entries)
}

/// The final user (or tool) message as a prompt, so attached images travel with it. Temporary files
/// created for base64 data URLs are returned so the caller can remove them once generation ends.
/// Images are capped because every attachment consumes part of the 8,192-token window.
let maximumImagesPerMessage = 4
/// Total attachment payload for one request, so a large screenshot cannot stall the helper.
let maximumImageBytesPerRequest = 12 * 1024 * 1024

func makePrompt(from messages: [ChatMessage]) throws -> (prompt: Prompt, temporaryFiles: [URL]) {
    guard let message = messages.last(where: { $0.role == "user" || $0.role == "tool" }),
          let text = message.text,
          !text.isEmpty || !message.imageURLs.isEmpty
    else { throw BridgeError.noUserMessage }
    for part in message.parts {
        if case .unsupported(let kind) = part {
            throw BridgeError.unsupported("message content part '\(kind)' is not supported; send text or image_url")
        }
    }
    if message.imageURLs.count > maximumImagesPerMessage {
        throw BridgeError.unsupported(
            "at most \(maximumImagesPerMessage) images can be attached to one message "
                + "(\(message.imageURLs.count) were sent); the on-device model window is 8,192 tokens"
        )
    }

    var temporaryFiles: [URL] = []
    var attachments: [Attachment<ImageAttachmentContent>] = []
    for (index, value) in message.imageURLs.enumerated() {
        guard let url = materializeImage(from: value, temporaryFiles: &temporaryFiles) else {
            logLine("skipping an image attachment that could not be decoded")
            continue
        }
        attachments.append(Attachment(imageURL: url).label("image \(index + 1)"))
    }
    if attachments.isEmpty { return (Prompt(text), temporaryFiles) }
    let attachmentBytes = temporaryFiles.reduce(0) { total, file in
        total + ((try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? Int) ?? 0)
    }
    guard attachmentBytes <= maximumImageBytesPerRequest else {
        throw BridgeError.unsupported(
            "the attached images total \(attachmentBytes) bytes; the limit is "
                + "\(maximumImageBytesPerRequest) bytes per request"
        )
    }
    let prompt = Prompt {
        text
        for attachment in attachments { attachment }
    }
    return (prompt, temporaryFiles)
}

// Retains decoded image attachments until the request finishes so their files outlive generation.
var pendingTemporaryFiles: [URL] = []

/// Builds an image attachment from an HTTP(S) URL or a base64 `data:` URL. The framework loads
/// images from disk, so inline data is written to a temporary file.
/// Reports a tool-schema reduction on responses that can still carry headers. A streaming response
/// has already sent its head by the time the window is consulted, so that path reports the reduction
/// in its usage frame instead.
func toolSchemaHeaders(requested: Int, used: Int) -> [(String, String)] {
    guard used != requested else { return [] }
    return [
        ("X-Orvlet-Tool-Schemas-Requested", String(requested)),
        ("X-Orvlet-Tool-Schemas-Used", String(used)),
    ]
}

/// Reasoning the model produced, when the model reasons. The on-device model does not, so this is
/// nil there; Private Cloud Compute does, and its entries are carried in the transcript.
func reasoningText(from transcript: Transcript) -> String? {
    reasoningText(fromEntries: transcript)
}

func reasoningText<S: Sequence>(fromEntries entries: S) -> String? where S.Element == Transcript.Entry {
    var parts: [String] = []
    for entry in entries {
        guard case .reasoning(let reasoning) = entry else { continue }
        for segment in reasoning.segments {
            if case .text(let text) = segment { parts.append(text.content) }
        }
    }
    let joined = parts.joined().trimmingCharacters(in: .whitespacesAndNewlines)
    return joined.isEmpty ? nil : joined
}

/// Resolves an image reference to a URL the framework can load, writing inline data to a temporary
/// file that the caller removes once the request finishes.
func materializeImage(from value: String, temporaryFiles: inout [URL]) -> URL? {
    if value.hasPrefix("data:") {
        guard let comma = value.firstIndex(of: ","),
              value[..<comma].contains("base64"),
              let data = Data(base64Encoded: String(value[value.index(after: comma)...]), options: .ignoreUnknownCharacters)
        else { return nil }
        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent("orvlet-foundation-models-\(UUID().uuidString)")
        guard (try? data.write(to: file)) != nil else { return nil }
        temporaryFiles.append(file)
        return file
    }
    return URL(string: value)
}

func imageAttachment(
    from value: String,
    label: String,
    temporaryFiles: inout [URL]
) -> Attachment<ImageAttachmentContent>? {
    if value.hasPrefix("data:") {
        guard let comma = value.firstIndex(of: ","),
              value[..<comma].contains("base64"),
              let data = Data(base64Encoded: String(value[value.index(after: comma)...]), options: .ignoreUnknownCharacters)
        else { return nil }
        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent("orvlet-foundation-models-\(UUID().uuidString)")
        guard (try? data.write(to: file)) != nil else { return nil }
        temporaryFiles.append(file)
        return Attachment(imageURL: file).label(label)
    }
    guard let url = URL(string: value) else { return nil }
    return Attachment(imageURL: url).label(label)
}

/// Wall-clock ceiling for one request, configurable for slow models and used by tests to exercise
/// the timeout path.
func formatSeconds(_ value: Double) -> String {
    value < 1 ? "\(Int((value * 1000).rounded()))ms" : "\(Int(value.rounded()))s"
}

var requestTimeoutSeconds: Double = {
    let raw = ProcessInfo.processInfo.environment["ORVLET_FM_REQUEST_TIMEOUT_MS"]
    guard let raw, let milliseconds = Double(raw), milliseconds > 0 else { return 600 }
    return milliseconds / 1000
}()

/// True when the model rejects a generation guide (the on-device model rejects string patterns).
func isUnsupportedGuide(_ error: Error) -> Bool {
    if let modelError = error as? LanguageModelError, case .unsupportedGenerationGuide = modelError { return true }
    if let generationError = error as? LanguageModelSession.GenerationError,
       case .unsupportedGuide = generationError { return true }
    // The framework also reports a rejected guide through its message, so the text is inspected too.
    let description = error.localizedDescription.lowercased()
    return description.contains("generation guide") || description.contains("unsupported pattern")
}

/// Maps every error the framework can raise onto an OpenAI-shaped failure, keeping the payload the
/// framework supplies: the exact token counts, the retry date, the unsupported language, and so on.
func mapGenerationError(_ error: Error) -> (error: BridgeError, retryAfter: Date?) {
    if #available(macOS 26.0, *) {
        if let modelError = error as? LanguageModelError {
            switch modelError {
            case .contextSizeExceeded(let payload):
                return (.generation(
                    "Provided \(payload.tokenCount) tokens, but the model accepts \(payload.contextSize). "
                        + "The window covers the instructions, tool schemas and conversation together. "
                        + payload.debugDescription,
                    code: "context_length_exceeded"
                ), nil)
            case .rateLimited(let payload):
                let retryText = payload.resetDate.map { "; retry after \(iso8601($0))" } ?? ""
                return (.generation("The model is rate limited\(retryText). \(payload.debugDescription)", code: "rate_limited"), payload.resetDate)
            case .guardrailViolation(let payload):
                return (.generation("The model declined this request (guardrail). \(payload.debugDescription)", code: "guardrail_violation"), nil)
            case .refusal(let payload):
                return (.generation("The model refused this request. \(payload.debugDescription)", code: "refusal"), nil)
            case .unsupportedCapability(let payload):
                return (.generation("The model does not support the requested capability. \(payload.debugDescription)", code: "unsupported_capability"), nil)
            case .unsupportedTranscriptContent(let payload):
                return (.generation(
                    "The model rejected \(payload.unsupportedContent.count) transcript entr"
                        + (payload.unsupportedContent.count == 1 ? "y" : "ies") + ". \(payload.debugDescription)",
                    code: "unsupported_transcript_content"
                ), nil)
            case .unsupportedGenerationGuide(let payload):
                let named = payload.schemaName.map { " for '\($0)'" } ?? ""
                return (.generation("The model cannot enforce a schema constraint\(named). \(payload.debugDescription)", code: "unsupported_guide"), nil)
            case .unsupportedLanguageOrLocale(let payload):
                let code = payload.languageCode.identifier ?? "unknown"
                return (.generation("The model does not support the language or locale '\(code)'. \(payload.debugDescription)", code: "unsupported_language"), nil)
            case .timeout(let payload):
                return (.generation("The model timed out. \(payload.debugDescription)", code: "timeout"), nil)
            @unknown default:
                return (.generation(modelError.localizedDescription, code: "generation_failed"), nil)
            }
        }
        if let sessionError = error as? LanguageModelSession.Error {
            switch sessionError {
            case .concurrentRequests:
                return (.generation("This model is already handling another request.", code: "concurrent_requests"), nil)
            case .transcriptMutationWhileResponding:
                return (.generation("The conversation changed while the model was responding.", code: "transcript_mutation"), nil)
            @unknown default:
                return (.generation(sessionError.localizedDescription, code: "generation_failed"), nil)
            }
        }
        if let cloudError = error as? PrivateCloudComputeLanguageModel.Error {
            switch cloudError {
            case .networkFailure(let payload):
                return (.generation("Apple Private Cloud Compute could not be reached. \(payload.debugDescription)", code: "network_failure"), nil)
            case .quotaLimitReached(let payload):
                let retryText = payload.resetDate.map { "; retry after \(iso8601($0))" } ?? ""
                return (.generation("Apple Private Cloud Compute quota is exhausted\(retryText). \(payload.debugDescription)", code: "quota_limit_reached"), payload.resetDate)
            case .serviceUnavailable(let payload):
                return (.generation("Apple Private Cloud Compute is unavailable. \(payload.debugDescription)", code: "service_unavailable"), nil)
            @unknown default:
                return (.generation(cloudError.localizedDescription, code: "generation_failed"), nil)
            }
        }
        if let systemError = error as? SystemLanguageModel.Error {
            switch systemError {
            case .assetsUnavailable:
                return (.generation("Apple Intelligence model assets are unavailable.", code: "assets_unavailable"), nil)
            @unknown default:
                return (.generation(systemError.localizedDescription, code: "model_unavailable"), nil)
            }
        }
    }
    let description = error.localizedDescription
    if let nsError = error as NSError?, nsError.domain.contains("ModelManager") || description.contains("ModelManager") {
        return (.generation(
            "Apple Private Cloud Compute rejected the request (\(nsError.domain) \(nsError.code)). "
                + "Private Cloud Compute requires an eligible Mac with Apple Intelligence and a host app "
                + "that is entitled to use it.",
            code: "private_cloud_compute_unavailable"
        ), nil)
    }
    let lowered = description.lowercased()
    if lowered.contains("generation guide") || lowered.contains("unsupported pattern") {
        return (.generation(description, code: "unsupported_guide"), nil)
    }
    // The framework can also report a window overflow through a message rather than a typed case.
    let window = SystemLanguageModel.default.contextSize
    if description.contains("maximum allowed") || description.contains("context window") || description.contains("context size") {
        return (.generation(
            "\(description) The on-device model accepts \(window) tokens in total, including the "
                + "instructions, tool schemas and conversation.",
            code: "context_length_exceeded"
        ), nil)
    }
    return (.generation(description, code: "generation_failed"), nil)
}

func iso8601(_ date: Date) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    return formatter.string(from: date)
}


func completionId() -> String {
    "chatcmpl-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
}

func nowSeconds() -> Int { Int(Date().timeIntervalSince1970) }

// MARK: - Tool calling

/// Carries generated tool arguments back to the client; Orvlet executes tools itself.
struct BridgeToolArguments: ConvertibleFromGeneratedContent {
    let json: String
    init(_ content: GeneratedContent) throws {
        json = content.jsonString
    }
}

/// Thrown by a tool once its arguments are captured so the model turn ends and the
/// client can perform the call under Orvlet's own approval rules.
struct ToolCallCaptured: Error {}

final class ToolCallRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var calls: [(name: String, arguments: String)] = []

    func reset() {
        lock.lock()
        calls.removeAll()
        lock.unlock()
    }

    func record(name: String, arguments: String) {
        lock.lock()
        calls.append((name, arguments))
        lock.unlock()
    }

    var captured: [(name: String, arguments: String)] {
        lock.lock()
        defer { lock.unlock() }
        return calls
    }
}

final class BridgeTool: Tool {
    typealias Arguments = BridgeToolArguments
    typealias Output = String

    let name: String
    let description: String
    let parameters: GenerationSchema
    let fingerprint: String
    private let recorder: ToolCallRecorder

    init(name: String, description: String, parameters: GenerationSchema, fingerprint: String, recorder: ToolCallRecorder) {
        self.name = name
        self.description = description
        self.parameters = parameters
        self.fingerprint = fingerprint
        self.recorder = recorder
    }

    func call(arguments: BridgeToolArguments) async throws -> String {
        recorder.record(name: name, arguments: arguments.json)
        throw ToolCallCaptured()
    }
}

func makeTools(
    _ specs: [ChatRequest.ToolSpec]?,
    stripDescriptions: Bool = false,
    recorder: ToolCallRecorder = sharedToolRecorder
) throws -> [any Tool] {
    guard let specs, !specs.isEmpty else { return [] }
    recorder.reset()
    var tools: [any Tool] = []
    for spec in specs {
        guard let function = spec.function else { continue }
        let schema: GenerationSchema
        do {
            // Pattern guides are never used for tools: the on-device model rejects them, and the
            // description still tells the model what the argument should look like.
            schema = try buildGenerationSchema(
                from: function.parameters,
                allowPatterns: false, lenient: true,
                stripDescriptions: stripDescriptions
            ).schema
                ?? GenerationSchema(root: DynamicGenerationSchema(name: "arguments", description: nil, properties: []), dependencies: [])
        } catch {
            throw BridgeError.unsupported("tool '\(function.name)' has an unusable parameter schema: \(error)")
        }
        let effectiveDescription = stripDescriptions ? "" : (function.description ?? "")
        let fingerprintPayload: [String: Any] = [
            "name": function.name,
            "description": effectiveDescription,
            "strip": stripDescriptions,
            "parameters": function.parameters?.anyValue ?? NSNull(),
        ]
        let fingerprint = String(decoding: jsonData(fingerprintPayload), as: UTF8.self)
        tools.append(BridgeTool(
            name: function.name,
            description: effectiveDescription,
            parameters: schema,
            fingerprint: fingerprint,
            recorder: recorder,
        ))
    }
    return tools
}

let sharedToolRecorder = ToolCallRecorder()

/// Translates a JSON Schema document into the framework's dynamic schema, keeping every constraint
/// the framework can enforce: enums, patterns, numeric ranges, array counts, nesting, references and
/// nullability. Anything outside that set is rejected with a message naming the construct, so a
/// caller learns what is unsupported instead of silently receiving a weaker guarantee.
struct JSONSchemaTranslator {
    private let definitions: [String: JSONValue]
    private let allowPatterns: Bool
    /// Tool schemas are translated leniently: an unsupported construct degrades to a free-form
    /// value rather than rejecting the tool, because a slightly weaker argument schema still lets
    /// the agent work. Response schemas stay strict, because the caller asked for a guarantee.
    private let lenient: Bool
    private let stripDescriptions: Bool
    private(set) var degradedPaths: [String] = []
    private var referencedDefinitions: Set<String> = []
    /// True when the client asked for a pattern constraint that this attempt translated.
    private(set) var usedPatternGuides = false

    init(document: JSONValue?, allowPatterns: Bool = true, lenient: Bool = false, stripDescriptions: Bool = false) {
        self.allowPatterns = allowPatterns
        self.lenient = lenient
        self.stripDescriptions = stripDescriptions
        var definitions: [String: JSONValue] = [:]
        if let object = document?.asObject {
            for key in ["$defs", "definitions"] {
                if let entries = object[key]?.asObject {
                    for (name, schema) in entries { definitions[name] = schema }
                }
            }
        }
        self.definitions = definitions
    }

    var referencedNames: [String] { referencedDefinitions.sorted() }

    mutating func rootSchema(from document: JSONValue?) throws -> DynamicGenerationSchema? {
        guard let document else { return nil }
        guard let object = document.asObject else {
            throw BridgeError.unsupported("the root of response_format.json_schema must be an object schema")
        }
        if object["type"]?.asString == "object" || object["properties"] != nil {
            do {
                return try objectSchema(object, name: "orvlet_output", path: "root")
            } catch let bridgeError as BridgeError {
                guard lenient, case .unsupported = bridgeError else { throw bridgeError }
                degradedPaths.append("root")
                return DynamicGenerationSchema(
                    name: "orvlet_output",
                    description: nil,
                    properties: [DynamicGenerationSchema.Property(
                        name: "value",
                        description: "Free-form content.",
                        schema: DynamicGenerationSchema(type: String.self, guides: []),
                        isOptional: true
                    )]
                )
            }
        }
        return try schema(for: document, path: "root")
    }

    mutating func schema(for node: JSONValue, path: String) throws -> DynamicGenerationSchema {
        do {
            return try strictSchema(for: node, path: path)
        } catch let bridgeError as BridgeError {
            guard lenient, case .unsupported = bridgeError else { throw bridgeError }
            degradedPaths.append(path)
            return DynamicGenerationSchema(type: String.self, guides: [])
        }
    }

    private mutating func strictSchema(for node: JSONValue, path: String) throws -> DynamicGenerationSchema {
        guard let object = node.asObject else {
            throw BridgeError.unsupported("schema at \(path) must be an object")
        }
        if let reference = object["$ref"]?.asString {
            let name = reference.split(separator: "/").last.map(String.init) ?? reference
            guard definitions[name] != nil else {
                throw BridgeError.unsupported("schema at \(path) references unknown definition '\(name)'")
            }
            referencedDefinitions.insert(name)
            return DynamicGenerationSchema(referenceTo: name)
        }
        if let choices = object["anyOf"]?.asArray ?? object["oneOf"]?.asArray {
            return try anyOfSchema(choices, object: object, path: path)
        }
        if let enumValues = object["enum"]?.asArray {
            return try enumSchema(enumValues, object: object, path: path)
        }
        if object["type"]?.asArray != nil {
            return try unionTypeSchema(object, path: path)
        }
        let declared = object["type"]?.asString
        if declared == nil, object["properties"] != nil {
            return try objectSchema(object, name: schemaName(object, fallback: path), path: path)
        }
        switch declared {
        case "object":
            return try objectSchema(object, name: schemaName(object, fallback: path), path: path)
        case "array":
            return try arraySchema(object, path: path)
        case "string":
            return try stringSchema(object, path: path)
        case "integer":
            return try numberSchema(object, isInteger: true, path: path)
        case "number":
            return try numberSchema(object, isInteger: false, path: path)
        case "boolean":
            return DynamicGenerationSchema(type: Bool.self, guides: [])
        case "null":
            return .null
        case .some(let other):
            throw BridgeError.unsupported("schema at \(path) uses unsupported type '\(other)'")
        case .none:
            throw BridgeError.unsupported("schema at \(path) has no type; add \"type\" or \"properties\"")
        }
    }

    private func schemaName(_ object: [String: JSONValue], fallback: String) -> String {
        object["title"]?.asString ?? fallback
    }

    private mutating func objectSchema(
        _ object: [String: JSONValue],
        name: String,
        path: String
    ) throws -> DynamicGenerationSchema {
        var required: Set<String> = []
        for value in object["required"]?.asArray ?? [] {
            if let field = value.asString { required.insert(field) }
        }
        var properties: [DynamicGenerationSchema.Property] = []
        for (field, value) in (object["properties"]?.asObject ?? [:]).sorted(by: { $0.key < $1.key }) {
            let fieldPath = "\(path).\(field)"
            var fieldSchema = try schema(for: value, path: fieldPath)
            let description = stripDescriptions ? nil : value["description"]?.asString
            var isOptional = !required.contains(field)
            if isNullable(value) {
                isOptional = true
                if !isNullOnly(value) {
                    fieldSchema = try nonNullSchema(value, path: fieldPath)
                }
            }
            properties.append(DynamicGenerationSchema.Property(
                name: field,
                description: description,
                schema: fieldSchema,
                isOptional: isOptional
            ))
        }
        if properties.isEmpty {
            // The framework needs at least one property. A tool that takes no arguments is legal, so
            // in lenient mode it keeps a single optional placeholder; a strict response schema that
            // declares an empty closed object is rejected instead of being silently widened.
            guard lenient || object["additionalProperties"]?.asBool != false else {
                throw BridgeError.unsupported("schema at \(path) is an object with no properties")
            }
            properties.append(DynamicGenerationSchema.Property(
                name: "value",
                description: stripDescriptions ? nil : (object["description"]?.asString ?? "Free-form object content."),
                schema: DynamicGenerationSchema(type: String.self, guides: []),
                isOptional: true
            ))
        }
        return DynamicGenerationSchema(
            name: name,
            description: stripDescriptions ? nil : object["description"]?.asString,
            properties: properties
        )
    }

    private mutating func arraySchema(_ object: [String: JSONValue], path: String) throws -> DynamicGenerationSchema {
        guard let items = object["items"] else {
            throw BridgeError.unsupported("schema at \(path) is an array without an item schema")
        }
        let itemSchema = try schema(for: items, path: "\(path)[]")
        return DynamicGenerationSchema(
            arrayOf: itemSchema,
            minimumElements: object["minItems"]?.asInt,
            maximumElements: object["maxItems"]?.asInt
        )
    }

    private mutating func stringSchema(_ object: [String: JSONValue], path: String) throws -> DynamicGenerationSchema {
        var guides: [GenerationGuide<String>] = []
        if let pattern = object["pattern"]?.asString {
            guard allowPatterns else { return DynamicGenerationSchema(type: String.self, guides: []) }
            do {
                guides.append(.pattern(try Regex(pattern)))
                usedPatternGuides = true
            } catch {
                throw BridgeError.unsupported("schema at \(path) has a pattern the framework cannot compile: \(error)")
            }
        }
        return DynamicGenerationSchema(type: String.self, guides: guides)
    }

    private mutating func numberSchema(
        _ object: [String: JSONValue],
        isInteger: Bool,
        path: String
    ) throws -> DynamicGenerationSchema {
        if isInteger {
            var guides: [GenerationGuide<Int>] = []
            if let minimum = object["minimum"]?.asInt, let maximum = object["maximum"]?.asInt {
                guides.append(.range(minimum...maximum))
            } else {
                if let minimum = object["minimum"]?.asInt { guides.append(.minimum(minimum)) }
                if let maximum = object["maximum"]?.asInt { guides.append(.maximum(maximum)) }
            }
            return DynamicGenerationSchema(type: Int.self, guides: guides)
        }
        var guides: [GenerationGuide<Double>] = []
        if let minimum = object["minimum"]?.asDouble, let maximum = object["maximum"]?.asDouble {
            guides.append(.range(minimum...maximum))
        } else {
            if let minimum = object["minimum"]?.asDouble { guides.append(.minimum(minimum)) }
            if let maximum = object["maximum"]?.asDouble { guides.append(.maximum(maximum)) }
        }
        return DynamicGenerationSchema(type: Double.self, guides: guides)
    }

    private mutating func enumSchema(
        _ values: [JSONValue],
        object: [String: JSONValue],
        path: String
    ) throws -> DynamicGenerationSchema {
        let strings = values.compactMap(\.asString)
        guard strings.count == values.count, !strings.isEmpty else {
            throw BridgeError.unsupported("schema at \(path) uses an enum with non-string values")
        }
        return DynamicGenerationSchema(
            name: schemaName(object, fallback: "choice"),
            description: object["description"]?.asString,
            anyOf: strings
        )
    }

    private mutating func anyOfSchema(
        _ choices: [JSONValue],
        object: [String: JSONValue],
        path: String
    ) throws -> DynamicGenerationSchema {
        let candidates = choices.filter { !isNullOnly($0) }
        guard !candidates.isEmpty else {
            throw BridgeError.unsupported("schema at \(path) only allows null")
        }
        if candidates.count == 1 { return try schema(for: candidates[0], path: path) }
        let built = try candidates.map { try schema(for: $0, path: path) }
        return DynamicGenerationSchema(
            name: schemaName(object, fallback: "choice"),
            description: object["description"]?.asString,
            anyOf: built
        )
    }

    private mutating func unionTypeSchema(_ object: [String: JSONValue], path: String) throws -> DynamicGenerationSchema {
        let types = (object["type"]?.asArray ?? []).compactMap(\.asString)
        let nonNull = types.filter { $0 != "null" }
        guard nonNull.count == 1, let type = nonNull.first else {
            throw BridgeError.unsupported("schema at \(path) declares several types (\(types.joined(separator: ", ")))")
        }
        var single = object
        single["type"] = .string(type)
        return try schema(for: .object(single), path: path)
    }

    private func isNullable(_ value: JSONValue) -> Bool {
        if let types = value["type"]?.asArray?.compactMap(\.asString) {
            return types.contains("null") && types.count > 1
        }
        return value["type"]?.asString == "null"
    }

    private func isNullOnly(_ value: JSONValue) -> Bool {
        value["type"]?.asString == "null"
    }

    private mutating func nonNullSchema(_ value: JSONValue, path: String) throws -> DynamicGenerationSchema {
        var single = value.asObject ?? [:]
        if let types = single["type"]?.asArray?.compactMap(\.asString) {
            let nonNull = types.filter { $0 != "null" }
            if nonNull.count == 1 { single["type"] = .string(nonNull[0]) }
        }
        return try schema(for: .object(single), path: path)
    }
}

/// Builds the root schema and its dependencies for the client's JSON Schema. Pattern guides can be
/// left out because the on-device model rejects them; the caller retries that way and says so.
func buildGenerationSchema(
    from document: JSONValue?,
    allowPatterns: Bool = true,
    lenient: Bool = false,
    stripDescriptions: Bool = false
) throws -> (schema: GenerationSchema?, usedPatternGuides: Bool) {
    var translator = JSONSchemaTranslator(
        document: document,
        allowPatterns: allowPatterns,
        lenient: lenient,
        stripDescriptions: stripDescriptions
    )
    guard let root = try translator.rootSchema(from: document) else { return (nil, false) }
    var dependencies: [DynamicGenerationSchema] = []
    var seen: Set<String> = []
    var pending = translator.referencedNames
    var usedPatternGuides = translator.usedPatternGuides
    let definitions = (document?["$defs"]?.asObject ?? [:]).merging(
        document?["definitions"]?.asObject ?? [:],
        uniquingKeysWith: { first, _ in first }
    )
    while let name = pending.popLast() {
        guard seen.insert(name).inserted else { continue }
        guard let definition = definitions[name] else { continue }
        var nested = JSONSchemaTranslator(
            document: document,
            allowPatterns: allowPatterns,
            lenient: lenient,
            stripDescriptions: stripDescriptions
        )
        let built = try nested.schema(for: definition, path: name)
        usedPatternGuides = usedPatternGuides || nested.usedPatternGuides
        dependencies.append(built)
        for extra in nested.referencedNames where !seen.contains(extra) { pending.append(extra) }
    }
    return (try GenerationSchema(root: root, dependencies: dependencies), usedPatternGuides)
}

// MARK: - Native on-device token preflight

struct TokenCountBreakdown {
    let contextSize: Int
    let transcriptTokens: Int
    let promptTokens: Int
    let toolsTokens: Int
    let schemaTokens: Int

    var totalTokens: Int { transcriptTokens + promptTokens + toolsTokens + schemaTokens }
}

/// Counts exact input tokens using Apple's native `SystemLanguageModel.tokenCount(for:)`.
func measureOnDeviceTokens(
    model: SystemLanguageModel,
    transcript: Transcript,
    prompt: Prompt,
    tools: [any Tool],
    schema: GenerationSchema?
) async throws -> TokenCountBreakdown {
    let entries = Array(transcript)
    let transcriptTokens = entries.isEmpty ? 0 : try await model.tokenCount(for: entries)
    let promptTokens = try await model.tokenCount(for: prompt)
    let toolsTokens = tools.isEmpty ? 0 : try await model.tokenCount(for: tools)
    let schemaTokens: Int
    if let schema {
        schemaTokens = try await model.tokenCount(for: schema)
    } else {
        schemaTokens = 0
    }
    return TokenCountBreakdown(
        contextSize: model.contextSize,
        transcriptTokens: transcriptTokens,
        promptTokens: promptTokens,
        toolsTokens: toolsTokens,
        schemaTokens: schemaTokens
    )
}

enum OnDevicePreflightOutcome {
    case fit(usedTools: [any Tool], breakdown: TokenCountBreakdown, remainingResponseTokens: Int, includeSchemaInPrompt: Bool?)
    case overflow(breakdown: TokenCountBreakdown)
}

/// Core agent tool sets (<= 8 tools and <= 25% of context) are never silently dropped on overflow;
/// instead the bridge returns 400 `context_length_exceeded` before opening SSE so the runtime can
/// compact cleanly. Large un-narrowed tool sets first compact descriptions, then fit by prefix.
let onDevicePreflightReserveTokens = 64
let onDeviceCoreToolCountLimit = 8

/// Reserves space for Apple FoundationModels chat-turn framing and (when no system instructions are
/// supplied) Apple's injected default instructions so clamped responses stop cleanly instead of
/// throwing `contextSizeExceeded` mid-stream.
func onDeviceFramingReserveTokens(for transcript: Transcript) -> Int {
    let hasInstructions = transcript.contains { entry in
        if case .instructions = entry { return true }
        return false
    }
    return hasInstructions ? 32 : 96
}

func preflightOnDeviceRequest(
    model: SystemLanguageModel,
    request: ChatRequest,
    transcript: Transcript,
    prompt: Prompt,
    tools: [any Tool],
    schema: GenerationSchema?,
    recorder: ToolCallRecorder
) async -> OnDevicePreflightOutcome? {
    let contextSize = model.contextSize
    let framingReserve = onDeviceFramingReserveTokens(for: transcript)
    let minResponseReserve = min(
        onDevicePreflightReserveTokens,
        max(16, request.maximumResponseTokens ?? onDevicePreflightReserveTokens)
    )
    let maxInputTokens = max(1, contextSize - framingReserve - minResponseReserve)
    guard var breakdown = try? await measureOnDeviceTokens(
        model: model,
        transcript: transcript,
        prompt: prompt,
        tools: tools,
        schema: schema
    ) else {
        return nil
    }
    var usedTools = tools
    if breakdown.totalTokens <= maxInputTokens {
        let remaining = max(1, contextSize - breakdown.totalTokens - framingReserve)
        return .fit(usedTools: usedTools, breakdown: breakdown, remainingResponseTokens: remaining, includeSchemaInPrompt: schema != nil ? true : nil)
    }
    if schema != nil, breakdown.schemaTokens > 0, breakdown.totalTokens - breakdown.schemaTokens <= maxInputTokens {
        let withoutSchema = TokenCountBreakdown(
            contextSize: contextSize,
            transcriptTokens: breakdown.transcriptTokens,
            promptTokens: breakdown.promptTokens,
            toolsTokens: breakdown.toolsTokens,
            schemaTokens: 0
        )
        let remaining = max(1, contextSize - withoutSchema.totalTokens - framingReserve)
        return .fit(usedTools: usedTools, breakdown: withoutSchema, remainingResponseTokens: remaining, includeSchemaInPrompt: false)
    }
    // Step 1: Compact tool descriptions while keeping every tool intact.
    if toolFittingEnabled, !tools.isEmpty, let compactTools = try? makeTools(request.tools, stripDescriptions: true, recorder: recorder),
       let compactToolsTokens = try? await model.tokenCount(for: compactTools) {
        let compactBreakdown = TokenCountBreakdown(
            contextSize: contextSize,
            transcriptTokens: breakdown.transcriptTokens,
            promptTokens: breakdown.promptTokens,
            toolsTokens: compactToolsTokens,
            schemaTokens: breakdown.schemaTokens
        )
        let isOversizedToolSet = tools.count > onDeviceCoreToolCountLimit
        let oversizedToolBudget = contextSize / 2
        if compactBreakdown.totalTokens <= maxInputTokens && (!isOversizedToolSet || compactToolsTokens <= oversizedToolBudget) {
            logLine("preflight compacted \(tools.count) tool schema descriptions (\(breakdown.toolsTokens) -> \(compactToolsTokens) tokens)")
            let remaining = max(1, contextSize - compactBreakdown.totalTokens - framingReserve)
            return .fit(usedTools: compactTools, breakdown: compactBreakdown, remainingResponseTokens: remaining, includeSchemaInPrompt: schema != nil ? true : nil)
        }
        // Only trim tool count when an un-narrowed large tool set caused the overflow.
        let canTrimTools = isOversizedToolSet || compactToolsTokens > contextSize / 4
        if canTrimTools {
            for candidate in toolFitAttempts(compactTools) {
                let candidateTokens = candidate.isEmpty ? 0 : ((try? await model.tokenCount(for: candidate)) ?? compactToolsTokens)
                let candidateBreakdown = TokenCountBreakdown(
                    contextSize: contextSize,
                    transcriptTokens: breakdown.transcriptTokens,
                    promptTokens: breakdown.promptTokens,
                    toolsTokens: candidateTokens,
                    schemaTokens: breakdown.schemaTokens
                )
                if candidateBreakdown.totalTokens <= maxInputTokens && (!isOversizedToolSet || candidateTokens <= oversizedToolBudget) {
                    logLine("context window rejects \(tools.count) tool schema(s); retrying with \(candidate.count) (preflight \(breakdown.toolsTokens) -> \(candidateTokens) tokens)")
                    toolFitCache.record(toolCount: tools.count, acceptedCount: candidate.count)
                    usedTools = candidate
                    breakdown = candidateBreakdown
                    let remaining = max(1, contextSize - breakdown.totalTokens - framingReserve)
                    return .fit(usedTools: usedTools, breakdown: breakdown, remainingResponseTokens: remaining, includeSchemaInPrompt: schema != nil ? true : nil)
                }
            }
        }
        breakdown = compactBreakdown
    }
    return .overflow(breakdown: breakdown)
}

func handleTokenCount(_ request: ChatRequest) async -> HttpResponse {
    let requested = request.model?.trimmingCharacters(in: .whitespacesAndNewlines) ?? bridgeModelId
    let spec = bridgeModels.first(where: { $0.id == requested }) ?? bridgeModels[0]
    guard spec.kind == .onDeviceGeneral || spec.kind == .onDeviceContentTagging else {
        return errorResponse(400, "Native token_count is only available for on-device Apple Foundation Models.", code: "unsupported_model")
    }
    let model = onDeviceModel(for: spec)
    guard model.isAvailable else {
        return errorResponse(503, "The on-device Apple Foundation Model is unavailable.", type: "service_unavailable_error", code: "model_unavailable")
    }
    var temporaryFiles: [URL] = []
    defer { for file in temporaryFiles { try? FileManager.default.removeItem(at: file) } }
    let prompt: Prompt
    do {
        (prompt, temporaryFiles) = try makePrompt(from: request.messages)
    } catch {
        return errorResponse(400, "A non-empty user message is required.", code: "invalid_request")
    }
    let tools: [any Tool]
    do {
        tools = request.tools?.isEmpty == false ? try makeTools(request.tools, recorder: ToolCallRecorder()) : []
    } catch {
        return errorResponse(400, "Invalid tool schema: \(error.localizedDescription)", code: "invalid_tools")
    }
    var schema: GenerationSchema? = nil
    if request.response_format?.type == "json_schema", let jsonSchema = request.response_format?.json_schema?.schema {
        schema = try? buildGenerationSchema(from: jsonSchema, allowPatterns: false).schema
    }
    let transcript = makeTranscript(from: request.messages, temporaryFiles: &temporaryFiles)
    do {
        let breakdown = try await measureOnDeviceTokens(
            model: model,
            transcript: transcript,
            prompt: prompt,
            tools: tools,
            schema: schema
        )
        let framingReserve = onDeviceFramingReserveTokens(for: transcript)
        let payload: [String: Any] = [
            "model": spec.id,
            "context_size": breakdown.contextSize,
            "token_count": breakdown.totalTokens,
            "available_response_tokens": max(0, breakdown.contextSize - breakdown.totalTokens - framingReserve),
            "breakdown": [
                "transcript": breakdown.transcriptTokens,
                "prompt": breakdown.promptTokens,
                "tools": breakdown.toolsTokens,
                "schema": breakdown.schemaTokens,
            ],
        ]
        return HttpResponse(status: 200, contentType: "application/json", body: jsonData(payload))
    } catch {
        return errorResponse(500, "Failed to count tokens: \(error.localizedDescription)", type: "generation_error", code: "token_count_failed")
    }
}

// MARK: - Route handling

func handleChat(_ request: ChatRequest) async -> HttpResponse {
    let requested = request.model?.trimmingCharacters(in: .whitespacesAndNewlines) ?? bridgeModelId
    // Clients pointed at a local endpoint often name a model of their own choosing, so the field is a
    // hint: an unrecognised name serves the default on-device model, and every response reports the
    // model that actually answered.
    let spec = bridgeModels.first(where: { $0.id == requested }) ?? bridgeModels[0]
    if spec.id != requested, !requested.isEmpty {
        logLine("requested model '\(requested)' is not served here; answering with '\(spec.id)'")
    }
    switch spec.kind {
    case .onDeviceGeneral, .onDeviceContentTagging:
        let model = onDeviceModel(for: spec)
        guard model.isAvailable else {
            return errorResponse(
                503,
                "The on-device Apple Foundation Model is unavailable: \(String(describing: model.availability)).",
                type: "service_unavailable_error",
                code: "model_unavailable"
            )
        }
        return await runChat(model: model, request: request, answeredModelId: spec.id)
    case .privateCloudCompute:
        guard hasPrivateCloudComputeEntitlement() else {
            return errorResponse(
                403,
                "Apple Private Cloud Compute requires the Apple-managed com.apple.developer.private-cloud-compute entitlement, which is not signed into this helper binary. Use the on-device Apple Foundation Model (8K) or sign Orvlet with an Apple-approved Private Cloud Compute provisioning profile.",
                type: "permission_error",
                code: "private_cloud_compute_entitlement_required"
            )
        }
        let model = PrivateCloudComputeLanguageModel()
        guard model.isAvailable else {
            return errorResponse(
                503,
                "Apple Private Cloud Compute is unavailable: \(String(describing: model.availability)).",
                type: "service_unavailable_error",
                code: "model_unavailable"
            )
        }
        return await runChat(model: model, request: request, answeredModelId: spec.id)
    }
}

/// Controls warm on-device `LanguageModelSession` prefix caching across turns.
/// Set ORVLET_FM_SESSION_CACHE=0 to force a fresh session on every request.
let sessionCacheEnabled: Bool = ProcessInfo.processInfo.environment["ORVLET_FM_SESSION_CACHE"] != "0"

struct SessionUsageSnapshot {
    let inputTotal: Int
    let inputCached: Int
    let outputTotal: Int
    let outputReasoning: Int

    static let zero = SessionUsageSnapshot(inputTotal: 0, inputCached: 0, outputTotal: 0, outputReasoning: 0)

    init(inputTotal: Int, inputCached: Int, outputTotal: Int, outputReasoning: Int) {
        self.inputTotal = inputTotal
        self.inputCached = inputCached
        self.outputTotal = outputTotal
        self.outputReasoning = outputReasoning
    }

    init(from usage: LanguageModelSession.Usage) {
        self.inputTotal = usage.input.totalTokenCount
        self.inputCached = usage.input.cachedTokenCount
        self.outputTotal = usage.output.totalTokenCount
        self.outputReasoning = usage.output.reasoningTokenCount
    }
}

struct WarmSessionKey: Hashable {
    let modelId: String
    let instructions: String
    let toolFingerprint: String
}

final class WarmSessionEntry: @unchecked Sendable {
    let key: WarmSessionKey
    let session: LanguageModelSession
    let recorder: ToolCallRecorder
    let origInstructionsEntry: Transcript.Entry?
    var lastTotalTokens: Int
    var lastUsedAt: Date

    init(
        key: WarmSessionKey,
        session: LanguageModelSession,
        recorder: ToolCallRecorder,
        origInstructionsEntry: Transcript.Entry?,
        lastTotalTokens: Int = 0,
        lastUsedAt: Date = Date()
    ) {
        self.key = key
        self.session = session
        self.recorder = recorder
        self.origInstructionsEntry = origInstructionsEntry
        self.lastTotalTokens = lastTotalTokens
        self.lastUsedAt = lastUsedAt
    }
}

enum MemoryPressureLevel: String, Sendable {
    case normal
    case warning
    case critical
}

/// Exclusive-lease MRU pool for warm on-device `LanguageModelSession` instances. Checking out
/// removes an entry for the lifetime of the request so overlapping requests never share a session
/// or `ToolCallRecorder`. Only clean completions (and clean `ToolCallCaptured` tool steps) are
/// checked back in; disconnects, timeouts, repetition stops, and errors discard the session.
///
/// Reacts automatically to macOS memory pressure (`DispatchSource.makeMemoryPressureSource`) without
/// touching checked-out in-flight sessions:
/// - `.warning`: evicts idle sessions beyond the 1 most recently used and caps check-ins at 1.
/// - `.critical`: evicts all idle sessions immediately and drops returning sessions on `checkin`
///   until pressure drops below `.critical`.
final class WarmSessionPool: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [WarmSessionEntry] = []
    private let maxEntries = 2
    private let maxIdleSeconds: TimeInterval = 300
    private var pressureLevel: MemoryPressureLevel = .normal
    private let pressureQueue = DispatchQueue(label: "orvlet.foundation-models.memory-pressure", qos: .utility)
    private var pressureSource: DispatchSourceMemoryPressure?
    private let onCriticalPressure: (@Sendable () -> Void)?

    init(observeMemoryPressure: Bool = true, onCriticalPressure: (@Sendable () -> Void)? = nil) {
        self.onCriticalPressure = onCriticalPressure
        guard observeMemoryPressure else { return }
        let source = DispatchSource.makeMemoryPressureSource(
            eventMask: [.normal, .warning, .critical],
            queue: pressureQueue
        )
        source.setEventHandler { [weak self] in
            guard let self, let events = self.pressureSource?.data else { return }
            if events.contains(.critical) {
                self.handleMemoryPressure(level: .critical)
            } else if events.contains(.warning) {
                self.handleMemoryPressure(level: .warning)
            } else if events.contains(.normal) {
                self.handleMemoryPressure(level: .normal)
            }
        }
        self.pressureSource = source
        source.activate()
    }

    deinit {
        pressureSource?.cancel()
    }

    /// Reacts to a macOS memory-pressure transition. Never touches checked-out in-flight sessions.
    @discardableResult
    func handleMemoryPressure(level: MemoryPressureLevel) -> Int {
        let (evicted, remaining): (Int, Int) = {
            lock.lock()
            defer { lock.unlock() }
            pressureLevel = level
            let before = entries.count
            switch level {
            case .normal:
                return (0, before)
            case .warning:
                if entries.count > 1 {
                    entries.removeSubrange(1...)
                }
                return (before - entries.count, entries.count)
            case .critical:
                entries.removeAll()
                return (before, 0)
            }
        }()
        if level == .critical {
            onCriticalPressure?()
        }
        if evicted > 0 || level != .normal {
            logLine("memory pressure (\(level.rawValue)): evicted \(evicted) idle warm session(s), \(remaining) retained")
        }
        return evicted
    }

    func checkout(key: WarmSessionKey) -> WarmSessionEntry? {
        lock.lock()
        defer { lock.unlock() }
        let now = Date()
        entries.removeAll { entry in
            now.timeIntervalSince(entry.lastUsedAt) > maxIdleSeconds || entry.session.isResponding
        }
        guard let index = entries.firstIndex(where: { $0.key == key }) else { return nil }
        let entry = entries.remove(at: index)
        entry.recorder.reset()
        return entry
    }

    func checkin(_ entry: WarmSessionEntry) {
        guard !entry.session.isResponding else { return }
        entry.recorder.reset()
        entry.lastUsedAt = Date()
        lock.lock()
        defer { lock.unlock() }
        let capacity: Int
        switch pressureLevel {
        case .normal: capacity = maxEntries
        case .warning: capacity = min(1, maxEntries)
        case .critical: capacity = 0
        }
        guard capacity > 0 else {
            // While pressure remains critical, drop returning sessions instead of refilling the pool.
            return
        }
        entries.removeAll { $0.key == entry.key }
        entries.insert(entry, at: 0)
        if entries.count > capacity {
            entries.removeSubrange(capacity...)
        }
    }
}

let warmSessionPool = WarmSessionPool(onCriticalPressure: {
    if !feedbackExportEnabled {
        lastSession.clear()
    }
})

func instructionsKey(from messages: [ChatMessage]) -> String {
    messages
        .filter { $0.role == "system" || $0.role == "developer" }
        .compactMap(\.text)
        .filter { !$0.isEmpty }
        .joined(separator: "\n\n")
}

func toolFingerprint(for tools: [any Tool]) -> String {
    guard !tools.isEmpty else { return "" }
    return tools.map { tool in
        if let bridgeTool = tool as? BridgeTool { return bridgeTool.fingerprint }
        return tool.name
    }.joined(separator: "\u{1F}")
}

func firstInstructionsEntry(in transcript: Transcript) -> Transcript.Entry? {
    for entry in transcript {
        if case .instructions = entry { return entry }
    }
    return nil
}

func nonInstructionEntries(in transcript: Transcript) -> [Transcript.Entry] {
    transcript.filter { entry in
        if case .instructions = entry { return false }
        return true
    }
}

struct SemanticTranscriptItem: Equatable {
    let kind: String
    let value: String
}

func textFromSegments(_ segments: [Transcript.Segment]) -> String {
    segments.compactMap { segment -> String? in
        if case .text(let text) = segment { return text.content }
        return nil
    }.joined()
}

func semanticItem(for entry: Transcript.Entry) -> SemanticTranscriptItem? {
    switch entry {
    case .prompt(let prompt):
        return SemanticTranscriptItem(kind: "prompt", value: textFromSegments(prompt.segments))
    case .response(let response):
        return SemanticTranscriptItem(kind: "response", value: textFromSegments(response.segments))
    case .toolCalls(let calls):
        let summary = calls.map { "\($0.toolName):\($0.arguments.jsonString)" }.joined(separator: "\u{1E}")
        return SemanticTranscriptItem(kind: "toolCalls", value: summary)
    case .toolOutput(let output):
        return SemanticTranscriptItem(kind: "toolOutput", value: "\(output.toolName):\(textFromSegments(output.segments))")
    case .instructions, .reasoning:
        return nil
    @unknown default:
        return SemanticTranscriptItem(kind: "other", value: String(describing: entry))
    }
}

/// Estimates how many characters of new history will be appended to `entry` relative to its current
/// transcript, so the bridge can skip `model.tokenCount(for:)` (which evicts FoundationModels'
/// on-device KV cache) whenever the warm session is comfortably inside the context window.
func warmSessionAddedChars(_ entry: WarmSessionEntry, incomingTranscript: Transcript, promptText: String) -> Int {
    let currentTail = nonInstructionEntries(in: entry.session.transcript)
    let incomingTail = nonInstructionEntries(in: incomingTranscript)
    let currentSemantic = currentTail.compactMap(semanticItem(for:))
    let incomingSemantic = incomingTail.compactMap(semanticItem(for:))
    var matched = 0
    while matched < currentSemantic.count,
          matched < incomingSemantic.count,
          currentSemantic[matched] == incomingSemantic[matched] {
        matched += 1
    }
    var addedChars = promptText.count
    if matched < incomingSemantic.count {
        for item in incomingSemantic[matched...] {
            addedChars += item.value.count + 16
        }
    }
    return addedChars
}

func recordWarmSessionTokens(_ entry: WarmSessionEntry, baseline: SessionUsageSnapshot) {
    let promptTokens = max(0, entry.session.usage.input.totalTokenCount - baseline.inputTotal)
    let completionTokens = max(0, entry.session.usage.output.totalTokenCount - baseline.outputTotal)
    entry.lastTotalTokens = promptTokens + completionTokens
}

/// Keeps the warm session's native KV prefix intact when its semantic history already matches
/// the incoming conversation history (ignoring framework-assigned entry UUIDs and `finishReason`
/// metadata). When the incoming history extends or diverges from the warm session (e.g. after a
/// tool call threw `ToolCallCaptured` and rolled back), preserves the longest matching prefix of
/// original entries (including `origInstructionsEntry` with registered `toolDefinitions`) and
/// appends only the new or changed suffix.
func syncWarmSessionTranscript(_ entry: WarmSessionEntry, incomingTranscript: Transcript) {
    let currentTail = nonInstructionEntries(in: entry.session.transcript)
    let incomingTail = nonInstructionEntries(in: incomingTranscript)
    let currentSemantic = currentTail.compactMap(semanticItem(for:))
    let incomingSemantic = incomingTail.compactMap(semanticItem(for:))
    if currentSemantic == incomingSemantic {
        return
    }
    var matchedSemanticCount = 0
    while matchedSemanticCount < currentSemantic.count,
          matchedSemanticCount < incomingSemantic.count,
          currentSemantic[matchedSemanticCount] == incomingSemantic[matchedSemanticCount] {
        matchedSemanticCount += 1
    }
    var merged: [Transcript.Entry] = []
    if let origInstructions = entry.origInstructionsEntry {
        merged.append(origInstructions)
    }
    if matchedSemanticCount > 0 {
        var keptSemantic = 0
        for existing in currentTail {
            if semanticItem(for: existing) != nil {
                if keptSemantic >= matchedSemanticCount { break }
                keptSemantic += 1
            }
            merged.append(existing)
        }
    }
    if matchedSemanticCount < incomingTail.count {
        merged.append(contentsOf: incomingTail[matchedSemanticCount...])
    }
    entry.session.transcript = Transcript(entries: merged)
}

/// Token accounting reported by the framework for this request (delta over any reused session).
func usagePayload(_ session: LanguageModelSession, baseline: SessionUsageSnapshot = .zero) -> [String: Any] {
    let input = session.usage.input
    let output = session.usage.output
    let promptTokens = max(0, input.totalTokenCount - baseline.inputTotal)
    let completionTokens = max(0, output.totalTokenCount - baseline.outputTotal)
    let cachedTokens = max(0, input.cachedTokenCount - baseline.inputCached)
    let reasoningTokens = max(0, output.reasoningTokenCount - baseline.outputReasoning)
    var usage: [String: Any] = [
        "prompt_tokens": promptTokens,
        "completion_tokens": completionTokens,
        "total_tokens": promptTokens + completionTokens,
        "prompt_tokens_details": ["cached_tokens": cachedTokens],
        "completion_tokens_details": ["reasoning_tokens": reasoningTokens],
    ]
    // Anything else the framework accounts for is passed through rather than dropped.
    if !session.usage.metadata.isEmpty {
        usage["metadata"] = session.usage.metadata.mapValues { $0.jsonString }
    }
    return usage
}

/// Extracts the framework's serialized `finishReason` ("contentCompleted",
/// "maximumResponseTokensExceeded", etc.) from the final `.response` entry via
/// `Transcript`'s public `Codable` conformance, encoding only that single entry.
func transcriptResponseFinishReason(_ transcript: Transcript) -> String? {
    guard let lastResponse = transcript.last(where: {
        if case .response = $0 { return true }
        return false
    }) else {
        return nil
    }
    guard let data = try? JSONEncoder().encode(Transcript(entries: [lastResponse])),
          let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let inner = root["transcript"] as? [String: Any],
          let entries = inner["entries"] as? [[String: Any]],
          let reason = entries.first?["finishReason"] as? String
    else {
        return nil
    }
    return reason
}

/// Maps FoundationModels completion state to OpenAI `finish_reason` ("stop" vs "length").
func resolveCompletionFinishReason(
    session: LanguageModelSession,
    effectiveOptions: GenerationOptions,
    stoppedByRepetitionGuard: Bool,
    usageBaseline: SessionUsageSnapshot = .zero
) -> String {
    // Never emit "length" when RepetitionGuard cut a loop: doing so would trigger
    // output-token continuation prompts telling the model to resume its loop.
    if stoppedByRepetitionGuard {
        return "stop"
    }
    if let reason = transcriptResponseFinishReason(session.transcript) {
        if reason == "maximumResponseTokensExceeded" || reason.localizedCaseInsensitiveContains("exceeded") {
            return "length"
        }
        return "stop"
    }
    // Defensive fallback if a future OS version omits `finishReason` from Codable output:
    // account for Apple's 10-token trailing-fragment double-count (`N + (N % 10)`).
    if let maxTokens = effectiveOptions.maximumResponseTokens, maxTokens > 0 {
        let expectedTruncatedUsage = maxTokens + (maxTokens % 10)
        let completionTokens = max(0, session.usage.output.totalTokenCount - usageBaseline.outputTotal)
        if completionTokens >= expectedTruncatedUsage {
            return "length"
        }
    }
    return "stop"
}

/// Runs one generation against the selected model, streaming when the client asked for it.
func runChat<Model: LanguageModel>(model: Model, request: ChatRequest, answeredModelId: String) async -> HttpResponse {
    let prompt: Prompt
    var temporaryFiles: [URL] = []
    do {
        (prompt, temporaryFiles) = try makePrompt(from: request.messages)
    } catch let bridgeError as BridgeError {
        switch bridgeError {
        case .noUserMessage:
            return errorResponse(400, "A non-empty user message is required.", code: "invalid_request")
        case .unsupported(let message):
            logLine("rejected request content: \(message)")
            return errorResponse(400, message, code: "unsupported_content")
        default:
            return errorResponse(400, "The request could not be prepared.", code: "invalid_request")
        }
    } catch {
        return errorResponse(400, "The request could not be prepared.", code: "invalid_request")
    }
    var cleanupTemporaryFilesOnReturn = true
    defer {
        if cleanupTemporaryFilesOnReturn {
            for file in temporaryFiles { try? FileManager.default.removeItem(at: file) }
        }
    }

    // Each chat request owns its own recorder so overlapping requests never share tool-call state.
    let requestToolRecorder = ToolCallRecorder()

    var tools: [any Tool] = []
    if request.tools?.isEmpty == false {
        do {
            tools = try makeTools(request.tools, recorder: requestToolRecorder)
        } catch {
            logLine("tool schema failure: \(String(reflecting: error))")
            return errorResponse(400, "Invalid tool schema: \(error.localizedDescription)", code: "invalid_tools")
        }
    }

    var schema: GenerationSchema? = nil
    var schemaUsedPatternGuides = false
    var patternsDropped = false
    let schemaDocument = request.response_format?.json_schema?.schema
    if request.response_format?.type == "json_schema" {
        guard let envelope = request.response_format?.json_schema, let jsonSchema = envelope.schema else {
            return errorResponse(400, "response_format.json_schema.schema is required.", code: "invalid_response_format")
        }
        do {
            let built = try buildGenerationSchema(from: jsonSchema)
            guard let resolved = built.schema else {
                return errorResponse(400, "response_format.json_schema.schema must be an object schema.", code: "invalid_response_format")
            }
            schema = resolved
            schemaUsedPatternGuides = built.usedPatternGuides
        } catch let bridgeError as BridgeError {
            if case .unsupported(let message) = bridgeError {
                return errorResponse(400, message, code: "unsupported_response_format")
            }
            return errorResponse(400, "Invalid JSON schema: \(bridgeError)", code: "invalid_response_format")
        } catch {
            return errorResponse(400, "Invalid JSON schema: \(error.localizedDescription)", code: "invalid_response_format")
        }
    }

    // The recorder is per request: without this, a request that sends no tools would inherit the
    // tool calls captured by the previous one.
    requestToolRecorder.reset()

    let transcript = makeTranscript(from: request.messages, temporaryFiles: &temporaryFiles)
    var options = request.generationOptions
    var resolvedIncludeSchemaInPrompt: Bool? = schema != nil ? true : nil
    var preflightTools = tools
    let hasImageAttachments = request.messages.contains { !$0.imageURLs.isEmpty }
    let cacheableModel = sessionCacheEnabled && (model is SystemLanguageModel) && !hasImageAttachments
    let reqInstructionsKey = instructionsKey(from: request.messages)
    let finalPromptText = request.messages.last(where: { $0.role == "user" || $0.role == "tool" })?.text ?? ""

    // Check out a warm on-device session BEFORE calling `model.tokenCount(for:)`: on macOS 27,
    // calling `tokenCount` between turns evicts the daemon's KV cache. When the warm session's
    // known token count plus a conservative upper bound for the newly added turn fits with ample
    // headroom, skip `tokenCount` to preserve ~99% KV cache reuse; near the ceiling, fall through
    // to exact native `preflightOnDeviceRequest`.
    var precheckedWarmEntry: WarmSessionEntry? = nil
    if cacheableModel, schema == nil, tools.count <= onDeviceCoreToolCountLimit,
       let onDevice = model as? SystemLanguageModel {
        let key = WarmSessionKey(
            modelId: answeredModelId,
            instructions: reqInstructionsKey,
            toolFingerprint: toolFingerprint(for: tools)
        )
        if let candidate = warmSessionPool.checkout(key: key), candidate.lastTotalTokens > 0 {
            let addedChars = warmSessionAddedChars(candidate, incomingTranscript: transcript, promptText: finalPromptText)
            let conservativeNewTokens = max(16, (addedChars + 1) / 2)
            let framingReserve = onDeviceFramingReserveTokens(for: transcript)
            let estimatedInput = candidate.lastTotalTokens + conservativeNewTokens
            let safetyMargin = 256
            if estimatedInput + framingReserve + safetyMargin <= onDevice.contextSize {
                syncWarmSessionTranscript(candidate, incomingTranscript: transcript)
                let remaining = max(1, onDevice.contextSize - estimatedInput - framingReserve)
                if let requestedMax = options.maximumResponseTokens {
                    options.maximumResponseTokens = max(1, min(requestedMax, remaining))
                } else {
                    options.maximumResponseTokens = remaining
                }
                precheckedWarmEntry = candidate
            }
        }
    }

    if precheckedWarmEntry == nil,
       let onDevice = model as? SystemLanguageModel,
       let preflight = await preflightOnDeviceRequest(
           model: onDevice,
           request: request,
           transcript: transcript,
           prompt: prompt,
           tools: tools,
           schema: schema,
           recorder: requestToolRecorder
       ) {
        switch preflight {
        case .fit(let fittedTools, _, let remainingResponseTokens, let includeSchemaInPrompt):
            preflightTools = fittedTools
            resolvedIncludeSchemaInPrompt = includeSchemaInPrompt
            if let requestedMax = options.maximumResponseTokens {
                options.maximumResponseTokens = max(1, min(requestedMax, remainingResponseTokens))
            } else {
                options.maximumResponseTokens = remainingResponseTokens
            }
        case .overflow(let breakdown):
            let message = "Context length exceeded: \(breakdown.totalTokens) tokens > \(breakdown.contextSize) tokens. "
                + "Provided \(breakdown.totalTokens) tokens, but the model accepts \(breakdown.contextSize). "
                + "The window covers the instructions, tool schemas and conversation together."
            let payload: [String: Any] = [
                "error": [
                    "message": message,
                    "type": "invalid_request_error",
                    "code": "context_length_exceeded",
                    "token_count": breakdown.totalTokens,
                    "context_size": breakdown.contextSize,
                    "breakdown": [
                        "transcript": breakdown.transcriptTokens,
                        "prompt": breakdown.promptTokens,
                        "tools": breakdown.toolsTokens,
                        "schema": breakdown.schemaTokens,
                    ],
                ],
            ]
            return HttpResponse(status: 400, contentType: "application/json", body: jsonData(payload))
        }
    }

    let contextOptions = request.contextOptions(includeSchemaInPrompt: resolvedIncludeSchemaInPrompt)
    let id = completionId()
    let created = nowSeconds()
    let requestedToolCount = tools.count
    let allowFallbackToolDrop = preflightTools.count > onDeviceCoreToolCountLimit
    let initialTools = preflightTools
    let effectiveOptions = options
    let initialSchema = schema
    let initialSchemaUsedPatternGuides = schemaUsedPatternGuides
    let streamTemporaryFiles = temporaryFiles
    let checkedOutWarmEntry = precheckedWarmEntry

    @Sendable func makeFreshOrWrapSession(for currentTools: [any Tool], schemaActive: Bool, reused: WarmSessionEntry?) -> (
        session: LanguageModelSession,
        recorder: ToolCallRecorder,
        baseline: SessionUsageSnapshot,
        warmEntry: WarmSessionEntry?
    ) {
        if let reused, !schemaActive {
            let baseline = SessionUsageSnapshot(from: reused.session.usage)
            return (reused.session, reused.recorder, baseline, reused)
        }
        let canCache = cacheableModel && !schemaActive
        requestToolRecorder.reset()
        let fresh = LanguageModelSession(model: model, tools: currentTools, transcript: transcript)
        if canCache {
            let key = WarmSessionKey(
                modelId: answeredModelId,
                instructions: reqInstructionsKey,
                toolFingerprint: toolFingerprint(for: currentTools)
            )
            let entry = WarmSessionEntry(
                key: key,
                session: fresh,
                recorder: requestToolRecorder,
                origInstructionsEntry: firstInstructionsEntry(in: fresh.transcript)
            )
            return (fresh, requestToolRecorder, .zero, entry)
        }
        return (fresh, requestToolRecorder, .zero, nil)
    }

    if request.stream == true {
        cleanupTemporaryFilesOnReturn = false
        return HttpResponse(status: 200, contentType: "text/event-stream", body: Data(), extraHeaders: [
            ("Cache-Control", "no-cache"), ("Connection", "close"),
        ]) { writer in
            defer {
                for file in streamTemporaryFiles { try? FileManager.default.removeItem(at: file) }
            }
            func chunk(_ delta: [String: Any], finish: String?) {
                let payload: [String: Any] = [
                    "id": id, "object": "chat.completion.chunk", "created": created, "model": answeredModelId,
                    "choices": [["index": 0, "delta": delta, "finish_reason": finish as Any]],
                ]
                writer.send("data: " + String(decoding: jsonData(payload), as: UTF8.self) + "\n\n")
            }
            chunk(["role": "assistant", "content": ""], finish: nil)

            let deadline = Date().addingTimeInterval(requestTimeoutSeconds)
            var fitAttempts = allowFallbackToolDrop ? toolFitAttempts(initialTools) : []
            var usedTools = initialTools
            var activeSchema = initialSchema
            var activePatternsDropped = false
            var finished = false
            var clientGone = false
            var retryAfterDate: Date? = nil
            var failure: (message: String, code: String?)? = nil
            var textDeltas = SnapshotTextDelta()
            var emittedReasoning = ""
            var pendingWarmEntry = checkedOutWarmEntry

            func sendUsageChunkIfRequested(
                session: LanguageModelSession,
                baseline: SessionUsageSnapshot,
                usedToolCount: Int
            ) {
                guard request.stream_options?.include_usage == true else { return }
                var usageChunk: [String: Any] = [
                    "id": id, "object": "chat.completion.chunk", "created": created,
                    "model": answeredModelId, "choices": [], "usage": usagePayload(session, baseline: baseline),
                ]
                if usedToolCount != requestedToolCount {
                    usageChunk["x_orvlet_tool_schemas"] = [
                        "requested": requestedToolCount, "used": usedToolCount,
                    ]
                }
                writer.send("data: " + String(decoding: jsonData(usageChunk), as: UTF8.self) + "\n\n")
            }

            while !finished {
                let reusedThisAttempt = pendingWarmEntry
                pendingWarmEntry = nil
                let acquired = makeFreshOrWrapSession(for: usedTools, schemaActive: activeSchema != nil, reused: reusedThisAttempt)
                let session = acquired.session
                let activeRecorder = acquired.recorder
                let usageBaseline = acquired.baseline
                let warmEntry = acquired.warmEntry
                activeRecorder.reset()
                if session.isResponding {
                    failure = ("This model is already handling another request.", "concurrent_requests")
                    break
                }
                // Prewarm is not called here: measured on this Mac (3 runs each) it raised time to first
                // token from 222ms to 254ms. The /prewarm endpoint stays for callers who want it.
                var emittedContent = false
                var stoppedByRepetitionGuard = false
                do {
                    if let activeSchema {
                        // Guided generation streams nothing useful for JSON consumers; emit the final document.
                        guard Date() <= deadline else {
                            failure = ("The request exceeded the \(formatSeconds(requestTimeoutSeconds)) time limit.", "timeout")
                            finished = true
                            break
                        }
                        let response = try await session.respond(to: prompt, schema: activeSchema, options: effectiveOptions, contextOptions: contextOptions)
                        if let reasoning = reasoningText(from: session.transcript) {
                            chunk(["reasoning_content": reasoning], finish: nil)
                        }
                        chunk(["content": response.content.jsonString], finish: nil)
                    } else {
                        var repetitionGuard = RepetitionGuard()
                        for try await snapshot in session.streamResponse(to: prompt, options: effectiveOptions, contextOptions: contextOptions) {
                            if writer.isBroken || Task.isCancelled {
                                clientGone = true
                                logLine("[\(id)] client disconnected; stopping generation")
                                finished = true
                                break
                            }
                            if Date() > deadline {
                                failure = ("The request exceeded the \(formatSeconds(requestTimeoutSeconds)) time limit.", "timeout")
                                finished = true
                                break
                            }
                            if let reasoning = reasoningText(fromEntries: snapshot.transcriptEntries),
                               reasoning.count > emittedReasoning.count,
                               reasoning.hasPrefix(emittedReasoning) {
                                let delta = String(reasoning.dropFirst(emittedReasoning.count))
                                emittedReasoning = reasoning
                                if !delta.isEmpty {
                                    chunk(["reasoning_content": delta], finish: nil)
                                }
                            }
                            if let text = try textDeltas.consume(snapshot.content) {
                                emittedContent = true
                                chunk(["content": text], finish: nil)
                                if repetitionGuard.observe(text) {
                                    logLine("stopped early: the model repeated itself")
                                    stoppedByRepetitionGuard = true
                                    finished = true
                                    break
                                }
                            }
                        }
                    }
                    if clientGone || failure != nil { break }
                    lastSession.remember(session)
                    let captured = activeRecorder.captured
                    if captured.isEmpty {
                        let finishReason = resolveCompletionFinishReason(
                            session: session,
                            effectiveOptions: effectiveOptions,
                            stoppedByRepetitionGuard: stoppedByRepetitionGuard,
                            usageBaseline: usageBaseline
                        )
                        chunk([:], finish: finishReason)
                        sendUsageChunkIfRequested(session: session, baseline: usageBaseline, usedToolCount: usedTools.count)
                        if !stoppedByRepetitionGuard, let warmEntry {
                            recordWarmSessionTokens(warmEntry, baseline: usageBaseline)
                            warmSessionPool.checkin(warmEntry)
                        }
                    } else {
                        for (index, call) in captured.enumerated() {
                            chunk([
                                "tool_calls": [[
                                    "index": index,
                                    "id": "call_" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased(),
                                    "type": "function",
                                    "function": ["name": call.name, "arguments": call.arguments],
                                ]],
                            ], finish: nil)
                        }
                        chunk(
                            usedTools.count == requestedToolCount
                                ? [:]
                                : ["x_orvlet_tool_schemas": ["requested": requestedToolCount, "used": usedTools.count]],
                            finish: "tool_calls"
                        )
                        sendUsageChunkIfRequested(session: session, baseline: usageBaseline, usedToolCount: usedTools.count)
                        if let warmEntry {
                            recordWarmSessionTokens(warmEntry, baseline: usageBaseline)
                            warmSessionPool.checkin(warmEntry)
                        }
                    }
                    if allowFallbackToolDrop {
                        toolFitCache.record(toolCount: requestedToolCount, acceptedCount: usedTools.count)
                    }
                    finished = true
                } catch is SnapshotTextDelta.Failure {
                    failure = (
                        "The model changed text that had already been streamed. Please retry the request.",
                        "invalid_stream_snapshot"
                    )
                    break
                } catch is CancellationError {
                    clientGone = true
                    break
                } catch {
                    if writer.isBroken || Task.isCancelled {
                        clientGone = true
                        break
                    }
                    let captured = activeRecorder.captured
                    if !captured.isEmpty {
                        lastSession.remember(session)
                        for (index, call) in captured.enumerated() {
                            chunk([
                                "tool_calls": [[
                                    "index": index,
                                    "id": "call_" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased(),
                                    "type": "function",
                                    "function": ["name": call.name, "arguments": call.arguments],
                                ]],
                            ], finish: nil)
                        }
                        // Tool calls arrive by throwing out of the tool call, so this is the branch that
                        // reports the reduction on a streamed turn.
                        chunk(
                            usedTools.count == requestedToolCount
                                ? [:]
                                : ["x_orvlet_tool_schemas": ["requested": requestedToolCount, "used": usedTools.count]],
                            finish: "tool_calls"
                        )
                        sendUsageChunkIfRequested(session: session, baseline: usageBaseline, usedToolCount: usedTools.count)
                        if let warmEntry {
                            recordWarmSessionTokens(warmEntry, baseline: usageBaseline)
                            warmSessionPool.checkin(warmEntry)
                        }
                        finished = true
                        break
                    }
                    if !emittedContent, isUnsupportedGuide(error), initialSchemaUsedPatternGuides, !activePatternsDropped {
                        activePatternsDropped = true
                        activeSchema = try? buildGenerationSchema(from: schemaDocument, allowPatterns: false).schema
                        logLine("the model rejects pattern guides; retrying without them")
                        continue
                    }
                    if !emittedContent, isWindowOverflow(error), let next = fitAttempts.first {
                        fitAttempts.removeFirst()
                        logLine("context window rejects \(usedTools.count) tool schema(s); retrying with \(next.count)")
                        usedTools = next
                        continue
                    }
                    let (mapped, retryAfter) = mapGenerationError(error)
                    if let retryAfter { retryAfterDate = retryAfter }
                    switch mapped {
                    case .generation(let text, let code): failure = (text, code)
                    case .modelUnavailable(let reason): failure = (reason ?? "model unavailable", nil)
                    default: failure = ("generation failed", nil)
                    }
                    break
                }
            }

            if clientGone {
                writer.close()
                return
            }
            if let failure {
                let payload = errorPayload(message: failure.message, code: failure.code)
                logLine("[\(id)] POST /v1/chat/completions (stream) -> error \(failure.code ?? "generation_failed"): \(failure.message.prefix(240))")
                writer.send("data: " + String(decoding: jsonData(payload), as: UTF8.self) + "\n\n")
            }
            writer.send("data: [DONE]\n\n")
            writer.close()
        }
    }

    var fitAttempts = allowFallbackToolDrop ? toolFitAttempts(initialTools) : []
    var usedTools = initialTools
    var pendingWarmEntry = checkedOutWarmEntry
    // See the streaming path: per-request prewarm measured as a net cost.
    while true {
    let reusedThisAttempt = pendingWarmEntry
    pendingWarmEntry = nil
    let acquired = makeFreshOrWrapSession(for: usedTools, schemaActive: schema != nil, reused: reusedThisAttempt)
    let session = acquired.session
    let activeRecorder = acquired.recorder
    let usageBaseline = acquired.baseline
    let warmEntry = acquired.warmEntry
    if session.isResponding {
        return errorResponse(
            409,
            "This model is already handling another request.",
            type: "generation_error",
            code: "concurrent_requests"
        )
    }
    do {
        activeRecorder.reset()
        let text: String
        if let schema {
            let response = try await session.respond(to: prompt, schema: schema, options: effectiveOptions, contextOptions: contextOptions)
            text = response.content.jsonString
        } else {
            text = try await session.respond(to: prompt, options: effectiveOptions, contextOptions: contextOptions).content
        }
        lastSession.remember(session)
        if allowFallbackToolDrop {
            toolFitCache.record(toolCount: tools.count, acceptedCount: usedTools.count)
        }
        var message: [String: Any] = ["role": "assistant", "content": text]
        if let reasoning = reasoningText(from: session.transcript) {
            message["reasoning_content"] = reasoning
        }
        let payload: [String: Any] = [
            "id": id, "object": "chat.completion", "created": created, "model": answeredModelId,
            "choices": [[
                "index": 0,
                "message": message,
                "finish_reason": resolveCompletionFinishReason(
                    session: session,
                    effectiveOptions: effectiveOptions,
                    stoppedByRepetitionGuard: false,
                    usageBaseline: usageBaseline
                ),
            ]],
            "usage": usagePayload(session, baseline: usageBaseline),
        ]
        if let warmEntry {
            recordWarmSessionTokens(warmEntry, baseline: usageBaseline)
            warmSessionPool.checkin(warmEntry)
        }
        return HttpResponse(
            status: 200,
            contentType: "application/json",
            body: jsonData(payload),
            extraHeaders: toolSchemaHeaders(requested: tools.count, used: usedTools.count)
        )
    } catch {
        if isUnsupportedGuide(error), schemaUsedPatternGuides, !patternsDropped {
            patternsDropped = true
            schema = try? buildGenerationSchema(from: schemaDocument, allowPatterns: false).schema
            logLine("the model rejects pattern guides; retrying without them")
            continue
        }
        if isWindowOverflow(error), let next = fitAttempts.first {
            fitAttempts.removeFirst()
            logLine("context window rejects \(usedTools.count) tool schema(s); retrying with \(next.count)")
            usedTools = next
            continue
        }
        let captured = activeRecorder.captured
        if !captured.isEmpty {
            lastSession.remember(session)
            let toolCalls: [[String: Any]] = captured.enumerated().map { index, call in
                [
                    "id": "call_" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased(),
                    "type": "function",
                    "index": index,
                    "function": ["name": call.name, "arguments": call.arguments],
                ]
            }
            let payload: [String: Any] = [
                "id": id, "object": "chat.completion", "created": created, "model": answeredModelId,
                "choices": [[
                    "index": 0,
                    "message": ["role": "assistant", "content": NSNull(), "tool_calls": toolCalls],
                    "finish_reason": "tool_calls",
                ]],
                "usage": usagePayload(session, baseline: usageBaseline),
            ]
            if let warmEntry {
                recordWarmSessionTokens(warmEntry, baseline: usageBaseline)
                warmSessionPool.checkin(warmEntry)
            }
            return HttpResponse(
                status: 200,
                contentType: "application/json",
                body: jsonData(payload),
                extraHeaders: toolSchemaHeaders(requested: tools.count, used: usedTools.count)
            )
        }
        let (mapped, retryAfter) = mapGenerationError(error)
        let message: String
        switch mapped {
        case .generation(let text, _): message = text
        case .modelUnavailable(let reason): message = reason ?? "model unavailable"
        default: message = "generation failed"
        }
        logLine("[\(id)] POST /v1/chat/completions -> error \(mapped.code ?? "generation_failed"): \(message.prefix(240))")
        // A rate limit is HTTP 429, as on any OpenAI-compatible server, so clients treat it as one
        // (and may switch to a fallback model); every other failure, a guardrail included, stays 400.
        var response = errorResponse(
            mapped.code == "rate_limited" ? 429 : 400,
            message,
            type: mapped.code == "context_length_exceeded" ? "invalid_request_error" : "generation_error",
            code: mapped.code
        )
        if mapped.code == "rate_limited", let retryAfter {
            response.extraHeaders.append(("Retry-After", String(max(1, Int(retryAfter.timeIntervalSinceNow.rounded(.up))))))
        }
        return response
    }
    }
}

/// OpenAI-shaped error body. A window overflow is an invalid request, everything else is a
/// generation failure; the code carries the specific cause.
func errorPayload(message: String, code: String?) -> [String: Any] {
    let type = code == "context_length_exceeded" ? "invalid_request_error" : "generation_error"
    var error: [String: Any] = ["message": message, "type": type]
    if let code { error["code"] = code }
    return ["error": error]
}

func logLine(_ message: String) {
    FileHandle.standardError.write(Data(("[foundation-models] " + message + "\n").utf8))
}

func constantTimeEquals(_ lhs: String, _ rhs: String) -> Bool {
    let a = Array(lhs.utf8)
    let b = Array(rhs.utf8)
    guard a.count == b.count else { return false }
    var diff: UInt8 = 0
    for index in 0..<a.count {
        diff |= a[index] ^ b[index]
    }
    return diff == 0
}

func isAllowedLoopbackHostHeader(_ rawHost: String) -> Bool {
    let trimmed = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !trimmed.isEmpty else { return false }
    if trimmed.hasPrefix("[") {
        guard let closeIndex = trimmed.firstIndex(of: "]") else { return false }
        let host = String(trimmed[...closeIndex])
        guard host == "[::1]" else { return false }
        let rest = trimmed[trimmed.index(after: closeIndex)...]
        if rest.isEmpty { return true }
        return rest.hasPrefix(":") && UInt16(rest.dropFirst()) != nil
    }
    let parts = trimmed.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
    let host = String(parts[0])
    guard host == "127.0.0.1" || host == "localhost" else { return false }
    if parts.count == 2 {
        return UInt16(parts[1]) != nil
    }
    return true
}

func validateRequestSecurity(_ request: HttpRequest) -> HttpResponse? {
    if let origin = request.headers["origin"]?.trimmingCharacters(in: .whitespacesAndNewlines), !origin.isEmpty {
        return errorResponse(
            403,
            "Cross-origin requests to the local Apple Foundation Models bridge are not allowed.",
            type: "permission_error",
            code: "cross_origin_forbidden"
        )
    }
    if let host = request.headers["host"], !isAllowedLoopbackHostHeader(host) {
        return errorResponse(
            403,
            "Invalid Host header for the local Apple Foundation Models bridge.",
            type: "permission_error",
            code: "invalid_host"
        )
    }
    if let expectedToken = requiredAuthToken {
        let provided = request.headers["authorization"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard constantTimeEquals(provided, "Bearer \(expectedToken)") else {
            return errorResponse(
                401,
                "Missing or invalid bearer token for the local Apple Foundation Models bridge.",
                type: "authentication_error",
                code: "unauthorized"
            )
        }
    }
    return nil
}

func route(_ request: HttpRequest) async -> HttpResponse {
    if let securityFailure = validateRequestSecurity(request) {
        return securityFailure
    }
    switch (request.method, request.path) {
    case ("GET", "/health"):
        return HttpResponse(status: 200, contentType: "application/json", body: jsonData(availabilityPayload()))
    case ("GET", "/v1/models"):
        let payload: [String: Any] = await modelListPayload()
        return HttpResponse(status: 200, contentType: "application/json", body: jsonData(payload))
    case ("POST", "/v1/token_count"):
        do {
            let decoded = try JSONDecoder().decode(ChatRequest.self, from: request.body)
            return await handleTokenCount(decoded)
        } catch {
            return errorResponse(400, "Invalid token_count request: \(error)")
        }
    case ("POST", "/feedback"):
        guard feedbackExportEnabled else {
            return errorResponse(
                403,
                "Feedback export is disabled. Set ORVLET_FM_FEEDBACK=1 to produce a local attachment; nothing is ever transmitted.",
                code: "feedback_export_disabled"
            )
        }
        struct FeedbackRequest: Decodable {
            let sentiment: String?
            let issues: [String]?
        }
        let decoded = (try? JSONDecoder().decode(FeedbackRequest.self, from: request.body)) ?? FeedbackRequest(sentiment: nil, issues: nil)
        let sentiment: LanguageModelFeedback.Sentiment?
        switch decoded.sentiment {
        case "positive": sentiment = .positive
        case "negative": sentiment = .negative
        case "neutral": sentiment = .neutral
        default: sentiment = nil
        }
        let session = lastSession.current()
        let attachment = (session ?? LanguageModelSession(model: SystemLanguageModel.default))
            .logFeedbackAttachment(sentiment: sentiment, issues: [])
        let payload: [String: Any] = [
            "attachment": attachment.base64EncodedString(),
            "bytes": attachment.count,
            "session": session == nil ? "fresh" : "last",
            "delivery": "local-only; attach this file yourself",
        ]
        return HttpResponse(status: 200, contentType: "application/json", body: jsonData(payload))
    case ("POST", "/prewarm"):
        struct PrewarmRequest: Decodable { let model: String? }
        let requested = (try? JSONDecoder().decode(PrewarmRequest.self, from: request.body))?.model
        let spec = bridgeModels.first { $0.id == (requested ?? "") } ?? bridgeModels[0]
        switch spec.kind {
        case .onDeviceGeneral, .onDeviceContentTagging:
            let model = onDeviceModel(for: spec)
            let session = LanguageModelSession(model: model, instructions: "Prewarm.")
            session.prewarm()
        case .privateCloudCompute:
            guard hasPrivateCloudComputeEntitlement() else {
                return errorResponse(
                    403,
                    "Apple Private Cloud Compute requires the Apple-managed com.apple.developer.private-cloud-compute entitlement, which is not signed into this helper binary.",
                    type: "permission_error",
                    code: "private_cloud_compute_entitlement_required"
                )
            }
            let model = PrivateCloudComputeLanguageModel()
            let session = LanguageModelSession(model: model, instructions: "Prewarm.")
            session.prewarm()
        }
        let payload: [String: Any] = ["prewarmed": true, "model": spec.id]
        return HttpResponse(status: 200, contentType: "application/json", body: jsonData(payload))
    case ("POST", "/v1/chat/completions"):
        do {
            let decoded = try JSONDecoder().decode(ChatRequest.self, from: request.body)
            let response = await handleChat(decoded)
            if response.status >= 400 {
                logLine("[request] POST /v1/chat/completions -> \(response.status) \(String(decoding: response.body, as: UTF8.self).prefix(300))")
            }
            return response
        } catch {
            let message = "Invalid chat completion request: \(error)"
            logLine("POST /v1/chat/completions -> 400 \(message)")
            return errorResponse(400, message)
        }
    default:
        return errorResponse(404, "Unknown route \(request.method) \(request.path)", code: "not_found")
    }
}

// MARK: - Connection handling

func headerEnd(_ data: Data) -> Range<Data.Index>? {
    data.range(of: Data("\r\n\r\n".utf8))
}

func parseRequestHead(_ data: Data) -> (method: String, path: String, headers: [String: String], contentLength: Int)? {
    guard let separator = headerEnd(data) else { return nil }
    let head = String(decoding: data[data.startIndex..<separator.lowerBound], as: UTF8.self)
    let lines = head.split(separator: "\r\n", omittingEmptySubsequences: false)
    guard let requestLine = lines.first else { return nil }
    let parts = requestLine.split(separator: " ")
    guard parts.count >= 2 else { return nil }
    var headers: [String: String] = [:]
    var contentLength = 0
    for line in lines.dropFirst() {
        let pair = line.split(separator: ":", maxSplits: 1)
        guard pair.count == 2 else { continue }
        let key = pair[0].trimmingCharacters(in: .whitespaces).lowercased()
        let value = pair[1].trimmingCharacters(in: .whitespaces)
        headers[key] = value
        if key == "content-length" {
            contentLength = Int(value) ?? 0
        }
    }
    return (String(parts[0]), String(parts[1]), headers, contentLength)
}

/// Reads the request until headers and the declared body length have arrived.
func readRequest(_ connection: NWConnection, queue: DispatchQueue, buffer: Data = Data(), completion: @escaping (HttpRequest?) -> Void) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 4 * 1024 * 1024) { data, _, isComplete, error in
        var accumulated = buffer
        if let data { accumulated.append(data) }
        if error != nil {
            completion(nil)
            return
        }
        if let head = parseRequestHead(accumulated), let separator = headerEnd(accumulated) {
            let bodyBytes = accumulated.count - accumulated.distance(from: accumulated.startIndex, to: separator.upperBound)
            if bodyBytes >= head.contentLength {
                let start = accumulated.index(separator.upperBound, offsetBy: 0)
                let body = Data(accumulated[start...].prefix(head.contentLength))
                completion(HttpRequest(method: head.method, path: head.path, headers: head.headers, body: body))
                return
            }
        }
        if isComplete {
            completion(nil)
            return
        }
        readRequest(connection, queue: queue, buffer: accumulated, completion: completion)
    }
}

func httpStatusReason(_ status: Int) -> String {
    switch status {
    case 200: return "OK"
    case 400: return "Bad Request"
    case 401: return "Unauthorized"
    case 403: return "Forbidden"
    case 404: return "Not Found"
    case 429: return "Too Many Requests"
    case 503: return "Service Unavailable"
    default: return "Error"
    }
}

func finish(_ connection: NWConnection) {
    connection.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
        connection.cancel()
    })
}

func respond(_ connection: NWConnection, queue: DispatchQueue, _ response: HttpResponse) {
    let reason = httpStatusReason(response.status)
    if let stream = response.stream {
        let head = "HTTP/1.1 \(response.status) \(reason)\r\nContent-Type: \(response.contentType)\r\n"
            + response.extraHeaders.map { "\($0.0): \($0.1)\r\n" }.joined()
            + "\r\n"
        connection.send(content: Data(head.utf8), completion: .idempotent)
        let writer = SSEWriter(connection: connection, queue: queue)
        Task { await stream(writer) }
        return
    }
    // Extra headers belong to every response, not just streamed ones.
    let head = "HTTP/1.1 \(response.status) \(reason)\r\nContent-Type: \(response.contentType)\r\n"
        + "Content-Length: \(response.body.count)\r\n"
        + response.extraHeaders.map { "\($0.0): \($0.1)\r\n" }.joined()
        + "Connection: close\r\n\r\n"
    var payload = Data(head.utf8)
    payload.append(response.body)
    connection.send(content: payload, contentContext: .defaultMessage, isComplete: false, completion: .contentProcessed { _ in
        finish(connection)
    })
}

func accept(_ connection: NWConnection, queue: DispatchQueue) {
    connection.start(queue: queue)
    readRequest(connection, queue: queue) { request in
        guard let request else {
            connection.cancel()
            return
        }
        Task {
            let response = await route(request)
            respond(connection, queue: queue, response)
        }
    }
}

// MARK: - Entry point

func parseArguments() -> (host: String, port: UInt16, authStdin: Bool) {
    var host = "127.0.0.1"
    var port: UInt16 = 18090
    var authStdin = ProcessInfo.processInfo.environment["ORVLET_FM_AUTH_STDIN"] == "1"
    var iterator = CommandLine.arguments.dropFirst().makeIterator()
    while let argument = iterator.next() {
        switch argument {
        case "--host":
            if let value = iterator.next() { host = value }
        case "--port":
            if let value = iterator.next(), let parsed = UInt16(value) { port = parsed }
        case "--auth-stdin":
            authStdin = true
        default:
            continue
        }
    }
    if let envPort = ProcessInfo.processInfo.environment["ORVLET_FOUNDATION_MODELS_PORT"], let parsed = UInt16(envPort) {
        port = parsed
    }
    if let envHost = ProcessInfo.processInfo.environment["ORVLET_FOUNDATION_MODELS_HOST"], !envHost.isEmpty {
        host = envHost
    }
    return (host, port, authStdin)
}

let (bindHost, bindPort, authStdin) = parseArguments()
let requiredAuthToken: String? = {
    guard authStdin else { return nil }
    guard let line = readLine(strippingNewline: true)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !line.isEmpty else {
        FileHandle.standardError.write(Data("missing auth token on stdin\n".utf8))
        exit(2)
    }
    return line
}()
let queue = DispatchQueue(label: "orvlet.foundation-models")
guard let nwPort = NWEndpoint.Port(rawValue: bindPort) else {
    FileHandle.standardError.write(Data("invalid port \(bindPort)\n".utf8))
    exit(2)
}
let listener: NWListener
do {
    // Bind to the requested address only. A listener created from a bare port listens on every
    // interface, which would serve the on-device model to the local network.
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: NWEndpoint.Host(bindHost), port: nwPort)
    listener = try NWListener(using: parameters)
} catch {
    FileHandle.standardError.write(Data("failed to listen on \(bindHost):\(bindPort): \(error)\n".utf8))
    exit(3)
}
listener.newConnectionHandler = { connection in accept(connection, queue: queue) }
listener.stateUpdateHandler = { state in
    switch state {
    case .ready:
        // Report the port actually bound, so a caller that asked for port 0 learns which one it got.
        let boundPort = listener.port?.rawValue ?? bindPort
        print("orvlet-foundation-models listening on \(bindHost):\(boundPort)")
        fflush(stdout)
    case .waiting(let error), .failed(let error):
        // A port held by another process leaves the listener waiting forever; exit at once so the
        // supervisor learns the bind failed instead of waiting for its readiness deadline.
        FileHandle.standardError.write(Data("failed to listen on \(bindHost):\(bindPort): \(error)\n".utf8))
        exit(3)
    default:
        break
    }
}
listener.start(queue: queue)
dispatchMain()
