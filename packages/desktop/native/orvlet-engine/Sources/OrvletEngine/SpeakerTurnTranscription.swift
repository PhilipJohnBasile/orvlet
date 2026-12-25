// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Speaker-attributed transcription with a local Whisper checkpoint, which reports no word timings
/// (specs/speakerkit-voiceprint-diarization-v153-row-1190.md, "Transcription with speakers"). The
/// recording is diarized with one speaker per instant; consecutive turns of one speaker are joined
/// into runs, and each run's audio is transcribed on its own, so every segment's speaker comes from
/// the diarization and never from the words.
enum SpeakerTurnTranscription {
  /// One Whisper window: a longer run is split into consecutive pieces of at most this length.
  static let maximumRunSeconds = 30.0
  /// Turns of one speaker separated by at most this pause form one run.
  static let joinGapSeconds = 1.0
  /// Shorter runs are not transcribed: Whisper invents words for fragments this short.
  static let minimumRunSeconds = 0.4
  static let sampleRate = 16_000

  struct Run: Sendable, Equatable {
    let start: Double
    let end: Double
    let speaker: Int
  }

  /// Runs in time order from exclusive turns, clipped to the recording.
  static func runs(turns: [SpeakerTurn], duration: Double) -> [Run] {
    var joined: [Run] = []
    for turn in turns.sorted(by: { ($0.start, $0.speaker) < ($1.start, $1.speaker) }) {
      let start = max(0, turn.start), end = min(duration, turn.end)
      guard end > start else { continue }
      if let last = joined.last, last.speaker == turn.speaker, start - last.end <= joinGapSeconds,
        max(end, last.end) - last.start <= maximumRunSeconds {
        joined[joined.count - 1] = Run(start: last.start, end: max(end, last.end), speaker: last.speaker)
      } else {
        joined.append(Run(start: start, end: end, speaker: turn.speaker))
      }
    }
    var pieces: [Run] = []
    for run in joined {
      var start = run.start
      while run.end - start > maximumRunSeconds {
        pieces.append(Run(start: start, end: start + maximumRunSeconds, speaker: run.speaker))
        start += maximumRunSeconds
      }
      pieces.append(Run(start: start, end: run.end, speaker: run.speaker))
    }
    return pieces.filter { $0.end - $0.start >= minimumRunSeconds }
  }

  /// The sample range of a run in 16 kHz mono audio, clamped to the samples present.
  static func sampleRange(_ run: Run, count: Int) -> Range<Int> {
    let lower = min(count, max(0, Int((run.start * Double(sampleRate)).rounded(.down))))
    let upper = min(count, max(lower, Int((run.end * Double(sampleRate)).rounded(.up))))
    return lower..<upper
  }

  /// Transcribes each run with `recognize` (samples and the language so far → text and detected
  /// language). The first detected language is kept for later runs. Runs with no recognized words
  /// are omitted.
  static func transcribe(runs: [Run], samples: [Float], language: String?, cancelled: () -> Bool,
    onSegment: (SpeakerTranscriptSegment) -> Void = { _ in },
    recognize: ([Float], String?) throws -> (text: String, language: String?)) throws
    -> (segments: [SpeakerTranscriptSegment], language: String?) {
    var detected = language
    var segments: [SpeakerTranscriptSegment] = []
    for run in runs {
      if cancelled() { throw CancellationError() }
      let range = sampleRange(run, count: samples.count)
      guard !range.isEmpty else { continue }
      let result = try recognize(Array(samples[range]), detected)
      if detected == nil { detected = result.language }
      let text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !text.isEmpty else { continue }
      let segment = SpeakerTranscriptSegment(start: run.start, end: run.end, speaker: run.speaker, text: text)
      segments.append(segment)
      onSegment(segment)
    }
    return (segments, detected)
  }

  /// Diarizes `file` (exclusive turns), then transcribes every speaker run with the Whisper
  /// checkpoint at `model` inside one Whisper model turn.
  static func whisper(file: URL, model: String, language: String?, speakers: Int?,
    diarization: any SpeakerDiarizationResponding, whisper: any LocalWhisperResponding,
    onDiarized: (SpeakerDiarizationReport) -> Void = { _ in }, onSegment: @escaping @Sendable (SpeakerTranscriptSegment) -> Void = { _ in }) async throws
    -> (transcript: LocalTranscript, report: SpeakerDiarizationReport, segments: [SpeakerTranscriptSegment],
        words: [LocalTranscriptWord]) {
    let report = try await diarization.diarize(file: file, speakers: speakers, exclusive: true)
    try Task.checkCancellation()
    onDiarized(report)
    let checkpoint = try await whisper.whisperModel(path: model)
    let (samples, duration) = try WhisperAudio.decodeMono16k(file: file)
    let runs = runs(turns: report.turns, duration: duration)
    let code = EngineWhisperHost.languageCode(language)
    let result = try await whisper.run {
      try transcribe(runs: runs, samples: samples, language: code, cancelled: { Task.isCancelled }, onSegment: onSegment) { slice, current in
        try checkpoint.transcribe(samples: slice, language: current, cancelled: { Task.isCancelled })
      }
    }
    try Task.checkCancellation()
    let text = result.segments.map(\.text).joined(separator: " ")
    // Whisper speaker runs carry segment ranges, not word ranges: the response's cues come from the
    // segments and words stay empty rather than being given invented timings.
    return (LocalTranscript(text: text, duration: duration, language: result.language ?? code ?? ""), report, result.segments, [])
  }
}
