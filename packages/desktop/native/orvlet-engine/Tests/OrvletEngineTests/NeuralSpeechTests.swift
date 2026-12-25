// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

// Neural speech (specs/neural-voice-synthesis.md) against a fake file source and a fake generator.
// None of these tests touches the network or loads a real model; NeuralSpeechRealModelTests does.

private func hex(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }

/// Two repositories with deterministic files; downloads can be made to fail, corrupt or wait.
final class FakeNeuralSpeechSource: NeuralSpeechFileSource, @unchecked Sendable {
  enum Mode: Sendable { case normal, corruptFirst, waitForCancel, failListing }
  let mode: Mode
  let modelContents: [String: Data]
  let tokenizerContents: [String: Data]
  private let lock = NSLock()
  private var downloaded: [String] = []
  private var askedRevisions: [String] = []
  var revisions: [String] { lock.withLock { askedRevisions } }
  var downloads: [String] { lock.withLock { downloaded } }

  /// The licence the model listing states; permissive unless a test exercises the acceptance gate.
  let license: HubLicense?

  init(mode: Mode = .normal, dropComponent: String? = nil, license: HubLicense? = HubLicense.classify(id: "apache-2.0")) {
    self.mode = mode
    self.license = license
    var model: [String: Data] = ["README.md": Data("readme".utf8),
      "qwen3_tts/code_decoder/12hz-0.6b-customvoice/W8A16-stateful/CodeDecoder.mlmodelc/weights/weight.bin": Data("other size".utf8)]
    for (component, variant) in NeuralSpeechModel.components where component != dropComponent {
      let base = "qwen3_tts/\(component)/12hz-1.7b-customvoice/\(variant)/Model.mlmodelc"
      model[base + "/coremldata.bin"] = Data("core \(component)".utf8)
      model[base + "/weights/weight.bin"] = Data(repeating: UInt8(component.count), count: 4096)
    }
    modelContents = model
    tokenizerContents = ["tokenizer.json": Data(#"{"model":{}}"#.utf8), "tokenizer_config.json": Data("{}".utf8),
      "config.json": Data("{}".utf8), "model.safetensors": Data(repeating: 1, count: 64)]
  }

  func contents(_ repository: String) -> [String: Data] {
    repository == NeuralSpeechModel.repository ? modelContents : tokenizerContents
  }

  func listing(repository: String, revision: String) async throws -> NeuralSpeechListing {
    if mode == .failListing { throw CoreFailure(code: "hub", message: "Hugging Face answered 503.") }
    let pinned = repository == NeuralSpeechModel.repository ? NeuralSpeechModel.revision : NeuralSpeechModel.tokenizerRevision
    lock.withLock { askedRevisions.append(revision) }
    guard revision == pinned else { throw CoreFailure(code: "hub", message: "unpinned revision \(revision)") }
    let files = contents(repository).map { HubFile(path: $0.key, size: Int64($0.value.count), sha256: hex($0.value), gitOid: nil) }
    return NeuralSpeechListing(revision: revision,
      files: files.sorted { $0.path < $1.path }, license: license)
  }

  func download(repository: String, revision: String, file: HubFile, to destination: URL,
    progress: @escaping @Sendable (Int64) -> Void) async throws {
    let first = lock.withLock { () -> Bool in downloaded.append(file.path); return downloaded.count == 1 }
    if mode == .waitForCancel {
      while true { try await Task.sleep(for: .milliseconds(20)) }
    }
    var data = try #require(contents(repository)[file.path])
    if mode == .corruptFirst, first { data[data.startIndex] ^= 0xFF }
    try data.write(to: destination)
    progress(Int64(data.count))
  }
}

/// Returns a sine instead of speech and records what it was asked.
final class FakeNeuralGenerator: NeuralSpeechGenerating, @unchecked Sendable {
  private let lock = NSLock()
  private var calls: [(String, String, String, String?)] = []
  var requests: [(text: String, voice: String, language: String, instruction: String?)] {
    lock.withLock { calls.map { ($0.0, $0.1, $0.2, $0.3) } }
  }
  func generate(text: String, voice: String, language: String, instruction: String?) async throws -> NeuralSpeechSamples {
    lock.withLock { calls.append((text, voice, language, instruction)) }
    return NeuralSpeechSamples(samples: sine(hz: 220, seconds: 1, rate: 24_000), sampleRate: 24_000)
  }
}

func sine(hz: Double, seconds: Double, rate: Int) -> [Float] {
  (0..<Int(seconds * Double(rate))).map { Float(0.5 * sin(2 * Double.pi * hz * Double($0) / Double(rate))) }
}

/// Fundamental frequency from upward zero crossings of 16-bit PCM (mono, 24 kHz).
func zeroCrossingHz(_ pcm: Data) -> Double {
  let samples = pcm.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
  let middle = samples[samples.count / 5..<(samples.count * 4 / 5)]
  var crossings = 0
  var previous = middle.first ?? 0
  for sample in middle.dropFirst() {
    if previous < 0 && sample >= 0 { crossings += 1 }
    previous = sample
  }
  return Double(crossings) / (Double(middle.count) / 24_000)
}

private func temporaryState() throws -> URL {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-neural-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
  return url
}

private func installed(_ installer: NeuralSpeechInstaller) async throws {
  _ = try await installer.start()
  await installer.waitForJob()
  let status = await installer.status()
  #expect(status.phase == .installed, "\(status.error ?? "")")
}

@Suite("Neural speech request")
struct NeuralSpeechRequestTests {
  func parse(_ json: String) throws -> LocalSpeechSynthesisRequest { try LocalSpeechSynthesisRequest(body: Data(json.utf8)) }

