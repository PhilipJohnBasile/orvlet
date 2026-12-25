// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the self-contained tail of row 3399 (MSL guard /
// MLX-Swift sync) in
// `packages/shared/src/wave-a4/tensorfold-msl-guard-and-mlx-swift-sync.ts`:
// semver floors, embedding validation, sync-manifest admission, MTP drafter
// compatibility and branch-aware threadgroup byte accounting. The full
// `auditMetalTranslationUnit` depends on the MSL preprocessor/lexer and is
// intentionally left for a follow-up port.

import Foundation

private func positive3399(_ value: Int) -> Bool { value > 0 }

private func positiveDouble3399(_ value: Double) -> Bool {
  value.isFinite && value.truncatingRemainder(dividingBy: 1) == 0 && value > 0
}

private func atLeast3399(_ version: String, floor: [Int]) -> Bool {
  let pattern = "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$"
  guard let regex = try? NSRegularExpression(pattern: pattern),
        let match = regex.firstMatch(in: version, range: NSRange(version.startIndex..., in: version)),
        match.range == NSRange(version.startIndex..., in: version) else { return false }
  func group(_ index: Int) -> String {
    let range = Range(match.range(at: index), in: version)!
    return String(version[range])
  }
  if let prerelease = match.range(at: 4).location != NSNotFound ? group(4) : nil {
    if prerelease.split(separator: ".").contains(where: { $0.count > 1 && $0.hasPrefix("0") && $0.allSatisfy(\.isNumber) }) {
      return false
    }
  }
  for index in 0..<floor.count {
    let part = Int(group(index + 1))!
    if part != floor[index] { return part > floor[index] }
  }
  return match.range(at: 4).location == NSNotFound
}

func compatibleDependencies3399(swift: String, lm: String, mlx: String) -> Bool {
  atLeast3399(swift, floor: [0, 33, 0]) && atLeast3399(lm, floor: [3, 33, 0]) && atLeast3399(mlx, floor: [0, 32, 5])
}

let multimodalEmbeddingFactory3399: [String: String] = [
  "text": "token-ids", "image": "pixel-values", "audio": "waveform", "video": "frame-sequence",
]

func validateEmbedding3399(modality: String, input: String, dimension: Int, vector: [Double]) -> Bool {
  guard let expected = multimodalEmbeddingFactory3399[modality], expected == input,
        positive3399(dimension), vector.count == dimension else { return false }
  var squared = 0.0
  for value in vector {
    guard value.isFinite else { return false }
    squared += value * value
  }
  return abs(sqrt(squared) - 1) <= 1e-5
}

struct SyncManifest3399: Equatable, Sendable {
  let backend: String
  let prefixes: [String]
}

let syncManifests3399: [String: SyncManifest3399] = [
  "lfm3_vl": .init(backend: "metal", prefixes: ["vision_tower.", "language_model."]),
  "sensenova_loop": .init(backend: "mlx-affine", prefixes: ["model.layers.", "model.embed_tokens."]),
  "lfm2_dspark": .init(backend: "mlx", prefixes: ["layers.", "fc.", "markov_head.", "confidence_head."]),
  "nemotron_h_puzzle": .init(backend: "mlx", prefixes: ["backbone.layers.", "backbone.embeddings."]),
  "diffusion_gemma": .init(backend: "mlx", prefixes: ["model.layers.", "model.embed_tokens."]),
]

struct SyncManifestConfig3399: Equatable, Sendable {
  var checkpointModelType: String? = nil
  var architecture: String? = nil
  var visionWidth: Int? = nil
  var loopCount: Int? = nil
  var groupSize: Int? = nil
  var bits: Int? = nil
}

func admitSyncManifest3399(modelType: String, backend: String, keys: [String],
                           config: SyncManifestConfig3399) -> Bool {
  guard let manifest = syncManifests3399[modelType] else { return false }
  guard manifest.backend == backend,
        manifest.prefixes.allSatisfy({ prefix in keys.contains(where: { $0.hasPrefix(prefix) && $0.count > prefix.count }) }) else {
    return false
  }
  switch modelType {
  case "lfm3_vl":
    return config.visionWidth.map(positive3399) ?? false
  case "sensenova_loop":
    guard let loopCount = config.loopCount, positive3399(loopCount), loopCount > 1,
          [4, 8].contains(config.bits ?? 0), [32, 64, 128].contains(config.groupSize ?? 0) else { return false }
    return keys.contains { key in
      key.hasSuffix(".weight") && [".scales", ".biases"].allSatisfy { suffix in
        keys.contains(String(key.dropLast(7)) + suffix)
      }
    }
  case "lfm2_dspark":
    return config.checkpointModelType == "qwen3" && config.architecture == "Lfm2DSparkDraftModel"
  default:
    return true
  }
}

