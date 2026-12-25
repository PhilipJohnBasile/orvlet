// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Serves `/v1/audio/transcriptions`, `/v1/audio/alignments`, `/v1/audio/speech` and `/v1/audio/voices`
/// (specs/orvlet-engine.md, "Voice"). Speech jobs take turns among themselves in arrival order,
/// independently of chat requests. Explicit Qwen recognition and neural speech take the same
/// speech queue; Qwen also takes the engine's existing model turn.
actor EngineSpeechHost: LocalTranscriptionResponding, LocalSpeechSynthesisResponding, SpeakerDiarizationResponding {
  private let transcriber: AppleSpeechTranscriber
  private var gate = EngineTurnGate()
  private(set) var served = 0
  private let neural: EngineNeuralSpeech?
  private let qwen: (any LocalQwenASRResponding)?
  private let diarization: EngineSpeakerDiarization?
  private var allowPersonalVoice: Bool

  init(transcriber: AppleSpeechTranscriber = AppleSpeechTranscriber(), neural: EngineNeuralSpeech? = nil,
    qwen: (any LocalQwenASRResponding)? = nil, diarization: EngineSpeakerDiarization? = nil,
    allowPersonalVoice: Bool = false) {
    self.transcriber = transcriber
    self.neural = neural
    self.qwen = qwen
    self.diarization = diarization
    self.allowPersonalVoice = allowPersonalVoice
  }

  func setAllowPersonalVoice(_ allow: Bool) {
    allowPersonalVoice = allow
  }

  func personalVoiceAuthorization() async -> String {
    NativeSpeechSynthesis.personalVoiceAuthorizationState().rawValue
  }

  func requestPersonalVoiceAuthorization() async -> String {
    await NativeSpeechSynthesis.requestPersonalVoiceAuthorization().rawValue
  }

  func neuralSpeech() async -> EngineNeuralSpeech? { neural }

  private func acquire() async throws {
    try Task.checkCancellation()
    let cancellation = EngineTurnWaiterCancellation()
    // A single priority preserves the speech queue's FIFO contract.
    if !gate.tryEnter(shared: false, priority: .interactive) {
      guard gate.waiters.count < 16 else {
        throw CoreFailure(code: "resource_pressure", message: "The speech queue is full. Retry after a job finishes.")
      }
      await withTaskCancellationHandler {
        await withCheckedContinuation { continuation in
          if Task.isCancelled { cancellation.markRemovedBeforeAdmission(); continuation.resume(); return }
          let id = gate.enqueue(priority: .interactive, shared: false, now: .now, continuation: continuation)
          if cancellation.install(id) { cancelWaiter(id, state: cancellation) }
          for waiter in gate.admit(now: .now) { waiter.resume() }
        }
      } onCancel: {
        if let id = cancellation.requestCancellation() {
          Task { await self.cancelWaiter(id, state: cancellation) }
        }
      }
    }
    if Task.isCancelled {
      if !cancellation.wasRemovedBeforeAdmission { release() }
      throw CancellationError()
    }
  }

  private func cancelWaiter(_ id: UInt64, state: EngineTurnWaiterCancellation) {
    let result = gate.cancelWaiter(id, now: .now)
    guard let removed = result.removed else { return }
    state.markRemovedBeforeAdmission()
    removed.resume()
    for waiter in result.resumed { waiter.resume() }
  }

  private func release() {
    for waiter in gate.leave(shared: false, now: .now) { waiter.resume() }
  }

  // MARK: LocalTranscriptionResponding

  func transcriptionModel() async -> String? { AppleSpeechTranscriber.modelID }

  func supportsTranscriptionModel(_ model: String) async -> Bool {
    model == AppleSpeechTranscriber.modelID || (model.hasPrefix(EngineQwenASR.prefix) && qwen != nil)
  }

  func transcribe(file: URL, model: String, language: String?) async throws -> LocalTranscript {
    if model == AppleSpeechTranscriber.modelID { return try await transcribe(file: file, language: language) }
    guard model.hasPrefix(EngineQwenASR.prefix), let qwen else {
      throw CoreFailure(code: "model_not_found", message: "The requested transcription model is unavailable.")
    }
    try await acquire()
    defer { release() }
    let result = try await qwen.transcribe(file: file, model: model, language: language)
    served += 1
    return result
  }

  func transcribe(file: URL, language: String?) async throws -> LocalTranscript {
    try await acquire()
    defer { release() }
    let result = try await transcriber.transcribe(file: file, language: language)
    served += 1
    return result
  }

  /// On-device word timings (row 2647). Qwen3-ASR has no timing path on this Mac: its words keep
  /// null ranges and there are no cues, so subtitle export refuses instead of guessing.
  func transcribeTimed(file: URL, model: String, language: String?) async throws -> LocalTimedTranscript {
    if model == AppleSpeechTranscriber.modelID {
      try await acquire()
      defer { release() }
      let timed = try await transcriber.timedWords(file: file, language: language)
      let words = timed.words.map { LocalTranscriptWord(text: $0.text, start: $0.start, end: $0.end) }
      served += 1
      let text = words.map(\.text).joined(separator: " ")
      let cues = TranscriptCues.from(words: words) ?? []
      return LocalTimedTranscript(transcript: LocalTranscript(text: text, duration: timed.duration, language: timed.language),
        words: words, cues: cues)
    }
    guard model.hasPrefix(EngineQwenASR.prefix), let qwen else {
      throw CoreFailure(code: "model_not_found", message: "The requested transcription model is unavailable.")
    }
    try await acquire()
    defer { release() }
    let result = try await qwen.transcribe(file: file, model: model, language: language)
    served += 1
    let words = result.text.split(whereSeparator: \.isWhitespace).map {
      LocalTranscriptWord(text: String($0), start: nil, end: nil)
    }
    return LocalTimedTranscript(transcript: result, words: words, cues: [])
  }

  func align(file: URL, transcript: String, language: String?) async throws -> SpeechTranscriptAlignmentResult {
    try await acquire()
    defer { release() }
    let result = try await transcriber.align(file: file, transcript: transcript, language: language)
    served += 1
    return result
  }

  // MARK: LocalSpeechSynthesisResponding

  func voices() async -> [NativeSpeechVoice] {
    let allowPersonal = allowPersonalVoice
    return await MainActor.run { NativeSpeechVoice.catalog(allowPersonalVoice: allowPersonal) }
  }

  func synthesize(_ request: LocalSpeechSynthesisRequest) async throws -> NativeSpeechAudio {
    try await acquire()
    defer { release() }
    if let controls = request.neural {
      guard let neural else {
        throw NeuralSpeechModel.unavailable("This Orvlet Engine has no neural speech model.")
      }
      let audio = try await neural.synthesize(text: request.input, voice: request.voice,
        language: request.language ?? "english", controls: controls)
      served += 1
      return audio
    }
    let audio = try await NativeSpeechSynthesis.render(
      text: request.input, voiceID: request.voice, rate: request.rate, pitchMultiplier: request.pitchMultiplier,
      allowPersonalVoice: allowPersonalVoice)
    served += 1
    return audio
  }

  func synthesizeStream(_ request: LocalSpeechSynthesisRequest,
    onChunk: @escaping @Sendable (Data) -> Void) async throws -> NativeSpeechAudio {
    try await acquire()
    defer { release() }
    if let controls = request.neural {
      guard let neural else {
        throw NeuralSpeechModel.unavailable("This Orvlet Engine has no neural speech model.")
      }
      // TTSKit has no per-chunk callback: generate, then hand the audio over in bounded chunks.
      let audio = try await neural.synthesize(text: request.input, voice: request.voice,
        language: request.language ?? "english", controls: controls)
      for start in stride(from: 0, to: audio.pcm.count, by: 16_384) {
        onChunk(audio.pcm.subdata(in: start ..< min(start + 16_384, audio.pcm.count)))
      }
      served += 1
      return audio
    }
    let audio = try await NativeSpeechSynthesis.render(
      text: request.input, voiceID: request.voice, rate: request.rate, pitchMultiplier: request.pitchMultiplier,
      allowPersonalVoice: allowPersonalVoice, onChunk: onChunk)
    served += 1
    return audio
  }

  // MARK: SpeakerDiarizationResponding (specs/speakerkit-voiceprint-diarization-v153-row-1190.md)
  func speakerDiarization() async -> EngineSpeakerDiarization? { diarization }

  private func requireDiarization() throws -> EngineSpeakerDiarization {
    guard let diarization else { throw SpeakerDiarizationModel.unavailable("This Orvlet Engine has no speaker diarization.") }
    return diarization
  }

  func diarize(file: URL, speakers: Int?, exclusive: Bool) async throws -> SpeakerDiarizationReport {
    let diarization = try requireDiarization()
    try await acquire()
    defer { release() }
    let report = try await diarization.diarize(file: file, speakers: speakers, exclusive: exclusive)
    served += 1
    return report
  }

  /// Diarizes, then transcribes with on-device word timings and assigns each word to the speaker
  /// whose turn overlaps it most. Words without timing or without an overlapping turn stay unassigned.
  func transcribeWithSpeakers(file: URL, language: String?, speakers: Int?, exclusive: Bool) async throws
    -> (transcript: LocalTranscript, report: SpeakerDiarizationReport, segments: [SpeakerTranscriptSegment],
        words: [LocalTranscriptWord]) {
    let diarization = try requireDiarization()
    try await acquire()
    defer { release() }
    let report = try await diarization.diarize(file: file, speakers: speakers, exclusive: exclusive)
    let timed = try await transcriber.timedWords(file: file, language: language)
    try Task.checkCancellation()
    served += 1
    let text = timed.words.map(\.text).joined(separator: " ")
    let words = SpeakerTranscriptSegment.attribute(words: timed.words, turns: report.turns)
    return (LocalTranscript(text: text, duration: timed.duration, language: timed.language), report,
      SpeakerTranscriptSegment.assign(words: timed.words, turns: report.turns), words)
  }

  func enrollVoiceprint(diarizationID: String, speaker: String, name: String, consentPerson: String) async throws -> LocalVoiceprintProfile {
    let diarization = try requireDiarization()
    try await acquire()
    defer { release() }
    return try await diarization.enroll(diarizationID: diarizationID, speaker: speaker, name: name, consentPerson: consentPerson)
  }

  func renameVoiceprint(id: UUID, name: String) async throws -> LocalVoiceprintProfile {
    let diarization = try requireDiarization()
    try await acquire()
    defer { release() }
    return try await diarization.voiceprints.rename(id: id, to: name)
  }

  func removeVoiceprint(id: UUID) async throws {
    let diarization = try requireDiarization()
    try await acquire()
    defer { release() }
    try await diarization.removeVoiceprint(id: id)
  }

  func removeAllVoiceprints() async throws {
    let diarization = try requireDiarization()
    try await acquire()
    defer { release() }
    try await diarization.removeAllVoiceprints()
  }
}

