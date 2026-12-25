// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// The compute device for each T5 encoder and decoder block
/// (specs/orvlet-engine-safetensors-loading-v153-row-1194.md, "Per-layer placement").
/// Apple Silicon CPU and Metal share unified memory, so a placement selects the MLX stream
/// that runs the block. It never copies or moves weight bytes and is not memory offload.
struct NativeT5LayerDevices: Sendable, Equatable {
  enum Placement: String, Sendable { case cpu, gpu }

  let encoder: [Placement]
  let decoder: [Placement]

  static func allGPU(_ geometry: HF2000T5Geometry) -> Self {
    .init(encoder: Array(repeating: .gpu, count: geometry.encoderLayers),
      decoder: Array(repeating: .gpu, count: geometry.decoderLayers))
  }

  init(encoder: [Placement], decoder: [Placement]) {
    self.encoder = encoder; self.decoder = decoder
  }

  /// Parses `{"encoder": ["gpu", "cpu", ...], "decoder": [...]}`. Counts are checked against
  /// the checkpoint geometry by `validate(_:)` once the checkpoint is inspected.
  init(object: Any) throws {
    guard let object = object as? [String: Any], Set(object.keys) == ["encoder", "decoder"],
      let encoder = object["encoder"] as? [String], let decoder = object["decoder"] as? [String],
      (1...128).contains(encoder.count), (1...128).contains(decoder.count) else {
      throw NativeT5Tasks.invalid("T5 layer devices need encoder and decoder lists of \"cpu\" or \"gpu\", one per block.")
    }
    func placements(_ values: [String]) throws -> [Placement] {
      try values.map {
        guard let placement = Placement(rawValue: $0) else {
          throw NativeT5Tasks.invalid("A T5 layer device must be \"cpu\" or \"gpu\".")
        }
        return placement
      }
    }
    self.init(encoder: try placements(encoder), decoder: try placements(decoder))
  }

  func validate(_ geometry: HF2000T5Geometry) throws {
    guard encoder.count == geometry.encoderLayers, decoder.count == geometry.decoderLayers else {
      throw NativeT5Tasks.invalid("This T5 checkpoint has \(geometry.encoderLayers) encoder and \(geometry.decoderLayers) decoder blocks; list one device per block.")
    }
  }

  var json: [String: Any] { ["encoder": encoder.map(\.rawValue), "decoder": decoder.map(\.rawValue)] }

  static func device(_ placement: Placement) -> Device { placement == .cpu ? .cpu : .gpu }
}
