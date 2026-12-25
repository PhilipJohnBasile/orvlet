// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// One diarized recording as the engine reports it.
struct SpeakerDiarizationReport: Sendable {
  struct Speaker: Sendable {
    let index: Int
    let speakingSeconds: Double
    /// How many turns this speaker takes (row 2633's per-speaker talk time and turn counts).
    let turnCount: Int
    let suggestion: LocalVoiceprintSuggestion?
    /// Every saved voiceprint's distance, nearest first. IDs and numbers only: a name appears only in
    /// `suggestion`, so nothing below the threshold reads as an identification.
    let candidates: [LocalVoiceprintSuggestion]
    var id: String { "speaker_\(index)" }
  }
  /// Refers to this recording's voiceprints, which the engine keeps in memory for a short time so the
  /// user can save one. Never a file name or path.
  let diarizationID: String
  let duration: Double
  let turns: [SpeakerTurn]
  let speakers: [Speaker]
  /// Seconds during which two or more speakers talk at once.
  let overlapSeconds: Double
  /// False when the voiceprint file is unreadable, so no identity could be suggested.
  let suggestionsAvailable: Bool

  var json: [String: Any] {
    [
      "object": "audio.diarization", "id": diarizationID, "model": SpeakerDiarizationModel.modelID,
      "duration": duration, "overlap_seconds": overlapSeconds, "suggestions_available": suggestionsAvailable,
      "speakers": speakers.map { speaker -> [String: Any] in
        var object: [String: Any] = ["id": speaker.id, "speaking_seconds": speaker.speakingSeconds, "turn_count": speaker.turnCount]
        if let suggestion = speaker.suggestion {
          object["suggestion"] = ["voiceprint_id": suggestion.profileID.uuidString.lowercased(), "name": suggestion.displayName,
            "distance": Double(suggestion.distance), "maximum_distance": Double(SpeakerVoiceprintMatching.maximumDistance)]
        } else {
          object["suggestion"] = NSNull()
        }
        object["candidates"] = speaker.candidates.map {
          ["voiceprint_id": $0.profileID.uuidString.lowercased(), "distance": Double($0.distance)] as [String: Any]
        }
        return object
      },
      "segments": turns.map { ["start": $0.start, "end": $0.end, "speaker": "speaker_\($0.speaker)"] },
    ]
  }

  /// NIST RTTM lines (`SPEAKER <file> 1 <start> <duration> <NA> <NA> <speaker> <NA> <NA>`).
  func rttm(file: String = "audio") -> String {
    turns.map { String(format: "SPEAKER %@ 1 %.3f %.3f <NA> <NA> speaker_%d <NA> <NA>", file, $0.start, $0.end - $0.start, $0.speaker) }
      .joined(separator: "\n") + (turns.isEmpty ? "" : "\n")
  }

  /// Total seconds covered by two or more turns.
  static func overlap(_ turns: [SpeakerTurn]) -> Double {
    var events: [(time: Double, delta: Int)] = []
    for turn in turns { events.append((turn.start, 1)); events.append((turn.end, -1)) }
    events.sort { $0.time == $1.time ? $0.delta < $1.delta : $0.time < $1.time }
    var active = 0, last = 0.0, total = 0.0
    for event in events {
      if active >= 2 { total += event.time - last }
      active += event.delta
      last = event.time
    }
    return total
  }
}

