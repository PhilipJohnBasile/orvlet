// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Bounded, local preprocessing for the Orvlet Engine's ControlNet condition image.

import CoreGraphics
import Foundation
import ImageIO

enum ImageControlMode: String, Codable, CaseIterable, Sendable {
  case canny
  case lineart
  case depth
  /// An OpenPose skeleton image (coloured limbs on black), passed through like line art.
  case pose
}

struct ImageControlPixels: Sendable, Equatable {
  let width: Int
  let height: Int
  /// RGB pixels in row-major order, normalized to 0...1.
  let rgb: [Float]

  init(width: Int, height: Int, rgb: [Float]) throws {
    guard width > 0, height > 0, width <= ImageControlCondition.maximumOutputSide,
      height <= ImageControlCondition.maximumOutputSide, width <= Int.max / height,
      rgb.count == width * height * 3
    else {
      throw ImageControlCondition.invalid("The control image dimensions are invalid.")
    }
    self.width = width
    self.height = height
    self.rgb = rgb
  }
}

enum ImageControlCondition {
  static let maximumPNGBytes = 24 * 1024 * 1024
  static let maximumSourcePixels = 8 * 1024 * 1024
  static let maximumSourceSide = 8192
  static let maximumOutputSide = 2048

  static func invalid(_ reason: String) -> CoreFailure {
    // `invalid_input` is the client error the HTTP layer reports as 400.
    CoreFailure(code: "invalid_input", message: reason)
  }

  /// Decodes one user-supplied PNG, resizes it to the requested generation dimensions and returns
  /// model-ready RGB pixels. Canny applies Gaussian blur, Sobel gradients, non-maximum suppression,
  /// double thresholds and 8-neighbour hysteresis. Line-art, depth and pose inputs remain maps
  /// supplied by the user; no model is loaded to invent those maps (there is no pose estimator).
  static func prepare(png: Data, width: Int, height: Int, mode: ImageControlMode) throws
    -> ImageControlPixels
  {
    guard !png.isEmpty, png.count <= maximumPNGBytes else {
      throw invalid("The control PNG must be no larger than 24 MiB.")
    }
    guard png.starts(with: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) else {
      throw invalid("The control image must be a PNG.")
    }
    guard width > 0, height > 0, width <= maximumOutputSide, height <= maximumOutputSide,
      width <= Int.max / height
    else {
      throw invalid("The control image dimensions exceed the output limit.")
    }
    guard let source = CGImageSourceCreateWithData(png as CFData, nil),
      CGImageSourceGetCount(source) == 1,
      let image = CGImageSourceCreateImageAtIndex(
        source, 0, [kCGImageSourceShouldCache: false] as CFDictionary)
    else {
      throw invalid("The control image is not a readable PNG.")
    }
    let sourceWidth = image.width
    let sourceHeight = image.height
    guard sourceWidth > 0, sourceHeight > 0, sourceWidth <= maximumSourceSide,
      sourceHeight <= maximumSourceSide,
      sourceWidth <= maximumSourcePixels / sourceHeight
    else {
      throw invalid("The control PNG dimensions are too large to process safely.")
    }
    let original = try rgbaPixels(image, width: sourceWidth, height: sourceHeight)
    let resized = resize(
      original, sourceWidth: sourceWidth, sourceHeight: sourceHeight, width: width, height: height)
    let rgb: [Float]
    switch mode {
    case .canny:
      rgb = canny(resized, width: width, height: height)
    case .lineart:
      rgb = normalizedRGB(resized)
    case .depth:
      rgb = grayscaleRGB(resized)
    case .pose:
      rgb = normalizedRGB(resized)
    }
    return try ImageControlPixels(width: width, height: height, rgb: rgb)
  }

