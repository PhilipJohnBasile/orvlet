// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import Metal

/// The measured Q4_K_M / Q8_0 / BF16 comparison (specs/quantization-matrix-v153-row-1097.md): numbers,
/// settings and artifact identities only, never prompt or answer text.
struct QuantizationMatrixReceipt: Codable, Sendable, Equatable {
  struct Row: Codable, Sendable, Equatable {
    let modelId: String
    let quantization: String
    let format: String
    /// The artifact's bytes on disk, from the catalog.
    let weightsBytes: Int64
    /// SHA-256 of the GGUF file bytes (shards in order); nil for folder artifacts.
    let artifactSHA256: String?
    /// The bytes the loaded model reports holding.
    let loadedWeightsBytes: UInt64
    let contextTokens: Int
    /// Runtime memory sampled while only this artifact was loaded, right after its benchmark: the
    /// bytes allocated through the process's Metal device (`metal-allocated`), or the engine process
    /// footprint when Metal cannot report it (`process-footprint`). It is not the artifact size.
    let runtimeMemoryBytes: UInt64
    let runtimeMemorySource: String
    /// The same source sampled after the previous model was unloaded and before this one loaded.
    var runtimeMemoryBaselineBytes: UInt64? = nil
    let perplexity: Double
    let meanNegativeLogLikelihood: Double
    let scoredTokens: Int
    let corpusRevision: String
    /// Nil when no run produced two or more timed tokens; the UI says it was not measured.
    let medianGenerationTokensPerSecond: Double?
    /// Nil when no run observed the pure prompt-processing stage; the UI says it was not measured.
    let medianPromptTokensPerSecond: Double?
    let medianTimeToFirstTokenMs: Double
    let generationTokensPerSecond: [Double?]
    let measuredAt: String
  }

  var object = "orvlet.quantization-matrix"
  let version: String
  let runtimeRevision: String
  let createdAt: String
  let machine: EngineBenchmark.Receipt.Machine
  let corpusRevision: String
  let scoredTokens: Int
  let settings: EngineBenchmark.Receipt.RunSettings
  let rows: [Row]
  var receiptPath: String? = nil
}

extension EngineModelHost {
  /// Measures three explicit local artifacts one at a time through the normal load, turn and
  /// benchmark paths. Resident models are unloaded first so each memory sample covers one artifact,
  /// and nothing stays loaded afterwards. Any failure returns no matrix.
  func quantizationMatrix(modelIDs: [String], settings raw: EngineBenchmark.Settings,
    profile: NativeLoadProfile = NativeLoadProfile()) async throws -> QuantizationMatrixReceipt {
    var settings = try raw.validated()
    guard settings.qualificationInputTokenIDs == nil, !settings.qualificationTokenIDs else {
      throw EngineBenchmark.invalid("A quantization comparison does not capture token identities.")
    }
    settings.followUp = false
    let candidates = try QuantizationMatrixRequestV153Row1097.validate(modelIDs: modelIDs, catalog: await models())
    let formatter = ISO8601DateFormatter()
    var rows: [QuantizationMatrixReceipt.Row] = []
    var sequences: [[Int]] = []
    do {
      for candidate in candidates {
        try Task.checkCancellation()
        _ = try await unload()
        let baseline = try Self.runtimeMemorySample(baseline: true)
        _ = try await load(candidate.model.id, profile: profile)
        let score = try await scoreQuantizationSample(model: candidate.model.id)
        sequences.append(score.tokens)
        // Perplexity is comparable only when every artifact scores the same token IDs.
        guard sequences.allSatisfy({ $0 == sequences[0] }) else {
          throw CoreFailure(code: "invalid_input", message: "The selected models do not produce the same token IDs for the evaluation sample; perplexity is not comparable.")
        }
        let benchmark = try await EngineBenchmark.run(host: self, model: candidate.model.id, settings: settings)
        let memory = try Self.runtimeMemorySample()
        guard let loaded = await status().model, loaded.id == candidate.model.id else {
          throw CoreFailure(code: "provider_changed", message: "The compared model did not stay loaded.")
        }
        rows.append(.init(modelId: candidate.model.id, quantization: candidate.quantization, format: candidate.model.format,
          weightsBytes: candidate.model.sizeBytes, artifactSHA256: try await Self.artifactSHA256(candidate.model),
          loadedWeightsBytes: loaded.weightsBytes, contextTokens: loaded.contextTokens,
          runtimeMemoryBytes: memory.bytes, runtimeMemorySource: memory.source,
          runtimeMemoryBaselineBytes: baseline.source == memory.source ? baseline.bytes : nil,
          perplexity: score.measurement.perplexity, meanNegativeLogLikelihood: score.measurement.meanNegativeLogLikelihood,
          scoredTokens: score.measurement.scoredTokens, corpusRevision: score.measurement.corpusRevision,
          medianGenerationTokensPerSecond: benchmark.summary.medianGenerationTokensPerSecond,
          medianPromptTokensPerSecond: benchmark.summary.medianPromptTokensPerSecond,
          medianTimeToFirstTokenMs: benchmark.summary.medianTimeToFirstTokenMs,
          generationTokensPerSecond: benchmark.runs.map(\.generationTokensPerSecond),
          measuredAt: formatter.string(from: Date())))
      }
      let tokens = try QuantizationMatrixRequestV153Row1097.validateTokenSequences(sequences)
      _ = try await unload()
      return QuantizationMatrixReceipt(version: OrvletEngineMain.version, runtimeRevision: NativeGGUFModel.revision,
        createdAt: formatter.string(from: Date()),
        machine: .init(chip: EngineBenchmark.chip(), memoryBytes: ProcessInfo.processInfo.physicalMemory,
          osVersion: ProcessInfo.processInfo.operatingSystemVersionString),
        corpusRevision: QuantizationEvaluationSampleV153Row1097.revision, scoredTokens: tokens.count - 1,
        settings: .init(promptTokens: settings.promptTokens, maxTokens: settings.maxTokens, runs: settings.runs,
          temperature: 0, followUp: false, task: settings.task),
        rows: rows)
    } catch {
      _ = try? await unload()
      throw error
    }
  }