  @Test func acceptsTheNeuralModelWithItsControls() throws {
    let request = try parse(#"{"model":"qwen3-tts-1.7b","input":"Hello.","voice":"serena","response_format":"wav","speed":1.5,"pitch":-3,"emotion":"calm","language":"german"}"#)
    #expect(request.isNeural)
    #expect(request.neural == (try NeuralSpeechControls(speed: 1.5, pitchSemitones: -3, emotion: "calm")))
    #expect(request.language == "german")
    let plain = try parse(#"{"model":"qwen3-tts-1.7b","input":"Hello.","voice":"ryan","response_format":"pcm"}"#)
    #expect(plain.neural == (try NeuralSpeechControls()))
    #expect(plain.language == "english")
  }

  @Test func refusesWhatTheNeuralModelCannotHonor() {
    let cases = [
      (#"{"model":"qwen3-tts-1.7b","input":"Hi.","voice":"com.apple.voice.compact.en-US.Samantha","response_format":"wav"}"#, "neural voice id"),
      (#"{"model":"qwen3-tts-1.7b","input":"Hi.","voice":"ryan","response_format":"wav","emotion":"angry"}"#, "emotion must be one of"),
      (#"{"model":"qwen3-tts-1.7b","input":"Hi.","voice":"ryan","response_format":"wav","emotion":3}"#, "emotion must be one of"),
      (#"{"model":"qwen3-tts-1.7b","input":"Hi.","voice":"ryan","response_format":"wav","instructions":"Whisper."}"#, "not free-form instructions"),
      (#"{"model":"qwen3-tts-1.7b","input":"Hi.","voice":"ryan","response_format":"wav","language":"klingon"}"#, "language must be one of"),
      (#"{"model":"qwen3-tts-1.7b","input":"Hi.","voice":"ryan","response_format":"wav","pitch":13}"#, "semitones from -12 to 12"),
      (#"{"model":"qwen3-tts-1.7b","input":"Hi.","voice":"ryan","response_format":"wav","speed":3}"#, "Neural speech supports speed"),
      (#"{"model":"apple-speech","input":"Hi.","voice":"x","response_format":"wav","language":"english"}"#, "language applies to the neural"),
      (#"{"model":"apple-speech","input":"Hi.","voice":"x","response_format":"wav","emotion":"calm"}"#, "does not support emotion"),
    ]
    for (body, expected) in cases {
      do {
        _ = try parse(body)
        Issue.record("accepted \(body)")
      } catch {
        #expect(String(describing: error).contains(expected), "\(body): \(error)")
      }
    }
  }
}

@Suite("Neural speech model files")
struct NeuralSpeechModelFileTests {
  @Test func selectsOnlyTheSixComponentsOfThe17BVariant() async throws {
    let source = FakeNeuralSpeechSource()
    let listing = try await source.listing(repository: NeuralSpeechModel.repository, revision: NeuralSpeechModel.revision)
    let selected = try NeuralSpeechModel.selectModelFiles(listing.files)
    #expect(selected.count == 12)
    #expect(selected.allSatisfy { $0.path.contains("/12hz-1.7b-customvoice/") })
    let tokenizer = try NeuralSpeechModel.selectTokenizerFiles(try await source.listing(repository: NeuralSpeechModel.tokenizerRepository, revision: NeuralSpeechModel.tokenizerRevision).files)
    #expect(Set(tokenizer.map(\.path)) == ["tokenizer.json", "tokenizer_config.json", "config.json"])
  }

  @Test func refusesIncompleteOrUnsafeListings() async throws {
    let missing = FakeNeuralSpeechSource(dropComponent: "speech_decoder")
    let files = try await missing.listing(repository: NeuralSpeechModel.repository, revision: NeuralSpeechModel.revision).files
    #expect(throws: CoreFailure.self) { try NeuralSpeechModel.selectModelFiles(files) }
    let unsafe = [HubFile(path: "qwen3_tts/text_projector/12hz-1.7b-customvoice/W8A16/../../x", size: 1, sha256: String(repeating: "a", count: 64), gitOid: nil)]
      + NeuralSpeechModel.componentPrefixes.map { HubFile(path: $0 + "a.bin", size: 1, sha256: String(repeating: "a", count: 64), gitOid: nil) }
    #expect(throws: CoreFailure.self) { try NeuralSpeechModel.selectModelFiles(unsafe) }
    let unchecked = NeuralSpeechModel.componentPrefixes.map { HubFile(path: $0 + "a.bin", size: 1, sha256: nil, gitOid: nil) }
    #expect(throws: CoreFailure.self) { try NeuralSpeechModel.selectModelFiles(unchecked) }
    #expect(throws: CoreFailure.self) { try NeuralSpeechModel.selectTokenizerFiles([]) }
  }
}

@Suite("Neural speech installer")
struct NeuralSpeechInstallerTests {
  @Test func downloadsVerifiesAndInstallsThenRemoves() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let source = FakeNeuralSpeechSource()
    let installer = NeuralSpeechInstaller(stateDirectory: state, source: source, freeSpace: { _ in 1 << 40 })
    #expect(await installer.status().phase == .notInstalled)
    #expect(source.downloads.isEmpty, "nothing is fetched before the user starts the download")
    let started = try await installer.start()
    #expect(started.phase == .downloading)
    await #expect(throws: CoreFailure.self) { _ = try await installer.start() }
    await installer.waitForJob()
    let status = await installer.status()
    #expect(status.phase == .installed)
    let manifest = try #require(status.manifest)
    #expect(manifest.revision == NeuralSpeechModel.revision)
    #expect(manifest.tokenizerRevision == NeuralSpeechModel.tokenizerRevision)
    #expect(source.revisions == [NeuralSpeechModel.revision, NeuralSpeechModel.tokenizerRevision], "only pinned commits are listed")
    #expect(manifest.files.count == 15)
    #expect(source.downloads.count == 15, "README, other variants and tokenizer weights are not downloaded")
    let layout = try #require(installer.layout)
    #expect(!FileManager.default.fileExists(atPath: layout.staging.path))
    #expect(FileManager.default.fileExists(atPath: layout.tokenizerFolder.appendingPathComponent("tokenizer.json").path))
    let json = status.json
    #expect(json["state"] as? String == "installed")
    #expect((json["voices"] as? [[String: Any]])?.count == 9)
    #expect((json["installed"] as? [String: Any])?["bytes"] as? Int64 == manifest.bytes)
    // Survives a new installer (an engine restart) without network.
    let restarted = NeuralSpeechInstaller(stateDirectory: state, source: nil)
    #expect(await restarted.status().phase == .installed)
    _ = try await restarted.installedFolders()
    // A truncated file makes the install unusable, reported rather than ignored.
    let victim = layout.installed.appendingPathComponent(manifest.files[0].path)
    try Data().write(to: victim)
    #expect(await restarted.status().phase == .failed)
    await #expect(throws: CoreFailure.self) { _ = try await restarted.installedFolders() }
    let removed = try await restarted.remove()
    #expect(removed.phase == .notInstalled)
    #expect(!FileManager.default.fileExists(atPath: layout.installed.path))
    #expect(FileManager.default.fileExists(atPath: state.path), "only the model's own folder is removed")
  }

  @Test func anUnknownLicenceRefusesWithoutAcceptanceAndFetchesNothing() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    // The pinned conversion repository's state: no licence stated, so `unknown`.
    let source = FakeNeuralSpeechSource(license: HubLicense.classify(id: nil))
    let installer = NeuralSpeechInstaller(stateDirectory: state, source: source, freeSpace: { _ in 1 << 40 })
    // The status surfaces that licence before any download is attempted.
    let before = await installer.status().json
    let details = try #require(before["license_details"] as? [String: Any])
    #expect(details["category"] as? String == "unknown")
    #expect(details["requiresAcceptance"] as? Bool == true)
    #expect(before["license"] as? String == nil, "no licence id is invented for an unstated licence")
    #expect(before["upstream_repository"] as? String == NeuralSpeechModel.upstreamRepository)
    #expect(before["upstream_license"] as? String == "apache-2.0")
    _ = try await installer.start()
    await installer.waitForJob()
    let status = await installer.status()
    #expect(status.phase == .failed)
    #expect(status.error == "Accept the license (none stated) before downloading \(NeuralSpeechModel.repository).")
    #expect(source.downloads.isEmpty, "the gate refuses before any file is fetched")
    #expect(!FileManager.default.fileExists(atPath: try #require(installer.layout).installed.path))
    // A listing that carries no licence value at all is refused the same way, never permissive.
    let bare = NeuralSpeechInstaller(stateDirectory: state, source: FakeNeuralSpeechSource(license: nil), freeSpace: { _ in 1 << 40 })
    _ = try await bare.start()
    await bare.waitForJob()
    #expect(await bare.status().error == "Accept the license (none stated) before downloading \(NeuralSpeechModel.repository).")
  }

  @Test func aWrongAcceptanceKeyRefuses() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let source = FakeNeuralSpeechSource(license: HubLicense.classify(id: nil))
    let installer = NeuralSpeechInstaller(stateDirectory: state, source: source, freeSpace: { _ in 1 << 40 })
    _ = try await installer.start(acceptLicense: "apache-2.0")
    await installer.waitForJob()
    let status = await installer.status()
    #expect(status.phase == .failed)
    #expect(status.error == "Accept the license (none stated) before downloading \(NeuralSpeechModel.repository).")
    #expect(source.downloads.isEmpty)
  }

  @Test func theCorrectAcceptanceKeyDownloads() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    // `none` is the acceptance key of an unstated licence (`HubLicense.acceptanceKey`).
    let unknown = NeuralSpeechInstaller(stateDirectory: state,
      source: FakeNeuralSpeechSource(license: HubLicense.classify(id: nil)), freeSpace: { _ in 1 << 40 })
    _ = try await unknown.start(acceptLicense: "none")
    await unknown.waitForJob()
    #expect(await unknown.status().phase == .installed)
    _ = try await unknown.remove()
    // A stated restrictive licence takes its own id as the key, as model downloads do.
    let restrictive = NeuralSpeechInstaller(stateDirectory: state,
      source: FakeNeuralSpeechSource(license: HubLicense.classify(id: "other")), freeSpace: { _ in 1 << 40 })
    _ = try await restrictive.start(acceptLicense: "none")
    await restrictive.waitForJob()
    #expect(await restrictive.status().error == "Accept the license (other) before downloading \(NeuralSpeechModel.repository).")
    _ = try await restrictive.start(acceptLicense: "other")
    await restrictive.waitForJob()
    #expect(await restrictive.status().phase == .installed)
    #expect(await restrictive.status().json["license"] as? String == "other")
  }

  @Test func aRestartDeletesALeftoverStagingFolderOnly() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let layout = NeuralSpeechModel.Layout(stateDirectory: state)
    try FileManager.default.createDirectory(at: layout.staging.appendingPathComponent("model"), withIntermediateDirectories: true)
    try Data("partial".utf8).write(to: layout.staging.appendingPathComponent("model/a.part"))
    let keep = state.appendingPathComponent("other.txt")
    try Data("x".utf8).write(to: keep)
    let installer = NeuralSpeechInstaller(stateDirectory: state, source: nil)
    #expect(!FileManager.default.fileExists(atPath: layout.staging.path))
    #expect(FileManager.default.fileExists(atPath: keep.path))
    #expect(await installer.status().phase == .notInstalled)
  }

  @Test func aChecksumMismatchFailsAndDeletesStaging() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let installer = NeuralSpeechInstaller(stateDirectory: state, source: FakeNeuralSpeechSource(mode: .corruptFirst), freeSpace: { _ in 1 << 40 })
    _ = try await installer.start()
    await installer.waitForJob()
    let status = await installer.status()
    #expect(status.phase == .failed)
    #expect(status.error?.contains("checksum") == true, "\(status.error ?? "")")
    #expect(!FileManager.default.fileExists(atPath: try #require(installer.layout).staging.path))
    #expect(!FileManager.default.fileExists(atPath: try #require(installer.layout).installed.path))
  }

  @Test func cancellationStopsAndDeletesStaging() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let installer = NeuralSpeechInstaller(stateDirectory: state, source: FakeNeuralSpeechSource(mode: .waitForCancel), freeSpace: { _ in 1 << 40 })
    _ = try await installer.start()
    while await installer.status().filesTotal == 0 { try await Task.sleep(for: .milliseconds(10)) }
    let cancelled = await installer.cancel()
    #expect(cancelled.phase == .notInstalled)
    #expect(!FileManager.default.fileExists(atPath: try #require(installer.layout).staging.path))
  }

  @Test func failuresAreReportedWithoutRetry() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let listingSource = FakeNeuralSpeechSource(mode: .failListing)
    let failing = NeuralSpeechInstaller(stateDirectory: state, source: listingSource, freeSpace: { _ in 1 << 40 })
    _ = try await failing.start()
    await failing.waitForJob()
    #expect(await failing.status().phase == .failed)
    #expect(await failing.status().error == "Hugging Face answered 503.")
    let source = FakeNeuralSpeechSource()
    let full = NeuralSpeechInstaller(stateDirectory: state, source: source, freeSpace: { _ in 1024 })
    _ = try await full.start()
    await full.waitForJob()
    #expect(await full.status().error?.contains("Not enough free space") == true)
    #expect(source.downloads.isEmpty)
    let noState = NeuralSpeechInstaller(stateDirectory: nil, source: source)
    #expect(await noState.status().phase == .unavailable)
    await #expect(throws: CoreFailure.self) { _ = try await noState.start() }
  }
}

@Suite("Neural speech audio")
struct NeuralSpeechAudioTests {
  @Test func convertsWithoutChangesAtNormalSpeedAndPitch() throws {
    let audio = try NeuralSpeechAudio.render(samples: sine(hz: 220, seconds: 1, rate: 24_000), sampleRate: 24_000, speed: 1, pitchSemitones: 0)
    #expect(audio.pcm.count == 48_000)
    #expect(abs(zeroCrossingHz(audio.pcm) - 220) < 3)
    #expect(audio.data(format: "wav").prefix(4) == Data("RIFF".utf8))
  }

  @Test func resamplesOtherRates() throws {
    let audio = try NeuralSpeechAudio.render(samples: sine(hz: 220, seconds: 1, rate: 48_000), sampleRate: 48_000, speed: 1, pitchSemitones: 0)
    #expect(abs(audio.pcm.count - 48_000) <= 64)
    #expect(abs(zeroCrossingHz(audio.pcm) - 220) < 3)
  }

  @Test func speedChangesDurationAndPitchChangesFrequency() throws {
    let source = sine(hz: 220, seconds: 2, rate: 24_000)
    let fast = try NeuralSpeechAudio.render(samples: source, sampleRate: 24_000, speed: 2, pitchSemitones: 0)
    #expect(abs(Double(fast.pcm.count) / 2 / 24_000 - 1.0) < 0.02, "2 s at double speed lasts 1 s")
    #expect(abs(zeroCrossingHz(fast.pcm) - 220) < 12, "speed preserves pitch: \(zeroCrossingHz(fast.pcm)) Hz")
    let slow = try NeuralSpeechAudio.render(samples: source, sampleRate: 24_000, speed: 0.5, pitchSemitones: 0)
    #expect(abs(Double(slow.pcm.count) / 2 / 24_000 - 4.0) < 0.05)
    let up = try NeuralSpeechAudio.render(samples: source, sampleRate: 24_000, speed: 1, pitchSemitones: 12)
    #expect(abs(zeroCrossingHz(up.pcm) - 440) < 20, "an octave up: \(zeroCrossingHz(up.pcm)) Hz")
    #expect(abs(Double(up.pcm.count) / 2 / 24_000 - 2.0) < 0.02)
    let down = try NeuralSpeechAudio.render(samples: source, sampleRate: 24_000, speed: 1, pitchSemitones: -12)
    #expect(abs(zeroCrossingHz(down.pcm) - 110) < 10, "an octave down: \(zeroCrossingHz(down.pcm)) Hz")
  }

  @Test func refusesCorruptOutput() {
    #expect(throws: CoreFailure.self) { try NeuralSpeechAudio.render(samples: [], sampleRate: 24_000, speed: 1, pitchSemitones: 0) }
    #expect(throws: CoreFailure.self) { try NeuralSpeechAudio.render(samples: [0, .nan], sampleRate: 24_000, speed: 1, pitchSemitones: 0) }
    #expect(throws: CoreFailure.self) { try NeuralSpeechAudio.render(samples: [0, 1], sampleRate: 100, speed: 1, pitchSemitones: 0) }
  }
}

@Suite("Neural speech engine")
struct EngineNeuralSpeechTests {
  @Test func refusesWithoutTheModelAndNeverLoadsOrDownloads() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let source = FakeNeuralSpeechSource()
    let loads = LoadCounter()
    let neural = EngineNeuralSpeech(installer: NeuralSpeechInstaller(stateDirectory: state, source: source),
      loader: { _, _ in loads.increment(); return FakeNeuralGenerator() })
    do {
      _ = try await neural.synthesize(text: "Hi.", voice: "ryan", language: "english", controls: try NeuralSpeechControls())
      Issue.record("synthesized without a model")
    } catch let failure as CoreFailure {
      #expect(failure.code == "unavailable_capability")
      #expect(failure.message.contains("Download it in Settings → Voice"))
    }
    #expect(loads.value == 0)
    #expect(source.downloads.isEmpty)
  }

  @Test func synthesizesWithTheInstalledModelAndMapsEmotion() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let installer = NeuralSpeechInstaller(stateDirectory: state, source: FakeNeuralSpeechSource(), freeSpace: { _ in 1 << 40 })
    try await installed(installer)
    let generator = FakeNeuralGenerator()
    let loads = LoadCounter()
    let folders = FolderBox()
    let neural = EngineNeuralSpeech(installer: installer, loader: { model, tokenizer in
      loads.increment(); folders.set(model, tokenizer); return generator
    })
    let first = try await neural.synthesize(text: "Calm down.", voice: "serena", language: "english",
      controls: try NeuralSpeechControls(emotion: "calm"))
    #expect(first.pcm.count == 48_000)
    let second = try await neural.synthesize(text: "Faster.", voice: "ryan", language: "german",
      controls: try NeuralSpeechControls(speed: 2, emotion: "neutral"))
    #expect(abs(second.pcm.count - 24_000) < 480)
    #expect(loads.value == 1, "the loaded model is reused")
    let requests = generator.requests
    #expect(requests[0].instruction == NeuralSpeechControls.Emotion.calm.instruction)
    #expect(requests[0].voice == "serena")
    #expect(requests[1].instruction == nil, "neutral sends no style instruction")
    #expect(requests[1].language == "german")
    let layout = try #require(installer.layout)
    #expect(folders.model == layout.modelFolder && folders.tokenizer == layout.tokenizerFolder)
    _ = try await neural.remove()
    #expect(await neural.isLoaded == false)
  }

  @Test func theHTTPRoutesServeStateInstallAndSpeech() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let generator = FakeNeuralGenerator()
    let neural = EngineNeuralSpeech(
      installer: NeuralSpeechInstaller(stateDirectory: state, source: FakeNeuralSpeechSource(), freeSpace: { _ in 1 << 40 }),
      loader: { _, _ in generator })
    let token = String(repeating: "e", count: 64)
    let server = LocalModelServer(responder: NeuralNoChat(), port: 0, accessToken: token,
      speechResponder: EngineSpeechHost(neural: neural))
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    func object(_ data: Data) -> [String: Any] { (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:] }

    let speech = Data(#"{"model":"qwen3-tts-1.7b","input":"Hello there.","voice":"aiden","response_format":"wav","emotion":"friendly","pitch":2}"#.utf8)
    let early = try await http(port, "POST", path: "/v1/audio/speech", token: token, body: speech, contentType: "application/json")
    #expect(early.status == 400)
    #expect(String(decoding: early.body, as: UTF8.self).contains("not installed"))
    let models = object(try await http(port, path: "/v1/models", token: token).body)
    #expect(!((models["data"] as? [[String: Any]]) ?? []).contains { $0["id"] as? String == "qwen3-tts-1.7b" })

    let initial = try await http(port, path: "/v1/audio/neural-speech", token: token)
    #expect(initial.status == 200)
    #expect(object(initial.body)["state"] as? String == "not_installed")
    #expect(object(initial.body)["expected_bytes"] as? Int == 2_200_000_000)
    let start = try await http(port, "POST", path: "/v1/audio/neural-speech/install", token: token)
    #expect(start.status == 202)
    var phase = ""
    for _ in 0..<500 {
      phase = object(try await http(port, path: "/v1/audio/neural-speech", token: token).body)["state"] as? String ?? ""
      if phase != "downloading" { break }
      try await Task.sleep(for: .milliseconds(10))
    }
    #expect(phase == "installed")
    let again = try await http(port, "POST", path: "/v1/audio/neural-speech/install", token: token)
    #expect(again.status == 409)

    let spoken = try await http(port, "POST", path: "/v1/audio/speech", token: token, body: speech, contentType: "application/json")
    #expect(spoken.status == 200)
    #expect(spoken.type == "audio/wav")
    #expect(spoken.body.prefix(4) == Data("RIFF".utf8))
    #expect(spoken.body.count == 44 + 48_000)
    #expect(generator.requests.last?.instruction == NeuralSpeechControls.Emotion.friendly.instruction)
    let listed = object(try await http(port, path: "/v1/models", token: token).body)
    #expect(((listed["data"] as? [[String: Any]]) ?? []).contains { $0["id"] as? String == "qwen3-tts-1.7b" })

    let unauthenticated = try await http(port, "POST", path: "/v1/audio/neural-speech/install", token: nil)
    #expect(unauthenticated.status == 401)
    let removed = try await http(port, "DELETE", path: "/v1/audio/neural-speech", token: token)
    #expect(removed.status == 200)
    #expect(object(removed.body)["state"] as? String == "not_installed")
  }

  @Test func gatewayCallersCannotChangeTheModel() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let source = FakeNeuralSpeechSource()
    let neural = EngineNeuralSpeech(installer: NeuralSpeechInstaller(stateDirectory: state, source: source))
    for caller in ["gateway", "key:abc", "lan:peer"] {
      for (method, route) in [("POST", NeuralSpeechAPI.installRoute), ("POST", NeuralSpeechAPI.cancelRoute), ("DELETE", NeuralSpeechAPI.statusRoute)] {
        let reply = await NeuralSpeechAPI.serve(method: method, route: route, neural: neural, caller: caller)
        #expect(reply.status == 403)
      }
    }
    #expect(source.downloads.isEmpty)
    #expect(await NeuralSpeechAPI.serve(method: "GET", route: NeuralSpeechAPI.statusRoute, neural: neural, caller: "gateway").status == 200)
    #expect(await NeuralSpeechAPI.serve(method: "GET", route: NeuralSpeechAPI.statusRoute, neural: nil, caller: nil).status == 404)
    #expect(await NeuralSpeechAPI.serve(method: "PUT", route: NeuralSpeechAPI.installRoute, neural: neural, caller: nil).status == 405)
  }