/// The engine's speaker diarization (specs/speakerkit-voiceprint-diarization-v153-row-1190.md): its
/// installation, one loaded SpeakerKit pipeline and the voiceprint store. Requests are admitted by
/// `EngineSpeechHost`, one speech job at a time; this actor never downloads for a request.
actor EngineSpeakerDiarization {
  nonisolated let installer: SpeakerDiarizationInstaller
  nonisolated let voiceprints: SpeakerVoiceprintStore
  private let loader: SpeakerDiarizerLoader
  private let decode: @Sendable (URL) throws -> (samples: [Float], duration: Double)
  private var loaded: (installedAt: Double, diarizer: any SpeakerDiarizing)?
  private(set) var loads = 0
  /// Recent recordings' centroids by diarization ID, oldest first. Memory only.
  private var recent: [(id: String, expires: Date, centroids: [Int: [Float]])] = []
  static let recentLimit = 8
  static let recentLifetime: TimeInterval = 30 * 60

  init(installer: SpeakerDiarizationInstaller, voiceprints: SpeakerVoiceprintStore,
    loader: @escaping SpeakerDiarizerLoader = { try await SpeakerKitSpeakerDiarizer.load(folder: $0) },
    decode: @escaping @Sendable (URL) throws -> (samples: [Float], duration: Double) = { try WhisperAudio.decodeMono16k(file: $0) }) {
    self.installer = installer
    self.voiceprints = voiceprints
    self.loader = loader
    self.decode = decode
  }

  static func make(options: EngineOptions) -> EngineSpeakerDiarization {
    let state = options.stateDirectory.map { URL(fileURLWithPath: $0, isDirectory: true) }
    let client = HubClient(network: options.network ?? HubNetworkOptions())
    return EngineSpeakerDiarization(
      installer: SpeakerDiarizationInstaller(stateDirectory: state, source: HubNeuralSpeechFileSource(client: client)),
      voiceprints: SpeakerVoiceprintStore(stateDirectory: state))
  }

  var isLoaded: Bool { loaded != nil }

  /// Diarizes one staged recording and suggests saved identities. Throws
  /// `diarization_model_unavailable`, without network access, when the model is not installed.
  func diarize(file: URL, speakers: Int?, exclusive: Bool, now: Date = Date()) async throws -> SpeakerDiarizationReport {
    let installed = try await installer.installedFolder()
    let (samples, duration) = try decode(file)
    try Task.checkCancellation()
    let diarizer: any SpeakerDiarizing
    if let loaded, loaded.installedAt == installed.manifest.installedAt {
      diarizer = loaded.diarizer
    } else {
      loaded = nil
      diarizer = try await loader(installed.folder)
      loads += 1
      loaded = (installed.manifest.installedAt, diarizer)
    }
    try Task.checkCancellation()
    let output = try await diarizer.diarize(samples: samples, speakers: speakers, exclusive: exclusive)
    try Task.checkCancellation()
    let turns = output.turns.map { SpeakerTurn(start: max(0, $0.start), end: min(duration, $0.end), speaker: $0.speaker) }
      .filter { $0.end > $0.start }
      .sorted { ($0.start, $0.speaker) < ($1.start, $1.speaker) }
    let state = await voiceprints.state()
    let registry: LocalVoiceprintRegistry
    if case .ready(let ready) = state { registry = ready } else { registry = LocalVoiceprintRegistry() }
    let indices = Set(turns.map(\.speaker)).union(output.centroids.keys).sorted()
    let speakers = indices.map { index in
      let own = turns.filter { $0.speaker == index }
      return SpeakerDiarizationReport.Speaker(index: index,
        speakingSeconds: own.reduce(0) { $0 + $1.end - $1.start },
        turnCount: own.count,
        suggestion: output.centroids[index].flatMap {
          try? registry.suggestion(for: $0, maximumDistance: SpeakerVoiceprintMatching.maximumDistance,
            minimumSeparation: SpeakerVoiceprintMatching.minimumSeparation)
        },
        candidates: output.centroids[index].flatMap { try? registry.distances(for: $0) } ?? [])
    }
    let id = "diar_" + UUID().uuidString.lowercased()
    remember(id: id, centroids: output.centroids, now: now)
    var ready = false
    if case .ready = state { ready = true }
    return SpeakerDiarizationReport(diarizationID: id, duration: duration, turns: turns, speakers: speakers,
      overlapSeconds: SpeakerDiarizationReport.overlap(turns), suggestionsAvailable: ready)
  }

  /// Saves one detected speaker of a recent recording as a named voiceprint, after the user confirmed
  /// that this person consented.
  func enroll(diarizationID: String, speaker: String, name: String, consentPerson: String, now: Date = Date()) async throws -> LocalVoiceprintProfile {
    prune(now: now)
    guard let entry = recent.first(where: { $0.id == diarizationID }) else {
      throw CoreFailure(code: "not_found", message: "This diarization result has expired. Diarize the recording again to save a voiceprint.")
    }
    guard speaker.hasPrefix("speaker_"), let index = Int(speaker.dropFirst("speaker_".count)),
      let centroid = entry.centroids[index] else {
      throw CoreFailure(code: "invalid_input", message: "\(speaker) has no voiceprint in this recording.")
    }
    return try await voiceprints.enroll(name: name, consentPerson: consentPerson, centroid: centroid, now: now)
  }

  /// Deletes one voiceprint and forgets every in-memory recording voiceprint, so nothing derived from
  /// a deleted person's voice stays in the engine.
  func removeVoiceprint(id: UUID) async throws {
    try await voiceprints.remove(id: id)
    recent.removeAll()
  }

  func removeAllVoiceprints() async throws {
    try await voiceprints.removeAll()
    recent.removeAll()
  }

  /// Unloads the model, then deletes its installed files. Voiceprints are kept.
  func removeModel() async throws -> SpeakerDiarizationInstaller.Status {
    loaded = nil
    return try await installer.remove()
  }

  func unload() { loaded = nil }

  var recentCount: Int { recent.count }

  private func remember(id: String, centroids: [Int: [Float]], now: Date) {
    prune(now: now)
    recent.append((id, now.addingTimeInterval(Self.recentLifetime), centroids))
    if recent.count > Self.recentLimit { recent.removeFirst(recent.count - Self.recentLimit) }
  }

  private func prune(now: Date) { recent.removeAll { $0.expires <= now } }
}
