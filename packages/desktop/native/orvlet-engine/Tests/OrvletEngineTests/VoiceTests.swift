// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A multipart/form-data body the way OpenAI clients send it.
struct MultipartBody {
  static let boundary = "orvlet-test-boundary-1234"
  var parts: [(name: String, filename: String?, data: Data)] = []

  mutating func field(_ name: String, _ value: String) { parts.append((name, nil, Data(value.utf8))) }
  mutating func file(_ filename: String, _ data: Data) { parts.append(("file", filename, data)) }

  var data: Data {
    var body = Data()
    for part in parts {
      body.append(Data("--\(Self.boundary)\r\n".utf8))
      var disposition = "Content-Disposition: form-data; name=\"\(part.name)\""
      if let filename = part.filename { disposition += "; filename=\"\(filename)\"" }
      body.append(Data((disposition + "\r\n").utf8))
      if part.filename != nil { body.append(Data("Content-Type: application/octet-stream\r\n".utf8)) }
      body.append(Data("\r\n".utf8))
      body.append(part.data)
      body.append(Data("\r\n".utf8))
    }
    body.append(Data("--\(Self.boundary)--\r\n".utf8))
    return body
  }
  static let contentType = "multipart/form-data; boundary=\(boundary)"
}

/// A responder with no chat model, for the audio routes.
private struct NoChat: LocalModelResponding {
  func modelIdentifiers() async -> [String] { [] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "no chat")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "no chat")
  }
}

private final class SlowAlignmentResponder: LocalTranscriptionResponding, @unchecked Sendable {
  private let lock = NSLock()
  private var startedCount = 0
  private var cancelledCount = 0

  var started: Int { lock.withLock { startedCount } }
  var cancelledRuns: Int { lock.withLock { cancelledCount } }

  func transcriptionModel() async -> String? { AppleSpeechTranscriber.modelID }
  func transcribe(file: URL, language: String?) async throws -> LocalTranscript {
    throw CoreFailure(code: "test_unused", message: "transcription is unused")
  }
  func align(file: URL, transcript: String, language: String?) async throws -> SpeechTranscriptAlignmentResult {
    lock.withLock { startedCount += 1 }
    do {
      try await Task.sleep(for: .seconds(20))
    } catch {
      lock.withLock { cancelledCount += 1 }
      throw error
    }
    throw CoreFailure(code: "test_timeout", message: "alignment did not receive cancellation")
  }
}

func englishVoice() throws -> String {
  // The catalog sorts by name, so its first en-US voice is a novelty voice (Albert) whose
  // whispering delivery real recognition mishears. Prefer a standard voice instead.
  let voices = NativeSpeechVoice.catalog()
  let english = voices.filter { $0.language == "en-US" } + voices.filter { $0.language.hasPrefix("en") && $0.language != "en-US" }
  let standard = english.first(where: { $0.id.contains(".voice.compact.") || $0.id.contains(".voice.enhanced.") || $0.id.contains(".voice.premium.") })
    ?? english.first(where: { !$0.id.hasPrefix("com.apple.speech.synthesis.voice.") && !$0.id.hasPrefix("com.apple.eloquence.") })
    ?? english.first
  return try #require(standard).id
}

/// A URLSession of its own for one exchange. The engine keeps HTTP connections alive, and a shared
/// session's pooled connection to a port a stopped test server held (and the kernel handed to the next
/// server) would fail or reach the wrong server.
func freshSession() -> URLSession { URLSession(configuration: .ephemeral) }

/// One exchange on a session of its own, kept alive until the reply arrives and then invalidated.
func sessionData(for request: URLRequest) async throws -> (Data, URLResponse) {
  let session = freshSession()
  defer { session.finishTasksAndInvalidate() }
  return try await session.data(for: request)
}

/// For WebSockets and streamed replies, which the engine never keeps alive afterwards.
let streamingTestSession = URLSession(configuration: .ephemeral)

