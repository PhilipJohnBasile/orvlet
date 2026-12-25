// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// A user-selected local adapter and the strength requested for this image-generation run.
struct DiffusionLoRASelectionV153: Sendable, Equatable {
  let path: String
  let scale: Float
}

/// A selected adapter after its path and file size have been checked. This is request-local; the
/// EngineImageHost keeps only the selected pipeline variant and the adapter's file identity.
struct ResolvedDiffusionLoRAV153: Sendable, Equatable {
  let url: URL
  let scale: Float
  let bytes: UInt64
  let identity: String
}

/// Safe loading and weighted merging for the Diffusers denoiser LoRAs accepted by the image engine.
///
/// The Engine accepts local safetensors selected by the user. It never loads Python pickles, silently
/// ignores an unmatched tensor, or downloads an adapter. Linear and 1x1-up convolution LoRA pairs
/// are merged into the denoiser weights before a pipeline is made resident.
enum DiffusionLoRAsV153 {
  static let maximumCount = 4
  static let maximumFileBytes: UInt64 = 256 << 20
  static let maximumTotalBytes: UInt64 = 512 << 20
  static let scaleRange: ClosedRange<Float> = -4...4
  static let maximumHeaderBytes: UInt64 = 8 << 20
  static let metadataScratchBytes: UInt64 = 128 << 20

  static func resolve(_ selections: [DiffusionLoRASelectionV153]) throws
    -> [ResolvedDiffusionLoRAV153]
  {
    guard selections.count <= maximumCount else {
      throw LocalAPIInputError.invalid("Choose at most \(maximumCount) image LoRA files.")
    }
    var total: UInt64 = 0
    var paths = Set<String>()
    return try selections.map { selection in
      guard selection.path.utf8.count <= 4096, selection.path.hasPrefix("/"),
        selection.scale.isFinite, scaleRange.contains(selection.scale)
      else {
        throw LocalAPIInputError.invalid(
          "An image LoRA needs an absolute local path and a scale from -4 to 4.")
      }
      let selectedURL = URL(fileURLWithPath: selection.path).standardizedFileURL
      let url = selectedURL.resolvingSymlinksInPath().standardizedFileURL
      guard url.pathExtension.lowercased() == "safetensors" else {
        throw invalid(url, "must be a .safetensors file")
      }
      guard let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
        attributes[.type] as? FileAttributeType == .typeRegular,
        let size = (attributes[.size] as? NSNumber)?.uint64Value, size > 0
      else {
        throw invalid(url, "is missing or is not a regular file")
      }
      guard size <= maximumFileBytes else {
        throw invalid(url, "exceeds the 256 MiB per-file limit")
      }
      guard size <= maximumTotalBytes - total else {
        throw LocalAPIInputError.invalid(
          "Selected image LoRAs exceed the 512 MiB combined size limit.")
      }
      guard paths.insert(url.path).inserted else {
        throw invalid(url, "was selected more than once")
      }
      total += size
      return ResolvedDiffusionLoRAV153(
        url: url, scale: selection.scale, bytes: size,
        identity: ImageModelFiles.identity([url]).first ?? "")
    }
  }

  /// The cache key records the explicit selection, while `identity` separately detects edits to a
  /// selected file. Keeping them separate lets the host refuse a changed file before it reloads it.
  static func variantIdentity(_ loras: [ResolvedDiffusionLoRAV153]) -> [String] {
    loras.map { "\($0.url.path)|scale=\($0.scale.bitPattern)" }
  }

