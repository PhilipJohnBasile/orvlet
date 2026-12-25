// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The engine's neural speech model (specs/neural-voice-synthesis.md): its installation and, once
/// installed, one loaded TTSKit generator. Synthesis is admitted by `EngineSpeechHost`, which runs one
/// speech job at a time; this actor never downloads anything for a speech request.
actor EngineNeuralSpeech {
  let installer: NeuralSpeechInstaller
  private let loader: NeuralSpeechGeneratorLoader
  private let idleUnloadSeconds: Double
  private var loaded: (installedAt: Double, generator: any NeuralSpeechGenerating)?
  private var lastUse = Date.distantPast
  private var idleTask: Task<Void, Never>?
  private(set) var loads = 0

  init(installer: NeuralSpeechInstaller,
    loader: @escaping NeuralSpeechGeneratorLoader = { model, tokenizer in
      try await TTSKitNeuralSpeechGenerator.load(model: model, tokenizer: tokenizer)
    },
    idleUnloadSeconds: Double = 900) {
    self.installer = installer
    self.loader = loader
    self.idleUnloadSeconds = idleUnloadSeconds
  }

  /// The engine's own instance: files under `<stateDirectory>/neural-speech`, downloads through
  /// `HubClient` with Orvlet's network settings.
  static func make(options: EngineOptions) -> EngineNeuralSpeech {
    let state = options.stateDirectory.map { URL(fileURLWithPath: $0, isDirectory: true) }
    let client = HubClient(network: options.network ?? HubNetworkOptions())
    return EngineNeuralSpeech(installer: NeuralSpeechInstaller(stateDirectory: state, source: HubNeuralSpeechFileSource(client: client)))
  }

  func status() async -> NeuralSpeechInstaller.Status { await installer.status() }

  var isLoaded: Bool { loaded != nil }

  /// Renders one request with the installed model. Throws the unavailable-model error, without
  /// network access, when the model is missing or incomplete.
  func synthesize(text: String, voice: String, language: String, controls: NeuralSpeechControls) async throws -> NativeSpeechAudio {
    let folders = try await installer.installedFolders()
    try Task.checkCancellation()
    let generator: any NeuralSpeechGenerating
    if let loaded, loaded.installedAt == folders.manifest.installedAt {
      generator = loaded.generator
    } else {
      loaded = nil
      generator = try await loader(folders.model, folders.tokenizer)
      loads += 1
      loaded = (folders.manifest.installedAt, generator)
    }
    try Task.checkCancellation()
    lastUse = Date()
    defer { scheduleIdleUnload() }
    let output = try await generator.generate(text: text, voice: voice, language: language, instruction: controls.emotion.instruction)
    try Task.checkCancellation()
    return try NeuralSpeechAudio.render(samples: output.samples, sampleRate: output.sampleRate, speed: controls.speed,
      pitchSemitones: controls.pitchSemitones)
  }

  /// `acceptLicense` is the user's Download-action licence acceptance (see `NeuralSpeechInstaller.start`).
  func startInstall(acceptLicense: String? = nil) async throws -> NeuralSpeechInstaller.Status {
    try await installer.start(acceptLicense: acceptLicense)
  }

  func cancelInstall() async -> NeuralSpeechInstaller.Status { await installer.cancel() }

  /// Unloads the generator, then deletes the installed files.
  func remove() async throws -> NeuralSpeechInstaller.Status {
    loaded = nil
    return try await installer.remove()
  }

  func unload() { loaded = nil }

  private func scheduleIdleUnload() {
    idleTask?.cancel()
    let seconds = idleUnloadSeconds
    idleTask = Task { [weak self] in
      try? await Task.sleep(for: .seconds(seconds))
      guard !Task.isCancelled else { return }
      await self?.unloadIfIdle()
    }
  }

  private func unloadIfIdle() {
    if Date().timeIntervalSince(lastUse) >= idleUnloadSeconds { loaded = nil }
  }
}
