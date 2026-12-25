import Foundation
import Network

/// Live telemetry snapshot for Orvlet's loopback OpenAI SSE server.
public struct OrvletLoopbackTelemetry: Sendable, Codable, Equatable {
    public var totalRequests: Int = 0
    public var streamingRequests: Int = 0
    public var blockedHostRequests: Int = 0
    public var lastTokensPerSecond: Double?
}

/// Strict `127.0.0.1` OpenAI-compatible HTTP/SSE server with DNS-rebinding Host header guard
/// and true `stream: true` SSE chunk framing (specs/orvlet-menubar-companion.md).
@MainActor
public final class OrvletLoopbackSSEServer {
    public static let defaultAddress = "127.0.0.1"
    public static let defaultPort: UInt16 = 8115

    public private(set) var listeningPort: UInt16?
    public private(set) var statusText = "SERVER OFFLINE"
    public private(set) var telemetry = OrvletLoopbackTelemetry()

    private let queue = DispatchQueue(label: "tools.orvlet.companion.loopback", qos: .utility)
    private var listener: NWListener?
    private let modelsProvider: @MainActor () -> [String]
    private let streamHandler: @MainActor (String, String, @escaping @Sendable (String) -> Void) async throws -> String

    public init(
        models: @escaping @MainActor () -> [String],
        streamHandler: @escaping @MainActor (String, String, @escaping @Sendable (String) -> Void) async throws -> String
    ) {
        self.modelsProvider = models
        self.streamHandler = streamHandler
    }

    public func start(port: UInt16 = OrvletLoopbackSSEServer.defaultPort) async throws -> UInt16 {
        if let existing = listeningPort { return existing }
        let params = NWParameters.tcp
        let nwPort: NWEndpoint.Port = port == 0 ? .any : (NWEndpoint.Port(rawValue: port) ?? .any)
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: nwPort)
        let opened = try NWListener(using: params)
        listener = opened
        statusText = "STARTING SERVER"