struct DrafterConfig3399: Equatable, Sendable {
  let vocabSize: Int
  let hiddenSize: Int
  let heads: Int
  let kvHeads: Int
  let dtype: String
  let quantization: String
  let bits: Int
  let groupSize: Int
  let ropeTheta: Double
  let ropeDimension: Int
  let tieEmbeddings: Bool
  let draftHorizon: Int
}

private func validDrafterConfig3399(_ config: DrafterConfig3399) -> Bool {
  guard [config.vocabSize, config.hiddenSize, config.heads, config.kvHeads,
         config.ropeDimension, config.draftHorizon].allSatisfy(positive3399),
        config.hiddenSize % config.heads == 0, config.heads % config.kvHeads == 0,
        config.ropeDimension <= config.hiddenSize / config.heads, config.ropeDimension % 2 == 0,
        config.ropeTheta.isFinite, config.ropeTheta > 0,
        ["float16", "bfloat16", "float32"].contains(config.dtype) else { return false }
  if config.quantization == "none" { return config.bits == 0 && config.groupSize == 0 }
  if config.quantization == "affine" {
    return [2, 4, 8].contains(config.bits) && [32, 64, 128].contains(config.groupSize) &&
      config.hiddenSize % config.groupSize == 0
  }
  return false
}

func validateMTPDrafterCompatibility3399(target: DrafterConfig3399, draft: DrafterConfig3399) -> Bool {
  guard validDrafterConfig3399(target), validDrafterConfig3399(draft),
        draft.draftHorizon <= target.draftHorizon,
        target.vocabSize == draft.vocabSize, target.hiddenSize == draft.hiddenSize,
        target.heads == draft.heads, target.kvHeads == draft.kvHeads, target.dtype == draft.dtype,
        target.quantization == draft.quantization, target.bits == draft.bits,
        target.groupSize == draft.groupSize, target.ropeTheta == draft.ropeTheta,
        target.ropeDimension == draft.ropeDimension, target.tieEmbeddings == draft.tieEmbeddings else {
    return false
  }
  return true
}

struct MslBranchCoord3399: Equatable, Sendable, Hashable {
  let forkId: Int
  let arm: Int
}

struct BranchByteItem3399: Equatable, Sendable {
  let bytes: Int
  let alignment: Int
  let branch: [MslBranchCoord3399]
}

func computeMaxBranchBytes3399(_ items: [BranchByteItem3399]) -> Int {
  if items.isEmpty { return 0 }
  var forkIds: [Int] = []
  for item in items {
    for coord in item.branch where !forkIds.contains(coord.forkId) { forkIds.append(coord.forkId) }
  }
  func sumAligned(_ sequence: [BranchByteItem3399]) -> Int {
    var total = 0
    for item in sequence {
      total = (total + item.alignment - 1) / item.alignment * item.alignment + item.bytes
    }
    return total
  }
  if forkIds.isEmpty || forkIds.count > 8 { return sumAligned(items) }
  let armsPerFork = forkIds.map { forkId in
    var arms: [Int] = []
    for item in items {
      for coord in item.branch where coord.forkId == forkId && !arms.contains(coord.arm) {
        arms.append(coord.arm)
      }
    }
    return arms
  }
  var chosen: [Int: Int] = [:]
  var maxBytes = 0
  func walk(_ index: Int) {
    if index == forkIds.count {
      let selected = items.filter { item in
        item.branch.allSatisfy { chosen[$0.forkId] == $0.arm }
      }
      maxBytes = max(maxBytes, sumAligned(selected))
      return
    }
    for arm in armsPerFork[index] {
      chosen[forkIds[index]] = arm
      walk(index + 1)
    }
  }
  walk(0)
  return maxBytes
}