  private static func rgbaPixels(_ image: CGImage, width: Int, height: Int) throws -> [UInt8] {
    guard width <= Int.max / 4, height <= Int.max / (width * 4) else {
      throw invalid("The control PNG dimensions are too large to process safely.")
    }
    let rowBytes = width * 4
    var bytes = [UInt8](repeating: 0, count: rowBytes * height)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let info = CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue)
    let rendered = bytes.withUnsafeMutableBytes { storage -> Bool in
      guard
        let context = CGContext(
          data: storage.baseAddress, width: width, height: height, bitsPerComponent: 8,
          bytesPerRow: rowBytes, space: colorSpace, bitmapInfo: info.rawValue)
      else { return false }
      context.interpolationQuality = .high
      context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
      return true
    }
    guard rendered else { throw invalid("The control PNG pixels could not be decoded.") }
    return bytes
  }

  private static func resize(
    _ pixels: [UInt8], sourceWidth: Int, sourceHeight: Int, width: Int, height: Int
  ) -> [UInt8] {
    if sourceWidth == width, sourceHeight == height { return pixels }
    var result = [UInt8](repeating: 0, count: width * height * 4)
    for y in 0..<height {
      let sourceY = (Float(y) + 0.5) * Float(sourceHeight) / Float(height) - 0.5
      let y0 = min(max(Int(floor(sourceY)), 0), sourceHeight - 1)
      let y1 = min(y0 + 1, sourceHeight - 1)
      let fy = min(max(sourceY - Float(y0), 0), 1)
      for x in 0..<width {
        let sourceX = (Float(x) + 0.5) * Float(sourceWidth) / Float(width) - 0.5
        let x0 = min(max(Int(floor(sourceX)), 0), sourceWidth - 1)
        let x1 = min(x0 + 1, sourceWidth - 1)
        let fx = min(max(sourceX - Float(x0), 0), 1)
        let destination = (y * width + x) * 4
        let topLeft = (y0 * sourceWidth + x0) * 4
        let topRight = (y0 * sourceWidth + x1) * 4
        let bottomLeft = (y1 * sourceWidth + x0) * 4
        let bottomRight = (y1 * sourceWidth + x1) * 4
        for channel in 0..<4 {
          let top =
            Float(pixels[topLeft + channel]) * (1 - fx) + Float(pixels[topRight + channel]) * fx
          let bottom =
            Float(pixels[bottomLeft + channel]) * (1 - fx) + Float(pixels[bottomRight + channel])
            * fx
          result[destination + channel] = UInt8(
            min(max((top * (1 - fy) + bottom * fy).rounded(), 0), 255))
        }
      }
    }
    return result
  }

  private static func normalizedRGB(_ rgba: [UInt8]) -> [Float] {
    var result = [Float](repeating: 0, count: rgba.count / 4 * 3)
    for pixel in 0..<rgba.count / 4 {
      let source = pixel * 4
      let destination = pixel * 3
      // CoreGraphics wrote premultiplied RGBA over the zero-filled (black) destination, so the
      // color channels already contain the correct composite. Do not multiply alpha a second time.
      result[destination] = Float(rgba[source]) / 255
      result[destination + 1] = Float(rgba[source + 1]) / 255
      result[destination + 2] = Float(rgba[source + 2]) / 255
    }
    return result
  }

  private static func grayscaleRGB(_ rgba: [UInt8]) -> [Float] {
    var result = [Float](repeating: 0, count: rgba.count / 4 * 3)
    for pixel in 0..<rgba.count / 4 {
      let source = pixel * 4
      let destination = pixel * 3
      let luminance =
        (0.2126 * Float(rgba[source]) + 0.7152 * Float(rgba[source + 1])
          + 0.0722 * Float(rgba[source + 2])) / 255
      result[destination] = luminance
      result[destination + 1] = luminance
      result[destination + 2] = luminance
    }
    return result
  }

  private static func canny(_ rgba: [UInt8], width: Int, height: Int) -> [Float] {
    let count = width * height
    guard width >= 3, height >= 3 else { return [Float](repeating: 0, count: count * 3) }
    var gray = [Float](repeating: 0, count: count)
    for pixel in 0..<count {
      let offset = pixel * 4
      gray[pixel] =
        (0.2126 * Float(rgba[offset]) + 0.7152 * Float(rgba[offset + 1])
          + 0.0722 * Float(rgba[offset + 2])) / 255
    }
    let blurred = gaussian(gray, width: width, height: height)
    var magnitude = [Float](repeating: 0, count: count)
    var angle = [Float](repeating: 0, count: count)
    var maximum: Float = 0
    for y in 1..<height - 1 {
      for x in 1..<width - 1 {
        let p = y * width + x
        let gx =
          -blurred[p - width - 1] + blurred[p - width + 1]
          - 2 * blurred[p - 1] + 2 * blurred[p + 1]
          - blurred[p + width - 1] + blurred[p + width + 1]
        let gy =
          blurred[p - width - 1] + 2 * blurred[p - width] + blurred[p - width + 1]
          - blurred[p + width - 1] - 2 * blurred[p + width] - blurred[p + width + 1]
        magnitude[p] = sqrt(gx * gx + gy * gy)
        angle[p] = atan2(gy, gx) * 180 / .pi
        maximum = max(maximum, magnitude[p])
      }
    }
    guard maximum > 0 else { return [Float](repeating: 0, count: count * 3) }
    let high = maximum * 0.2
    let low = high * 0.4
    var states = [UInt8](repeating: 0, count: count)  // 0 suppressed, 1 weak, 2 strong
    for y in 1..<height - 1 {
      for x in 1..<width - 1 {
        let p = y * width + x
        let degrees = (angle[p] + 180).truncatingRemainder(dividingBy: 180)
        let (before, after): (Int, Int)
        if degrees < 22.5 || degrees >= 157.5 {
          (before, after) = (p - 1, p + 1)
        } else if degrees < 67.5 {
          (before, after) = (p - width + 1, p + width - 1)
        } else if degrees < 112.5 {
          (before, after) = (p - width, p + width)
        } else {
          (before, after) = (p - width - 1, p + width + 1)
        }
        guard magnitude[p] >= magnitude[before], magnitude[p] >= magnitude[after],
          magnitude[p] >= low
        else { continue }
        states[p] = magnitude[p] >= high ? 2 : 1
      }
    }
    var stack = states.indices.filter { states[$0] == 2 }
    while let pixel = stack.popLast() {
      let y = pixel / width
      let x = pixel % width
      for dy in -1...1 where y + dy >= 0 && y + dy < height {
        for dx in -1...1 where x + dx >= 0 && x + dx < width {
          let neighbor = (y + dy) * width + x + dx
          if states[neighbor] == 1 {
            states[neighbor] = 2
            stack.append(neighbor)
          }
        }
      }
    }
    var result = [Float](repeating: 0, count: count * 3)
    for pixel in 0..<count where states[pixel] == 2 {
      let offset = pixel * 3
      result[offset] = 1
      result[offset + 1] = 1
      result[offset + 2] = 1
    }
    return result
  }

  private static func gaussian(_ input: [Float], width: Int, height: Int) -> [Float] {
    let kernel: [Float] = [1, 4, 6, 4, 1].map { $0 / 16 }
    var horizontal = [Float](repeating: 0, count: input.count)
    var result = [Float](repeating: 0, count: input.count)
    for y in 0..<height {
      for x in 0..<width {
        var value: Float = 0
        for k in -2...2 {
          value += input[y * width + min(max(x + k, 0), width - 1)] * kernel[k + 2]
        }
        horizontal[y * width + x] = value
      }
    }
    for y in 0..<height {
      for x in 0..<width {
        var value: Float = 0
        for k in -2...2 {
          value += horizontal[min(max(y + k, 0), height - 1) * width + x] * kernel[k + 2]
        }
        result[y * width + x] = value
      }
    }
    return result
  }
}
