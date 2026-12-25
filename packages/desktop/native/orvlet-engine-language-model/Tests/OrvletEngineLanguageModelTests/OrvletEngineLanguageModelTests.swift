// SPDX-License-Identifier: Apache-2.0

import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif
import Network
import XCTest
@testable import OrvletEngineLanguageModel

final class OrvletEngineLanguageModelCoreFloorTests: XCTestCase {
  func testDescriptorAndErrorsAreAvailableOnMacOS15() {
    let descriptor = OrvletEngineModelDescriptor(
      id: "mlx-community/Qwen3-0.6B-4bit", isLoaded: true, format: "mlx", contextLength: 40960
    )
    XCTAssertEqual(descriptor.id, "mlx-community/Qwen3-0.6B-4bit")
    XCTAssertTrue(descriptor.isLoaded)
    XCTAssertEqual(
      OrvletEngineLanguageModelError.modelNotLoaded.errorDescription,
      "The model is not loaded in Orvlet Engine. Load it in Orvlet; API keys never load or replace a model."
    )
  }
}

#if canImport(FoundationModels)
@available(macOS 27.0, *)
final class OrvletEngineLanguageModelTests: XCTestCase {
  private let apiKey = "orvlet-key-0123456789abcdef-" + String(repeating: "a", count: 64)

  func testLanguageModelSessionStreamsAndPreservesTextTranscript() async throws {
    let server = try await FixtureServer.start()
    defer { server.stop() }
    let model = try makeModel(endpoint: server.endpoint, modelID: "loaded-qwen", apiKey: apiKey)
    let session = LanguageModelSession(model: model, instructions: "Keep test private.")

    let first = try await session.respond(to: "First prompt", options: GenerationOptions(
      samplingMode: .random(top: 5, seed: 41), temperature: 0.4, maximumResponseTokens: 24
    ))
    XCTAssertEqual(first.content, "Hello")
    // The Engine's final usage (7) replaces the per-fragment estimate (2 fragments).
    XCTAssertEqual(first.usage.output.totalTokenCount, 7)

    let second = try await session.respond(to: "Second prompt", options: GenerationOptions(
      samplingMode: .random(probabilityThreshold: 0.7, seed: 42), maximumResponseTokens: 16
    ))
    XCTAssertEqual(second.content, "Hello")

    let requests = server.requests
    XCTAssertEqual(requests.count, 2)
    XCTAssertEqual(requests[0].headers["authorization"], "Bearer \(apiKey)")
    XCTAssertEqual(requests[0].headers["x-orvlet-model-load"], "never")
    XCTAssertEqual(requests[0].headers["accept"], "text/event-stream")

    let firstBody = try requests[0].jsonBody
    XCTAssertEqual(firstBody["model"] as? String, "loaded-qwen")
    XCTAssertEqual(firstBody["stream"] as? Bool, true)
    XCTAssertEqual(firstBody["max_tokens"] as? Int, 24)
    XCTAssertEqual(firstBody["temperature"] as? Double, 0.4)
    XCTAssertEqual(firstBody["top_k"] as? Int, 5)
    XCTAssertEqual(firstBody["seed"] as? Int, 41)
    XCTAssertEqual((firstBody["stream_options"] as? [String: Any])?["include_usage"] as? Bool, true)
    XCTAssertEqual(firstBody["messages"] as? [[String: String]], [
      ["role": "system", "content": "Keep test private."],
      ["role": "user", "content": "First prompt"],
    ])

    let secondBody = try requests[1].jsonBody
    XCTAssertEqual(secondBody["max_tokens"] as? Int, 16)
    XCTAssertEqual(secondBody["top_p"] as? Double, 0.7)
    XCTAssertEqual(secondBody["seed"] as? Int, 42)
    XCTAssertNil(secondBody["top_k"])
    XCTAssertNil(secondBody["temperature"])
    XCTAssertEqual(secondBody["messages"] as? [[String: String]], [
      ["role": "system", "content": "Keep test private."],
      ["role": "user", "content": "First prompt"],
      ["role": "assistant", "content": "Hello"],
      ["role": "user", "content": "Second prompt"],
    ])
  }

