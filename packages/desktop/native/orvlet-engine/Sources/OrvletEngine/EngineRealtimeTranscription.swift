// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// `GET /v1/realtime` (WebSocket): streaming Whisper transcription gated by Silero VAD
// (specs/voice-silero-whisper-v153-row1124.md, "Realtime transcription"). Audio and transcripts stay
// in memory for the life of the connection and are never written to disk or logged.

import Foundation

enum EngineRealtimeTranscription {
  static let route = "/v1/realtime"
  static let sampleRate = 16_000
  /// One `input_audio_buffer.append` carries at most 1 s of PCM16.
  static let maximumAppendBytes = 32_000
  /// Unprocessed audio a session may hold before it is refused (32 s).
  static let maximumPendingSamples = 32 * 16_000
  /// A partial decode runs after about this much new speech.
  static let partialIntervalSamples = 16_000
  /// Audio kept after the detected end of speech.
  static let trailingSamples = 3_200
  /// Utterances waiting for (or in) their final decode; one more ends the session as overloaded.
  static let maximumQueuedFinals = 4

  /// The Whisper checkpoint path from `?model=`.
  static func model(fromQuery query: String?) -> String? {
    guard let query, let items = URLComponents(string: "?" + query)?.queryItems else { return nil }
    let values = items.filter { $0.name == "model" }.compactMap(\.value)
    guard values.count == 1, WhisperCheckpoint.directory(fromModel: values[0]) != nil else { return nil }
    return values[0]
  }

  /// Serves one upgraded connection until it closes. `chat` and `speech` are nil on an engine without
  /// them; a session then stays transcription-only (row 2542 adds spoken replies).
  static func serve(
    socket: EngineWebSocket, model: String, whisper: any LocalWhisperResponding,
    chat: (any LocalModelResponding)? = nil, speech: (any LocalSpeechSynthesisResponding)? = nil
  ) async {
    let session = RealtimeTranscriptionSession(socket: socket, model: model, whisper: whisper, chat: chat, speech: speech)
    await session.start()
    while !socket.isClosed {
      let message: EngineWebSocket.Message
      do { message = try await socket.receive() } catch { break }
      guard case .text(let text) = message else { break }
      guard await session.handle(text) else { break }
    }
    await session.end()
    socket.shutdown()
  }
}

/// A spoken-reply session: the transcript of a finished utterance becomes a chat turn and the answer
/// is synthesized and streamed back as PCM. Absent when the client does not ask for output audio.
struct RealtimeConversationConfig: Sendable, Equatable {
  let chatModel: String
  let instructions: String?
  let voice: String
  static let sampleRate = 24_000

  var json: [String: Any] {
    ["format": ["type": "audio/pcm", "rate": Self.sampleRate], "voice": voice]
  }

  /// Reads `session.chat_model`, `session.instructions` and `session.audio.output`.
  static func parse(update: [String: Any]) throws -> RealtimeConversationConfig? {
    guard let session = update["session"] as? [String: Any], let model = session["chat_model"] else { return nil }
    guard let audio = session["audio"] as? [String: Any] else {
      throw LocalAPIInputError.invalid("A spoken reply needs audio.output with format audio/pcm at 24000 Hz.")
    }
    guard let chatModel = model as? String, !chatModel.isEmpty, chatModel.utf8.count <= 2048 else {
      throw LocalAPIInputError.invalid("chat_model must name one chat model.")
    }
    guard let output = audio["output"] as? [String: Any],
      let format = output["format"] as? [String: Any], format["type"] as? String == "audio/pcm",
      (format["rate"] as? NSNumber)?.intValue == Self.sampleRate
    else {
      throw LocalAPIInputError.invalid("A spoken reply needs audio.output with format audio/pcm at 24000 Hz.")
    }
    if let raw = output["voice"], !(raw is NSNull) {
      guard let voice = raw as? String, !voice.isEmpty, voice.utf8.count <= 256 else {
        throw LocalAPIInputError.invalid("audio.output.voice must be an installed voice id.")
      }
      return try build(chatModel: chatModel, instructions: session["instructions"], voice: voice)
    }
    return try build(chatModel: chatModel, instructions: session["instructions"], voice: "")
  }

