// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import Foundation
import ImageIO
import MLX

/// Admission limits for one OCR page (specs/native-ocr-unlimited-row2412.md, "Page admission").
/// A page is checked against its decoded dimensions, before any view is resized, converted to a
/// float tensor or handed to the model.
struct NativeOCRPageBudget: Sendable, Equatable {
  /// Pixels of the source page as decoded.
  var maximumSourcePixels = EngineImageLimits.maximumSourcePixels
  /// Image placeholder tokens the page expands to in the prompt.
  var maximumImageTokens = 4096
  /// Pixels of all RGB views fed to the vision towers (global view plus crops).
  var maximumPayloadPixels = 1024 * 1024 + 32 * 640 * 640

  static let baseSize = 1024
  static let tileSize = 640
  static let maximumCrops = 32
}

/// The geometry of one page: the crop grid, the token count and the payload size.
struct NativeOCRPagePlan: Sendable, Equatable {
  let width: Int
  let height: Int
  let cropGrid: (width: Int, height: Int)
  let imageTokens: Int
  let payloadPixels: Int

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.width == rhs.width && lhs.height == rhs.height && lhs.cropGrid == rhs.cropGrid
      && lhs.imageTokens == rhs.imageTokens && lhs.payloadPixels == rhs.payloadPixels
  }

  var cropCount: Int { cropGrid.width > 1 || cropGrid.height > 1 ? cropGrid.width * cropGrid.height : 0 }

  /// Plans a page from its dimensions alone and refuses one over the budget.
  /// `crops` false reads the page as one global view; `maximumCrops` is the checkpoint's tile limit.
  static func admit(
    width: Int, height: Int, budget: NativeOCRPageBudget, crops allowCrops: Bool = true,
    maximumCrops: Int = NativeOCRPageBudget.maximumCrops
  ) throws -> Self {
    guard width > 0, height > 0 else {
      throw CoreFailure(code: "invalid_input", message: "The page image has no pixels.")
    }
    let source = width.multipliedReportingOverflow(by: height)
    if source.overflow || source.partialValue > budget.maximumSourcePixels {
      throw CoreFailure(
        code: "page_too_large",
        message:
          "The page is \(width)x\(height) pixels, over the \(budget.maximumSourcePixels)-pixel page budget. Nothing was sent to the model.")
    }
    let grid: (width: Int, height: Int) =
      !allowCrops || (width <= NativeOCRPageBudget.tileSize && height <= NativeOCRPageBudget.tileSize)
      ? (1, 1) : closestRatio(width: width, height: height, maximumCrops: maximumCrops)
    let crops = grid.width > 1 || grid.height > 1 ? grid.width * grid.height : 0
    let global = NativeOCRPageBudget.baseSize / 16 / 4  // 16 query rows
    var tokens = (global + 1) * global + 1
    if crops > 0 {
      let cell = NativeOCRPageBudget.tileSize / 16 / 4  // 10 per tile side
      tokens += (cell * grid.width + 1) * (cell * grid.height)
    }
    let payload = NativeOCRPageBudget.baseSize * NativeOCRPageBudget.baseSize + crops * NativeOCRPageBudget.tileSize * NativeOCRPageBudget.tileSize
    if tokens > budget.maximumImageTokens {
      throw CoreFailure(
        code: "page_too_large",
        message:
          "The page expands to \(tokens) image tokens (\(grid.width)x\(grid.height) tiles), over the \(budget.maximumImageTokens)-token budget. Nothing was sent to the model.")
    }
    if payload > budget.maximumPayloadPixels {
      throw CoreFailure(
        code: "page_too_large",
        message:
          "The page needs \(payload) view pixels, over the \(budget.maximumPayloadPixels)-pixel payload budget. Nothing was sent to the model.")
    }
    return Self(width: width, height: height, cropGrid: grid, imageTokens: tokens, payloadPixels: payload)
  }

  /// The tile grid whose aspect ratio is closest to the page (2 to 32 tiles).
  static func closestRatio(width: Int, height: Int, maximumCrops: Int = NativeOCRPageBudget.maximumCrops) -> (width: Int, height: Int) {
    let aspect = Double(width) / Double(height)
    var ratios = Set<[Int]>()
    for n in 2...max(2, maximumCrops) {
      for i in 1...n { for j in 1...n where i * j <= maximumCrops && i * j >= 2 { ratios.insert([i, j]) } }
    }
    let sorted = ratios.sorted { ($0[0] * $0[1], $0[0], $0[1]) < ($1[0] * $1[1], $1[0], $1[1]) }
    var best = [1, 1]
    var bestDifference = Double.infinity
    let area = Double(width * height)
    for ratio in sorted {
      let difference = abs(aspect - Double(ratio[0]) / Double(ratio[1]))
      if difference < bestDifference {
        bestDifference = difference
        best = ratio
      } else if difference == bestDifference,
        area > 0.5 * Double(NativeOCRPageBudget.tileSize * NativeOCRPageBudget.tileSize * ratio[0] * ratio[1])
      {
        best = ratio
      }
    }
    return (best[0], best[1])
  }
}

/// Decoded views of one page, ready for the vision towers (NHWC, bfloat16, mean/std 0.5).
struct NativeOCRPageViews {
  let global: MLXArray
  let crops: MLXArray?
}