  func testModelRejectsNonLoopbackEndpointAndNonNamedKeys() throws {
    XCTAssertThrowsError(try makeModel(endpoint: URL(string: "http://192.0.2.10:18123/v1")!, modelID: "loaded", apiKey: apiKey)) {
      XCTAssertEqual($0 as? OrvletEngineLanguageModelError, .invalidEndpoint)
    }
    XCTAssertThrowsError(try makeModel(endpoint: URL(string: "https://127.0.0.1:18123/v1")!, modelID: "loaded", apiKey: apiKey)) {
      XCTAssertEqual($0 as? OrvletEngineLanguageModelError, .invalidEndpoint)
    }
    XCTAssertThrowsError(try makeModel(endpoint: URL(string: "http://127.0.0.1:18123/v1")!, modelID: "loaded", apiKey: "orvlet-agent-\(String(repeating: "a", count: 64))")) {
      XCTAssertEqual($0 as? OrvletEngineLanguageModelError, .invalidAPIKey)
    }
  }

  func testFoundationModelsStreamResponseReceivesIncrementalText() async throws {
    let server = try await FixtureServer.start()
    defer { server.stop() }
    let model = try makeModel(endpoint: server.endpoint, modelID: "loaded-qwen", apiKey: apiKey)
    let session = LanguageModelSession(model: model)
    var updates: [String] = []

    for try await update in session.streamResponse(to: "Stream the answer") {
      updates.append(String(describing: update.content))
    }

    XCTAssertTrue(updates.contains { $0.contains("Hel") })
    XCTAssertEqual(updates.last, "Hello")
  }

  func testHTTPFailureDoesNotIncludeResponseBodyOrCredential() async throws {
    let server = try await FixtureServer.start(statusCode: 401, errorBody: "denied \(apiKey)")
    defer { server.stop() }
    let model = try makeModel(endpoint: server.endpoint, modelID: "loaded-qwen", apiKey: apiKey)
    let session = LanguageModelSession(model: model)

    do {
      _ = try await session.respond(to: "Do not reveal credentials")
      XCTFail("Expected the gateway's HTTP failure.")
    } catch let error as OrvletEngineLanguageModelError {
      XCTAssertEqual(error, .httpStatus(401))
      XCTAssertFalse(error.localizedDescription.contains(apiKey))
      XCTAssertFalse(error.localizedDescription.contains("denied"))
    }
  }

  func testTruncatedStreamDoesNotReturnASuccessfulSessionResponse() async throws {
    let server = try await FixtureServer.start(events: Array(FixtureServer.completeEvents.dropLast()))
    defer { server.stop() }
    let model = try makeModel(endpoint: server.endpoint, modelID: "loaded-qwen", apiKey: apiKey)
    let session = LanguageModelSession(model: model)

    do {
      _ = try await session.respond(to: "Stop before the done marker")
      XCTFail("Expected a truncated stream error.")
    } catch let error as OrvletEngineLanguageModelError {
      XCTAssertEqual(error, .truncatedStream)
    }
  }

