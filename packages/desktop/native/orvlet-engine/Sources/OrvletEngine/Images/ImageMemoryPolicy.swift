// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// How an image model shares memory with a loaded chat model (specs/orvlet-engine-images.md,
// "Memory"). Decided 2026-09-26: an image request never unloads or replaces the user's chat model.
// When the image model does not fit next to it, the request is refused with a message that names
// both and says how to free the memory; loading a chat model releases an idle image model instead.
// Foundation only, so the arithmetic is unit-tested without a GPU.

import Foundation

struct ImageMemoryPlan: Sendable, Equatable {
  /// Held while the image model stays loaded: its weights plus fixed overhead.
  let residentBytes: UInt64
  /// Held only while the weights load (the same rule as chat models: their size again).
  let loadingBytes: UInt64
  /// Held during one generation: activations and the VAE decode at the requested size.
  let workingBytes: UInt64
}

enum ImageMemoryPolicy {
  static let overheadBytes: UInt64 = 512 << 20
  static let baseWorkingBytes: UInt64 = 1 << 30

  /// Working memory per output pixel. Measured for Stable Diffusion (segmind/tiny-sd, 2026-09-26):
  /// the UNet's unfused attention at the finest latent grid (two batches for guidance) and the
  /// float32 VAE decoder each peak at about 10–11 KiB per pixel above the weights (1.8 and 2.8 GB at
  /// 512×512, 5.9 GB for the UNet at 768×768). FLUX decodes with a bfloat16 VAE (half the bytes) and
  /// fused attention (head size 128); its figure is an estimate, not a measurement.
  static func workingBytesPerPixel(_ family: ImageModelFamily) -> UInt64 {
    switch family {
    case .flux, .flux2Klein: 8 * 1024
    case .stableDiffusion: 12 * 1024
    }
  }

  static func plan(family: ImageModelFamily, weightsBytes: UInt64, width: Int, height: Int, adapterBytes: UInt64 = 0, largestFloat32WeightBytes: UInt64 = 0) -> ImageMemoryPlan {
    ImageMemoryPlan(
      residentBytes: weightsBytes + overheadBytes, loadingBytes: loading(weightsBytes: weightsBytes, adapterBytes: adapterBytes, largestFloat32WeightBytes: largestFloat32WeightBytes),
      workingBytes: working(family: family, width: width, height: height))
  }

  /// Conservative transient upper bound; saturates rather than wrapping an invalid estimate.
  static func loading(weightsBytes: UInt64, adapterBytes: UInt64, largestFloat32WeightBytes: UInt64 = 0) -> UInt64 {
    guard adapterBytes > 0 else { return weightsBytes }
    // A missing metadata estimate fails closed instead of silently omitting merge scratch.
    guard largestFloat32WeightBytes > 0 else { return UInt64.max }
    let (merge, mergeOverflow) = largestFloat32WeightBytes.multipliedReportingOverflow(by: 8)
    let (weights, weightOverflow) = weightsBytes.addingReportingOverflow(merge)
    let (adapters, adapterOverflow) = adapterBytes.multipliedReportingOverflow(by: 4)
    let (total, sumOverflow) = weights.addingReportingOverflow(adapters)
    return mergeOverflow || weightOverflow || adapterOverflow || sumOverflow ? UInt64.max : total
  }

  static func working(
    family: ImageModelFamily,
    width: Int,
    height: Int,
    sourceImageBytes: UInt64 = 0,
    maskImageBytes: UInt64 = 0,
    editsSource: Bool = false,
    hasMask: Bool = false
  ) -> UInt64 {
    let pixels = UInt64(width * height)
    // Account for compressed inputs and the decoded/normalized pixel and latent-mask buffers in
    // addition to the existing UNet and decoder working estimate.
    let editBuffersPerPixel: UInt64 = (editsSource ? 24 : 0) + (hasMask ? 5 : 0)
    return baseWorkingBytes + pixels * workingBytesPerPixel(family) + sourceImageBytes + maskImageBytes
      + pixels * editBuffersPerPixel
  }

  /// Extra working memory of a ControlNet generation: the ControlNet's own down and mid path at the
  /// UNet's per-pixel rate (it has no up path, so half), the decoded and prepared condition image
  /// (RGBA bytes, two float RGB copies, the batched MLX condition), the compressed input and its
  /// largest accepted decode (8 megapixels of RGBA).
  static func controlWorking(width: Int, height: Int, pngBytes: UInt64) -> UInt64 {
    let pixels = UInt64(width * height)
    let decode = UInt64(ImageControlCondition.maximumSourcePixels) * 4
    return pixels * (workingBytesPerPixel(.stableDiffusion) / 2) + pixels * (4 + 12 + 12 + 24) + pngBytes + decode
  }

  /// A chat model that is loaded now, as the refusal names it.
  struct ChatModel: Sendable, Equatable {
    let name: String
    let bytes: UInt64
  }

  /// Checks a reservation of `requiredBytes` before asking the governor, to explain a refusal.
  /// - Returns: nil when it fits, else the failure the client receives.
  static func refusal(
    requiredBytes: UInt64, availableBytes: UInt64, budgetBytes: UInt64, chatModel: ChatModel?, criticalPressure: Bool,
    imageModel: String
  ) -> CoreFailure? {
    if criticalPressure {
      return CoreFailure(code: "resource_pressure",
        message: "macOS reports critical memory pressure, so the Orvlet Engine is not starting image generation. Close other apps or unload a model, then retry.")
    }
    guard requiredBytes > availableBytes else { return nil }
    let needed = gigabytes(requiredBytes), free = gigabytes(availableBytes)
    if requiredBytes > budgetBytes {
      return CoreFailure(code: "unavailable_capability",
        message: "\(imageModel) needs about \(needed) of memory, more than the Orvlet Engine may use on this Mac (\(gigabytes(budgetBytes))). Choose a smaller image model.")
    }
    if let chatModel, requiredBytes <= availableBytes + chatModel.bytes {
      return CoreFailure(code: "resource_pressure",
        message: "\(imageModel) needs about \(needed) of memory and \(free) is free while the chat model \(chatModel.name) (\(gigabytes(chatModel.bytes))) is loaded. Image generation never unloads your chat model: unload it in Orvlet (Settings → Local models → Unload), then retry.")
    }
    return CoreFailure(code: "resource_pressure",
      message: "\(imageModel) needs about \(needed) of memory and \(free) is free now. Close other apps\(chatModel == nil ? "" : " or unload the chat model \(chatModel!.name)"), then retry.")
  }

  static func gigabytes(_ bytes: UInt64) -> String {
    String(format: "%.1f GB", Double(bytes) / 1_000_000_000)
  }
}