  /// Metal allocations of this process (llama.cpp and MLX both allocate through the system default
  /// device), or the process footprint when no Metal device is available.
  /// A baseline may be zero bytes; a sample with the model loaded may not.
  nonisolated static func runtimeMemorySample(baseline: Bool = false) throws -> (bytes: UInt64, source: String) {
    if let device = MTLCreateSystemDefaultDevice(), baseline || device.currentAllocatedSize > 0 {
      return (UInt64(device.currentAllocatedSize), "metal-allocated")
    }
    guard let footprint = processFootprint(), footprint > 0 else {
      throw CoreFailure(code: "unavailable_capability", message: "The engine could not sample its runtime memory.")
    }
    return (footprint, "process-footprint")
  }

  /// One exclusive turn on the already loaded candidate; this never loads or replaces a model.
  private func scoreQuantizationSample(model: String) async throws -> QuantizationSampleScore {
    let turn = try await prepareTurn(model: model, allowsLoad: false, allowShared: false)
    defer { finishRequest(modelID: turn.modelID, shared: turn.shared) }
    return try await turn.engine.scoreQuantizationSample(expectedModelID: turn.identity)
  }

  /// The GGUF bytes' SHA-256, read in 8 MiB chunks off the actor; nil for folder artifacts.
  nonisolated static func artifactSHA256(_ entry: EngineCatalogEntry) async throws -> String? {
    guard entry.format == "gguf" else { return nil }
    let urls = try GGUFModelMetadata.inspect(entry.location).artifactURLs
    return try await Task.detached(priority: .utility) {
      var hasher = SHA256()
      for url in urls {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        while let chunk = try handle.read(upToCount: 8 << 20), !chunk.isEmpty {
          try Task.checkCancellation()
          hasher.update(data: chunk)
        }
      }
      return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }.value
  }

  /// Writes a receipt to `{stateDirectory}/benchmarks/<UTC time>-quantization-matrix.json` (0700/0600).
  nonisolated static func saveQuantizationMatrix(_ receipt: QuantizationMatrixReceipt, stateDirectory: String) throws -> URL {
    let folder = URL(fileURLWithPath: stateDirectory, isDirectory: true).appendingPathComponent("benchmarks", isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let url = folder.appendingPathComponent("\(receipt.createdAt.replacingOccurrences(of: ":", with: ""))-quantization-matrix.json")
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    guard FileManager.default.createFile(atPath: url.path, contents: try encoder.encode(receipt), attributes: [.posixPermissions: 0o600]) else {
      throw CoreFailure(code: "provider_failure", message: "The quantization comparison receipt could not be written.")
    }
    return url
  }
}