  @Test func theInstallRouteValidatesAndCarriesTheAcceptance() async throws {
    let state = try temporaryState()
    defer { try? FileManager.default.removeItem(at: state) }
    let source = FakeNeuralSpeechSource(license: HubLicense.classify(id: nil))
    let installer = NeuralSpeechInstaller(stateDirectory: state, source: source, freeSpace: { _ in 1 << 40 })
    let neural = EngineNeuralSpeech(installer: installer)
    for body in [#"{"acceptLicense":3}"#, #"{"accept":true}"#, "not json"] {
      let reply = await NeuralSpeechAPI.serve(method: "POST", route: NeuralSpeechAPI.installRoute,
        neural: neural, caller: nil, body: Data(body.utf8))
      #expect(reply.status == 400, "\(body)")
    }
    #expect(source.downloads.isEmpty)
    // No acceptance: accepted as a start, then refused by the gate inside the job, as before.
    let refused = await NeuralSpeechAPI.serve(method: "POST", route: NeuralSpeechAPI.installRoute, neural: neural, caller: nil)
    #expect(refused.status == 202)
    await installer.waitForJob()
    #expect(await neural.status().error == "Accept the license (none stated) before downloading \(NeuralSpeechModel.repository).")
    // The Download action's acceptance reaches the gate.
    let accepted = await NeuralSpeechAPI.serve(method: "POST", route: NeuralSpeechAPI.installRoute,
      neural: neural, caller: nil, body: Data(#"{"acceptLicense":"none"}"#.utf8))
    #expect(accepted.status == 202)
    await installer.waitForJob()
    #expect(await neural.status().phase == .installed)
  }
}

final class LoadCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  func increment() { lock.withLock { count += 1 } }
  var value: Int { lock.withLock { count } }
}

final class FolderBox: @unchecked Sendable {
  private let lock = NSLock()
  private var folders: (URL?, URL?) = (nil, nil)
  func set(_ model: URL, _ tokenizer: URL) { lock.withLock { folders = (model, tokenizer) } }
  var model: URL? { lock.withLock { folders.0 } }
  var tokenizer: URL? { lock.withLock { folders.1 } }
}

private struct NeuralNoChat: LocalModelResponding {
  func modelIdentifiers() async -> [String] { [] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "no chat")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "no chat")
  }
}