enum NativeOCRPageReader {
  /// Reads the pixel dimensions of an encoded image without decoding it.
  static func dimensions(of data: Data) throws -> (width: Int, height: Int) {
    guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
      CGImageSourceGetCount(source) >= 1,
      let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
      let height = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue
    else { throw CoreFailure(code: "invalid_input", message: "The page is not a readable image.") }
    return (width, height)
  }

  /// Decodes the page and builds the global view and the crops. Call only after `admit`.
  /// The views reproduce the reference preprocessing pixel for pixel: libjpeg decoding (islow DCT, fancy
  /// upsampling) and Pillow's bicubic resampling, the same arithmetic the CLIP image path uses.
  static func views(of data: Data, plan: NativeOCRPagePlan) throws -> NativeOCRPageViews {
    let source = try sourcePixels(data, width: plan.width, height: plan.height)
    let base = NativeOCRPageBudget.baseSize
    let tile = NativeOCRPageBudget.tileSize
    // Global view: the page fitted into base x base, centred on the mean colour. The fitted size and the offset
    // round half to even, as the reference preprocessing (PIL ImageOps.pad) does.
    let fit = globalFit(width: plan.width, height: plan.height, base: base)
    let fitted = try NativeCLIPImagePreprocessor.pillowBicubicResize(
      source, width: plan.width, height: plan.height, toWidth: fit.width, toHeight: fit.height)
    var canvas = [UInt8](repeating: 127, count: base * base * 3)
    for row in 0..<fit.height {
      let destination = ((row + fit.y) * base + fit.x) * 3
      canvas.replaceSubrange(destination..<(destination + fit.width * 3), with: fitted[(row * fit.width * 3)..<((row + 1) * fit.width * 3)])
    }
    let global = normalized(canvas, width: base, height: base)
    guard plan.cropCount > 0 else { return NativeOCRPageViews(global: global, crops: nil) }
    let (gridW, gridH) = plan.cropGrid
    let resized = try NativeCLIPImagePreprocessor.pillowBicubicResize(
      source, width: plan.width, height: plan.height, toWidth: tile * gridW, toHeight: tile * gridH)
    var tiles = [MLXArray]()
    let stride = tile * gridW * 3
    for index in 0..<(gridW * gridH) {
      let column = index % gridW
      let rowIndex = index / gridW
      var buffer = [UInt8]()
      buffer.reserveCapacity(tile * tile * 3)
      for row in 0..<tile {
        let start = (rowIndex * tile + row) * stride + column * tile * 3
        buffer.append(contentsOf: resized[start..<(start + tile * 3)])
      }
      tiles.append(normalized(buffer, width: tile, height: tile))
    }
    return NativeOCRPageViews(global: global, crops: concatenated(tiles, axis: 0))
  }

  /// The page's eight-bit RGB at its own size. JPEG goes through libjpeg; other formats keep their stored RGB
  /// (alpha dropped, as an RGB conversion does). A premultiplied transparent page is flattened on white instead.
  static func sourcePixels(_ data: Data, width: Int, height: Int) throws -> [UInt8] {
    if NativeCLIPJPEGDecoder.isJPEG(data),
      let rgb = try? NativeCLIPJPEGDecoder.rgb(data, width: width, height: height, maximumBytes: EngineImageLimits.maximumImageBytes * 4)
    {
      return rgb
    }
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
      image.width == width, image.height == height
    else { throw CoreFailure(code: "invalid_input", message: "The page is not a readable image.") }
    if let rgb = try? NativeCLIPImagePreprocessor.rgb(image, maximumPixels: width * height, maximumSide: max(width, height)) {
      return rgb
    }
    return try pixels(image, width: width, height: height)
  }

  /// Size and offset of a page fitted into the square global view: the longer side becomes `base`, the other
  /// keeps the aspect ratio, and the page is centred. Both roundings are half to even.
  static func globalFit(width: Int, height: Int, base: Int) -> (width: Int, height: Int, x: Int, y: Int) {
    if width == height { return (base, base, 0, 0) }
    if width > height {
      let fitted = max(1, Int((Double(height) / Double(width) * Double(base)).rounded(.toNearestOrEven)))
      return (base, fitted, 0, Int((Double(base - fitted) * 0.5).rounded(.toNearestOrEven)))
    }
    let fitted = max(1, Int((Double(width) / Double(height) * Double(base)).rounded(.toNearestOrEven)))
    return (fitted, base, Int((Double(base - fitted) * 0.5).rounded(.toNearestOrEven)), 0)
  }

  /// RGB bytes of the image scaled to the size with high-quality interpolation (alpha flattened on white).
  private static func pixels(_ image: CGImage, width: Int, height: Int) throws -> [UInt8] {
    var rgba = [UInt8](repeating: 255, count: width * height * 4)
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
      let context = rgba.withUnsafeMutableBytes({ pointer in
        CGContext(
          data: pointer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
          space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
      })
    else { throw CoreFailure(code: "invalid_input", message: "The page could not be resized.") }
    context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    var rgb = [UInt8](repeating: 0, count: width * height * 3)
    for index in 0..<(width * height) {
      rgb[index * 3] = rgba[index * 4]
      rgb[index * 3 + 1] = rgba[index * 4 + 1]
      rgb[index * 3 + 2] = rgba[index * 4 + 2]
    }
    return rgb
  }

  private static func normalized(_ bytes: [UInt8], width: Int, height: Int) -> MLXArray {
    let array = MLXArray(bytes, [1, height, width, 3]).asType(.float32)
    return ((array / 255 - 0.5) / 0.5).asType(.bfloat16)
  }
}
