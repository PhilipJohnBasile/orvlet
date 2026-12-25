// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The engine side of speaker diarization. `EngineSpeechHost` implements it so diarization and
/// voiceprint changes take the speech queue like every other speech job.
protocol SpeakerDiarizationResponding: Sendable {
  func speakerDiarization() async -> EngineSpeakerDiarization?
  func diarize(file: URL, speakers: Int?, exclusive: Bool) async throws -> SpeakerDiarizationReport
  func transcribeWithSpeakers(file: URL, language: String?, speakers: Int?, exclusive: Bool) async throws
    -> (transcript: LocalTranscript, report: SpeakerDiarizationReport, segments: [SpeakerTranscriptSegment],
        words: [LocalTranscriptWord])
  func enrollVoiceprint(diarizationID: String, speaker: String, name: String, consentPerson: String) async throws -> LocalVoiceprintProfile
  func renameVoiceprint(id: UUID, name: String) async throws -> LocalVoiceprintProfile
  func removeVoiceprint(id: UUID) async throws
  func removeAllVoiceprints() async throws
}

/// A `/v1/audio/diarizations` upload: one audio file plus optional `speakers`, `exclusive`,
/// `response_format` (`json` or `rttm`) and `stream` (server-sent speaker events, row 2633).
struct SpeakerDiarizationRequest: Sendable {
  static let maximumBodyBytes = LocalAudioUpload.defaultMaximumBodyBytes
  let speakers: Int?
  let exclusive: Bool
  let format: String
  /// With `stream=true` the reply is an event stream: each speaker's talk time and turn count, then
  /// the same report the blocking reply returns.
  let stream: Bool
  private let upload: LocalAudioUpload

  init(body: Data, contentType: String?) throws {
    let parsed = try LocalAudioUpload.parse(body: body, contentType: contentType,
      fieldByteLimits: ["speakers": 16, "exclusive": 16, "response_format": 16, "stream": 16],
      sizeMessage: "Send a multipart audio upload up to 25 MiB.",
      unsupportedFieldMessage: "Unsupported, duplicate or unnamed diarization field. Use file, speakers, exclusive, response_format and stream.")
    func string(_ key: String) throws -> String? {
      try parsed.upload.textField(key, in: parsed.fields)?.trimmingCharacters(in: .whitespaces)
    }
    if let value = try string("speakers"), !value.isEmpty {
      guard let count = Int(value), (1...20).contains(count) else {
        throw LocalAPIInputError.invalid("speakers must be a whole number from 1 to 20.")
      }
      speakers = count
    } else {
      speakers = nil
    }
    switch try string("exclusive") ?? "false" {
    case "true": exclusive = true
    case "false", "": exclusive = false
    default: throw LocalAPIInputError.invalid("exclusive must be true or false.")
    }
    format = try string("response_format") ?? "json"
    guard ["json", "rttm"].contains(format) else { throw LocalAPIInputError.invalid("Use json or rttm.") }
    switch try string("stream") ?? "false" {
    case "true": stream = true
    case "false", "": stream = false
    default: throw LocalAPIInputError.invalid("stream must be true or false.")
    }
    if stream, format != "json" {
      throw LocalAPIInputError.invalid("A streamed diarization is json; rttm is the blocking reply.")
    }
    upload = parsed.upload
  }

  func withUploadedAudio<T: Sendable>(_ operation: @Sendable (URL) async throws -> T) async throws -> T {
    try await upload.withUploadedAudio(operation)
  }
}

/// Speaker diarization routes (specs/speakerkit-voiceprint-diarization-v153-row-1190.md, "Engine API").
/// Every route is owner-only: a request forwarded by the API-key or LAN gateway is refused, because
/// results and voiceprints are biometric data.
enum SpeakerDiarizationAPI {
  static let statusRoute = "/v1/audio/speaker-diarization"
  static let installRoute = "/v1/audio/speaker-diarization/install"
  static let cancelRoute = "/v1/audio/speaker-diarization/cancel"
  static let diarizeRoute = "/v1/audio/diarizations"
  static let voiceprintsRoute = "/v1/audio/voiceprints"
  /// The trace route for `/v1/audio/voiceprints/<id>`; the ID is not part of logged routes.
  static let voiceprintRoute = "/v1/audio/voiceprints/{id}"
  static let routes: [String] = [statusRoute, installRoute, cancelRoute, diarizeRoute, voiceprintsRoute]

  /// The trace route for a request path, or nil when it is not a diarization route.
  static func route(for path: String) -> String? {
    if let exact = routes.first(where: { path == $0 || path == $0 + "/" }) { return exact }
    if voiceprintID(path) != nil { return voiceprintRoute }
    return nil
  }

  static func voiceprintID(_ path: String) -> UUID? {
    let prefix = voiceprintsRoute + "/"
    guard path.hasPrefix(prefix) else { return nil }
    let id = String(path.dropFirst(prefix.count))
    return id.utf8.count == 36 ? UUID(uuidString: id) : nil
  }

  struct Reply: @unchecked Sendable {
    let status: Int
    let body: [String: Any]
    var text: String? = nil
    /// The route wrote its own response (an event stream); LocalModelServer must not write again.
    var streamed: Bool = false
  }

