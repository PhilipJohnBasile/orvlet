// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

// Speaker diarization and voiceprints (specs/speakerkit-voiceprint-diarization-v153-row-1190.md)
// against a fake file source and a fake diarizer. No test here touches the network or loads SpeakerKit.

private func sha(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

private func temporaryState() throws -> URL {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-diarization-tests-" + UUID().uuidString, isDirectory: true)
  try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
  return url
}

final class FakeSpeakerKitSource: NeuralSpeechFileSource, @unchecked Sendable {
  let waitForCancel: Bool
  let listingFailure: Error?
  let contents: [String: Data]
  private let lock = NSLock()
  private var askedRevisions: [String] = []
  var revisions: [String] { lock.withLock { askedRevisions } }

  init(waitForCancel: Bool = false, listingFailure: Error? = nil) {
    self.waitForCancel = waitForCancel
    self.listingFailure = listingFailure
    var files: [String: Data] = ["README.md": Data("readme".utf8),
      "speaker_segmenter/pyannote-v3/W32A32/SpeakerSegmenter.mlmodelc/weights/weight.bin": Data(repeating: 9, count: 64)]
    for component in SpeakerDiarizationModel.components {
      let base = "\(component.folder)/\(component.version)/\(component.variant)/Model.mlmodelc"
      files[base + "/coremldata.bin"] = Data("core \(component.folder)".utf8)
      files[base + "/weights/weight.bin"] = Data(repeating: UInt8(component.folder.count), count: 512)
    }
    contents = files
  }

  func listing(repository: String, revision: String) async throws -> NeuralSpeechListing {
    lock.withLock { askedRevisions.append(revision) }
    #expect(repository == SpeakerDiarizationModel.repository)
    if let listingFailure { throw listingFailure }
    let files = contents.map { HubFile(path: $0.key, size: Int64($0.value.count), sha256: sha($0.value), gitOid: nil) }
    return NeuralSpeechListing(revision: revision, files: files.sorted { $0.path < $1.path },
      license: HubLicense.classify(id: "cc-by-4.0", name: nil, link: nil))
  }

  func download(repository: String, revision: String, file: HubFile, to destination: URL,
    progress: @escaping @Sendable (Int64) -> Void) async throws {
    if waitForCancel { while true { try await Task.sleep(for: .milliseconds(20)) } }
    let data = try #require(contents[file.path])
    try data.write(to: destination)
    progress(Int64(data.count))
  }
}

/// Two speakers with distinct voiceprints; speaker 1 overlaps speaker 0 for one second.
final class FakeSpeakerDiarizer: SpeakerDiarizing, @unchecked Sendable {
  let wait: Bool
  let centroids: [Int: [Float]]
  private let lock = NSLock()
  private var seen: [(Int?, Bool)] = []
  var calls: [(speakers: Int?, exclusive: Bool)] { lock.withLock { seen.map { ($0.0, $0.1) } } }

  init(wait: Bool = false, centroids: [Int: [Float]] = [0: [1, 0, 0, 0], 1: [0, 1, 0, 0]]) {
    self.wait = wait
    self.centroids = centroids
  }

  func diarize(samples: [Float], speakers: Int?, exclusive: Bool) async throws -> SpeakerDiarizationOutput {
    lock.withLock { seen.append((speakers, exclusive)) }
    if wait { while true { try await Task.sleep(for: .milliseconds(20)) } }
    return SpeakerDiarizationOutput(turns: [
      SpeakerTurn(start: 0, end: 4, speaker: 0),
      SpeakerTurn(start: 3, end: 6, speaker: 1),
      SpeakerTurn(start: 6.5, end: 9, speaker: 0),
    ], centroids: centroids)
  }
}

private func makeDiarization(state: URL?, diarizer: FakeSpeakerDiarizer = FakeSpeakerDiarizer(),
  source: FakeSpeakerKitSource = FakeSpeakerKitSource()) -> (EngineSpeakerDiarization, LoaderCount) {
  let count = LoaderCount()
  let diarization = EngineSpeakerDiarization(
    installer: SpeakerDiarizationInstaller(stateDirectory: state, source: source),
    voiceprints: SpeakerVoiceprintStore(stateDirectory: state),
    loader: { _ in count.increment(); return diarizer },
    decode: { _ in (samples: [Float](repeating: 0, count: 16_000 * 10), duration: 10) })
  return (diarization, count)
}

final class LoaderCount: @unchecked Sendable {
  private let lock = NSLock()
  private var value = 0
  func increment() { lock.withLock { value += 1 } }
  var count: Int { lock.withLock { value } }
}

private func installed(_ diarization: EngineSpeakerDiarization) async throws {
  _ = try await diarization.installer.start()
  await diarization.installer.waitForJob()
  #expect(await diarization.installer.status().phase == .installed)
}

private func multipart(_ fields: [String: String], file: Data = Data(repeating: 1, count: 64)) -> (Data, String) {
  let boundary = "orvlet-test-boundary"
  var body = Data()
  for (name, value) in fields.sorted(by: { $0.key < $1.key }) {
    body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n".utf8))
  }
  body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"meeting.wav\"\r\nContent-Type: audio/wav\r\n\r\n".utf8))
  body.append(file)
  body.append(Data("\r\n--\(boundary)--\r\n".utf8))
  return (body, "multipart/form-data; boundary=\(boundary)")
}

