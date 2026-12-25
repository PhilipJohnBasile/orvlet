// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import ArgmaxCore
import Foundation
import SpeakerKit

/// One speaker turn in a recording, in seconds. Overlapping speech yields overlapping turns of
/// different speakers unless exclusive output was requested.
struct SpeakerTurn: Sendable, Equatable {
  let start: Double
  let end: Double
  let speaker: Int
}

/// What a diarizer returns for one recording: turns, and one centroid voiceprint per speaker.
struct SpeakerDiarizationOutput: Sendable {
  let turns: [SpeakerTurn]
  let centroids: [Int: [Float]]
}

/// A loaded diarization model. The engine uses SpeakerKit; tests use a fake.
protocol SpeakerDiarizing: Sendable {
  /// - Parameters:
  ///   - samples: 16 kHz mono.
  ///   - speakers: an exact speaker count when the caller knows it.
  ///   - exclusive: one speaker per instant (no overlapping turns).
  func diarize(samples: [Float], speakers: Int?, exclusive: Bool) async throws -> SpeakerDiarizationOutput
}

typealias SpeakerDiarizerLoader = @Sendable (_ folder: URL) async throws -> any SpeakerDiarizing

/// Argmax's SpeakerKit (MIT) pyannote pipeline on Core ML, loaded from Orvlet's installed folder
/// with downloading disabled, so diarization never contacts the network.
final class SpeakerKitSpeakerDiarizer: SpeakerDiarizing, @unchecked Sendable {
  private let diarizer: SpeakerKitDiarizer

  private init(diarizer: SpeakerKitDiarizer) { self.diarizer = diarizer }

  static func load(folder: URL) async throws -> SpeakerKitSpeakerDiarizer {
    let config = PyannoteConfig(modelFolder: folder.path, download: false, load: false, verbose: false)
    let variant = { (folder: String) in SpeakerDiarizationModel.components.first { $0.folder == folder }!.variant }
    let diarizer = SpeakerKitDiarizer.pyannote(config: config,
      segmenterModelInfo: .segmenter(variant: variant("speaker_segmenter")),
      embedderModelInfo: .embedder(variant: variant("speaker_embedder")),
      pldaModelInfo: .plda())
    do {
      try await diarizer.ensureModelsLoaded()
    } catch {
      throw CoreFailure(code: "diarization_load",
        message: "The speaker diarization model could not be loaded: \(String(describing: error).prefix(500)). Remove and download it again if this repeats.")
    }
    return SpeakerKitSpeakerDiarizer(diarizer: diarizer)
  }

  func diarize(samples: [Float], speakers: Int?, exclusive: Bool) async throws -> SpeakerDiarizationOutput {
    let options = PyannoteDiarizationOptions(numberOfSpeakers: speakers, useExclusiveReconciliation: exclusive)
    let result: DiarizationResult
    do {
      result = try await diarizer.diarize(audioArray: samples, options: options, progressCallback: nil)
    } catch {
      if error is CancellationError || Task.isCancelled { throw CancellationError() }
      throw CoreFailure(code: "diarization_failed", message: "Speaker diarization failed: \(String(describing: error).prefix(500))")
    }
    try Task.checkCancellation()
    let turns = result.segments.compactMap { segment -> SpeakerTurn? in
      guard let id = segment.speaker.speakerId, segment.endTime > segment.startTime else { return nil }
      return SpeakerTurn(start: Double(segment.startTime), end: Double(segment.endTime), speaker: id)
    }
    return SpeakerDiarizationOutput(turns: turns, centroids: result.speakerCentroidEmbeddings)
  }
}