  /// Adds each selected adapter's weighted delta to matching denoiser weights. The complete tensor
  /// set of every file must be consumed by a compatible target; no unsupported layer is skipped.
  static func merge(
    into weights: inout [String: MLXArray],
    loras: [ResolvedDiffusionLoRAV153],
    family: ImageModelFamily
  ) throws {
    for lora in loras {
      try Task.checkCancellation()
      let arrays: [String: MLXArray]
      do {
        _ = try largestFloat32WeightBytes(in: [lora.url])
        arrays = try loadArrays(url: lora.url)
      } catch {
        throw invalid(lora.url, "could not be read as safetensors (\(error.localizedDescription))")
      }
      let adapterKeys = Set(arrays.keys.filter(isAdapterWeightKey))
      let alphaKeys = Set(arrays.keys.filter(isAlphaKey))
      guard !adapterKeys.isEmpty else {
        throw invalid(lora.url, "contains no supported LoRA weights")
      }

      var consumed = Set<String>()
      var consumedAlpha = Set<String>()
      for target in weights.keys.filter({ $0.hasSuffix(".weight") }).sorted() {
        try Task.checkCancellation()
        guard let base = weights[target] else { continue }
        let layer = String(target.dropLast(".weight".count))
        let candidates = pairCandidates(for: layer, family: family)
        let present = candidates.filter {
          adapterKeys.contains($0.down) || adapterKeys.contains($0.up)
        }
        guard !present.isEmpty else { continue }
        guard present.count == 1, let pair = present.first,
          let down = arrays[pair.down], let up = arrays[pair.up]
        else {
          throw invalid(lora.url, "has an incomplete or ambiguous LoRA pair for \(target)")
        }
        // Validate rank before alpha reads dim(0); malformed scalar tensors must not trap.
        guard [2, 4].contains(down.ndim), [2, 4].contains(up.ndim), down.dim(0) > 0, up.dim(0) > 0 else {
          throw invalid(lora.url, "has an unsupported LoRA tensor rank for \(target)")
        }
        guard consumed.insert(pair.down).inserted, consumed.insert(pair.up).inserted else {
          throw invalid(lora.url, "maps more than one adapter tensor pair to \(target)")
        }
        let matchingAlpha = pair.alpha.filter(alphaKeys.contains)
        guard matchingAlpha.count <= 1 else {
          throw invalid(lora.url, "has ambiguous alpha metadata for \(target)")
        }
        let alphaMultiplier: Float
        if let alphaKey = matchingAlpha.first, let alpha = arrays[alphaKey] {
          guard consumedAlpha.insert(alphaKey).inserted else {
            throw invalid(lora.url, "reuses alpha metadata for more than one layer")
          }
          alphaMultiplier = try alphaScale(
            alpha, rank: down.dim(0), label: target, source: lora.url)
        } else {
          alphaMultiplier = 1
        }
        let delta = try delta(up: up, down: down, target: base, label: target, source: lora.url)
        if lora.scale != 0 {
          let merged = base.asType(.float32) + delta * (lora.scale * alphaMultiplier)
          eval(merged)
          try Task.checkCancellation()
          let replacement = merged.asType(base.dtype)
          // Finish the cast now so earlier float32 graphs do not accumulate across targets.
          eval(replacement)
          try Task.checkCancellation()
          weights[target] = replacement
        }
      }

      try Task.checkCancellation()
      guard consumed == adapterKeys else {
        let unmatched =
          (adapterKeys.subtracting(consumed).union(consumed.subtracting(adapterKeys))).sorted()
          .first
          ?? "unknown tensor"
        throw invalid(lora.url, "contains an unsupported or unmatched tensor \(unmatched)")
      }
      guard consumedAlpha == alphaKeys else {
        let unmatched =
          alphaKeys.subtracting(consumedAlpha).sorted().first ?? "unknown alpha tensor"
        throw invalid(
          lora.url, "contains alpha metadata without a supported LoRA pair (\(unmatched))")
      }
      let nonAdapterTensor = arrays.keys.sorted().first(where: {
        !isAdapterWeightKey($0) && !isAlphaKey($0)
      })
      guard nonAdapterTensor == nil else {
        throw invalid(lora.url, "contains a tensor that is not part of a supported LoRA pair")
      }
    }
  }

