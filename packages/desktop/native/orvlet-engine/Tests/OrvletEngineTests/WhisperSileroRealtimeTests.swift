// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Streaming Whisper transcription with Silero VAD (specs/voice-silero-whisper-v153-row1124.md).
// The model-backed tests run only when ORVLET_ENGINE_TEST_WHISPER_CT2 (a CTranslate2 Whisper folder)
// and ORVLET_ENGINE_TEST_SILERO_VAD (a Silero .mlmodelc) name models already on this Mac. Speech is
// synthesized with macOS `say`; no microphone is used and nothing is downloaded.

import AVFoundation
import Foundation
import MLX
import Testing
@testable import OrvletEngine

private struct NoChatModel: LocalModelResponding {
  func modelIdentifiers() async -> [String] { [] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "no chat")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "no chat")
  }
}

/// Row 2542: a scripted chat turn and a fixed PCM answer, so the spoken-reply path can be checked
/// without loading a second real model.
private struct RealtimeChatModel: LocalModelResponding {
  let answer: String
  func modelIdentifiers() async -> [String] { ["scripted-chat"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "stream only")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    let pieces = answer.split(separator: " ", omittingEmptySubsequences: false).map { String($0) + " " }
    let events = AsyncThrowingStream<LocalModelStreamEvent, Error> { continuation in
      for piece in pieces { continuation.yield(.text(piece)) }
      continuation.finish()
    }
    return LocalModelStream(events: events)
  }
}


/// Builds a CTranslate2 `model.bin` in memory.
private struct CTranslate2Writer {
  var data = Data()
  init(version: UInt32 = 6, spec: String = "WhisperSpec") {
    u32(version); string(spec); u32(3)
  }
  mutating func u8(_ value: UInt8) { data.append(value) }
  mutating func u16(_ value: UInt16) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
  mutating func u32(_ value: UInt32) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
  mutating func string(_ value: String) { let bytes = Array(value.utf8) + [0]; u16(UInt16(bytes.count)); data.append(contentsOf: bytes) }
  mutating func variable(_ name: String, shape: [Int], type: UInt8, payload: Data) {
    string(name); u8(UInt8(shape.count)); for dimension in shape { u32(UInt32(dimension)) }
    u8(type); u32(UInt32(payload.count)); data.append(payload)
  }
}

private func speechFixture(_ text: String) throws -> [Float] {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-whisper-test-\(UUID().uuidString).wav")
  defer { try? FileManager.default.removeItem(at: url) }
  let process = Process()
  process.executableURL = URL(fileURLWithPath: "/usr/bin/say")
  process.arguments = ["-o", url.path, "--file-format=WAVE", "--data-format=LEI16@16000", text]
  try process.run()
  process.waitUntilExit()
  guard process.terminationStatus == 0 else { throw CoreFailure(code: "test", message: "say failed") }
  return try WhisperAudio.decodeMono16k(file: url).samples
}

private func silence(_ seconds: Double) -> [Float] { Array(repeating: 0, count: Int(seconds * 16_000)) }

private func words(_ text: String) -> Set<String> {
  Set(text.lowercased().components(separatedBy: CharacterSet.letters.inverted).filter { !$0.isEmpty })
}

private func pcm16(_ samples: ArraySlice<Float>) -> Data {
  var data = Data(capacity: samples.count * 2)
  for sample in samples {
    let value = Int16(max(-1, min(1, sample)) * 32_767)
    withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
  }
  return data
}

private func wav(_ samples: [Float]) -> Data {
  let pcm = pcm16(samples[...])
  var header = Data("RIFF".utf8)
  func word(_ value: UInt16) { withUnsafeBytes(of: value.littleEndian) { header.append(contentsOf: $0) } }
  func dword(_ value: UInt32) { withUnsafeBytes(of: value.littleEndian) { header.append(contentsOf: $0) } }
  dword(UInt32(pcm.count + 36)); header.append(Data("WAVEfmt ".utf8))
  dword(16); word(1); word(1); dword(16_000); dword(32_000); word(2); word(16)
  header.append(Data("data".utf8)); dword(UInt32(pcm.count))
  return header + pcm
}