  private static func build(chatModel: String, instructions: Any?, voice: String) throws -> RealtimeConversationConfig {
    var text: String?
    if let raw = instructions, !(raw is NSNull) {
      guard let value = raw as? String, value.unicodeScalars.count <= 8000 else {
        throw LocalAPIInputError.invalid("session.instructions must be text up to 8000 characters.")
      }
      let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
      text = trimmed.isEmpty ? nil : trimmed
    }
    return RealtimeConversationConfig(chatModel: chatModel, instructions: text, voice: voice)
  }
}

/// The accepted turn detection settings.
struct RealtimeTurnDetection: Sendable, Equatable {
  let vadModel: String
  let threshold: Double
  let prefixPaddingMilliseconds: Int
  let silenceDurationMilliseconds: Int

  var json: [String: Any] {
    ["type": "server_vad", "model": vadModel, "threshold": threshold, "prefix_padding_ms": prefixPaddingMilliseconds,
     "silence_duration_ms": silenceDurationMilliseconds]
  }

  /// Validates `session.update`'s `audio.input` against the model the connection was opened with.
  static func parse(update: [String: Any], model: String) throws -> RealtimeTurnDetection {
    guard let session = update["session"] as? [String: Any] else { throw LocalAPIInputError.invalid("session.update needs a session object.") }
    if let named = session["model"] { guard named as? String == model else {
      throw LocalAPIInputError.invalid("session.update must name the same Whisper checkpoint as the connection.")
    } }
    guard let audio = session["audio"] as? [String: Any], let input = audio["input"] as? [String: Any],
      let format = input["format"] as? [String: Any], format["type"] as? String == "audio/pcm",
      (format["rate"] as? NSNumber)?.intValue == EngineRealtimeTranscription.sampleRate
    else { throw LocalAPIInputError.invalid("The input audio format must be audio/pcm at 16000 Hz.") }
    guard let detection = input["turn_detection"] as? [String: Any], detection["type"] as? String == "server_vad" else {
      throw LocalAPIInputError.invalid("turn_detection must be server_vad.")
    }
    guard let vadModel = detection["model"] as? String, SileroVADModel.location(fromPath: vadModel) != nil else {
      throw LocalAPIInputError.invalid("turn_detection.model must be the absolute path of a Silero VAD .mlmodelc folder.")
    }
    func number(_ key: String, default value: Double, range: ClosedRange<Double>) throws -> Double {
      guard let raw = detection[key] else { return value }
      guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite,
        range.contains(number.doubleValue)
      else { throw LocalAPIInputError.invalid("turn_detection.\(key) must be a number from \(range.lowerBound) to \(range.upperBound).") }
      return number.doubleValue
    }
    return RealtimeTurnDetection(
      vadModel: vadModel, threshold: try number("threshold", default: 0.5, range: 0.1...0.95),
      prefixPaddingMilliseconds: Int(try number("prefix_padding_ms", default: 300, range: 0...1000)),
      silenceDurationMilliseconds: Int(try number("silence_duration_ms", default: 500, range: 100...3000)))
  }
}