  func testAvailableModelsListsOnlyChatModelsWithTheirLoadedState() async throws {
    let listing = #"""
      {"object":"list","data":[
        {"id":"mlx-community/Qwen3-0.6B-4bit","object":"model","owned_by":"orvlet-engine","capabilities":["chat","3d_generation"],"loaded":true,"format":"mlx","context_length":40960},
        {"id":"bartowski/Llama-3.2-1B-Instruct-GGUF","object":"model","owned_by":"orvlet-engine","capabilities":["chat","3d_generation"],"loaded":false,"format":"gguf"},
        {"id":"encoder","object":"model","owned_by":"orvlet-engine","capabilities":["embeddings"]},
        {"id":"apple-speech","object":"model","owned_by":"orvlet-engine","capabilities":["speech"]}
      ]}
      """#
    let server = try await FixtureServer.start(modelsBody: listing)
    defer { server.stop() }

    let models = try await OrvletEngineLanguageModel.availableModels(endpoint: server.endpoint, apiKey: apiKey)

    XCTAssertEqual(models, [
      OrvletEngineModelDescriptor(id: "mlx-community/Qwen3-0.6B-4bit", isLoaded: true, format: "mlx", contextLength: 40960),
      OrvletEngineModelDescriptor(id: "bartowski/Llama-3.2-1B-Instruct-GGUF", isLoaded: false, format: "gguf", contextLength: nil),
    ])
    let request = try XCTUnwrap(server.requests.first)
    XCTAssertEqual(request.method, "GET")
    XCTAssertEqual(request.path, "/v1/models")
    XCTAssertEqual(request.headers["authorization"], "Bearer \(apiKey)")
  }

  func testAvailableModelsValidatesEndpointAndKeyBeforeConnecting() async throws {
    do {
      _ = try await OrvletEngineLanguageModel.availableModels(endpoint: URL(string: "http://example.com:18123/v1")!, apiKey: apiKey)
      XCTFail("Expected a refused endpoint.")
    } catch let error as OrvletEngineLanguageModelError {
      XCTAssertEqual(error, .invalidEndpoint)
    }
    do {
      _ = try await OrvletEngineLanguageModel.availableModels(endpoint: URL(string: "http://127.0.0.1:18123/v1")!, apiKey: "sk-not-an-orvlet-key")
      XCTFail("Expected a refused key.")
    } catch let error as OrvletEngineLanguageModelError {
      XCTAssertEqual(error, .invalidAPIKey)
    }
  }

  func testStoppedEngineIsReportedAsUnavailableWithoutFallback() async throws {
    // Take a free loopback port and close it, so nothing listens there.
    let server = try await FixtureServer.start()
    let endpoint = try server.endpoint
    server.stop()
    try await Task.sleep(for: .milliseconds(100))

    do {
      _ = try await OrvletEngineLanguageModel.availableModels(endpoint: endpoint, apiKey: apiKey)
      XCTFail("Expected an unavailable Engine.")
    } catch let error as OrvletEngineLanguageModelError {
      XCTAssertEqual(error, .engineUnavailable)
    }

    let session = LanguageModelSession(model: try makeModel(endpoint: endpoint, modelID: "loaded-qwen", apiKey: apiKey))
    do {
      _ = try await session.respond(to: "Is anyone there?")
      XCTFail("Expected an unavailable Engine.")
    } catch let error as OrvletEngineLanguageModelError {
      XCTAssertEqual(error, .engineUnavailable)
    }
  }

  func testModelThatIsNotLoadedIsReportedExplicitly() async throws {
    let server = try await FixtureServer.start(statusCode: 404, errorBody: #"{"error":{"message":"not loaded"}}"#)
    defer { server.stop() }
    let session = LanguageModelSession(model: try makeModel(endpoint: server.endpoint, modelID: "unloaded", apiKey: apiKey))

    do {
      _ = try await session.respond(to: "Use the unloaded model")
      XCTFail("Expected a model that is not loaded.")
    } catch let error as OrvletEngineLanguageModelError {
      XCTAssertEqual(error, .modelNotLoaded)
    }
  }

  func testCancellingTheStreamClosesTheGatewayConnection() async throws {
    let server = try await FixtureServer.start(events: FixtureServer.heldEvents, holdAfterFirstEvent: true)
    defer { server.stop() }
    let session = LanguageModelSession(model: try makeModel(endpoint: server.endpoint, modelID: "loaded-qwen", apiKey: apiKey))
    let firstUpdate = expectation(description: "first streamed update")

    let streaming = Task {
      var updates = 0
      for try await _ in session.streamResponse(to: "Count slowly") {
        updates += 1
        if updates == 1 { firstUpdate.fulfill() }
      }
      return updates
    }
    await fulfillment(of: [firstUpdate], timeout: 10)
    streaming.cancel()
    // The executor ends with Swift cancellation. Foundation Models on macOS 27 then ends the session's
    // stream without an error, so either ending is accepted; a package error is not.
    if case .failure(let error) = await streaming.result {
      XCTAssertFalse(error is OrvletEngineLanguageModelError, "Cancellation surfaced as \(error)")
    }
    let closed = await server.waitForClientClose(timeout: .seconds(5))
    XCTAssertTrue(closed, "The gateway connection stayed open after cancellation.")
  }

  private func makeModel(endpoint: URL, modelID: String, apiKey: String) throws -> OrvletEngineLanguageModel {
    try OrvletEngineLanguageModel(endpoint: endpoint, modelID: modelID, apiKey: apiKey)
  }
}
#endif

private struct CapturedRequest {
  let method: String
  let path: String
  let headers: [String: String]
  let body: Data

  var jsonBody: [String: Any] {
    get throws {
      try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
    }
  }
}

private final class FixtureServer: @unchecked Sendable {
  static let completeEvents = [
    #"{"choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}"#,
    #"{"choices":[{"delta":{"content":"Hel"},"finish_reason":null}]}"#,
    #"{"choices":[{"delta":{"content":"lo"},"finish_reason":null}]}"#,
    #"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
    #"{"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18,"prompt_tokens_details":{"cached_tokens":3}}}"#,
    "[DONE]",
  ]
  /// A stream that has begun and is still generating. Foundation Models publishes a session snapshot
  /// once a later fragment arrives, so a held stream sends several spaced text fragments before it waits.
  static let heldEvents = [
    #"{"choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}"#,
    #"{"choices":[{"delta":{"content":"One, "},"finish_reason":null}]}"#,
    #"{"choices":[{"delta":{"content":"two, "},"finish_reason":null}]}"#,
    #"{"choices":[{"delta":{"content":"three, "},"finish_reason":null}]}"#,
    #"{"choices":[{"delta":{"content":"four, "},"finish_reason":null}]}"#,
  ]

  private let listener: NWListener
  private let queue = DispatchQueue(label: "orvlet-language-model-test-server")
  private let lock = NSLock()
  private let statusCode: Int
  private let errorBody: String
  private let events: [String]
  private let modelsBody: String?
  private let holdAfterFirstEvent: Bool
  private var capturedRequests: [CapturedRequest] = []
  private var boundPort: UInt16?
  private var clientClosed = false

  private init(statusCode: Int, errorBody: String, events: [String], modelsBody: String?, holdAfterFirstEvent: Bool) throws {
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host("127.0.0.1"), port: .any)
    listener = try NWListener(using: parameters)
    self.statusCode = statusCode
    self.errorBody = errorBody
    self.events = events
    self.modelsBody = modelsBody
    self.holdAfterFirstEvent = holdAfterFirstEvent
    listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
  }

  static func start(
    statusCode: Int = 200,
    errorBody: String = "",
    events: [String] = completeEvents,
    modelsBody: String? = nil,
    holdAfterFirstEvent: Bool = false
  ) async throws -> FixtureServer {
    let server = try FixtureServer(
      statusCode: statusCode, errorBody: errorBody, events: events, modelsBody: modelsBody,
      holdAfterFirstEvent: holdAfterFirstEvent)
    let port = try await server.startListener()
    server.setPort(port)
    return server
  }

  var endpoint: URL {
    get throws {
      lock.lock()
      defer { lock.unlock() }
      guard let boundPort, let endpoint = URL(string: "http://127.0.0.1:\(boundPort)/v1") else {
        throw URLError(.cannotFindHost)
      }
      return endpoint
    }
  }

  var requests: [CapturedRequest] {
    lock.lock()
    defer { lock.unlock() }
    return capturedRequests
  }

  func stop() { listener.cancel() }

  /// Whether the client closed its connection before the deadline.
  func waitForClientClose(timeout: Duration) async -> Bool {
    let deadline = ContinuousClock.now + timeout
    while ContinuousClock.now < deadline {
      if lock.withLock({ clientClosed }) { return true }
      try? await Task.sleep(for: .milliseconds(20))
    }
    return lock.withLock { clientClosed }
  }

  private func startListener() async throws -> UInt16 {
    try await withCheckedThrowingContinuation { continuation in
      listener.stateUpdateHandler = { state in
        switch state {
        case .ready:
          guard let port = self.listener.port?.rawValue else {
            self.listener.stateUpdateHandler = nil
            continuation.resume(throwing: URLError(.cannotFindHost))
            return
          }
          self.listener.stateUpdateHandler = nil
          continuation.resume(returning: port)
        case .failed(let error):
          self.listener.stateUpdateHandler = nil
          continuation.resume(throwing: error)
        default: break
        }
      }
      listener.start(queue: queue)
    }
  }

  private func setPort(_ port: UInt16) {
    lock.lock()
    boundPort = port
    lock.unlock()
  }

  private func accept(_ connection: NWConnection) {
    connection.start(queue: queue)
    receive(connection, accumulated: Data())
  }

  private func receive(_ connection: NWConnection, accumulated: Data) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self] data, _, complete, error in
      guard let self else { connection.cancel(); return }
      var received = accumulated
      if let data { received.append(data) }
      if let request = Self.parseRequest(received) {
        lock.lock()
        capturedRequests.append(request)
        lock.unlock()
        sendResponse(to: request, on: connection)
      } else if complete || error != nil {
        connection.cancel()
      } else {
        receive(connection, accumulated: received)
      }
    }
  }

  private func sendResponse(to request: CapturedRequest, on connection: NWConnection) {
    if request.path == "/v1/models", let modelsBody {
      let body = Data(modelsBody.utf8)
      let response = Data("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n".utf8) + body
      connection.send(content: response, completion: .contentProcessed { _ in connection.cancel() })
      return
    }
    if statusCode != 200 {
      let body = Data(errorBody.utf8)
      let response = Data("HTTP/1.1 \(statusCode) Refused\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n".utf8) + body
      connection.send(content: response, completion: .contentProcessed { _ in connection.cancel() })
      return
    }
    let head = Data("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n".utf8)
    if holdAfterFirstEvent {
      // Send the head, then the events 200 ms apart as a generating Engine does, then keep the stream
      // open until the client hangs up.
      connection.send(content: head, completion: .contentProcessed { _ in })
      for (index, event) in events.enumerated() {
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(200 * (index + 1))) {
          connection.send(content: Self.chunk(event), completion: .contentProcessed { _ in })
        }
      }
      watchForClose(connection)
      return
    }
    var body = Data()
    for event in events { body.append(Self.chunk(event)) }
    body.append(Data("0\r\n\r\n".utf8))
    connection.send(content: head + body, completion: .contentProcessed { _ in connection.cancel() })
  }

  private func watchForClose(_ connection: NWConnection) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 1024) { [weak self] _, _, complete, error in
      guard let self else { return }
      if complete || error != nil {
        lock.withLock { clientClosed = true }
        connection.cancel()
      } else {
        watchForClose(connection)
      }
    }
  }

  private static func chunk(_ event: String) -> Data {
    let frame = Data("data: \(event)\n\n".utf8)
    return Data("\(String(frame.count, radix: 16))\r\n".utf8) + frame + Data("\r\n".utf8)
  }

  private static func parseRequest(_ data: Data) -> CapturedRequest? {
    guard let boundary = data.range(of: Data("\r\n\r\n".utf8)) else { return nil }
    let headerData = data[..<boundary.lowerBound]
    let headerText = String(decoding: headerData, as: UTF8.self)
    let lines = headerText.components(separatedBy: "\r\n")
    let requestLine = lines.first?.split(separator: " ") ?? []
    let headers = Dictionary(lines.dropFirst().compactMap { line -> (String, String)? in
      guard let colon = line.firstIndex(of: ":") else { return nil }
      return (line[..<colon].lowercased(), line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces))
    }, uniquingKeysWith: { first, _ in first })
    let length = Int(headers["content-length"] ?? "0") ?? 0
    let bodyStart = boundary.upperBound
    guard data.count >= bodyStart + length else { return nil }
    return CapturedRequest(
      method: requestLine.first.map(String.init) ?? "",
      path: requestLine.dropFirst().first.map(String.init) ?? "",
      headers: headers,
      body: Data(data[bodyStart..<(bodyStart + length)]))
  }
}
