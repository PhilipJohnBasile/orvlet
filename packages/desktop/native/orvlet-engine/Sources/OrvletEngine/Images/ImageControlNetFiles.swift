// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Local ControlNet models (specs/orvlet-engine-controlnet-row1282-v153.md, "Ownership and model
// selection"): standalone diffusers `ControlNetModel` folders, judged read-only from their files.

import Foundation

struct ImageControlNetInspection: Sendable, Equatable {
  var configuration: StableDiffusionControlNetConfiguration?
  /// The condition the weights were trained on; nil when the model does not say.
  var mode: ImageControlMode?
  var reason: String
  var weightsBytes: UInt64
  var weightFiles: [URL]
}

enum ImageControlNetFiles {
  static let className = "ControlNetModel"
  static let capability = "image-control"

  /// The condition a ControlNet was trained on. diffusers configurations do not record it, so the
  /// published model name decides (for example `control_v11p_sd15_canny`,
  /// `control_v11f1p_sd15_depth`, `control_v11p_sd15_lineart`, `control_v11p_sd15_openpose`). An optional `orvlet_condition`
  /// configuration key overrides the name. A name naming none or several conditions is unknown.
  static func mode(configuration: [String: Any], names: [String]) -> ImageControlMode? {
    if let declared = configuration["orvlet_condition"] as? String {
      return ImageControlMode(rawValue: declared.lowercased())
    }
    let tokens = Set(names.flatMap { name in
      name.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init)
    })
    var found: Set<ImageControlMode> = []
    if tokens.contains("canny") { found.insert(.canny) }
    if tokens.contains("depth") { found.insert(.depth) }
    if tokens.contains("openpose") || tokens.contains("pose") { found.insert(.pose) }
    if tokens.contains("lineart") || names.contains(where: { $0.lowercased().contains("line-art") || $0.lowercased().contains("line_art") }) {
      found.insert(.lineart)
    }
    return found.count == 1 ? found.first : nil
  }

  static func inspect(_ folder: URL, names: [String]) -> ImageControlNetInspection {
    guard let json = HubModelFiles.json(folder.appendingPathComponent("config.json")) else {
      return .init(configuration: nil, mode: nil, reason: "config.json is missing.", weightsBytes: 0, weightFiles: [])
    }
    let configuration: StableDiffusionControlNetConfiguration
    do {
      configuration = try StableDiffusionControlNetConfiguration(json: json)
    } catch {
      return .init(configuration: nil, mode: nil, reason: (error as? CoreFailure)?.message ?? "This ControlNet is not supported.",
        weightsBytes: 0, weightFiles: [])
    }
    let files: [URL]
    switch ImageModelFiles.weightFiles(in: folder) {
    case .success(let found): files = found
    case .failure(let failure):
      return .init(configuration: nil, mode: nil, reason: failure.message, weightsBytes: 0, weightFiles: [])
    }
    let bytes = files.reduce(UInt64(0)) { $0 + UInt64(max(HubModelFiles.size($1), 0)) }
    guard let mode = mode(configuration: json, names: names) else {
      return .init(configuration: configuration, mode: nil,
        reason: "The ControlNet's condition (canny, lineart, depth or pose) cannot be determined from its name.",
        weightsBytes: bytes, weightFiles: files)
    }
    return .init(configuration: configuration, mode: mode,
      reason: "\(mode.rawValue) ControlNet for \(configuration.baseDescription) (safetensors).",
      weightsBytes: bytes, weightFiles: files)
  }

  /// The names a catalog entry is known by, for the condition rule.
  static func names(_ entry: EngineCatalogEntry) -> [String] {
    [entry.id, entry.name, entry.repository ?? "", entry.location.lastPathComponent]
  }

  static func assess(_ entry: inout EngineCatalogEntry) {
    let inspection = inspect(entry.location, names: names(entry))
    let usable = inspection.configuration != nil && inspection.mode != nil
    entry.kind = usable ? capability : "unsupported"
    entry.readiness = inspection.reason
    entry.capabilities = usable ? [capability, "image-control-\(inspection.mode!.rawValue)"] : []
  }
}