  static func refusal(_ status: Int, _ message: String, type: String = "invalid_request_error") -> Reply {
    Reply(status: status, body: ["error": ["type": type, "message": message]])
  }

  /// - Parameter caller: `EngineCallerScope.current`; nil is the owner (Main).
  static func serve(method: String, path: String, body: Data, contentType: String?,
    responder: (any SpeakerDiarizationResponding)?, caller: String?, client: Int32 = -1) async -> Reply {
    guard let responder, let diarization = await responder.speakerDiarization() else {
      return refusal(404, "This Orvlet Engine has no speaker diarization.")
    }
    guard caller == nil else {
      return refusal(403, "Only Orvlet on this Mac can use speaker diarization and voiceprints.", type: "permission_error")
    }
    let route = route(for: path) ?? path
    do {
      switch (method, route) {
      case ("GET", statusRoute):
        return Reply(status: 200, body: await diarization.installer.status().json)
      case ("DELETE", statusRoute):
        return Reply(status: 200, body: try await diarization.removeModel().json)
      case ("POST", installRoute):
        return Reply(status: 202, body: try await diarization.installer.start().json)
      case ("POST", cancelRoute):
        return Reply(status: 200, body: await diarization.installer.cancel().json)
      case ("POST", diarizeRoute):
        let request = try SpeakerDiarizationRequest(body: body, contentType: contentType)
        let report = try await request.withUploadedAudio { file in
          try await responder.diarize(file: file, speakers: request.speakers, exclusive: request.exclusive)
        }
        try Task.checkCancellation()
        if request.format == "rttm" { return Reply(status: 200, body: [:], text: report.rttm()) }
        if request.stream {
          // Row 2633: each speaker's talk time and turn count, then the report the blocking reply returns.
          let stream = EventStreamStart(client: client)
          guard stream.begin() else { throw CancellationError() }
          let speakers = report.json["speakers"] as? [[String: Any]] ?? []
          for (index, speaker) in speakers.enumerated() {
            HTTPReply.event(client, payload: ["type": "diarization.speaker", "index": index, "speakers": speakers.count,
              "speaker": speaker], name: "diarization.speaker")
          }
          HTTPReply.event(client, payload: ["type": "diarization.done", "response": report.json], name: "diarization.done")
          HTTPReply.endEventStream(client, includeDone: false)
          return Reply(status: 200, body: [:], streamed: true)
        }
        return Reply(status: 200, body: report.json)
      case ("GET", voiceprintsRoute):
        switch await diarization.voiceprints.state() {
        case .ready(let registry):
          return Reply(status: 200, body: ["object": "list", "data": registry.profiles.map(\.json), "readable": true])
        case .corrupt(let reason):
          return Reply(status: 200, body: ["object": "list", "data": [], "readable": false, "error": "The voiceprint file is unreadable (\(reason))."])
        }
      case ("POST", voiceprintsRoute):
        let object = try json(body)
        guard object["consent"] as? Bool == true, let person = object["consent_person"] as? String else {
          return refusal(400, "Saving a voiceprint needs consent: true and consent_person naming the person who agreed to it.")
        }
        guard let id = object["diarization_id"] as? String, let speaker = object["speaker"] as? String,
          let name = object["name"] as? String else {
          return refusal(400, "Send diarization_id, speaker and name.")
        }
        let profile = try await responder.enrollVoiceprint(diarizationID: id, speaker: speaker, name: name, consentPerson: person)
        return Reply(status: 201, body: profile.json)
      case ("DELETE", voiceprintsRoute):
        try await responder.removeAllVoiceprints()
        return Reply(status: 200, body: ["deleted": "all"])
      case ("POST", voiceprintRoute):
        guard let id = voiceprintID(path), let name = try json(body)["name"] as? String else {
          return refusal(400, "Send the new name.")
        }
        return Reply(status: 200, body: try await responder.renameVoiceprint(id: id, name: name).json)
      case ("DELETE", voiceprintRoute):
        guard let id = voiceprintID(path) else { return refusal(404, "No saved voiceprint has this ID.") }
        try await responder.removeVoiceprint(id: id)
        return Reply(status: 200, body: ["id": id.uuidString.lowercased(), "deleted": true])
      default:
        return refusal(405, "\(method) is not allowed on \(route).")
      }
    } catch let failure as CoreFailure {
      switch failure.code {
      case "invalid_input": return refusal(400, failure.message)
      case "not_found": return refusal(404, failure.message)
      case "conflict": return refusal(409, failure.message)
      case "diarization_model_unavailable":
        return Reply(status: 503, body: ["error": ["type": "server_error", "code": failure.code, "message": failure.message]])
      case "resource_pressure": return refusal(503, failure.message, type: "server_error")
      default: return refusal(500, failure.message, type: "server_error")
      }
    } catch let input as LocalAPIInputError {
      return refusal(400, LocalModelServer.message(for: input))
    } catch is CancellationError {
      return refusal(499, "The request was cancelled.")
    } catch {
      return refusal(500, LocalModelServer.message(for: error), type: "server_error")
    }
  }

  private static func json(_ body: Data) throws -> [String: Any] {
    guard body.count <= 8192, let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
      throw LocalAPIInputError.invalid("Send a JSON object of at most 8 KiB.")
    }
    return object
  }
}
