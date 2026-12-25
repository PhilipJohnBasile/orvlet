// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// Opt-in residual-stream steering and projection probe for Flint (row 2164,
/// specs/orvlet-engine-flint-steering-rows-2164-2167.md). The direction file is user-supplied; with no
/// file the model keeps its ordinary residual stream and its output is unchanged.
///
/// File format (version 1):
/// `{"version": 1, "directions": [{"layer": 22, "vector": [ ...hiddenSize floats... ],
///   "mode": "add" | "ablate", "scale": 1.0}]}`
///
/// `add` shifts the residual stream after the layer by `scale * vector`; `ablate` removes
/// `scale * (hidden · unit) * unit`, the component along the direction. A probe flag logs each named
/// layer's projection `hidden · unit` once per load and never changes a generated token.
final class NativeFlintSteering: @unchecked Sendable {
  enum Mode: String, Codable, Sendable {
    case add
    case ablate
    /// Measure the projection without touching the residual stream.
    case probe
  }

  struct Direction: Codable, Equatable, Sendable {
    let layer: Int
    let vector: [Float]
    var mode: Mode = .add
    var scale: Float = 1

    enum CodingKeys: String, CodingKey { case layer, vector, mode, scale }

    init(layer: Int, vector: [Float], mode: Mode = .add, scale: Float = 1) {
      self.layer = layer; self.vector = vector; self.mode = mode; self.scale = scale
    }

    init(from decoder: any Decoder) throws {
      let container = try decoder.container(keyedBy: CodingKeys.self)
      layer = try container.decode(Int.self, forKey: .layer)
      vector = try container.decode([Float].self, forKey: .vector)
      mode = try container.decodeIfPresent(Mode.self, forKey: .mode) ?? .add
      scale = try container.decodeIfPresent(Float.self, forKey: .scale) ?? 1
    }
  }

  struct File: Codable, Equatable, Sendable {
    let version: Int
    let directions: [Direction]
  }

  static let currentVersion = 1
  static let maximumFileBytes = 16 * 1024 * 1024

  /// Per layer: the direction MLX multiplies by, and whether it is an ablation.
  private struct Applied {
    let array: MLXArray
    let unit: MLXArray
    let mode: Mode
    let scale: Float
  }

  private let hiddenSize: Int
  private let applied: [Int: Applied]
  private let probeLayers: Set<Int>
  private let probe: ((Int, Float, Float) -> Void)?
  private let lock = NSLock()
  private var loggedLayers = Set<Int>()

  /// `probeLayers` empty probes every steered layer; `probe` receives layer, projection and norm.
  convenience init(fileURL: URL, hiddenSize: Int, probeLayers: Set<Int> = [], probe: ((Int, Float, Float) -> Void)? = nil) throws {
    let data = try Data(contentsOf: fileURL)
    guard data.count <= Self.maximumFileBytes else {
      throw CoreFailure(code: "invalid_input", message: "The steering direction file is larger than 16 MiB.")
    }
    let file: File
    do { file = try JSONDecoder().decode(File.self, from: data) } catch {
      throw CoreFailure(code: "invalid_input", message: "The steering direction file is not valid version-1 JSON: \(error)")
    }
    try self.init(file: file, hiddenSize: hiddenSize, probeLayers: probeLayers, probe: probe)
  }

  init(file: File, hiddenSize: Int, probeLayers: Set<Int> = [], probe: ((Int, Float, Float) -> Void)? = nil) throws {
    guard file.version == Self.currentVersion, !file.directions.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "The steering direction file needs version 1 and at least one direction.")
    }
    self.hiddenSize = hiddenSize
    if probeLayers.isEmpty { self.probeLayers = Set(file.directions.map(\.layer)) }
    else { self.probeLayers = probeLayers }
    self.probe = probe
    var applied = [Int: Applied]()
    for direction in file.directions {
      guard direction.layer >= 0, direction.vector.count == hiddenSize else {
        throw CoreFailure(code: "invalid_input",
          message: "Steering layer \(direction.layer) needs a vector of \(hiddenSize) floats.")
      }
      guard direction.vector.allSatisfy(\.isFinite), direction.scale.isFinite else {
        throw CoreFailure(code: "invalid_input", message: "The steering direction must contain finite values.")
      }
      let magnitude = sqrt(direction.vector.reduce(0) { $0 + $1 * $1 })
      guard magnitude > 1e-6 else {
        throw CoreFailure(code: "invalid_input", message: "A steering direction cannot be the zero vector.")
      }
      let unit = direction.vector.map { $0 / magnitude }
      let shift = direction.mode == .add
        ? MLXArray(direction.vector.map { $0 * direction.scale }).reshaped(1, 1, hiddenSize)
        : MLXArray(unit).reshaped(1, 1, hiddenSize)
      applied[direction.layer] = Applied(array: shift, unit: MLXArray(unit).reshaped(1, 1, hiddenSize),
        mode: direction.mode, scale: direction.scale)
    }
    self.applied = applied
  }

  /// The layers this file steers or probes.
  var layers: Set<Int> { Set(applied.keys).union(probeLayers) }

  /// Whether `layer` receives steering arithmetic. A layer that is only probed is not.
  func steers(layer: Int) -> Bool { applied[layer]?.mode != .probe && applied[layer] != nil }

  /// The projection of `hidden` [batch, tokens, hidden] on the layer's unit direction and its norm.
  /// Nil when the layer has no direction.
  func projection(layer: Int, hidden: MLXArray) -> (projection: Float, norm: Float)? {
    guard let direction = applied[layer] else { return nil }
    let float = hidden.asType(.float32)
    let unit = direction.unit.asType(.float32)
    let projection = sum(float * unit).item(Float.self)
    let norm = sqrt(sum(float * float)).item(Float.self)
    return (projection, norm)
  }

  /// Applies the layer's direction after its residual add. Returns `hidden` unchanged when the layer
  /// has no direction, so a no-file load takes no branch in the model's arithmetic.
  func apply(layer: Int, hidden: MLXArray) -> MLXArray {
    guard let direction = applied[layer] else { return hidden }
    switch direction.mode {
    case .add:
      return hidden + direction.array.asType(hidden.dtype)
    case .ablate:
      let float = hidden.asType(.float32)
      let unit = direction.unit.asType(.float32)
      let component = sum(float * unit, axis: -1, keepDims: true)
      return (float - component * unit * direction.scale).asType(hidden.dtype)
    case .probe:
      return hidden
    }
  }

  /// Probes a layer once per load when a probe is configured and the layer is named.
  func note(layer: Int, hidden: MLXArray) {
    guard let probe, probeLayers.contains(layer) else { return }
    let first = lock.withLock {
      guard !loggedLayers.contains(layer) else { return false }
      loggedLayers.insert(layer)
      return true
    }
    guard first, let value = projection(layer: layer, hidden: hidden) else { return }
    probe(layer, value.projection, value.norm)
  }

  /// The product probe: one stderr line per named layer per loaded model.
  static func standardErrorProbe(layer: Int, projection: Float, norm: Float) {
    let line = String(format: "orvlet-engine: steering probe layer %d projection %.6f norm %.6f\n",
      layer, projection, norm)
    try? FileHandle.standardError.write(contentsOf: Data(line.utf8))
  }

  /// The file `scripts/flint-steering-direction.mjs` writes: one layer with one unit-scale direction.
  static func write(_ file: File, to url: URL) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    try encoder.encode(file).write(to: url, options: .atomic)
  }

  var hiddenWidth: Int { hiddenSize }
}