func http(_ port: UInt16, _ method: String = "GET", path: String, token: String?, body: Data? = nil,
  contentType: String? = nil) async throws -> (status: Int, body: Data, type: String?) {
  var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
  request.httpMethod = method
  request.timeoutInterval = 120
  if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
  if let contentType { request.setValue(contentType, forHTTPHeaderField: "Content-Type") }
  request.httpBody = body
  let session = freshSession()
  defer { session.finishTasksAndInvalidate() }
  let (data, response) = try await session.data(for: request)
  let http = response as? HTTPURLResponse
  return (http?.statusCode ?? 0, data, http?.value(forHTTPHeaderField: "Content-Type"))
}

/// Sends raw bytes and reads the reply until the server closes the connection.
func rawExchange(port: UInt16, request: Data) throws -> String {
  let socketFD = socket(AF_INET, SOCK_STREAM, 0)
  guard socketFD >= 0 else { throw CoreFailure(code: "test", message: "socket") }
  defer { close(socketFD) }
  var timeout = timeval(tv_sec: 10, tv_usec: 0)
  setsockopt(socketFD, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
  var address = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
    sin_port: port.bigEndian, sin_addr: in_addr(s_addr: in_addr_t(INADDR_LOOPBACK).bigEndian), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
  let connected = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(socketFD, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
  }
  guard connected == 0 else { throw CoreFailure(code: "test", message: "connect") }
  _ = request.withUnsafeBytes { send(socketFD, $0.baseAddress, $0.count, 0) }
  var reply = Data(), chunk = [UInt8](repeating: 0, count: 4096)
  while true {
    let count = recv(socketFD, &chunk, chunk.count, 0)
    if count <= 0 { break }
    reply.append(contentsOf: chunk.prefix(count))
  }
  return String(decoding: reply, as: UTF8.self)
}

/// Sends raw bytes and reads the reply (including binary body bytes) until the server closes.
func rawDataExchange(port: UInt16, request: Data) throws -> Data {
  let socketFD = socket(AF_INET, SOCK_STREAM, 0)
  guard socketFD >= 0 else { throw CoreFailure(code: "test", message: "socket") }
  defer { close(socketFD) }
  var timeout = timeval(tv_sec: 30, tv_usec: 0)
  setsockopt(socketFD, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
  var address = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET),
    sin_port: port.bigEndian, sin_addr: in_addr(s_addr: in_addr_t(INADDR_LOOPBACK).bigEndian), sin_zero: (0, 0, 0, 0, 0, 0, 0, 0))
  let connected = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(socketFD, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
  }
  guard connected == 0 else { throw CoreFailure(code: "test", message: "connect") }
  _ = request.withUnsafeBytes { send(socketFD, $0.baseAddress, $0.count, 0) }
  var reply = Data(), chunk = [UInt8](repeating: 0, count: 16_384)
  while true {
    let count = recv(socketFD, &chunk, chunk.count, 0)
    if count <= 0 { break }
    reply.append(contentsOf: chunk.prefix(count))
  }
  return reply
}

func temporaryAudioFolders() -> Set<String> {
  let names = (try? FileManager.default.contentsOfDirectory(atPath: FileManager.default.temporaryDirectory.path)) ?? []
  return Set(names.filter { $0.hasPrefix("orvlet-engine-audio-") })
}

@Suite(.serialized) struct VoiceTests {
  static let token = String(repeating: "7", count: 64)

  /// Real recognition runs only when it cannot make macOS ask for a permission: the
  /// speech-recognition authorization is already granted, or the owner opted in explicitly.
  static var recognitionAllowed: Bool {
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_SPEECH_TESTS"] == "1"
      || SpeechRecognitionAuthorization.current() == .authorized
  }

  // MARK: Request parsing

