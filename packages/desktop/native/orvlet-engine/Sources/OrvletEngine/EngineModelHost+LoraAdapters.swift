// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// How one inference request selects adapters (specs/orvlet-engine-lora-adapters.md).
enum EngineAdapterRequestSelection: Sendable, Equatable {
  /// Keep the preset, load-time or resident profile.
  case inherit
  /// The process-wide `/lora-adapters` defaults; the loaded profile stays resident.
  case apiDefault([NativeAdapterWeight])
  /// The request's own `lora` field; the previous profile is restored before the turn is released.
  case requestLocal([NativeAdapterWeight])

  var weights: [NativeAdapterWeight]? {
    switch self {
    case .inherit: nil
    case .apiDefault(let weights), .requestLocal(let weights): weights
    }
  }
}

extension NativeLoadProfile {
  /// This profile with exactly `weights` applied; a single full-weight adapter uses `adapter`, as a
  /// control `load {adapter}` does, so equal selections compare equal.
  func applyingAdapters(_ weights: [NativeAdapterWeight]) -> NativeLoadProfile {
    var profile = self
    if weights.count == 1, weights[0].weight == 1 {
      profile.adapter = weights[0].id
      profile.adapters = nil
    } else {
      profile.adapter = nil
      profile.adapters = weights.isEmpty ? nil : weights
    }
    return profile
  }

  /// The adapters this profile applies, ordered by id.
  var adapterWeights: [NativeAdapterWeight] {
    (adapters ?? adapter.map { [NativeAdapterWeight(id: $0)] } ?? []).sorted { $0.id < $1.id }
  }
}

extension EngineModelHost: EngineLoraAdapterManaging {
  /// Library entries with a validated MLX or GGUF adapter layout. Contents and checksums are
  /// verified when an adapter is selected or loaded.
  private func loraAdapterLibraryIDs() -> [String] {
    guard let directory = options.adaptersDirectory, !directory.isEmpty else { return [] }
    let root = URL(fileURLWithPath: directory, isDirectory: true)
    let fileManager = FileManager.default
    guard let names = try? fileManager.contentsOfDirectory(atPath: root.path) else { return [] }
    return names.filter { name in
      guard EngineResolvedAdapter.validID(name) else { return false }
      let folder = root.appendingPathComponent(name, isDirectory: true)
      return EngineResolvedAdapter.isDiscoverableFolder(folder, fileManager: fileManager)
    }.sorted()
  }

  private func loraAdapterIDMap() throws -> [Int: String] {
    do { return try EngineLoraAdaptersAPI.idMap(for: loraAdapterLibraryIDs()) }
    catch let error as EngineLoraAdapterInputError { throw CoreFailure(code: "invalid_input", message: error.description) }
  }

  func loraAdapterListings() async throws -> [EngineLoraAdapterListing] {
    let map = try loraAdapterIDMap()
    return map.keys.sorted().map { id in
      let adapterID = map[id]!
      return EngineLoraAdapterListing(id: id, path: adapterID, scale: loraAPIDefaults?[adapterID] ?? 0)
    }
  }

  /// Validates the complete list (IDs, scales, records, checksums, stack size) before replacing the
  /// defaults; any failure keeps the previous map.
  func replaceLoraAdapterDefaults(_ scales: [EngineLoraAdapterScale]) async throws -> [EngineLoraAdapterListing] {
    let weights = try resolveLoraWeights(scales)
    for weight in weights { _ = try EngineResolvedAdapter.resolve(weight.id, adaptersDirectory: options.adaptersDirectory) }
    loraAPIDefaults = Dictionary(uniqueKeysWithValues: weights.map { ($0.id, $0.weight) })
    return try await loraAdapterListings()
  }

  /// Public IDs and scales to library adapter weights, zero scales removed.
  func resolveLoraWeights(_ scales: [EngineLoraAdapterScale]) throws -> [NativeAdapterWeight] {
    do { return try EngineLoraAdaptersAPI.weights(for: scales, in: try loraAdapterIDMap()) }
    catch let error as EngineLoraAdapterInputError { throw CoreFailure(code: "invalid_input", message: error.description) }
  }

  /// The selection a request makes for `model`. Defaults apply only to load-capable local HTTP
  /// requests, and only the default adapters whose recorded base model and format match `model`.
  func adapterSelection(for request: LocalInferenceRequest, model: String) async throws -> EngineAdapterRequestSelection {
    if let lora = request.lora { return .requestLocal(try resolveLoraWeights(lora)) }
    guard request.appliesAPIAdapterDefaults, request.allowsModelLoad, let defaults = loraAPIDefaults else { return .inherit }
    let expectedFormat: EngineResolvedAdapter.AdapterFormat? = switch await entry(model)?.format {
    case "mlx", "safetensors": .mlx
    case "gguf": .gguf
    default: nil
    }
    let applicable: [String] = if let expectedFormat {
      defaults.keys.sorted().filter { id in
        guard let summary = EngineResolvedAdapter.recordedSummary(id, adaptersDirectory: options.adaptersDirectory) else {
          return false
        }
        return summary.baseModel == model && summary.format == expectedFormat
      }
    } else { [] }
    return .apiDefault(applicable.map { NativeAdapterWeight(id: $0, weight: defaults[$0]!) })
  }
}