@Suite("Speaker diarization (row 1190)")
struct SpeakerDiarizationTests {
  @Test func installsOnlyThePinnedComponentsAndRemoves() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let source = FakeSpeakerKitSource()
    let (diarization, _) = makeDiarization(state: state, source: source)
    #expect(await diarization.installer.status().phase == .notInstalled)
    try await installed(diarization)
    #expect(source.revisions == [SpeakerDiarizationModel.revision])
    let manifest = try #require(await diarization.installer.status().manifest)
    #expect(manifest.files.count == 6)
    #expect(manifest.files.allSatisfy { file in SpeakerDiarizationModel.componentPrefixes.contains { file.path.hasPrefix($0) } })
    #expect(await diarization.installer.status().json["license"] as? String == "cc-by-4.0")
    _ = try await diarization.removeModel()
    #expect(await diarization.installer.status().phase == .notInstalled)
  }

  @Test func cancelledInstallLeavesNothing() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let (diarization, _) = makeDiarization(state: state, source: FakeSpeakerKitSource(waitForCancel: true))
    _ = try await diarization.installer.start()
    try await Task.sleep(for: .milliseconds(50))
    #expect(await diarization.installer.cancel().phase == .notInstalled)
    let layout = try #require(diarization.installer.layout)
    #expect(!FileManager.default.fileExists(atPath: layout.staging.path))
    #expect(!FileManager.default.fileExists(atPath: layout.installed.path))
  }

  @Test func blockedDownloadReportsAPlainSentence() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    // What the network sandbox produced in the row-1190 offline run.
    let blocked = NSError(domain: NSPOSIXErrorDomain, code: Int(EPERM), userInfo: [
      "_NSURLErrorFailingURLSessionTaskErrorKey": "LocalDataTask <431FA755>.<1>",
      "_NSURLErrorNWPathKey": "satisfied (Path is satisfied), interface: en0[802.11], ipv4, ipv6, dns, uses wifi",
    ])
    let (diarization, _) = makeDiarization(state: state, source: FakeSpeakerKitSource(listingFailure: blocked))
    _ = try await diarization.installer.start()
    await diarization.installer.waitForJob()
    let status = await diarization.installer.status()
    #expect(status.phase == .failed)
    let message = try #require(status.json["error"] as? String)
    #expect(message.hasPrefix("The download was blocked"))
    #expect(!message.contains("UserInfo") && !message.contains("en0") && !message.contains("LocalDataTask"))
    #expect(SpeakerDiarizationInstaller.failureMessage(for: URLError(.notConnectedToInternet)).contains("could not reach Hugging Face"))
    #expect(SpeakerDiarizationInstaller.failureMessage(for: CoreFailure(code: "x", message: "Checksum mismatch.")) == "Checksum mismatch.")
    let other = SpeakerDiarizationInstaller.failureMessage(for: NSError(domain: NSCocoaErrorDomain, code: NSFileWriteOutOfSpaceError,
      userInfo: ["secret": "/Users/someone"]))
    #expect(other.hasPrefix("The download failed: ") && !other.contains("/Users/someone"))
  }

  @Test func missingModelFailsClosedWithoutLoadingOrDownloading() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let source = FakeSpeakerKitSource()
    let (diarization, loads) = makeDiarization(state: state, source: source)
    await #expect(throws: CoreFailure.self) {
      _ = try await diarization.diarize(file: state.appendingPathComponent("x.wav"), speakers: nil, exclusive: false)
    }
    do {
      _ = try await diarization.diarize(file: state.appendingPathComponent("x.wav"), speakers: nil, exclusive: false)
    } catch let failure as CoreFailure {
      #expect(failure.code == "diarization_model_unavailable")
    }
    #expect(loads.count == 0)
    #expect(source.revisions.isEmpty)
  }

  @Test func reportsTurnsOverlapAndUnknownSpeakers() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let diarizer = FakeSpeakerDiarizer()
    let (diarization, loads) = makeDiarization(state: state, diarizer: diarizer)
    try await installed(diarization)
    let report = try await diarization.diarize(file: state.appendingPathComponent("x.wav"), speakers: 2, exclusive: false)
    #expect(report.turns.count == 3)
    #expect(abs(report.overlapSeconds - 1) < 1e-9)
    #expect(report.speakers.map(\.id) == ["speaker_0", "speaker_1"])
    #expect(report.speakers.allSatisfy { $0.suggestion == nil })
    #expect(abs(report.speakers[0].speakingSeconds - 6.5) < 1e-9)
    #expect(diarizer.calls.first?.speakers == 2)
    let json = report.json
    #expect(JSONSerialization.isValidJSONObject(json))
    #expect(!String(decoding: try JSONSerialization.data(withJSONObject: json), as: UTF8.self).contains("centroid"))
    #expect(report.rttm().split(separator: "\n").first == "SPEAKER audio 1 0.000 4.000 <NA> <NA> speaker_0 <NA> <NA>")
    _ = try await diarization.diarize(file: state.appendingPathComponent("x.wav"), speakers: nil, exclusive: true)
    #expect(loads.count == 1)
  }

  @Test func enrollmentNeedsConsentNamingThePersonAndStoresPrivately() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let (diarization, _) = makeDiarization(state: state)
    try await installed(diarization)
    let report = try await diarization.diarize(file: state.appendingPathComponent("x.wav"), speakers: nil, exclusive: false)
    await #expect(throws: CoreFailure.self) {
      _ = try await diarization.enroll(diarizationID: report.diarizationID, speaker: "speaker_0", name: "Ada", consentPerson: "Grace")
    }
    let profile = try await diarization.enroll(diarizationID: report.diarizationID, speaker: "speaker_0", name: "Ada", consentPerson: " ada ")
    #expect(profile.json["centroid"] == nil)
    let url = try #require(diarization.voiceprints.url)
    let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
    #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
    let folder = try FileManager.default.attributesOfItem(atPath: url.deletingLastPathComponent().path)
    #expect((folder[.posixPermissions] as? NSNumber)?.intValue == 0o700)
    let leftovers = try FileManager.default.contentsOfDirectory(atPath: url.deletingLastPathComponent().path).filter { $0.hasSuffix(".tmp") }
    #expect(leftovers.isEmpty)
  }

  @Test func suggestsOnlyUnambiguousCloseMatchesWithDistance() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let (diarization, _) = makeDiarization(state: state)
    try await installed(diarization)
    let first = try await diarization.diarize(file: state.appendingPathComponent("x.wav"), speakers: nil, exclusive: false)
    _ = try await diarization.enroll(diarizationID: first.diarizationID, speaker: "speaker_0", name: "Ada", consentPerson: "Ada")
    let second = try await diarization.diarize(file: state.appendingPathComponent("x.wav"), speakers: nil, exclusive: false)
    let ada = try #require(second.speakers[0].suggestion)
    #expect(ada.displayName == "Ada")
    #expect(ada.distance < 1e-5)
    // Speaker 1 is orthogonal (distance 1): unknown, but its distance is still listed without a name.
    #expect(second.speakers[1].suggestion == nil)
    #expect(second.speakers[1].candidates.map(\.distance) == [1])

    // A near twin within the separation margin makes the match ambiguous: no name is suggested.
    let third = try await diarization.diarize(file: state.appendingPathComponent("x.wav"), speakers: nil, exclusive: false)
    _ = try await diarization.enroll(diarizationID: third.diarizationID, speaker: "speaker_0", name: "Twin", consentPerson: "Twin")
    let fourth = try await diarization.diarize(file: state.appendingPathComponent("x.wav"), speakers: nil, exclusive: false)
    #expect(fourth.speakers[0].suggestion == nil)
    #expect(fourth.speakers[0].candidates.count == 2)
  }

  @Test func deletingAVoiceprintRemovesItAndEveryDerivedVoiceprint() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let (diarization, _) = makeDiarization(state: state)
    try await installed(diarization)
    let report = try await diarization.diarize(file: state.appendingPathComponent("x.wav"), speakers: nil, exclusive: false)
    let ada = try await diarization.enroll(diarizationID: report.diarizationID, speaker: "speaker_0", name: "Ada", consentPerson: "Ada")
    let bob = try await diarization.enroll(diarizationID: report.diarizationID, speaker: "speaker_1", name: "Bob", consentPerson: "Bob")
    #expect(await diarization.recentCount == 1)
    try await diarization.removeVoiceprint(id: ada.id)
    let url = try #require(diarization.voiceprints.url)
    let text = try String(contentsOf: url, encoding: .utf8)
    #expect(!text.contains(ada.id.uuidString) && !text.contains("Ada"))
    #expect(text.contains(bob.id.uuidString))
    #expect(await diarization.recentCount == 0)
    await #expect(throws: CoreFailure.self) {
      _ = try await diarization.enroll(diarizationID: report.diarizationID, speaker: "speaker_0", name: "Ada", consentPerson: "Ada")
    }
    let again = try await diarization.diarize(file: state.appendingPathComponent("x.wav"), speakers: nil, exclusive: false)
    #expect(again.speakers[0].suggestion == nil)
    #expect(again.speakers[1].suggestion?.displayName == "Bob")
    #expect(again.speakers[0].candidates.map(\.profileID) == [bob.id])
    try await diarization.removeAllVoiceprints()
    #expect(!FileManager.default.fileExists(atPath: url.path))
  }

  @Test func corruptVoiceprintFileDisablesSuggestionsWithoutRewriting() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let (diarization, _) = makeDiarization(state: state)
    try await installed(diarization)
    let url = try #require(diarization.voiceprints.url)
    let garbage = Data(#"{"formatVersion":1,"profiles":[{"id":"00000000-0000-0000-0000-000000000001","displayName":"X","centroid":[1,0],"sampleCount":1},{"id":"00000000-0000-0000-0000-000000000002","displayName":"Y","centroid":[1,0,0],"sampleCount":1}]}"#.utf8)
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try garbage.write(to: url)
    let report = try await diarization.diarize(file: state.appendingPathComponent("x.wav"), speakers: nil, exclusive: false)
    #expect(!report.suggestionsAvailable)
    await #expect(throws: CoreFailure.self) {
      _ = try await diarization.enroll(diarizationID: report.diarizationID, speaker: "speaker_0", name: "Ada", consentPerson: "Ada")
    }
    #expect(try Data(contentsOf: url) == garbage)
  }

  @Test func apiIsOwnerOnlyRequiresConsentAndNeverReturnsVectors() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let (diarization, _) = makeDiarization(state: state)
    let host = EngineSpeechHost(diarization: diarization)
    let gateway = await SpeakerDiarizationAPI.serve(method: "GET", path: "/v1/audio/voiceprints", body: Data(), contentType: nil,
      responder: host, caller: "api-key:1")
    #expect(gateway.status == 403)
    let missing = multipart(["speakers": "2"])
    let unavailable = await SpeakerDiarizationAPI.serve(method: "POST", path: "/v1/audio/diarizations", body: missing.0,
      contentType: missing.1, responder: host, caller: nil)
    #expect(unavailable.status == 503)
    #expect((unavailable.body["error"] as? [String: Any])?["code"] as? String == "diarization_model_unavailable")
    _ = await SpeakerDiarizationAPI.serve(method: "POST", path: "/v1/audio/speaker-diarization/install", body: Data(), contentType: nil,
      responder: host, caller: nil)
    await diarization.installer.waitForJob()
    let upload = multipart(["speakers": "2", "exclusive": "false"])
    let reply = await SpeakerDiarizationAPI.serve(method: "POST", path: "/v1/audio/diarizations", body: upload.0,
      contentType: upload.1, responder: host, caller: nil)
    #expect(reply.status == 200)
    let id = try #require(reply.body["id"] as? String)
    let noConsent = await SpeakerDiarizationAPI.serve(method: "POST", path: "/v1/audio/voiceprints",
      body: Data(#"{"diarization_id":"\#(id)","speaker":"speaker_0","name":"Ada"}"#.utf8), contentType: "application/json",
      responder: host, caller: nil)
    #expect(noConsent.status == 400)
    let saved = await SpeakerDiarizationAPI.serve(method: "POST", path: "/v1/audio/voiceprints",
      body: Data(#"{"diarization_id":"\#(id)","speaker":"speaker_0","name":"Ada","consent":true,"consent_person":"Ada"}"#.utf8),
      contentType: "application/json", responder: host, caller: nil)
    #expect(saved.status == 201)
    let profileID = try #require(saved.body["id"] as? String)
    let list = await SpeakerDiarizationAPI.serve(method: "GET", path: "/v1/audio/voiceprints", body: Data(), contentType: nil,
      responder: host, caller: nil)
    let listed = String(decoding: try JSONSerialization.data(withJSONObject: list.body), as: UTF8.self)
    #expect(listed.contains(profileID) && !listed.contains("centroid"))
    let renamed = await SpeakerDiarizationAPI.serve(method: "POST", path: "/v1/audio/voiceprints/\(profileID)",
      body: Data(#"{"name":"Ada L."}"#.utf8), contentType: "application/json", responder: host, caller: nil)
    #expect(renamed.body["name"] as? String == "Ada L.")
    let deleted = await SpeakerDiarizationAPI.serve(method: "DELETE", path: "/v1/audio/voiceprints/\(profileID)", body: Data(),
      contentType: nil, responder: host, caller: nil)
    #expect(deleted.status == 200)
    #expect(await diarization.voiceprints.profiles().isEmpty)
    #expect(SpeakerDiarizationAPI.route(for: "/v1/audio/voiceprints/../x") == nil)
  }

  @Test func cancellingADiarizationStopsItAndRemovesTheStagedUpload() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let (diarization, _) = makeDiarization(state: state, diarizer: FakeSpeakerDiarizer(wait: true))
    try await installed(diarization)
    let host = EngineSpeechHost(diarization: diarization)
    let upload = multipart([:])
    let before = try FileManager.default.contentsOfDirectory(atPath: NSTemporaryDirectory()).filter { $0.hasPrefix("orvlet-engine-audio-") }
    let task = Task {
      await SpeakerDiarizationAPI.serve(method: "POST", path: "/v1/audio/diarizations", body: upload.0, contentType: upload.1,
        responder: host, caller: nil)
    }
    try await Task.sleep(for: .milliseconds(100))
    task.cancel()
    let reply = await task.value
    #expect(reply.status == 499)
    let after = try FileManager.default.contentsOfDirectory(atPath: NSTemporaryDirectory()).filter { $0.hasPrefix("orvlet-engine-audio-") }
    #expect(Set(after).subtracting(before).isEmpty)
    #expect(await host.served == 0)
  }

  @Test func transcriptWordsAreAssignedByOverlapOrLeftUnassigned() {
    typealias Word = SpeechTranscriptAlignment.RecognizedWord
    let turns = [SpeakerTurn(start: 0, end: 2, speaker: 0), SpeakerTurn(start: 2, end: 4, speaker: 1)]
    let segments = SpeakerTranscriptSegment.assign(words: [
      Word(text: "hello", start: 0.1, end: 0.5), Word(text: "there", start: 0.6, end: 1.0),
      Word(text: "hi", start: 2.1, end: 2.4), Word(text: "um", start: nil, end: nil), Word(text: "late", start: 5, end: 5.5),
    ], turns: turns)
    #expect(segments.map(\.text) == ["hello there", "hi", "um", "late"])
    #expect(segments.map(\.speaker) == [0, 1, nil, nil])
  }

  @Test func reportsTurnCountsPerSpeakerForTheSpeakerAnalysisRoute() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let (diarization, _) = makeDiarization(state: state)
    try await installed(diarization)
    let report = try await diarization.diarize(file: state.appendingPathComponent("x.wav"), speakers: nil, exclusive: false)
    let speakers = try #require(report.json["speakers"] as? [[String: Any]])
    #expect(speakers.compactMap { $0["turn_count"] as? Int } == [2, 1])
    #expect(speakers.compactMap { $0["speaking_seconds"] as? Double } == [6.5, 3.0])
  }

  @Test func streamedDiarizationIsJsonOnlyAndOnlyAcceptsTrueOrFalse() throws {
    let plain = multipart([:])
    #expect(try SpeakerDiarizationRequest(body: plain.0, contentType: plain.1).stream == false)
    let streamed = multipart(["stream": "true"])
    #expect(try SpeakerDiarizationRequest(body: streamed.0, contentType: streamed.1).stream)
    let off = multipart(["stream": "false"])
    #expect(try SpeakerDiarizationRequest(body: off.0, contentType: off.1).stream == false)
    let odd = multipart(["stream": "yes"])
    #expect(throws: LocalAPIInputError.self) { _ = try SpeakerDiarizationRequest(body: odd.0, contentType: odd.1) }
    let rttm = multipart(["stream": "true", "response_format": "rttm"])
    #expect(throws: LocalAPIInputError.self) { _ = try SpeakerDiarizationRequest(body: rttm.0, contentType: rttm.1) }
    let json = multipart(["stream": "true", "response_format": "json"])
    #expect(try SpeakerDiarizationRequest(body: json.0, contentType: json.1).format == "json")
  }

  @Test func transcriptionRequestValidatesDiarizationOptIn() throws {
    let plain = multipart(["model": AppleSpeechTranscriber.modelID])
    #expect(try LocalTranscriptionRequest(body: plain.0, contentType: plain.1).diarize == false)
    let wrongFormat = multipart(["model": AppleSpeechTranscriber.modelID, "diarize": "true"])
    #expect(throws: LocalAPIInputError.self) { _ = try LocalTranscriptionRequest(body: wrongFormat.0, contentType: wrongFormat.1) }
    let good = multipart(["model": AppleSpeechTranscriber.modelID, "diarize": "true", "response_format": "verbose_json", "speakers": "3"])
    let request = try LocalTranscriptionRequest(body: good.0, contentType: good.1)
    #expect(request.diarize && request.speakers == 3)
  }
  @Test func streamingTranscriptionNeedsDiarizationAndOnlyAcceptsTrueOrFalse() throws {
    let alone = multipart(["model": AppleSpeechTranscriber.modelID, "stream": "true"])
    #expect(throws: LocalAPIInputError.self) { _ = try LocalTranscriptionRequest(body: alone.0, contentType: alone.1) }
    let odd = multipart(["model": AppleSpeechTranscriber.modelID, "stream": "yes"])
    #expect(throws: LocalAPIInputError.self) { _ = try LocalTranscriptionRequest(body: odd.0, contentType: odd.1) }
    let off = multipart(["model": AppleSpeechTranscriber.modelID, "stream": "false"])
    #expect(try LocalTranscriptionRequest(body: off.0, contentType: off.1).streaming == false)
    let good = multipart(["model": AppleSpeechTranscriber.modelID, "stream": "true", "diarize": "true", "response_format": "verbose_json"])
    #expect(try LocalTranscriptionRequest(body: good.0, contentType: good.1).streaming)
  }

  @Test func eachSpeakerRunIsReportedAsSoonAsItIsTranscribed() throws {
    typealias Run = SpeakerTurnTranscription.Run
    let runs = [Run(start: 0, end: 2, speaker: 0), Run(start: 2, end: 3, speaker: 1), Run(start: 3, end: 3.1, speaker: 0)]
    var seen: [String] = []
    var calls = 0
    let result = try SpeakerTurnTranscription.transcribe(runs: runs, samples: [Float](repeating: 0, count: 16_000 * 4), language: nil,
      cancelled: { false }, onSegment: { segment in
        // The callback runs before the next run is recognized.
        seen.append("\(segment.speaker ?? -1):\(segment.text)@\(calls)")
      }) { _, _ in
      calls += 1
      return (text: calls == 3 ? "  " : "run \(calls)", language: "en")
    }
    #expect(seen == ["0:run 1@1", "1:run 2@2"])
    #expect(result.segments.map(\.text) == ["run 1", "run 2"])
  }

  @Test func whisperSpeakerRunsJoinSplitAndDropFragments() {
    let turns = [
      SpeakerTurn(start: 0, end: 4, speaker: 0), SpeakerTurn(start: 4.5, end: 6, speaker: 0),
      SpeakerTurn(start: 6, end: 6.2, speaker: 1), SpeakerTurn(start: 7, end: 75, speaker: 1),
      SpeakerTurn(start: 80, end: 90, speaker: 0), SpeakerTurn(start: 89, end: 95, speaker: 2),
    ]
    let runs = SpeakerTurnTranscription.runs(turns: turns, duration: 92)
    typealias Run = SpeakerTurnTranscription.Run
    #expect(runs == [
      Run(start: 0, end: 6, speaker: 0),
      Run(start: 7, end: 37, speaker: 1), Run(start: 37, end: 67, speaker: 1), Run(start: 67, end: 75, speaker: 1),
      Run(start: 80, end: 90, speaker: 0), Run(start: 89, end: 92, speaker: 2),
    ])
    #expect(SpeakerTurnTranscription.sampleRange(Run(start: 1, end: 2.5, speaker: 0), count: 100_000) == 16_000..<40_000)
    #expect(SpeakerTurnTranscription.sampleRange(Run(start: 5, end: 9, speaker: 0), count: 100_000) == 80_000..<100_000)
  }

  @Test func whisperSpeakerRunsAreTranscribedSeparatelyWithTheirSpeaker() throws {
    typealias Run = SpeakerTurnTranscription.Run
    let samples = [Float](repeating: 0.1, count: 16_000 * 10)
    var seen: [(count: Int, language: String?)] = []
    let result = try SpeakerTurnTranscription.transcribe(
      runs: [Run(start: 0, end: 2, speaker: 0), Run(start: 2, end: 3, speaker: 1), Run(start: 3, end: 5, speaker: 0)],
      samples: samples, language: nil, cancelled: { false }) { slice, language in
        seen.append((slice.count, language))
        switch seen.count {
        case 1: return (" Good morning. ", "en")
        case 2: return ("", "en")
        default: return ("See you.", "de")
        }
      }
    #expect(seen.map(\.count) == [32_000, 16_000, 32_000])
    #expect(seen.map(\.language) == [nil, "en", "en"])
    #expect(result.language == "en")
    #expect(result.segments == [
      SpeakerTranscriptSegment(start: 0, end: 2, speaker: 0, text: "Good morning."),
      SpeakerTranscriptSegment(start: 3, end: 5, speaker: 0, text: "See you."),
    ])
    #expect(throws: CancellationError.self) {
      _ = try SpeakerTurnTranscription.transcribe(runs: [Run(start: 0, end: 1, speaker: 0)], samples: samples,
        language: "en", cancelled: { true }) { _, _ in ("never", nil) }
    }
  }
}