  @Test func parsesATranscriptionUpload() throws {
    var form = MultipartBody()
    form.field("model", AppleSpeechTranscriber.modelID)
    form.file("clip.WAV", Data([1, 2, 3, 4]))
    form.field("response_format", "verbose_json")
    form.field("language", "en-US")
    form.field("temperature", "0")
    let request = try LocalTranscriptionRequest(body: form.data, contentType: MultipartBody.contentType)
    #expect(request.model == AppleSpeechTranscriber.modelID)
    #expect(request.audio == Data([1, 2, 3, 4]))
    #expect(request.fileExtension == "wav")
    #expect(request.format == "verbose_json")
    #expect(request.language == "en-US")
    let response = try request.response(LocalTranscript(text: "hi", duration: 1.5, language: "en-US"))
    #expect(response["text"] as? String == "hi")
    #expect(response["duration"] as? Double == 1.5)
    #expect(response["language"] as? String == "en-US")
  }

  @Test func parsesASuppliedTranscriptAlignmentUpload() throws {
    var form = MultipartBody()
    form.field("model", AppleSpeechTranscriber.modelID)
    form.field("transcript", "Good morning, world!")
    form.field("language", "en-US")
    form.field("response_format", "vtt")
    form.file("clip.WAV", Data([1, 2, 3, 4]))
    let request = try LocalTranscriptAlignmentRequest(body: form.data, contentType: MultipartBody.contentType)
    #expect(request.model == AppleSpeechTranscriber.modelID)
    #expect(request.transcript == "Good morning, world!")
    #expect(request.language == "en-US")
    #expect(request.format == .vtt)
    #expect(request.upload.fileExtension == "wav")
  }

  @Test func refusesMalformedSuppliedTranscriptAlignmentUploads() {
    func attempt(_ build: (inout MultipartBody) -> Void, contentType: String = MultipartBody.contentType) -> Bool {
      var form = MultipartBody()
      build(&form)
      return (try? LocalTranscriptAlignmentRequest(body: form.data, contentType: contentType)) == nil
    }
    let valid: (inout MultipartBody) -> Void = {
      $0.field("model", AppleSpeechTranscriber.modelID)
      $0.field("transcript", "Good morning")
      $0.file("clip.wav", Data([1]))
    }
    #expect(!attempt(valid))
    #expect(attempt(valid, contentType: "application/json"))
    #expect(attempt { $0.field("model", AppleSpeechTranscriber.modelID); $0.file("clip.wav", Data([1])) })
    #expect(attempt { valid(&$0); $0.field("transcript", "duplicate") })
    #expect(attempt { valid(&$0); $0.field("timestamp_granularities[]", "word") })
    #expect(attempt { valid(&$0); $0.field("response_format", "text") })
    #expect(attempt { valid(&$0); $0.field("language", "not a language") })
    #expect(attempt { valid(&$0); $0.field("transcript", String(repeating: "word ", count: 2_049)) })
    #expect(attempt { $0.field("model", AppleSpeechTranscriber.modelID); $0.field("transcript", "words"); $0.file("clip.ogg", Data([1])) })
  }

  @Test func refusesTranscriptionOptionsItCannotHonor() {
    func attempt(_ build: (inout MultipartBody) -> Void, contentType: String = MultipartBody.contentType) -> Bool {
      var form = MultipartBody()
      build(&form)
      return (try? LocalTranscriptionRequest(body: form.data, contentType: contentType)) == nil
    }
    let valid: (inout MultipartBody) -> Void = { $0.field("model", "m"); $0.file("a.wav", Data([1])) }
    #expect(!attempt(valid))
    #expect(attempt(valid, contentType: "application/json"))
    #expect(attempt(valid, contentType: "multipart/form-data"))
    #expect(attempt { $0.field("model", "m"); $0.file("a.ogg", Data([1])) })
    #expect(attempt { $0.field("model", "m"); $0.file("a.wav", Data()) })
    #expect(attempt { $0.file("a.wav", Data([1])) })
    #expect(attempt { valid(&$0); $0.field("prompt", "names: Orvlet") })
    #expect(attempt { valid(&$0); $0.field("temperature", "0.4") })
    #expect(attempt { valid(&$0); $0.field("stream", "true") })
    #expect(!attempt { valid(&$0); $0.field("response_format", "srt") })
    #expect(attempt { valid(&$0); $0.field("response_format", "ass") })
    #expect(attempt { valid(&$0); $0.field("language", "english please") })
    #expect(attempt { valid(&$0); $0.field("timestamp_granularities[]", "word") })
    #expect(attempt { valid(&$0); $0.field("response_format", "verbose_json"); $0.field("timestamp_granularities[]", "sentence") })
    #expect(!attempt { valid(&$0); $0.field("response_format", "verbose_json"); $0.field("timestamp_granularities[]", "word,segment"); $0.field("timestamp_granularities[]", "word") })
    #expect(!attempt { valid(&$0); $0.field("response_format", "verbose_json"); $0.field("timestamp_granularities[]", "word,segment") })
    #expect(attempt { valid(&$0); $0.field("model", "again") })
    #expect(attempt { $0.field("model", "m"); $0.file("a.wav", Data(repeating: 1, count: LocalTranscriptionRequest.maximumFileBytes + 1)) })
  }