actor RealtimeTranscriptionSession {
  private let socket: EngineWebSocket
  private let model: String
  private let whisper: any LocalWhisperResponding
  private let chat: (any LocalModelResponding)?
  private let speech: (any LocalSpeechSynthesisResponding)?
  private var conversation: RealtimeConversationConfig?
  /// The last 20 turns of this connection; kept in memory only and dropped when it closes.
  private var history: [LocalChatMessage] = []
  private var replyTask: Task<Void, Never>?
  private var replyGeneration = 0
  private var detection: RealtimeTurnDetection?
  private var vad: SileroVADModel?
  private var whisperModel: WhisperModel?
  private var vadState = SileroVADModel.State()
  private var segmenter = VoiceActivitySegmenter()
  /// Samples received but not yet run through VAD.
  private var pending: [Float] = []
  /// Samples run through VAD so far (the stream position of `pending`'s first sample).
  private var processed = 0
  /// The most recent processed samples, for prefix padding.
  private var recent: [Float] = []
  private var recentStart = 0
  /// The utterance being spoken.
  private var itemNumber = 0
  private var utterance: [Float] = []
  private var utteranceStart = 0
  private var speechEnd: Int?
  private var lastPartialLength = 0
  private var sentText = ""
  private var partialRunning = false
  /// Final decodes run in order; partials never overtake a final.
  private var inferenceTail: Task<Void, Never>?
  /// Every queued or running decode, so a close cancels all of them, not only the last.
  private var inferenceTasks: [Int: Task<Void, Never>] = [:]
  private var nextTaskID = 0
  private var queuedFinals = 0
  private var ended = false

  init(
    socket: EngineWebSocket, model: String, whisper: any LocalWhisperResponding,
    chat: (any LocalModelResponding)? = nil, speech: (any LocalSpeechSynthesisResponding)? = nil
  ) {
    self.socket = socket; self.model = model; self.whisper = whisper; self.chat = chat; self.speech = speech
  }

  private var itemID: String { "item_\(itemNumber)" }

  func start() {
    socket.sendJSON(["type": "session.created", "session": sessionJSON()])
  }

  /// The client closed (or the socket failed): every queued and running decode is cancelled and
  /// pending audio and transcripts are dropped.
  func end() {
    ended = true
    replyTask?.cancel(); replyTask = nil
    for task in inferenceTasks.values { task.cancel() }
    inferenceTasks = [:]
    inferenceTail = nil
    pending = []; utterance = []; recent = []; history = []
  }

  /// Chains `work` after the previous decode and tracks it until it finishes.
  private func enqueue(_ work: @escaping @Sendable (RealtimeTranscriptionSession) async -> Void) {
    let previous = inferenceTail
    let id = nextTaskID
    nextTaskID += 1
    let task = Task { [weak self] in
      await previous?.value
      guard let self, !Task.isCancelled else { return }
      await work(self)
      await self.finished(id)
    }
    inferenceTasks[id] = task
    inferenceTail = task
  }

  private func finished(_ id: Int) { inferenceTasks[id] = nil }

  private func sessionJSON() -> [String: Any] {
    var input: [String: Any] = ["format": ["type": "audio/pcm", "rate": EngineRealtimeTranscription.sampleRate]]
    if let detection { input["turn_detection"] = detection.json }
    var audio: [String: Any] = ["input": input]
    if let conversation {
      audio["output"] = conversation.json
      return ["type": "conversation", "model": model, "chat_model": conversation.chatModel,
        "instructions": conversation.instructions ?? NSNull(), "audio": audio]
    }
    return ["type": "transcription", "model": model, "audio": audio]
  }

  /// Handles one client message; false closes the connection.
  func handle(_ text: String) async -> Bool {
    do {
      guard let data = text.data(using: .utf8), let event = try JSONSerialization.jsonObject(with: data) as? [String: Any],
        let type = event["type"] as? String
      else { throw LocalAPIInputError.invalid("Each message must be a JSON object with a type.") }
      switch type {
      case "session.update":
        let parsed = try RealtimeTurnDetection.parse(update: event, model: model)
        var wanted = try RealtimeConversationConfig.parse(update: event)
        if wanted != nil, (chat == nil || speech == nil) {
          throw LocalAPIInputError.invalid("This engine cannot speak replies; open the session for transcription only.")
        }
        if var spoken = wanted, spoken.voice.isEmpty {
          guard let speech, let voice = await speech.voices().first else {
            throw LocalAPIInputError.invalid("No installed voice is available for spoken replies.")
          }
          spoken = RealtimeConversationConfig(chatModel: spoken.chatModel, instructions: spoken.instructions, voice: voice.id)
          wanted = spoken
        }
        cancelReply()
        conversation = wanted
        whisperModel = try await whisper.whisperModel(path: model)
        vad = try await whisper.vadModel(path: parsed.vadModel)
        detection = parsed
        segmenter = VoiceActivitySegmenter(
          threshold: Float(parsed.threshold), silenceDurationMilliseconds: parsed.silenceDurationMilliseconds)
        socket.sendJSON(["type": "session.updated", "session": sessionJSON()])
      case "input_audio_buffer.append":
        guard detection != nil, vad != nil else {
          throw LocalAPIInputError.invalid("Send session.update with server_vad before audio.")
        }
        guard let encoded = event["audio"] as? String, encoded.utf8.count <= (EngineRealtimeTranscription.maximumAppendBytes + 2) / 3 * 4 + 4,
          let bytes = Data(base64Encoded: encoded), !bytes.isEmpty, bytes.count % 2 == 0,
          bytes.count <= EngineRealtimeTranscription.maximumAppendBytes
        else { throw LocalAPIInputError.invalid("audio must be base64 PCM16 with an even byte count, at most 1 s per message.") }
        try await append(bytes)
      case "input_audio_buffer.clear":
        pending = []
        cancelReply()
      case "response.cancel":
        cancelReply()
      default:
        throw LocalAPIInputError.invalid("Unsupported realtime event \(type.prefix(100)).")
      }
      return true
    } catch {
      let code = error is LocalAPIInputError ? "invalid_request_error" : ((error as? CoreFailure)?.code ?? "server_error")
      socket.sendJSON(["type": "error", "error": ["type": code, "code": code, "message": LocalModelServer.message(for: error)]])
      socket.close(code: 1008, reason: "Realtime session failed.")
      return false
    }
  }

  private func append(_ bytes: Data) async throws {
    guard pending.count + bytes.count / 2 <= EngineRealtimeTranscription.maximumPendingSamples else {
      throw LocalAPIInputError.invalid("Audio arrived faster than it can be processed.")
    }
    bytes.withUnsafeBytes { raw in
      for index in stride(from: 0, to: raw.count, by: 2) {
        let value = Int16(bitPattern: UInt16(raw[index]) | UInt16(raw[index + 1]) << 8)
        pending.append(Float(value) / 32_768)
      }
    }
    try await processWindows()
  }

  private func processWindows() async throws {
    guard let vad, let detection else { return }
    let window = SileroVADModel.windowSamples
    let prefix = detection.prefixPaddingMilliseconds * 16
    while pending.count >= window {
      let samples = pending[0..<window]
      let start = processed, end = processed + window
      let (probability, nextState) = try await vad.predictWindow(samples, state: vadState)
      guard !ended else { return }
      vadState = nextState
      // Keep the last `prefix + window` samples for padding a start.
      recent.append(contentsOf: samples)
      if recent.count > prefix + window {
        let drop = recent.count - (prefix + window)
        recent.removeFirst(drop); recentStart += drop
      }
      if segmenter.speaking { utterance.append(contentsOf: samples) }
      switch segmenter.push(probability: probability, windowStart: start, windowEnd: end) {
      case .started(let sample):
        itemNumber += 1
        let from = max(recentStart, sample - prefix)
        utterance = Array(recent[(from - recentStart)...])
        utteranceStart = from
        lastPartialLength = 0; sentText = ""
        // Barge-in: a new utterance stops the spoken reply in flight.
        cancelReply()
        socket.sendJSON(["type": "input_audio_buffer.speech_started", "audio_start_ms": from / 16, "item_id": itemID])
      case .stopped(let sample):
        let keep = min(utterance.count, max(0, sample - utteranceStart) + EngineRealtimeTranscription.trailingSamples)
        let audio = Array(utterance.prefix(keep))
        utterance = []
        socket.sendJSON(["type": "input_audio_buffer.speech_stopped", "audio_end_ms": sample / 16, "item_id": itemID])
        socket.sendJSON(["type": "input_audio_buffer.committed", "item_id": itemID, "previous_item_id": NSNull()])
        try finalize(audio: audio, item: itemID)
      case nil:
        if segmenter.speaking, utterance.count - lastPartialLength >= EngineRealtimeTranscription.partialIntervalSamples,
          !partialRunning {
          lastPartialLength = utterance.count
          partial(audio: utterance, item: itemID)
        }
      }
      pending.removeFirst(window)
      processed = end
    }
  }

  private func decode(_ audio: [Float]) async throws -> String {
    guard let whisperModel else { return "" }
    let model = whisperModel
    return try await whisper.run {
      try model.transcribe(samples: audio, language: nil, cancelled: { Task.isCancelled }).text
    }
  }

  private func partial(audio: [Float], item: String) {
    partialRunning = true
    enqueue { session in
      let text = try? await session.decode(audio)
      await session.partialFinished(text: text, item: item)
    }
  }

  private func partialFinished(text: String?, item: String) {
    partialRunning = false
    guard !ended, item == itemID, segmenter.speaking, let text, text.hasPrefix(sentText), text.count > sentText.count else { return }
    let delta = String(text.dropFirst(sentText.count))
    sentText = text
    socket.sendJSON(["type": "conversation.item.input_audio_transcription.delta", "item_id": item, "content_index": 0, "delta": delta])
  }

  private func finalize(audio: [Float], item: String) throws {
    guard queuedFinals < EngineRealtimeTranscription.maximumQueuedFinals else {
      throw CoreFailure(code: "busy_service",
        message: "Transcription cannot keep up: \(EngineRealtimeTranscription.maximumQueuedFinals) utterances are waiting.")
    }
    queuedFinals += 1
    enqueue { session in
      do {
        let text = try await session.decode(audio)
        await session.completed(text: text, item: item)
      } catch {
        await session.failed(error)
      }
    }
  }

  private func completed(text: String, item: String) {
    queuedFinals = max(0, queuedFinals - 1)
    guard !ended else { return }
    socket.sendJSON(["type": "conversation.item.input_audio_transcription.completed", "item_id": item, "content_index": 0,
      "transcript": text])
    let transcript = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard conversation != nil, !transcript.isEmpty else { return }
    startReply(to: transcript)
  }

  /// Row 2542: transcription completed, so answer it. The reply's text streams as it is generated and
  /// the answer is then synthesized and sent as PCM chunks. Only the latest reply may write events.
  private func startReply(to transcript: String) {
    guard let conversation, let chat, let speech, !ended else { return }
    cancelReply()
    history.append(LocalChatMessage(role: .user, content: transcript))
    if history.count > 20 { history.removeFirst(history.count - 20) }
    var messages: [LocalChatMessage] = []
    if let instructions = conversation.instructions {
      messages.append(LocalChatMessage(role: .system, content: instructions))
    }
    messages.append(contentsOf: history)
    let generation = replyGeneration
    replyTask = Task { [weak self] in
      guard let self else { return }
      await self.reply(conversation: conversation, chat: chat, speech: speech, messages: messages, generation: generation)
    }
  }

  private func cancelReply() {
    guard replyTask != nil else { replyGeneration += 1; return }
    replyTask?.cancel()
    replyTask = nil
    replyGeneration += 1
    _ = socket.sendJSON(["type": "response.done", "response": ["id": "resp_\(itemNumber)", "status": "cancelled"]])
  }

  private func reply(
    conversation: RealtimeConversationConfig, chat: any LocalModelResponding,
    speech: any LocalSpeechSynthesisResponding, messages: [LocalChatMessage], generation: Int
  ) async {
    let responseID = "resp_\(itemNumber)"
    func current() -> Bool { !ended && generation == replyGeneration }
    guard current() else { return }
    _ = socket.sendJSON(["type": "response.created", "response": ["id": responseID, "status": "in_progress"]])
    var answer = ""
    do {
      let started = try await chat.stream(model: conversation.chatModel, messages: messages, maxTokens: 512, temperature: 0.7)
      for try await event in started.events {
        guard current() else { started.cancel(); return }
        switch event {
        case .text(let delta):
          guard !delta.isEmpty else { continue }
          answer += delta
          _ = socket.sendJSON(["type": "response.audio_transcript.delta", "response_id": responseID,
            "item_id": "assistant_\(itemNumber)", "output_index": 0, "content_index": 0, "delta": delta])
        case .completion(let completion):
          if answer.isEmpty { answer = completion.text }
        default: continue
        }
      }
      guard current() else { return }
      guard !answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        _ = socket.sendJSON(["type": "response.done", "response": ["id": responseID, "status": "failed",
          "status_details": ["error": ["code": "provider_failure", "message": "The model returned no answer."]]]])
        return
      }
      _ = socket.sendJSON(["type": "response.audio_transcript.done", "response_id": responseID,
        "item_id": "assistant_\(itemNumber)", "output_index": 0, "content_index": 0, "transcript": answer])
      let body = try JSONSerialization.data(withJSONObject: [
        "model": "tts-1", "input": answer, "voice": conversation.voice, "response_format": "pcm",
      ])
      let request = try LocalSpeechSynthesisRequest(body: body)
      let audio = try await speech.synthesize(request)
      guard current() else { return }
      // 100 ms of 24 kHz mono signed 16-bit PCM per event, so a client can start playback before the
      // whole answer exists.
      let chunkBytes = RealtimeConversationConfig.sampleRate / 10 * 2
      var offset = 0
      while offset < audio.pcm.count {
        guard current() else { return }
        let end = min(audio.pcm.count, offset + chunkBytes)
        let chunk = audio.pcm.subdata(in: offset..<end)
        _ = socket.sendJSON(["type": "response.audio.delta", "response_id": responseID,
          "item_id": "assistant_\(itemNumber)", "output_index": 0, "content_index": 0,
          "format": ["type": "audio/pcm", "rate": RealtimeConversationConfig.sampleRate],
          "audio": chunk.base64EncodedString()])
        offset = end
      }
      _ = socket.sendJSON(["type": "response.audio.done", "response_id": responseID,
        "item_id": "assistant_\(itemNumber)", "output_index": 0, "content_index": 0])
      history.append(LocalChatMessage(role: .assistant, content: answer))
      if history.count > 20 { history.removeFirst(history.count - 20) }
      _ = socket.sendJSON(["type": "response.done", "response": ["id": responseID, "status": "completed",
        "output": [["type": "message", "role": "assistant", "content": [["type": "audio", "transcript": answer]]]]]])
    } catch {
      guard current(), !(error is CancellationError) else { return }
      _ = socket.sendJSON(["type": "error", "error": ["type": "server_error",
        "code": (error as? CoreFailure)?.code ?? "server_error", "message": LocalModelServer.message(for: error)]])
      _ = socket.sendJSON(["type": "response.done", "response": ["id": responseID, "status": "failed"]])
    }
  }

  private func failed(_ error: Error) {
    queuedFinals = max(0, queuedFinals - 1)
    guard !ended, !(error is CancellationError) else { return }
    ended = true
    socket.sendJSON(["type": "error", "error": ["type": "server_error", "code": (error as? CoreFailure)?.code ?? "server_error",
      "message": LocalModelServer.message(for: error)]])
    socket.close(code: 1011, reason: "Transcription failed.")
    socket.shutdown()
  }
}