        let boundPort: UInt16 = try await withCheckedThrowingContinuation { continuation in
            let resumed = ResumeOnceFlag()
            opened.stateUpdateHandler = { [weak self, weak opened] state in
                Task { @MainActor in
                    guard let self, let opened, self.listener === opened else { return }
                    switch state {
                    case .ready:
                        let actual = opened.port?.rawValue ?? port
                        self.listeningPort = actual
                        self.statusText = "SERVER READY"
                        if resumed.tryMark() { continuation.resume(returning: actual) }
                    case .failed(let err):
                        self.stop()
                        if resumed.tryMark() { continuation.resume(throwing: err) }
                    default:
                        break
                    }
                }
            }
            opened.newConnectionHandler = { [weak self, weak opened] connection in
                Task { @MainActor in
                    guard let self, let opened, self.listener === opened else {
                        connection.cancel()
                        return
                    }
                    self.handleConnection(connection, port: opened.port?.rawValue ?? port)
                }
            }
            opened.start(queue: queue)
        }
        return boundPort
    }

    public func stop() {
        listener?.cancel()
        listener = nil
        listeningPort = nil
        statusText = "SERVER OFFLINE"
    }

    private func handleConnection(_ connection: NWConnection, port: UInt16) {
        connection.start(queue: queue)
        receiveHTTPRequest(on: connection, accumulated: Data(), port: port)
    }

    private func receiveHTTPRequest(on connection: NWConnection, accumulated: Data, port: UInt16) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
            guard let self else { connection.cancel(); return }
            if error != nil { connection.cancel(); return }
            var buffer = accumulated
            if let data { buffer.append(data) }
            if let parsed = Self.parseHTTPRequest(buffer) {
                Task { @MainActor in
                    await self.dispatch(parsed, on: connection, port: port)
                }
                return
            }
            if isComplete || buffer.count > 262_144 {
                connection.cancel()
                return
            }
            let nextBuffer = buffer
            Task { @MainActor in
                self.receiveHTTPRequest(on: connection, accumulated: nextBuffer, port: port)
            }
        }
    }

    private func dispatch(_ req: ParsedHTTPRequest, on connection: NWConnection, port: UInt16) async {
        telemetry.totalRequests += 1
        guard OrvletCompanionSecurityGuard.isAllowedLoopbackHost(req.hostHeader, port: port) else {
            telemetry.blockedHostRequests += 1
            Self.sendJSON(on: connection, status: 403, body: ["error": ["message": "Forbidden host header."]])
            return
        }

        switch (req.method, req.path) {
        case ("GET", "/health"):
            Self.sendJSON(on: connection, status: 200, body: [
                "service": "orvlet-companion-loopback",
                "status": "ready",
                "pure_cpu_host": true,
                "total_requests": telemetry.totalRequests,
                "streaming_requests": telemetry.streamingRequests,
            ])

        case ("GET", "/v1/models"):
            let list = modelsProvider().map { ["id": $0, "object": "model", "owned_by": "orvlet"] }
            Self.sendJSON(on: connection, status: 200, body: ["object": "list", "data": list])

        case ("POST", "/v1/chat/completions"), ("POST", "/v1/completions"):
            await handleCompletion(req, isChat: req.path == "/v1/chat/completions", on: connection)

        default:
            Self.sendJSON(on: connection, status: 404, body: ["error": ["message": "Route unavailable."]])
        }
    }

    private func handleCompletion(_ req: ParsedHTTPRequest, isChat: Bool, on connection: NWConnection) async {
        guard let body = try? JSONSerialization.jsonObject(with: req.body) as? [String: Any],
              let model = body["model"] as? String, !model.isEmpty
        else {
            Self.sendJSON(on: connection, status: 400, body: ["error": ["message": "Invalid JSON completion body."]])
            return
        }

        let stream = (body["stream"] as? Bool) ?? false
        let prompt: String
        if isChat {
            guard let messages = body["messages"] as? [[String: Any]], !messages.isEmpty else {
                Self.sendJSON(on: connection, status: 400, body: ["error": ["message": "Expected messages array."]])
                return
            }
            prompt = messages.compactMap { msg -> String? in
                guard let role = msg["role"] as? String, let content = msg["content"] as? String else { return nil }
                return "\(role): \(content)"
            }.joined(separator: "\n")
        } else {
            guard let rawPrompt = body["prompt"] as? String else {
                Self.sendJSON(on: connection, status: 400, body: ["error": ["message": "Expected prompt string."]])
                return
            }
            prompt = rawPrompt
        }

        let completionID = "cmpl-\(UUID().uuidString.prefix(8))"
        let created = Int(Date().timeIntervalSince1970)
        let startNs = DispatchTime.now().uptimeNanoseconds

        if !stream {
            do {
                let text = try await streamHandler(model, prompt) { _ in }
                recordRate(text: text, startNs: startNs)
                if isChat {
                    Self.sendJSON(on: connection, status: 200, body: [
                        "id": completionID, "object": "chat.completion", "created": created, "model": model,
                        "choices": [["index": 0, "finish_reason": "stop", "message": ["role": "assistant", "content": text]]],
                    ])
                } else {
                    Self.sendJSON(on: connection, status: 200, body: [
                        "id": completionID, "object": "text_completion", "created": created, "model": model,
                        "choices": [["index": 0, "finish_reason": "stop", "text": text]],
                    ])
                }
            } catch {
                Self.sendJSON(on: connection, status: 503, body: ["error": ["message": error.localizedDescription]])
            }
            return
        }

        telemetry.streamingRequests += 1
        let sseHeader = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n"
        Self.writeRaw(on: connection, data: Data(sseHeader.utf8), closeAfter: false)

        let emitted = ResumeOnceFlag()
        do {
            let full = try await streamHandler(model, prompt) { token in
                guard !token.isEmpty else { return }
                _ = emitted.tryMark()
                Self.sendSSEChunk(on: connection, id: completionID, created: created, model: model, isChat: isChat, token: token, finishReason: nil)
            }
            if !emitted.isMarked && !full.isEmpty {
                Self.sendSSEChunk(on: connection, id: completionID, created: created, model: model, isChat: isChat, token: full, finishReason: nil)
            }
            recordRate(text: full, startNs: startNs)
            Self.sendSSEChunk(on: connection, id: completionID, created: created, model: model, isChat: isChat, token: nil, finishReason: "stop")
            Self.writeRaw(on: connection, data: Data("data: [DONE]\n\n".utf8), closeAfter: true)
        } catch {
            Self.writeRaw(on: connection, data: Data("data: [DONE]\n\n".utf8), closeAfter: true)
        }
    }

    private func recordRate(text: String, startNs: UInt64) {
        let elapsedSec = max(1e-4, Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000_000.0)
        let approxTokens = max(1, text.split(whereSeparator: { $0.isWhitespace }).count)
        telemetry.lastTokensPerSecond = Double(approxTokens) / elapsedSec
    }

    private nonisolated static func sendSSEChunk(
        on connection: NWConnection,
        id: String,
        created: Int,
        model: String,
        isChat: Bool,
        token: String?,
        finishReason: String?
    ) {
        let choice: [String: Any]
        if isChat {
            choice = [
                "index": 0,
                "delta": token.map { ["content": $0] } ?? [:],
                "finish_reason": finishReason ?? NSNull(),
            ]
        } else {
            choice = ["index": 0, "text": token ?? "", "finish_reason": finishReason ?? NSNull()]
        }
        let chunk: [String: Any] = [
            "id": id,
            "object": isChat ? "chat.completion.chunk" : "text_completion",
            "created": created,
            "model": model,
            "choices": [choice],
        ]
        guard let bytes = try? JSONSerialization.data(withJSONObject: chunk, options: [.sortedKeys]) else { return }
        var frame = Data("data: ".utf8)
        frame.append(bytes)
        frame.append(Data("\n\n".utf8))
        writeRaw(on: connection, data: frame, closeAfter: false)
    }

    private nonisolated static func sendJSON(on connection: NWConnection, status: Int, body: [String: Any]) {
        let data = (try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])) ?? Data("{}".utf8)
        let statusText = status == 200 ? "OK" : status == 403 ? "Forbidden" : status == 404 ? "Not Found" : "Error"
        let header = "HTTP/1.1 \(status) \(statusText)\r\nContent-Type: application/json\r\nContent-Length: \(data.count)\r\nConnection: close\r\n\r\n"
        var payload = Data(header.utf8)
        payload.append(data)
        writeRaw(on: connection, data: payload, closeAfter: true)
    }

    private nonisolated static func writeRaw(on connection: NWConnection, data: Data, closeAfter: Bool) {
        connection.send(content: data, completion: .contentProcessed { _ in
            if closeAfter { connection.cancel() }
        })
    }

    private struct ParsedHTTPRequest: Sendable {
        let method: String
        let path: String
        let hostHeader: String?
        let body: Data
    }

    private nonisolated static func parseHTTPRequest(_ data: Data) -> ParsedHTTPRequest? {
        let sep = Data("\r\n\r\n".utf8)
        guard let range = data.range(of: sep) else { return nil }
        let headerText = String(decoding: data[..<range.lowerBound], as: UTF8.self)
        let lines = headerText.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else { return nil }
        let parts = requestLine.split(separator: " ")
        guard parts.count >= 2 else { return nil }

        var host: String?
        var contentLength = 0
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            if key == "host" { host = val }
            if key == "content-length" { contentLength = Int(val) ?? 0 }
        }
        let bodyStart = range.upperBound
        let available = data.count - bodyStart
        guard available >= contentLength else { return nil }
        let body = Data(data[bodyStart..<(bodyStart + contentLength)])
        return ParsedHTTPRequest(method: String(parts[0]), path: String(parts[1]), hostHeader: host, body: body)
    }
}

private final class ResumeOnceFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var marked = false

    func tryMark() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if marked { return false }
        marked = true
        return true
    }

    var isMarked: Bool {
        lock.lock()
        defer { lock.unlock() }
        return marked
    }
}