  @Test func parsesASpeechRequest() throws {
    let request = try LocalSpeechSynthesisRequest(body: Data(
      #"{"model":"apple-speech","input":"Hello","voice":{"id":"com.apple.voice.compact.en-US.Samantha"},"response_format":"wav","speed":2}"#.utf8))
    #expect(request.voice == "com.apple.voice.compact.en-US.Samantha")
    #expect(request.format == "wav")
    #expect(request.rate > 0 && request.rate <= 1)
    for body in [
      #"{"model":"apple-speech","input":"Hello","voice":"v"}"#,
      #"{"model":"apple-speech","input":"Hello","voice":"v","response_format":"mp3"}"#,
      #"{"model":"apple-speech","input":"  ","voice":"v","response_format":"wav"}"#,
      #"{"model":"apple-speech","input":"Hello","voice":"v","response_format":"wav","instructions":"cheerful"}"#,
      #"{"model":"apple-speech","input":"Hello","voice":"v","response_format":"wav","speed":3}"#,
      #"{"model":"apple-speech","input":"Hello","voice":"v","response_format":"wav","stream_format":"sse"}"#,
      #"{"model":"apple-speech","input":"Hello","voice":"v","response_format":"wav","extra":1}"#,
    ] {
      #expect(throws: LocalAPIInputError.self) { try LocalSpeechSynthesisRequest(body: Data(body.utf8)) }
    }
  }

  @Test func framesPCMAsAWaveFile() {
    let audio = NativeSpeechAudio(pcm: Data(repeating: 0, count: 4800))
    let wav = audio.data(format: "wav")
    #expect(wav.count == 4800 + 44)
    #expect(String(decoding: wav.prefix(4), as: UTF8.self) == "RIFF")
    #expect(String(decoding: wav[8..<12], as: UTF8.self) == "WAVE")
    let rate = wav[24..<28].withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }
    #expect(UInt32(littleEndian: rate) == 24_000)
    #expect(audio.data(format: "pcm") == audio.pcm)
    #expect(abs(audio.duration - 0.1) < 0.0001)
  }

  // MARK: Voices and synthesis (no permission involved)

  @Test func listsInstalledAppleVoicesOnly() {
    let voices = NativeSpeechVoice.catalog()
    #expect(!voices.isEmpty)
    #expect(voices.allSatisfy { $0.id.hasPrefix("com.apple.") && !$0.isPersonalVoice })
    let pvState = NativeSpeechSynthesis.personalVoiceAuthorizationState()
    #expect(["notDetermined", "denied", "unsupported", "authorized"].contains(pvState.rawValue))
  }

  @Test func respectsOptInPersonalVoiceFlagOnHost() async {
    let speech = EngineSpeechHost()
    let defaultVoices = await speech.voices()
    #expect(defaultVoices.allSatisfy { !$0.isPersonalVoice })
    await speech.setAllowPersonalVoice(true)
    let optedInVoices = await speech.voices()
    #expect(optedInVoices.count >= defaultVoices.count)
    await speech.setAllowPersonalVoice(false)
    let restoredVoices = await speech.voices()
    #expect(restoredVoices.allSatisfy { !$0.isPersonalVoice })
  }

  @Test func rendersSpeechWithASystemVoice() async throws {
    let audio = try await EngineSpeechHost().synthesize(LocalSpeechSynthesisRequest(body: Data(
      #"{"model":"apple-speech","input":"Hello from the Orvlet Engine.","voice":"\#(try englishVoice())","response_format":"wav"}"#.utf8)))
    #expect(audio.duration > 0.5)
    #expect(audio.duration < 10)
    #expect(audio.pcm.contains { $0 != 0 })
  }

  @Test func refusesAnUnknownVoice() async {
    await #expect(throws: LocalAPIInputError.self) {
      _ = try await EngineSpeechHost().synthesize(LocalSpeechSynthesisRequest(body: Data(
        #"{"model":"apple-speech","input":"Hi","voice":"com.apple.voice.nope","response_format":"wav"}"#.utf8)))
    }
  }

  // MARK: HTTP routes

  private func withServer(_ speech: EngineSpeechHost = EngineSpeechHost(),
    _ body: (UInt16) async throws -> Void) async throws {
    let server = LocalModelServer(responder: NoChat(), port: 0, accessToken: Self.token,
      transcriptionResponder: speech, speechResponder: speech)
    try server.start()
    defer { try? server.stop() }
    try await body(UInt16(try #require(server.endpoint?.port)))
  }

  @Test func servesVoicesSpeechAndModelsBehindTheToken() async throws {
    try await withServer { port in
      #expect(try await http(port, path: "/v1/audio/voices", token: nil).status == 401)
      let voices = try await http(port, path: "/v1/audio/voices", token: Self.token)
      #expect(voices.status == 200)
      let list = try #require(try JSONSerialization.jsonObject(with: voices.body) as? [String: Any])
      #expect(((list["data"] as? [[String: Any]]) ?? []).count == NativeSpeechVoice.catalog().count)

      #expect(try await http(port, path: "/v1/audio/personal-voice/status", token: nil).status == 401)
      let pvStatus = try await http(port, path: "/v1/audio/personal-voice/status", token: Self.token)
      #expect(pvStatus.status == 200)
      let pvJSON = try #require(try JSONSerialization.jsonObject(with: pvStatus.body) as? [String: Any])
      #expect(["notDetermined", "denied", "unsupported", "authorized"].contains((pvJSON["authorization"] as? String) ?? ""))
      #expect(try await http(port, "POST", path: "/v1/audio/personal-voice/authorize", token: nil).status == 401)

      let models = try await http(port, path: "/v1/models", token: Self.token)
      let modelText = String(decoding: models.body, as: UTF8.self)
      #expect(modelText.contains(#""id":"apple-speech""#))
      #expect(modelText.contains(#""id":"apple-speech-recognition""#))

      let body = Data(#"{"model":"apple-speech","input":"Testing one two three.","voice":"\#(try englishVoice())","response_format":"wav"}"#.utf8)
      #expect(try await http(port, "POST", path: "/v1/audio/speech", token: nil, body: body, contentType: "application/json").status == 401)
      let speech = try await http(port, "POST", path: "/v1/audio/speech", token: Self.token, body: body, contentType: "application/json")
      #expect(speech.status == 200)
      #expect(speech.type == "audio/wav")
      #expect(String(decoding: speech.body.prefix(4), as: UTF8.self) == "RIFF")
      #expect(speech.body.count > 24_000)

      let wrong = Data(#"{"model":"tts-1","input":"Hi","voice":"\#(try englishVoice())","response_format":"wav"}"#.utf8)
      #expect(try await http(port, "POST", path: "/v1/audio/speech", token: Self.token, body: wrong, contentType: "application/json").status == 404)
    }
  }

  @Test func streamsSpeechAsPCMChunksForAPlaybackCommand() async throws {
    try await withServer { port in
      let voice = try englishVoice()
      let body = Data(#"{"model":"apple-speech","input":"A streamed sentence.","voice":"\#(voice)","response_format":"pcm","stream_format":"audio"}"#.utf8)
      let head = Data(("POST /v1/audio/speech HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(Self.token)\r\n" +
        "Content-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n").utf8)
      let raw = try rawDataExchange(port: port, request: head + body)
      let separator = try #require(raw.range(of: Data("\r\n\r\n".utf8)))
      let responseHead = String(decoding: raw[..<separator.lowerBound], as: UTF8.self)
      #expect(responseHead.hasPrefix("HTTP/1.1 200"))
      #expect(responseHead.lowercased().contains("transfer-encoding: chunked"))
      var rest = Array(raw[separator.upperBound...])
      var pcm = Data()
      while true {
        guard let lineEnd = rest.firstIndex(of: 0x0A) else { break }
        let sizeLine = String(decoding: rest[..<lineEnd], as: UTF8.self).trimmingCharacters(in: .whitespaces)
        let size = Int(sizeLine, radix: 16) ?? 0
        rest = Array(rest[rest.index(after: lineEnd)...])
        if size == 0 { break }
        guard rest.count >= size + 2 else { break }
        pcm.append(contentsOf: rest.prefix(size))
        rest = Array(rest[(size + 2)...])
      }
      #expect(pcm.count > 24_000, "the stream carried real PCM: \(pcm.count) bytes")
      #expect(pcm.count % 2 == 0)

      let wav = Data(#"{"model":"apple-speech","input":"A streamed sentence.","voice":"\#(voice)","response_format":"wav","stream_format":"audio"}"#.utf8)
      let refused = try await http(port, "POST", path: "/v1/audio/speech", token: Self.token, body: wav, contentType: "application/json")
      #expect(refused.status == 400)
      #expect(String(decoding: refused.body, as: UTF8.self).contains("response_format pcm"))
    }
  }

  @Test func refusesTranscriptionWhenSpeechRecognitionIsDenied() async throws {
    let before = temporaryAudioFolders()
    let denied = EngineSpeechHost(transcriber: AppleSpeechTranscriber(authorization: { .denied }))
    let wav = try await EngineSpeechHost().synthesize(LocalSpeechSynthesisRequest(body: Data(
      #"{"model":"apple-speech","input":"Hello.","voice":"\#(try englishVoice())","response_format":"wav"}"#.utf8))).data(format: "wav")
    try await withServer(denied) { port in
      var form = MultipartBody()
      form.field("model", AppleSpeechTranscriber.modelID)
      form.file("hello.wav", wav)
      let reply = try await http(port, "POST", path: "/v1/audio/transcriptions", token: Self.token, body: form.data,
        contentType: MultipartBody.contentType)
      #expect(reply.status == 403)
      #expect(String(decoding: reply.body, as: UTF8.self).contains("System Settings"))

      var other = MultipartBody()
      other.field("model", "whisper-1")
      other.file("hello.wav", wav)
      #expect(try await http(port, "POST", path: "/v1/audio/transcriptions", token: Self.token, body: other.data,
        contentType: MultipartBody.contentType).status == 404)
      #expect(try await http(port, "POST", path: "/v1/audio/transcriptions", token: nil, body: form.data,
        contentType: MultipartBody.contentType).status == 401)
    }
    // The staged upload is always removed.
    #expect(temporaryAudioFolders().subtracting(before).isEmpty)
  }

  @Test func servesAlignmentBehindTheTokenAndCleansDeniedRecognitionUploads() async throws {
    let before = temporaryAudioFolders()
    let denied = EngineSpeechHost(transcriber: AppleSpeechTranscriber(authorization: { .denied }))
    try await withServer(denied) { port in
      var form = MultipartBody()
      form.field("model", AppleSpeechTranscriber.modelID)
      form.field("transcript", "Supplied transcript")
      form.file("clip.wav", Data([1, 2, 3, 4]))
      #expect(try await http(port, "POST", path: "/v1/audio/alignments", token: nil, body: form.data,
        contentType: MultipartBody.contentType).status == 401)

      var missingTranscript = MultipartBody()
      missingTranscript.field("model", AppleSpeechTranscriber.modelID)
      missingTranscript.file("clip.wav", Data([1]))
      #expect(try await http(port, "POST", path: "/v1/audio/alignments", token: Self.token, body: missingTranscript.data,
        contentType: MultipartBody.contentType).status == 400)

      var wrongModel = MultipartBody()
      wrongModel.field("model", "whisper-1")
      wrongModel.field("transcript", "Supplied transcript")
      wrongModel.file("clip.wav", Data([1]))
      #expect(try await http(port, "POST", path: "/v1/audio/alignments", token: Self.token, body: wrongModel.data,
        contentType: MultipartBody.contentType).status == 404)

      let reply = try await http(port, "POST", path: "/v1/audio/alignments", token: Self.token, body: form.data,
        contentType: MultipartBody.contentType)
      #expect(reply.status == 403)
      #expect(String(decoding: reply.body, as: UTF8.self).contains("System Settings"))
    }
    #expect(temporaryAudioFolders().subtracting(before).isEmpty)
  }

  @Test func disconnectCancelsAlignmentAndRemovesItsTemporaryAudio() async throws {
    let before = temporaryAudioFolders()
    let responder = SlowAlignmentResponder()
    let server = LocalModelServer(responder: NoChat(), port: 0, accessToken: Self.token, transcriptionResponder: responder)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    var form = MultipartBody()
    form.field("model", AppleSpeechTranscriber.modelID)
    form.field("transcript", "A supplied transcript")
    form.file("clip.wav", Data([1, 2, 3, 4]))
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/audio/alignments")!)
    request.httpMethod = "POST"
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue(MultipartBody.contentType, forHTTPHeaderField: "Content-Type")
    request.httpBody = form.data
    let session = freshSession()
    defer { session.invalidateAndCancel() }
    let client = session.dataTask(with: request) { _, _, _ in }
    client.resume()
    for _ in 0..<1_000 where responder.started == 0 { try await Task.sleep(for: .milliseconds(10)) }
    #expect(responder.started == 1, "alignment reached its responder before the client disconnected")
    #expect(!temporaryAudioFolders().subtracting(before).isEmpty, "the request-scoped audio exists while alignment is running")
    client.cancel()
    for _ in 0..<1_000 where responder.cancelledRuns == 0 { try await Task.sleep(for: .milliseconds(10)) }
    #expect(responder.cancelledRuns == 1, "the disconnect cancelled the alignment task")
    for _ in 0..<1_000 where !temporaryAudioFolders().subtracting(before).isEmpty { try await Task.sleep(for: .milliseconds(10)) }
    #expect(temporaryAudioFolders().subtracting(before).isEmpty, "the temporary upload is removed after cancellation")
  }

  @Test func refusesAnOversizedUploadBeforeReadingIt() async throws {
    try await withServer { port in
      // Only the head is sent: the engine must answer from Content-Length alone.
      let head = "POST /v1/audio/transcriptions HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(Self.token)\r\n"
        + "Content-Type: \(MultipartBody.contentType)\r\nContent-Length: \(LocalTranscriptionRequest.maximumBodyBytes + 1)\r\n\r\n"
      let reply = try rawExchange(port: port, request: Data(head.utf8))
      #expect(reply.hasPrefix("HTTP/1.1 413"))
      let alignmentHead = "POST /v1/audio/alignments HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(Self.token)\r\n"
        + "Content-Type: \(MultipartBody.contentType)\r\nContent-Length: \(LocalTranscriptAlignmentRequest.maximumBodyBytes + 1)\r\n\r\n"
      let alignmentReply = try rawExchange(port: port, request: Data(alignmentHead.utf8))
      #expect(alignmentReply.hasPrefix("HTTP/1.1 413"))
    }
  }

  @Test func refusesUndecodableAudio() async throws {
    let host = EngineSpeechHost(transcriber: AppleSpeechTranscriber(authorization: { .authorized }))
    try await withServer(host) { port in
      var form = MultipartBody()
      form.field("model", AppleSpeechTranscriber.modelID)
      form.file("noise.wav", Data("not audio at all".utf8))
      let reply = try await http(port, "POST", path: "/v1/audio/transcriptions", token: Self.token, body: form.data,
        contentType: MultipartBody.contentType)
      #expect(reply.status == 400)
    }
  }

  // MARK: Real recognition (gated)

  @Test(.enabled(if: VoiceTests.recognitionAllowed,
    "Skipped: speech-recognition authorization is not granted to this process's app, and a test must never make macOS ask. Set ORVLET_ENGINE_SPEECH_TESTS=1 to run it anyway."))
  func transcribesSynthesizedSpeechOnDevice() async throws {
    let wav = try await EngineSpeechHost().synthesize(LocalSpeechSynthesisRequest(body: Data(
      #"{"model":"apple-speech","input":"The quick brown fox jumps over the lazy dog.","voice":"\#(try englishVoice())","response_format":"wav"}"#.utf8))).data(format: "wav")
    try await withServer { port in
      var form = MultipartBody()
      form.field("model", AppleSpeechTranscriber.modelID)
      form.field("language", "en-US")
      form.field("response_format", "verbose_json")
      form.file("fox.wav", wav)
      let reply = try await http(port, "POST", path: "/v1/audio/transcriptions", token: Self.token, body: form.data,
        contentType: MultipartBody.contentType)
      let text = String(decoding: reply.body, as: UTF8.self)
      #expect(reply.status == 200, "\(text)")
      #expect(text.lowercased().contains("fox"))
      #expect(text.lowercased().contains("lazy dog"))
    }
  }

  @Test(.enabled(if: VoiceTests.recognitionAllowed,
    "Skipped: speech-recognition authorization is not granted to this process's app, and a test must never make macOS ask. Set ORVLET_ENGINE_SPEECH_TESTS=1 to run it anyway."))
  func alignsASuppliedTranscriptToRealOnDeviceWordRanges() async throws {
    let transcript = "The quick brown fox jumps over the lazy dog."
    let wav = try await EngineSpeechHost().synthesize(LocalSpeechSynthesisRequest(body: Data(
      #"{"model":"apple-speech","input":"The quick brown fox jumps over the lazy dog.","voice":"\#(try englishVoice())","response_format":"wav"}"#.utf8))).data(format: "wav")
    try await withServer { port in
      var form = MultipartBody()
      form.field("model", AppleSpeechTranscriber.modelID)
      form.field("language", "en-US")
      form.field("transcript", transcript)
      form.file("fox.wav", wav)
      let reply = try await http(port, "POST", path: "/v1/audio/alignments", token: Self.token, body: form.data,
        contentType: MultipartBody.contentType)
      let raw = String(decoding: reply.body, as: UTF8.self)
      #expect(reply.status == 200, "\(raw)")
      let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
      #expect(json["text"] as? String == transcript)
      let duration = try #require(json["duration"] as? Double)
      let words = try #require(json["words"] as? [[String: Any]])
      #expect(words.count == 9)
      var previousStart = 0.0
      var previousEnd = 0.0
      for word in words {
        let start = try #require(word["start"] as? Double)
        let end = try #require(word["end"] as? Double)
        #expect(start >= previousStart && end >= previousEnd)
        #expect(start >= 0 && end <= duration && end > start)
        previousStart = start
        previousEnd = end
      }
      let mismatches = try #require(json["mismatches"] as? [String: Any])
      #expect((mismatches["unmatched_transcript_words"] as? [String])?.isEmpty == true)
      #expect((mismatches["extra_recognized_words"] as? [String])?.isEmpty == true)
    }
  }
}