/// A run of consecutive transcript words attributed to one speaker, or to none.
struct SpeakerTranscriptSegment: Sendable, Equatable {
  let start: Double?
  let end: Double?
  let speaker: Int?
  let text: String

  var json: [String: Any] {
    ["start": start.map { $0 as Any } ?? NSNull(), "end": end.map { $0 as Any } ?? NSNull(),
      "speaker": speaker.map { "speaker_\($0)" as Any } ?? NSNull(), "text": text]
  }

  static func speaker(start: Double, end: Double, turns: [SpeakerTurn]) -> Int? {
    var best: (speaker: Int, overlap: Double)?
    for turn in turns {
      let overlap = min(end, turn.end) - max(start, turn.start)
      if overlap > 0, overlap > (best?.overlap ?? 0) { best = (turn.speaker, overlap) }
    }
    return best?.speaker
  }

  /// The same word list with each timed word's most-overlapping speaker (row 2647).
  static func attribute(words: [SpeechTranscriptAlignment.RecognizedWord], turns: [SpeakerTurn]) -> [LocalTranscriptWord] {
    words.map { word in
      var spoken: Int?
      if let start = word.start, let end = word.end { spoken = Self.speaker(start: start, end: end, turns: turns) }
      return LocalTranscriptWord(text: word.text, start: word.start, end: word.end, speaker: spoken)
    }
  }

  static func assign(words: [SpeechTranscriptAlignment.RecognizedWord], turns: [SpeakerTurn]) -> [SpeakerTranscriptSegment] {
    var segments: [SpeakerTranscriptSegment] = []
    var current: (start: Double?, end: Double?, speaker: Int?, words: [String], timed: Bool)?
    for word in words {
      let timed = word.start != nil && word.end != nil
      let speaker = timed ? Self.speaker(start: word.start!, end: word.end!, turns: turns) : nil
      if let open = current, open.speaker == speaker, open.timed == timed {
        current = (open.start, word.end ?? open.end, speaker, open.words + [word.text], timed)
      } else {
        if let open = current {
          segments.append(SpeakerTranscriptSegment(start: open.start, end: open.end, speaker: open.speaker, text: open.words.joined(separator: " ")))
        }
        current = (word.start, word.end, speaker, [word.text], timed)
      }
    }
    if let open = current {
      segments.append(SpeakerTranscriptSegment(start: open.start, end: open.end, speaker: open.speaker, text: open.words.joined(separator: " ")))
    }
    return segments
  }
}