  /// Largest floating weight projected to float32. Reads bounded headers and, only for CLIP,
  /// its optional bounded position payload. The caller holds metadataScratchBytes through the
  /// existing governor before invoking this function.
  /// `scalarCounters` names discarded I64 scalar buffers a component may carry, such as the FLUX.2
  /// VAE's BatchNorm `bn.num_batches_tracked`; every other integer tensor is still refused.
  static func largestFloat32WeightBytes(
    in files: [URL], clipPositionCount: Int? = nil, scalarCounters: Set<String> = []
  ) throws -> UInt64 {
    guard !files.isEmpty else { throw LocalAPIInputError.invalid("The image denoiser has no weight files.") }
    var largest: UInt64 = 0
    var positionBufferSeen = false
    for file in files {
      try Task.checkCancellation()
      let before = try LocalMLXModel.fileIdentity(file)
      guard before.size >= 8 else { throw invalid(file, "has an incomplete safetensors header") }
      let handle = try FileHandle(forReadingFrom: file)
      defer { try? handle.close() }
      guard let prefix = try handle.read(upToCount: 8), prefix.count == 8 else {
        throw invalid(file, "has an incomplete safetensors header")
      }
      let headerBytes = prefix.enumerated().reduce(UInt64(0)) { $0 | (UInt64($1.element) << (8 * $1.offset)) }
      guard headerBytes > 0, headerBytes <= maximumHeaderBytes, headerBytes <= before.size - 8,
        let data = try handle.read(upToCount: Int(headerBytes)), data.count == Int(headerBytes),
        let header = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
        throw invalid(file, "has invalid or oversized safetensors metadata (8 MiB maximum)")
      }
      largest = max(largest, try largestFloat32WeightBytes(header: header,
        dataBytes: before.size - 8 - headerBytes, source: file, clipPositionCount: clipPositionCount,
        scalarCounters: scalarCounters))
      if let positions = clipPositionCount {
        for name in clipPositionBufferNames where header[name] != nil {
          guard !positionBufferSeen else { throw invalid(file, "has duplicate CLIP position buffers") }
          positionBufferSeen = true
          // Header admission has already validated this bounded I64 range and its geometry.
          let tensor = header[name] as! [String: Any]
          let offsets = tensor["data_offsets"] as! [NSNumber]
          let start = try metadataInteger(offsets[0], positive: false, source: file)
          try handle.seek(toOffset: 8 + headerBytes + start)
          guard let payload = try handle.read(upToCount: positions * 8) else {
            throw invalid(file, "has an incomplete CLIP position buffer")
          }
          try validateCLIPPositionPayload(payload, positions: positions, source: file)
          try Task.checkCancellation()
        }
      }
      guard try LocalMLXModel.fileIdentity(file) == before else {
        throw CoreFailure(code: "provider_changed", message: "Image denoiser metadata changed during inspection. Retry.")
      }
    }
    guard largest > 0 else { throw LocalAPIInputError.invalid("The image denoiser has no supported weight tensors.") }
    return largest
  }

  /// Header geometry is validated independently of loading MLX arrays. Contiguous ranges prevent
  /// a short/overlapping data range from understating the actual tensor allocation.
  static func largestFloat32WeightBytes(header: [String: Any], dataBytes: UInt64, source: URL,
    clipPositionCount: Int? = nil, scalarCounters: Set<String> = []) throws -> UInt64 {
    if let positions = clipPositionCount {
      guard (1...1024).contains(positions),
        clipPositionBufferNames.filter({ header[$0] != nil }).count <= 1 else {
        throw invalid(source, "has invalid or duplicate CLIP position buffers")
      }
    }
    var largest: UInt64 = 0
    var ranges: [(UInt64, UInt64)] = []
    let dtypeBytes: [String: UInt64] = ["F16": 2, "BF16": 2, "F32": 4]
    for (name, raw) in header where name != "__metadata__" {
      try Task.checkCancellation()
      let isPositionBuffer = clipPositionCount != nil && clipPositionBufferNames.contains(name)
      let isScalarCounter = scalarCounters.contains(name)
      let allowedDTypes = isPositionBuffer || isScalarCounter ? ["I64": UInt64(8)] : dtypeBytes
      guard let tensor = raw as? [String: Any], Set(tensor.keys) == ["dtype", "shape", "data_offsets"],
        let dtype = tensor["dtype"] as? String, let bytes = allowedDTypes[dtype],
        let shape = tensor["shape"] as? [NSNumber], shape.count <= 8,
        let offsets = tensor["data_offsets"] as? [NSNumber], offsets.count == 2 else {
        throw invalid(source, "has unsupported denoiser tensor metadata")
      }
      let dimensions = try shape.map { try metadataInteger($0, positive: true, source: source) }
      if isScalarCounter, !dimensions.isEmpty {
        throw invalid(source, "has a non-scalar \(name)")
      }
      if isPositionBuffer {
        guard dimensions == [1, UInt64(clipPositionCount!)] else {
          throw invalid(source, "has a CLIP position buffer with the wrong shape")
        }
      }
      let start = try metadataInteger(offsets[0], positive: false, source: source)
      let end = try metadataInteger(offsets[1], positive: false, source: source)
      let elements = try LocalMLXModel.checkedProduct(dimensions)
      let stored = try LocalMLXModel.checkedProduct([elements, bytes])
      guard start < end, end <= dataBytes, end - start == stored else {
        throw invalid(source, "has inconsistent denoiser tensor offsets or geometry")
      }
      ranges.append((start, end))
      if name.hasSuffix(".weight") {
        largest = max(largest, try LocalMLXModel.checkedProduct([elements, 4]))
      }
    }
    ranges.sort { $0.0 < $1.0 }
    var previous: UInt64 = 0
    for range in ranges {
      guard range.0 == previous else { throw invalid(source, "has overlapping or unvalidated tensor data") }
      previous = range.1
    }
    guard previous == dataBytes else { throw invalid(source, "has incomplete or unvalidated tensor data") }
    return largest
  }

  private static let clipPositionBufferNames = [
    "text_model.embeddings.position_ids", "embeddings.position_ids",
  ]

  /// A validated optional CPU buffer, never a learned tensor or a denoiser/LoRA dtype exception.
  static func validateCLIPPositionPayload(_ payload: Data, positions: Int, source: URL) throws {
    guard (1...1024).contains(positions), payload.count == positions * 8 else {
      throw invalid(source, "has an incomplete or oversized CLIP position buffer")
    }
    let sequential = payload.withUnsafeBytes { bytes in
      (0..<positions).allSatisfy { index in
        bytes.loadUnaligned(fromByteOffset: index * 8, as: Int64.self).littleEndian == Int64(index)
      }
    }
    guard sequential else { throw invalid(source, "has nonsequential CLIP position IDs") }
  }

  private static func metadataInteger(_ number: NSNumber, positive: Bool, source: URL) throws -> UInt64 {
    guard CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue <= 9_007_199_254_740_991,
      let value = UInt64(exactly: number.doubleValue), !positive || value > 0 else {
      throw invalid(source, "has invalid denoiser tensor geometry")
    }
    return value
  }

  private struct Pair: Hashable {
    let down: String
    let up: String
    let alpha: [String]
  }

  private static func pairCandidates(for layer: String, family: ImageModelFamily) -> [Pair] {
    let pathVariants = Set([layer, rawDiffusersAlias(for: layer)])
    let component = family == .stableDiffusion ? "unet" : "transformer"
    var candidates = Set<Pair>()
    for path in pathVariants {
      for prefix in ["", "\(component).", "model.diffusion_model.", "diffusion_model."] {
        let base = prefix + path
        for (downName, upName) in [("lora_A", "lora_B"), ("lora_down", "lora_up"), ("lora.down", "lora.up")] {
          for adapterName in ["", ".default"] {
            candidates.insert(
              Pair(
                down: "\(base).\(downName)\(adapterName).weight",
                up: "\(base).\(upName)\(adapterName).weight",
                alpha: ["\(base).alpha", "\(base).lora_alpha", "\(base).default.alpha"]))
          }
        }
      }
      let underscore = path.replacingOccurrences(of: ".", with: "_")
      let kohya = "lora_\(component)_\(underscore)"
      candidates.insert(
        Pair(
          down: "\(kohya).lora_down.weight", up: "\(kohya).lora_up.weight",
          alpha: ["\(kohya).alpha"]))
      candidates.insert(
        Pair(
          down: "\(kohya).lora_A.weight", up: "\(kohya).lora_B.weight", alpha: ["\(kohya).alpha"]))
    }
    return candidates.sorted { lhs, rhs in
      lhs.down == rhs.down ? lhs.up < rhs.up : lhs.down < rhs.down
    }
  }

  /// Model keys were normalized on load. Include the common original Diffusers spelling when
  /// looking up adapter keys.
  private static func rawDiffusersAlias(for layer: String) -> String {
    let alias = layer
      .replacingOccurrences(of: ".to_out.", with: ".to_out.0.")
      .replacingOccurrences(of: ".proj_in.", with: ".net.0.proj.")
      .replacingOccurrences(of: ".proj_out.", with: ".net.2.")
    return alias.hasSuffix(".to_out") ? alias + ".0" : alias
  }

  private static func isAdapterWeightKey(_ key: String) -> Bool {
    key.contains(".lora_A.") || key.contains(".lora_B.") || key.contains(".lora_down.")
      || key.contains(".lora_up.") || key.contains(".lora.down.") || key.contains(".lora.up.")
  }

  private static func isAlphaKey(_ key: String) -> Bool {
    key.hasSuffix(".alpha") || key.hasSuffix(".lora_alpha")
  }

  /// Kohya exports alpha per layer. The standard LoRA strength is alpha/rank; a missing alpha
  /// defaults to 1. Safetensors alpha metadata is bounded so corrupt values cannot create infinities.
  private static func alphaScale(_ alpha: MLXArray, rank: Int, label: String, source: URL) throws
    -> Float
  {
    let values = alpha.asArray(Float.self)
    guard rank > 0, values.count == 1, let value = values.first, value.isFinite,
      abs(value / Float(rank)) <= 16
    else {
      throw invalid(source, "has invalid alpha metadata for \(label)")
    }
    return value / Float(rank)
  }

  private static func delta(
    up: MLXArray, down: MLXArray, target: MLXArray, label: String, source: URL
  ) throws -> MLXArray {
    if target.ndim == 2 {
      guard down.ndim == 2, up.ndim == 2,
        down.dim(1) == target.dim(1), up.dim(0) == target.dim(0), up.dim(1) == down.dim(0)
      else {
        throw invalid(source, "has LoRA dimensions that do not fit \(label)")
      }
      return matmul(up.asType(.float32), down.asType(.float32))
    }
    if target.ndim == 4 {
      let (outputs, height, width, inputs) = (
        target.dim(0), target.dim(1), target.dim(2), target.dim(3)
      )
      let downRank: Int
      let downInputs: Int
      let downHeight: Int
      let downWidth: Int
      if down.ndim == 4 {
        (downRank, downInputs, downHeight, downWidth) = (
          down.dim(0), down.dim(1), down.dim(2), down.dim(3)
        )
      } else if down.ndim == 2, width * height > 0, down.dim(1) == inputs * height * width {
        (downRank, downInputs, downHeight, downWidth) = (down.dim(0), inputs, height, width)
      } else {
        throw invalid(source, "has LoRA dimensions that do not fit \(label)")
      }
      let upRank: Int
      let upOutputs: Int
      if up.ndim == 4, up.dim(2) == 1, up.dim(3) == 1 {
        (upOutputs, upRank) = (up.dim(0), up.dim(1))
      } else if up.ndim == 2 {
        (upOutputs, upRank) = (up.dim(0), up.dim(1))
      } else {
        throw invalid(source, "has a non-1x1 up projection for \(label)")
      }
      guard downInputs == inputs, downHeight == height, downWidth == width, upOutputs == outputs,
        upRank == downRank
      else {
        throw invalid(source, "has LoRA dimensions that do not fit \(label)")
      }
      return matmul(
        up.asType(.float32).reshaped(outputs, upRank),
        down.asType(.float32).reshaped(downRank, inputs * height * width)
      )
      .reshaped(outputs, inputs, height, width).transposed(0, 2, 3, 1)
    }
    throw invalid(source, "targets an unsupported weight layout at \(label)")
  }

  private static func invalid(_ url: URL, _ reason: String) -> LocalAPIInputError {
    .invalid("Image LoRA '\(url.lastPathComponent)' \(reason).")
  }
}