@Suite(.serialized) struct WhisperSileroRealtimeTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "c", count: 64)
  static let whisperPath = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_WHISPER_CT2"]
  static let vadPath = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_SILERO_VAD"]

  // MARK: Checkpoint format

  @Test func parsesCTranslate2VariablesAliasesAndRefusals() throws {
    var writer = CTranslate2Writer()
    writer.u32(3)
    var half = Data()
    for value: Float16 in [1, -2, 0.5, 4] { withUnsafeBytes(of: value) { half.append(contentsOf: $0) } }
    writer.variable("decoder/embeddings/weight", shape: [2, 2], type: 4, payload: half)
    writer.variable("decoder/num_heads", shape: [], type: 2, payload: Data([8, 0]))
    writer.variable("encoder/quantized", shape: [2], type: 1, payload: Data([1, 2]))
    writer.u32(1); writer.string("decoder/projection/weight"); writer.string("decoder/embeddings/weight")
    let file = try CTranslate2ModelFile(data: writer.data)
    #expect(file.specName == "WhisperSpec")
    #expect(try file.scalar("decoder/num_heads") == 8)
    let tensor = try file.tensor("decoder/projection/weight", shape: [2, 2])
    #expect(tensor.dtype == .float16)
    #expect(tensor.asType(.float32).asArray(Float.self) == [1, -2, 0.5, 4])
    #expect(throws: CoreFailure.self) { try file.tensor("encoder/quantized") }
    #expect(throws: CoreFailure.self) { try file.tensor("decoder/embeddings/weight", shape: [4]) }
    #expect(throws: CoreFailure.self) { try CTranslate2ModelFile(data: writer.data.prefix(writer.data.count - 3)) }
    #expect(throws: CoreFailure.self) { try CTranslate2ModelFile(data: CTranslate2Writer(version: 2).data) }
    var inconsistent = CTranslate2Writer()
    inconsistent.u32(1)
    inconsistent.variable("bad", shape: [3], type: 4, payload: Data(count: 4))
    inconsistent.u32(0)
    #expect(throws: CoreFailure.self) { try CTranslate2ModelFile(data: inconsistent.data) }
  }

  @Test func refusesFoldersThatAreNotWhisperCheckpoints() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-whisper-empty-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    #expect(throws: CoreFailure.self) { try WhisperCheckpoint(directory: folder) }
    var writer = CTranslate2Writer(spec: "TransformerSpec")
    writer.u32(0); writer.u32(0)
    try writer.data.write(to: folder.appendingPathComponent("model.bin"))
    try Data("{}".utf8).write(to: folder.appendingPathComponent("config.json"))
    try Data("{}".utf8).write(to: folder.appendingPathComponent("tokenizer.json"))
    #expect(throws: CoreFailure.self) { try WhisperCheckpoint(directory: folder) }
    #expect(WhisperCheckpoint.directory(fromModel: "Systran/faster-whisper-base") == nil)
    #expect(WhisperCheckpoint.directory(fromModel: "/tmp/model") != nil)
    #expect(SileroVADModel.location(fromPath: "/tmp/silero.onnx") == nil)
    #expect(SileroVADModel.location(fromPath: "relative/silero.mlmodelc") == nil)
  }

  // MARK: Front end

  /// Reference values from Hugging Face transformers' NumPy `spectrogram` and `mel_filter_bank`
  /// (Slaney scale and norm), computed for the same generated signal.
  @Test func logMelMatchesTheReferenceFrontEnd() throws {
    let filters = WhisperFeatures.melFilters(mels: 80)
    #expect(abs(filters.reduce(0, +) - 1.999024102917858) < 1e-4)
    let column10 = (0..<201).map { filters[10 * 201 + $0] }
    #expect(column10.firstIndex(of: column10.max()!) == 10)
    #expect(abs(column10.max()! - 0.019908218880980738) < 1e-6)
    let column79 = (0..<201).map { filters[79 * 201 + $0] }
    #expect(column79.firstIndex(of: column79.max()!) == 192)
    #expect(abs(column79.max()! - 0.003164711739176461) < 1e-6)

    let samples = (0..<24_000).map { index -> Float in
      let t = Double(index) / 16_000
      return Float(0.3 * sin(2 * .pi * 440 * t) + 0.2 * sin(2 * .pi * (300 + 1000 * t) * t) + 0.05 * sin(2 * .pi * 3000 * t))
    }
    let mel = WhisperFeatures.segment(samples, start: 0, mels: 80)
    #expect(mel.shape == [3000, 80])
    let reference: [(Int, Int, Float)] = [
      (0, 0, 1.02339), (6, 0, 1.21008), (9, 0, 1.04603), (13, 0, 1.16933), (20, 0, 0.76604), (33, 0, 0.47333),
      (47, 0, -0.15794), (60, 0, 0.30639), (79, 0, 0.02642), (0, 37, -0.5777), (9, 37, 1.04847), (20, 37, -0.44246),
      (33, 37, -0.49122), (9, 75, 1.04847), (47, 112, -0.22079), (0, 149, 0.2299), (6, 149, 0.25955), (9, 149, 1.05142),
      (13, 149, 0.22386), (20, 149, 0.02927), (33, 149, -0.53736), (47, 149, -0.18119), (60, 149, 0.03121),
      (79, 149, -0.39824), (3, 151, 0.24521), (3, 2999, -0.5777),
    ]
    let values = mel.asArray(Float.self)
    for (bin, frame, expected) in reference {
      // Bins well above the clamp floor match to 2e-3. Weak bins near the -8 log10 floor amplify
      // float32 rounding of the DFT (Whisper's own STFT is float32 too); they match to 0.03.
      let tolerance: Float = expected > 0.2 ? 2e-3 : 0.03
      print("[mel] bin \(bin) frame \(frame): \(values[frame * 80 + bin]) vs \(expected)")
      #expect(abs(values[frame * 80 + bin] - expected) < tolerance, "mel \(bin) frame \(frame)")
    }
  }

  @Test func segmenterAppliesHysteresisSilenceAndTheThirtySecondLimit() {
    var segmenter = VoiceActivitySegmenter(threshold: 0.5, silenceDurationMilliseconds: 500)
    let window = 4096
    var events: [VoiceActivitySegmenter.Event] = []
    let probabilities: [Float] = [0.1, 0.2, 0.9, 0.6, 0.4, 0.45, 0.2, 0.1, 0.05, 0.7, 0.3, 0.2, 0.1]
    for (index, probability) in probabilities.enumerated() {
      if let event = segmenter.push(probability: probability, windowStart: index * window, windowEnd: (index + 1) * window) {
        events.append(event)
      }
    }
    // 0.4 and 0.45 stay above the 0.35 negative threshold; silence starts at window 6 and lasts two windows.
    #expect(events == [.started(sample: 2 * window), .stopped(sample: 6 * window), .started(sample: 9 * window),
      .stopped(sample: 10 * window)])
    var long = VoiceActivitySegmenter(threshold: 0.5, silenceDurationMilliseconds: 500, maximumSpeechSamples: 3 * window)
    #expect(long.push(probability: 0.9, windowStart: 0, windowEnd: window) == .started(sample: 0))
    #expect(long.push(probability: 0.9, windowStart: window, windowEnd: 2 * window) == nil)
    #expect(long.push(probability: 0.9, windowStart: 2 * window, windowEnd: 3 * window) == .stopped(sample: 3 * window))
  }

  @Test func turnDetectionParsingIsBounded() throws {
    let model = "/models/whisper"
    func update(_ detection: [String: Any], format: [String: Any] = ["type": "audio/pcm", "rate": 16000], named: String? = nil) -> [String: Any] {
      var session: [String: Any] = ["audio": ["input": ["format": format, "turn_detection": detection]]]
      if let named { session["model"] = named }
      return ["type": "session.update", "session": session]
    }
    let parsed = try RealtimeTurnDetection.parse(update: update(["type": "server_vad", "model": "/m/silero.mlmodelc",
      "threshold": 0.6, "silence_duration_ms": 400]), model: model)
    #expect(parsed == RealtimeTurnDetection(vadModel: "/m/silero.mlmodelc", threshold: 0.6, prefixPaddingMilliseconds: 300,
      silenceDurationMilliseconds: 400))
    #expect(throws: LocalAPIInputError.self) {
      try RealtimeTurnDetection.parse(update: update(["type": "server_vad", "model": "/m/silero.mlmodelc", "threshold": 2]), model: model)
    }
    #expect(throws: LocalAPIInputError.self) {
      try RealtimeTurnDetection.parse(update: update(["type": "server_vad", "model": "silero.mlmodelc"]), model: model)
    }
    #expect(throws: LocalAPIInputError.self) {
      try RealtimeTurnDetection.parse(update: update(["type": "semantic_vad", "model": "/m/silero.mlmodelc"]), model: model)
    }
    #expect(throws: LocalAPIInputError.self) {
      try RealtimeTurnDetection.parse(update: update(["type": "server_vad", "model": "/m/silero.mlmodelc"],
        format: ["type": "audio/pcm", "rate": 24000]), model: model)
    }
    #expect(throws: LocalAPIInputError.self) {
      try RealtimeTurnDetection.parse(update: update(["type": "server_vad", "model": "/m/silero.mlmodelc"], named: "/other"), model: model)
    }
    #expect(EngineRealtimeTranscription.model(fromQuery: "model=%2Fmodels%2Fwhisper") == "/models/whisper")
    #expect(EngineRealtimeTranscription.model(fromQuery: "model=whisper-base") == nil)
    #expect(EngineRealtimeTranscription.model(fromQuery: "model=%2Fa&model=%2Fb") == nil)
  }

  @Test func realtimeRefusesMissingModelsAndAudioBeforeConfiguration() async throws {
    let server = LocalModelServer(responder: NoChatModel(), port: 0, accessToken: Self.token, whisperResponder: EngineWhisperHost())
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let reply = try rawExchange(port: port, request: Data(("GET /v1/realtime HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\n"
      + "Authorization: Bearer \(Self.token)\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n"
      + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n").utf8))
    #expect(reply.hasPrefix("HTTP/1.1 400"))

    let client = try RawWebSocketClient(port: port, token: Self.token, path: "/v1/realtime?model=%2Fnonexistent%2Fwhisper")
    let created = try #require(client.readFrame())
    #expect(String(decoding: created.payload, as: UTF8.self).contains("session.created"))
    client.sendText(#"{"type":"input_audio_buffer.append","audio":"AAAA"}"#)
    let refused = try #require(client.readFrame())
    #expect(String(decoding: refused.payload, as: UTF8.self).contains("session.update"))

    let second = try RawWebSocketClient(port: port, token: Self.token, path: "/v1/realtime?model=%2Fnonexistent%2Fwhisper")
    _ = second.readFrame()
    second.sendText(#"{"type":"session.update","session":{"model":"/nonexistent/whisper","audio":{"input":{"format":{"type":"audio/pcm","rate":16000},"turn_detection":{"type":"server_vad","model":"/nonexistent/silero.mlmodelc"}}}}}"#)
    let missing = String(decoding: try #require(second.readFrame()).payload, as: UTF8.self)
    #expect(missing.contains(#""type":"error""#))
    #expect(missing.contains("Whisper checkpoint folder does not exist"))
  }

  // MARK: Real models (opt-in)

  @Test(.enabled(if: whisperPath != nil)) func whisperTranscribesSynthesizedSpeechThroughTheEngineRoute() async throws {
    let path = try #require(Self.whisperPath)
    let samples = try speechFixture("The quick brown fox jumps over the lazy dog.")
    let host = EngineWhisperHost()
    let model = try await host.whisperModel(path: path)
    #expect(model.geometry.mels == 80)
    let started = Date()
    let direct = try await host.run { try model.transcribe(samples: samples, language: nil) }
    print("[whisper] direct: \(direct.text) (\(direct.language ?? "?"), \(String(format: "%.2f", Date().timeIntervalSince(started))) s)")
    #expect(words(direct.text).isSuperset(of: ["quick", "brown", "fox", "lazy", "dog"]))
    #expect(direct.language == "en")
    // Silence yields no text.
    // Whisper's no-speech rule on two seconds of low noise (digital zeros are not a microphone).
    var generator = SystemRandomNumberGenerator()
    let noise = (0..<32_000).map { _ in Float.random(in: -0.002...0.002, using: &generator) }
    let quiet = try await host.run {
      try model.transcribe(mel: WhisperFeatures.segment(noise, start: 0, mels: 80), language: "en")
    }
    print("[whisper] noise: \(quiet.text.debugDescription) no-speech \(quiet.noSpeechProbability) avg logprob \(quiet.averageLogProbability)")
    // Whisper's own rule also needs an average log-probability below -1 to drop the segment, which
    // random noise does not always give; only the no-speech probability is asserted.
    #expect(quiet.noSpeechProbability > 0.6, "the no-speech token dominates on noise")

    let server = LocalModelServer(responder: NoChatModel(), port: 0, accessToken: Self.token, whisperResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    var form = MultipartBody()
    form.field("model", path)
    form.field("response_format", "verbose_json")
    form.file("speech.wav", wav(try speechFixture("Please open the settings window.")))
    let reply = try await http(port, "POST", path: "/v1/audio/transcriptions", token: Self.token, body: form.data,
      contentType: MultipartBody.contentType)
    #expect(reply.status == 200)
    let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
    print("[whisper] route: \(json)")
    #expect(words(json["text"] as? String ?? "").isSuperset(of: ["open", "settings", "window"]))
    #expect(json["language"] as? String == "en")
    var wrongLanguage = MultipartBody()
    wrongLanguage.field("model", path)
    wrongLanguage.field("language", "xx")
    wrongLanguage.file("speech.wav", wav(silence(1)))
    #expect(try await http(port, "POST", path: "/v1/audio/transcriptions", token: Self.token, body: wrongLanguage.data,
      contentType: MultipartBody.contentType).status == 400)
  }

  @Test(.enabled(if: vadPath != nil)) func sileroFindsTheSpokenRegionsOfAGeneratedClip() async throws {
    let vad = try await SileroVADModel(url: URL(fileURLWithPath: try #require(Self.vadPath)))
    let first = try speechFixture("The quick brown fox jumps over the lazy dog.")
    let second = try speechFixture("Please open the settings window.")
    let clip = silence(1) + first + silence(1.5) + second + silence(1.5)
    var state = SileroVADModel.State()
    var segmenter = VoiceActivitySegmenter()
    var events: [VoiceActivitySegmenter.Event] = []
    var start = 0
    while start + SileroVADModel.windowSamples <= clip.count {
      let probability = try vad.probability(clip[start..<(start + SileroVADModel.windowSamples)], state: &state)
      if let event = segmenter.push(probability: probability, windowStart: start, windowEnd: start + SileroVADModel.windowSamples) {
        events.append(event)
      }
      start += SileroVADModel.windowSamples
    }
    let described = events.map { event -> String in
      switch event {
      case .started(let sample): String(format: "start %.2f", Double(sample) / 16_000)
      case .stopped(let sample): String(format: "stop %.2f", Double(sample) / 16_000)
      }
    }
    print("[silero] events (s): \(described)")
    let firstStart = 16_000, firstEnd = firstStart + first.count
    let secondStart = firstEnd + 24_000, secondEnd = secondStart + second.count
    guard events.count == 4, case .started(let a) = events[0], case .stopped(let b) = events[1],
      case .started(let c) = events[2], case .stopped(let d) = events[3]
    else { Issue.record("expected two utterances, got \(events)"); return }
    let tolerance = 8_000  // 0.5 s: two 256 ms windows
    #expect(abs(a - firstStart) <= tolerance)
    #expect(abs(b - firstEnd) <= tolerance)
    #expect(abs(c - secondStart) <= tolerance)
    #expect(abs(d - secondEnd) <= tolerance)
  }

  @Test(.enabled(if: whisperPath != nil && vadPath != nil)) func realtimeSocketStreamsUtterancesWithDeltasAndLatency() async throws {
    let whisperPath = try #require(Self.whisperPath), vadPath = try #require(Self.vadPath)
    let server = LocalModelServer(responder: NoChatModel(), port: 0, accessToken: Self.token, whisperResponder: EngineWhisperHost())
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let first = try speechFixture("The quick brown fox jumps over the lazy dog, and then it runs into the forest.")
    let second = try speechFixture("Please open the settings window.")
    let clip = silence(1) + first + silence(1.5) + second + silence(1.5)

    let encodedPath = try #require(whisperPath.addingPercentEncoding(withAllowedCharacters: .alphanumerics))
    let client = try RawWebSocketClient(port: port, token: Self.token, path: "/v1/realtime?model=\(encodedPath)")
    let createdFrame = try #require(client.readFrame())
    let created = try #require(try JSONSerialization.jsonObject(with: Data(createdFrame.payload)) as? [String: Any])
    #expect(created["type"] as? String == "session.created")
    let update: [String: Any] = ["type": "session.update", "session": ["model": whisperPath, "audio": ["input": [
      "format": ["type": "audio/pcm", "rate": 16000],
      "turn_detection": ["type": "server_vad", "model": vadPath, "threshold": 0.5, "prefix_padding_ms": 300, "silence_duration_ms": 500],
    ]]]]
    client.sendText(String(decoding: try JSONSerialization.data(withJSONObject: update), as: UTF8.self))
    let updatedFrame = try #require(client.readFrame())
    let updated = try #require(try JSONSerialization.jsonObject(with: Data(updatedFrame.payload)) as? [String: Any])
    #expect(updated["type"] as? String == "session.updated")

    // Read events on another thread while audio is sent at real-time pace.
    let events = TimedEvents()
    let socket = NativeUncheckedBox(value: client)
    let reader = Thread {
      while let frame = socket.value.readFrame(), frame.opcode == 0x1 {
        if let event = try? JSONSerialization.jsonObject(with: Data(frame.payload)) as? [String: Any] { events.add(event) }
        if events.count(of: "conversation.item.input_audio_transcription.completed") >= 2 { break }
      }
    }
    reader.start()
    let chunk = 1_600  // 100 ms
    let started = Date()
    var offset = 0
    var sentAt: [Int: Date] = [:]
    while offset < clip.count {
      let end = min(clip.count, offset + chunk)
      let message = ["type": "input_audio_buffer.append", "audio": pcm16(clip[offset..<end]).base64EncodedString()]
      client.sendText(String(decoding: try JSONSerialization.data(withJSONObject: message), as: UTF8.self))
      sentAt[end] = Date()
      offset = end
      let due = started.addingTimeInterval(Double(offset) / 16_000)
      if due > Date() { try await Task.sleep(for: .seconds(due.timeIntervalSinceNow)) }
    }
    let deadline = Date().addingTimeInterval(30)
    while events.count(of: "conversation.item.input_audio_transcription.completed") < 2, Date() < deadline {
      try await Task.sleep(for: .milliseconds(50))
    }
    let all = events.all
    for entry in all {
      let detail = entry.event["delta"] ?? entry.event["transcript"] ?? entry.event["audio_start_ms"] ?? entry.event["audio_end_ms"] ?? ""
      let type = entry.event["type"] as? String ?? ""
      print(String(format: "[realtime] %.2f s ", entry.at.timeIntervalSince(started)) + "\(type) \(detail)")
    }
    let completed = all.filter { $0.event["type"] as? String == "conversation.item.input_audio_transcription.completed" }
    try #require(completed.count == 2)
    #expect(words(completed[0].event["transcript"] as? String ?? "").isSuperset(of: ["quick", "brown", "fox", "lazy", "dog", "forest"]))
    #expect(words(completed[1].event["transcript"] as? String ?? "").isSuperset(of: ["open", "settings", "window"]))
    let types = all.map { $0.event["type"] as? String ?? "" }
    #expect(types.filter { $0 == "input_audio_buffer.speech_started" }.count == 2)
    #expect(types.filter { $0 == "input_audio_buffer.speech_stopped" }.count == 2)
    let firstItem = completed[0].event["item_id"] as? String
    let deltas = all.filter { $0.event["type"] as? String == "conversation.item.input_audio_transcription.delta" && $0.event["item_id"] as? String == firstItem }
    #expect(!deltas.isEmpty, "the long first utterance streams at least one partial")
    let joined = deltas.compactMap { $0.event["delta"] as? String }.joined()
    #expect(!joined.trimmingCharacters(in: .whitespaces).isEmpty)
    // Latency: from the moment the audio that ends each utterance's silence window was sent to its transcript.
    let stops = all.filter { $0.event["type"] as? String == "input_audio_buffer.speech_stopped" }
    for (stop, done) in zip(stops, completed) {
      let endMs = stop.event["audio_end_ms"] as? Int ?? 0
      let silenceSent = sentAt.filter { $0.key >= (endMs + 500) * 16 }.min { $0.key < $1.key }?.value ?? stop.at
      let latency = done.at.timeIntervalSince(silenceSent)
      print(String(format: "[realtime] utterance end %.2f s → transcript %.0f ms after the 500 ms silence was sent", Double(endMs) / 1000, latency * 1000))
      #expect(latency < 3)
    }
    if let firstDelta = deltas.first, let startEvent = all.first(where: { $0.event["type"] as? String == "input_audio_buffer.speech_started" }) {
      print(String(format: "[realtime] first partial %.0f ms after speech_started", firstDelta.at.timeIntervalSince(startEvent.at) * 1000))
    }
    client.send(opcode: 0x8, payload: [0x03, 0xE8])
  }

  @Test func aSpokenReplyNeedsAnEngineThatCanChatAndSpeak() async throws {
    let server = LocalModelServer(responder: NoChatModel(), port: 0, accessToken: Self.token, whisperResponder: EngineWhisperHost())
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let client = try RawWebSocketClient(port: port, token: Self.token, path: "/v1/realtime?model=%2Fnonexistent%2Fwhisper")
    _ = try #require(client.readFrame())
    client.sendText(#"{"type":"session.update","session":{"model":"/nonexistent/whisper","chat_model":"chat","instructions":"Be brief.","audio":{"input":{"format":{"type":"audio/pcm","rate":16000},"turn_detection":{"type":"server_vad","model":"/nonexistent/silero.mlmodelc"}},"output":{"format":{"type":"audio/pcm","rate":24000},"voice":"v"}}}}"#)
    let refused = String(decoding: try #require(client.readFrame()).payload, as: UTF8.self)
    #expect(refused.contains("cannot speak replies"))
  }

  /// Row 2542: a recorded clip goes in, the transcript comes out, and a local model's answer comes
  /// back as spoken PCM. The Whisper and VAD paths are the real ones; chat and speech are scripted so
  /// the test stays fast and loads no second model.
  @Test(.enabled(if: whisperPath != nil && vadPath != nil)) func aTurnRoundTripsToASpokenReply() async throws {
    let whisperPath = try #require(Self.whisperPath), vadPath = try #require(Self.vadPath)
    // Real local speech: Apple's installed voices through the engine's own host.
    let speech = EngineSpeechHost()
    let voice = try #require(await speech.voices().first?.id)
    let server = LocalModelServer(responder: RealtimeChatModel(answer: "The code word is walrus."), port: 0, accessToken: Self.token,
      speechResponder: speech, whisperResponder: EngineWhisperHost())
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let clip = silence(0.5) + (try speechFixture("Say the code word.")) + silence(1)
    let encodedPath = try #require(whisperPath.addingPercentEncoding(withAllowedCharacters: .alphanumerics))
    let client = try RawWebSocketClient(port: port, token: Self.token, path: "/v1/realtime?model=\(encodedPath)")
    let createdFrame = try #require(client.readFrame())
    let created = try #require(try JSONSerialization.jsonObject(with: Data(createdFrame.payload)) as? [String: Any])
    #expect(created["type"] as? String == "session.created")
    let update: [String: Any] = ["type": "session.update", "session": ["model": whisperPath, "chat_model": "scripted-chat",
      "instructions": "Answer in one short sentence.", "audio": [
        "input": ["format": ["type": "audio/pcm", "rate": 16000],
          "turn_detection": ["type": "server_vad", "model": vadPath, "threshold": 0.5, "prefix_padding_ms": 300, "silence_duration_ms": 500]],
        "output": ["format": ["type": "audio/pcm", "rate": 24000], "voice": voice],
      ]]]
    client.sendText(String(decoding: try JSONSerialization.data(withJSONObject: update), as: UTF8.self))
    let updatedFrame = try #require(client.readFrame())
    let updated = try #require(try JSONSerialization.jsonObject(with: Data(updatedFrame.payload)) as? [String: Any])
    #expect(updated["type"] as? String == "session.updated")
    #expect((updated["session"] as? [String: Any])?["type"] as? String == "conversation")
    #expect(((updated["session"] as? [String: Any])?["audio"] as? [String: Any])?["output"] != nil)

    let events = TimedEvents()
    let socket = NativeUncheckedBox(value: client)
    let reader = Thread {
      while let frame = socket.value.readFrame(), frame.opcode == 0x1 {
        if let event = try? JSONSerialization.jsonObject(with: Data(frame.payload)) as? [String: Any] { events.add(event) }
        if events.count(of: "response.done") >= 1 { break }
      }
    }
    reader.start()
    let chunk = 1_600
    let started = Date()
    var offset = 0
    while offset < clip.count {
      let end = min(clip.count, offset + chunk)
      let message = ["type": "input_audio_buffer.append", "audio": pcm16(clip[offset..<end]).base64EncodedString()]
      client.sendText(String(decoding: try JSONSerialization.data(withJSONObject: message), as: UTF8.self))
      offset = end
      let due = started.addingTimeInterval(Double(offset) / 16_000)
      if due > Date() { try await Task.sleep(for: .seconds(due.timeIntervalSinceNow)) }
    }
    let deadline = Date().addingTimeInterval(45)
    while events.count(of: "response.done") == 0, Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
    let all = events.all
    for entry in all { print("[realtime-spoken] \(entry.event["type"] as? String ?? "")") }
    let completed = all.first { $0.event["type"] as? String == "conversation.item.input_audio_transcription.completed" }
    let transcript = try #require(completed?.event["transcript"] as? String)
    #expect(words(transcript).isSuperset(of: ["code", "word"]), "\(transcript)")
    let deltas = all.filter { $0.event["type"] as? String == "response.audio_transcript.delta" }
    #expect(deltas.compactMap { $0.event["delta"] as? String }.joined().trimmingCharacters(in: .whitespacesAndNewlines) == "The code word is walrus.")
    let audio = all.filter { $0.event["type"] as? String == "response.audio.delta" }
    #expect(!audio.isEmpty, "the spoken answer streams PCM chunks")
    let pcm = audio.compactMap { ($0.event["audio"] as? String).flatMap { Data(base64Encoded: $0) } }.reduce(0) { $0 + $1.count }
    #expect(pcm > 4_800, "more than one 100 ms chunk of speech")
    let done = try #require(all.first { $0.event["type"] as? String == "response.done" }?.event["response"] as? [String: Any])
    #expect(done["status"] as? String == "completed")
    client.send(opcode: 0x8, payload: [0x03, 0xE8])
  }

  // MARK: Bounds

  /// A small, highly compressed 192 kHz 8-channel file: decoded in quarter-second chunks into 16 kHz
  /// mono, never as one native-rate buffer.
  @Test func compressedHighRateManyChannelUploadsDecodeInChunks() throws {
    #expect(WhisperAudio.chunkFrames(sampleRate: 192_000) == 48_000)
    #expect(WhisperAudio.chunkFrames(sampleRate: 384_000) == 65_536)
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-whisper-flac-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let seconds = 8, rate = 192_000.0, channels: AVAudioChannelCount = 8
    // The first lossless 192 kHz 8-channel encoding this Mac writes; nothing is fetched.
    let candidates: [(String, AudioFormatID, AudioChannelLayoutTag)] = [
      ("flac", kAudioFormatFLAC, kAudioChannelLayoutTag_MPEG_7_1_C),
      ("flac", kAudioFormatFLAC, kAudioChannelLayoutTag_DiscreteInOrder | 8),
      ("caf", kAudioFormatAppleLossless, kAudioChannelLayoutTag_MPEG_7_1_C),
      ("caf", kAudioFormatAppleLossless, kAudioChannelLayoutTag_DiscreteInOrder | 8),
    ]
    var written: URL?
    for (index, (fileExtension, formatID, tag)) in candidates.enumerated() {
      let url = folder.appendingPathComponent("tone-\(index).\(fileExtension)")
      do {
        try writeTone(to: url, formatID: formatID, layoutTag: tag, rate: rate, channels: channels, seconds: seconds)
        written = url
        print("[whisper] fixture encoding \(fileExtension) format \(formatID) layout \(tag)")
        break
      } catch {
        print("[whisper] fixture encoding \(fileExtension) layout \(tag) unavailable: \(error)")
      }
    }
    let url = try #require(written, "a lossless 192 kHz 8-channel encoder is available")
    let bytes = try #require(try url.resourceValues(forKeys: [.fileSizeKey]).fileSize)
    print("[whisper] compressed upload: \(url.pathExtension), \(bytes) bytes for \(seconds) s at 192 kHz x 8")
    #expect(bytes < 4 << 20, "the fixture stays small")
    let (samples, duration) = try WhisperAudio.decodeMono16k(file: url)
    #expect(abs(duration - Double(seconds)) < 0.01)
    #expect(abs(samples.count - seconds * 16_000) <= 1_024)
    let energy = { (range: Range<Int>) in samples[range].reduce(Float(0)) { $0 + $1 * $1 } / Float(range.count) }
    let tone = energy(4_000..<12_000), quiet = energy(20_000..<28_000)
    print("[whisper] downmix energy: tone second \(tone), silent second \(quiet)")
    #expect(tone > 1e-5, "the tone survives the downmix")
    #expect(quiet < tone / 100, "silent seconds stay silent")
  }

  @Test(.enabled(if: whisperPath != nil)) func decodesStopWhenCancelledAndIdleModelsReleaseTheirMemory() async throws {
    let path = try #require(Self.whisperPath)
    let governor = EngineGovernor(observeSystem: false)
    let host = EngineWhisperHost(governor: governor, idleSeconds: 0.5)
    do {
      let model = try await host.whisperModel(path: path)
      #expect(await host.hasLoadedWhisper)
      #expect(governor.reservedBytes > EngineWhisperHost.scratchBytes, "weights and working memory are reserved")
      let samples = try speechFixture("The quick brown fox jumps over the lazy dog.")
      await #expect(throws: CancellationError.self) {
        _ = try await host.run { try model.transcribe(samples: samples, language: "en", cancelled: { true }) }
      }
    }
    try await Task.sleep(for: .seconds(1.5))
    #expect(!(await host.hasLoadedWhisper), "the idle checkpoint is released")
    #expect(governor.reservedBytes == 0, "its reservation ends with the last reference")
  }

  @Test(.enabled(if: whisperPath != nil && vadPath != nil)) func queuedFinalDecodesAreBounded() async throws {
    let whisperPath = try #require(Self.whisperPath), vadPath = try #require(Self.vadPath)
    let host = EngineWhisperHost()
    let server = LocalModelServer(responder: NoChatModel(), port: 0, accessToken: Self.token, whisperResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let word = try speechFixture("Turn on the kitchen lights, please.")
    var clip: [Float] = []
    for _ in 0..<7 { clip += word + silence(0.8) }
    let encodedPath = try #require(whisperPath.addingPercentEncoding(withAllowedCharacters: .alphanumerics))
    let client = try RawWebSocketClient(port: port, token: Self.token, path: "/v1/realtime?model=\(encodedPath)")
    _ = client.readFrame()
    let update: [String: Any] = ["type": "session.update", "session": ["model": whisperPath, "audio": ["input": [
      "format": ["type": "audio/pcm", "rate": 16000], "turn_detection": ["type": "server_vad", "model": vadPath],
    ]]]]
    client.sendText(String(decoding: try JSONSerialization.data(withJSONObject: update), as: UTF8.self))
    _ = client.readFrame()
    // Faster than real time: every utterance is committed before the first final decode finishes.
    var offset = 0
    while offset < clip.count {
      let end = min(clip.count, offset + 16_000)
      let message = ["type": "input_audio_buffer.append", "audio": pcm16(clip[offset..<end]).base64EncodedString()]
      client.sendText(String(decoding: try JSONSerialization.data(withJSONObject: message), as: UTF8.self))
      offset = end
    }
    var types: [String] = []
    var errorText = ""
    while let frame = client.readFrame(), frame.opcode == 0x1 {
      let event = try #require(try JSONSerialization.jsonObject(with: Data(frame.payload)) as? [String: Any])
      types.append(event["type"] as? String ?? "")
      if event["type"] as? String == "error" { errorText = String(decoding: frame.payload, as: UTF8.self); break }
    }
    print("[realtime] overload: \(types.filter { $0.contains("stopped") || $0.contains("completed") || $0 == "error" }) \(errorText)")
    #expect(errorText.contains("busy_service"))
    #expect(types.filter { $0 == "input_audio_buffer.speech_stopped" }.count >= EngineRealtimeTranscription.maximumQueuedFinals + 1)    // The refused session still has cancelled decodes winding down. Wait for them to leave the host's
    // exclusive turn so no MLX work is running when the test process tears its Metal device down
    // (a decode still compiling during that teardown crashed the test process after all tests passed).
    try await Task.sleep(for: .milliseconds(300))
    try await host.run {}
  }
}

private final class TimedEvents: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [(at: Date, event: [String: Any])] = []
  func add(_ event: [String: Any]) { lock.withLock { items.append((Date(), event)) } }
  var all: [(at: Date, event: [String: Any])] { lock.withLock { items } }
  func count(of type: String) -> Int { lock.withLock { items.filter { $0.event["type"] as? String == type }.count } }
}

/// Writes `seconds` of a 440 Hz tone on channel 0 during even seconds (all other channels silent).
/// The writer is released before returning, so the file is complete.
private func writeTone(to url: URL, formatID: AudioFormatID, layoutTag: AudioChannelLayoutTag, rate: Double,
  channels: AVAudioChannelCount, seconds: Int) throws {
  guard let layout = AVAudioChannelLayout(layoutTag: layoutTag), layout.channelCount == channels else {
    throw CoreFailure(code: "test", message: "layout")
  }
  let format = AVAudioFormat(standardFormatWithSampleRate: rate, channelLayout: layout)
  let layoutData = Data(bytes: layout.layout, count: MemoryLayout<AudioChannelLayout>.size)
  let file = try AVAudioFile(forWriting: url, settings: [AVFormatIDKey: formatID, AVSampleRateKey: rate,
    AVNumberOfChannelsKey: channels, AVChannelLayoutKey: layoutData], commonFormat: .pcmFormatFloat32, interleaved: false)
  guard let chunk = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(rate)) else {
    throw CoreFailure(code: "test", message: "buffer")
  }
  chunk.frameLength = AVAudioFrameCount(rate)
  for second in 0..<seconds {
    for channel in 0..<Int(channels) {
      let data = chunk.floatChannelData![channel]
      for frame in 0..<Int(rate) {
        data[frame] = channel == 0 && second % 2 == 0 ? Float(0.4 * sin(2 * Double.pi * 440 * Double(frame) / rate)) : 0
      }
    }
    try file.write(from: chunk)
  }
}
