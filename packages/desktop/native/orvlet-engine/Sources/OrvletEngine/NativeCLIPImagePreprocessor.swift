// SPDX-License-Identifier: Apache-2.0 AND MIT-CMU
// Copyright 2026 Orvlet contributors.
//
// The bicubic coefficients and UInt8 rounding below are derived from Pillow 12.3.0
// src/libImaging/Resample.c. No Pillow or Python code is executed by this implementation.
// The Python Imaging Library (PIL) is
// Copyright © 1997-2011 by Secret Labs AB
// Copyright © 1995-2011 by Fredrik Lundh and contributors
// Pillow is Copyright © 2010 by Jeffrey 'Alex' Clark and contributors.
//
// Permission to use, copy, modify and distribute this software and its
// documentation for any purpose and without fee is hereby granted,
// provided that the above copyright notice appears in all copies, and that
// both that copyright notice and this permission notice appear in supporting
// documentation, and that the name of Secret Labs AB or the author not be
// used in advertising or publicity pertaining to distribution of the software
// without specific, written prior permission.
//
// SECRET LABS AB AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS
// SOFTWARE, INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS.
// IN NO EVENT SHALL SECRET LABS AB OR THE AUTHOR BE LIABLE FOR ANY SPECIAL,
// INDIRECT OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
// LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE
// OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
// PERFORMANCE OF THIS SOFTWARE.

import CoreGraphics
import Foundation
import ImageIO
#if canImport(MLX)
import MLX
#endif

/// Raw RGB plus separable Pillow bicubic arithmetic; image/lease ownership stays with the adapter.
enum NativeCLIPImagePreprocessor {
  static let identityVersion = "orvlet-clip-raw-rgb-libjpeg-3.1.4.1-pillow-bicubic-v2"
  enum Failure: Error, LocalizedError {
    case invalid(String)
    var errorDescription: String? { if case .invalid(let message) = self { return message }; return nil }
  }
  struct Coefficients { let start: Int; let weights: [Int64] }
  enum ResizeKernel { case pillowBicubic, pillowLanczos, torchvisionBicubic, torchvisionBilinear }
  private static let precision = 22

  static func workingBytes(width: Int, height: Int, size: Int) throws -> UInt64 {
    guard width > 0, height > 0, width <= 16_384, height <= 16_384, (16...1024).contains(size),
      width * height <= 40_000_000 else { throw Failure.invalid("The CLIP source image exceeds its bounded pixel geometry.") }
    // Conservative original RGB decode, progressive JPEG planes, crop and output buffers.
    return try NativeCLIPJPEGDecoder.workingBytes(width: width, height: height) + UInt64(size * size) * 16
  }

  static func rgb(_ image: CGImage, maximumPixels: Int, maximumSide: Int) throws -> [UInt8] {
    let width = image.width, height = image.height
    guard width > 0, height > 0, width <= maximumSide, height <= maximumSide,
      width <= maximumPixels / height, image.bitsPerComponent == 8,
      !image.bitmapInfo.contains(.floatComponents), let provider = image.dataProvider,
      let source = provider.data else { throw Failure.invalid("CLIP needs bounded, decoded eight-bit image pixels.") }
    let data = source as Data, channels = image.bitsPerPixel / 8
    let rowBytes = image.bytesPerRow.multipliedReportingOverflow(by: height)
    guard image.bitsPerPixel.isMultiple(of: 8), channels > 0, channels <= 4,
      image.bytesPerRow >= width * channels, !rowBytes.overflow, data.count >= rowBytes.partialValue else {
      throw Failure.invalid("The CLIP decoded image has invalid row lengths.")
    }
    let model = image.colorSpace?.model, alpha = image.alphaInfo
    let order = image.bitmapInfo.intersection(.byteOrderMask)
    guard order == [] || order == .byteOrder32Big || (channels == 4 && order == .byteOrder32Little) else {
      throw Failure.invalid("The CLIP decoded image has an unsupported byte order.")
    }
    let rgbIndices: [Int], alphaIndex: Int?
    let premultiplied = alpha == .premultipliedFirst || alpha == .premultipliedLast
    if model == .monochrome, channels == 1, alpha == .none {
      rgbIndices = [0, 0, 0]; alphaIndex = nil
    } else if model == .monochrome, channels == 2, alpha == .last {
      rgbIndices = [0, 0, 0]; alphaIndex = 1
    } else if model == .rgb, channels == 3, alpha == .none {
      rgbIndices = [0, 1, 2]; alphaIndex = nil
    } else if model == .rgb, channels == 4,
      [.last, .noneSkipLast, .premultipliedLast].contains(alpha) {
      rgbIndices = [0, 1, 2]; alphaIndex = 3
    } else if model == .rgb, channels == 4,
      [.first, .noneSkipFirst, .premultipliedFirst].contains(alpha) {
      rgbIndices = [1, 2, 3]; alphaIndex = 0
    } else { throw Failure.invalid("CLIP cannot preserve the original RGB values for this decoded image layout.") }
    func physical(_ logical: Int) -> Int { order == .byteOrder32Little ? 3 - logical : logical }
    var output = [UInt8](repeating: 0, count: width * height * 3)
    try data.withUnsafeBytes { buffer in
      let bytes = buffer.bindMemory(to: UInt8.self)
      for y in 0..<height {
        if y.isMultiple(of: 64) { try Task.checkCancellation() }
        for x in 0..<width {
          let offset = y * image.bytesPerRow + x * channels
          if premultiplied, let alphaIndex, bytes[offset + physical(alphaIndex)] != 255 {
            throw Failure.invalid("CLIP cannot recover original hidden RGB from a premultiplied transparent image.")
          }
          for channel in 0..<3 { output[(y * width + x) * 3 + channel] = bytes[offset + physical(rgbIndices[channel])] }
        }
      }
    }
    return output
  }

  private static func cubic(_ input: Double) -> Double {
    let x = abs(input)
    if x < 1 { return (1.5 * x - 2.5) * x * x + 1 }
    if x < 2 { return (((x - 5) * x + 8) * x - 4) * -0.5 }
    return 0
  }

  static func coefficients(input: Int, output: Int, cropStart: Int, count: Int) throws -> [Coefficients] {
    guard input > 0, output > 0, cropStart >= 0, count > 0, cropStart <= output - count,
      input <= 16_384, count <= 1024 else { throw Failure.invalid("Invalid CLIP resampling geometry.") }
    return pillowCoefficients(input: input, output: output, positions: cropStart..<cropStart + count)
  }

  /// Pillow's bicubic coefficients for the output positions, in 22-bit fixed point; identity when the size is unchanged.
  private static func pillowCoefficients(input: Int, output: Int, positions: Range<Int>) -> [Coefficients] {
    quantized(weights(input: input, output: output, positions: positions), bits: precision)
  }

  private static func weights(input: Int, output: Int, positions: Range<Int>,
    kernel: ResizeKernel = .pillowBicubic) -> [(start: Int, values: [Double])] {
    if input == output { return positions.map { ($0, [1]) } }
    let scale = Double(input) / Double(output), filterScale = max(1, scale)
    let radius: Double
    switch kernel {
    case .torchvisionBilinear: radius = 1
    case .pillowLanczos: radius = 3
    case .pillowBicubic, .torchvisionBicubic: radius = 2
    }
    let support = radius * filterScale
    let inverse = 1 / filterScale
    return positions.map { position in
      let center = (Double(position) + 0.5) * scale
      let start = max(0, Int(center - support + 0.5)), end = min(input, Int(center + support + 0.5))
      var weights = (start..<end).map {
        let distance = (Double($0) - center + 0.5) * inverse
        switch kernel {
        case .torchvisionBilinear: return max(0, 1 - abs(distance))
        case .pillowLanczos:
          guard distance >= -3, distance < 3 else { return 0 }
          guard distance != 0 else { return 1 }
          let angle = distance * Double.pi
          return (sin(angle) / angle) * (sin(angle / 3) / (angle / 3))
        case .pillowBicubic, .torchvisionBicubic: return cubic(distance)
        }
      }
      let total = weights.reduce(0, +)
      if total != 0 { weights = weights.map { $0 / total } }
      return (start, weights)
    }
  }

  private static func quantized(_ weights: [(start: Int, values: [Double])], bits: Int) -> [Coefficients] {
    let factor = Double(1 << bits)
    return weights.map { row in
      .init(start: row.start, weights: row.values.map { Int64(($0 < 0 ? -0.5 : 0.5) + $0 * factor) })
    }
  }

  /// Pillow `Image.resize(size, BICUBIC)` of eight-bit RGB to any size, with the coefficients and rounding of
  /// `resizedCrop` (horizontal pass, then vertical pass). The OCR page views use it (specs/native-ocr-unlimited-row2412.md).
  static func pillowBicubicResize(_ rgb: [UInt8], width: Int, height: Int, toWidth: Int, toHeight: Int) throws -> [UInt8] {
    try resize(rgb, width: width, height: height, toWidth: toWidth, toHeight: toHeight, kernel: .pillowBicubic)
  }

  static func resize(_ rgb: [UInt8], width: Int, height: Int, toWidth: Int, toHeight: Int,
    kernel: ResizeKernel) throws -> [UInt8] {
    guard width > 0, height > 0, toWidth > 0, toHeight > 0, width <= 16_384, height <= 16_384, toWidth <= 16_384,
      toHeight <= 16_384, rgb.count == width * height * 3
    else { throw Failure.invalid("Invalid resampling geometry.") }
    func axis(input: Int, output: Int) -> (coefficients: [Coefficients], bits: Int) {
      let weights = Self.weights(input: input, output: output, positions: 0..<output, kernel: kernel)
      var bits = precision
      if kernel == .torchvisionBicubic || kernel == .torchvisionBilinear {
        // TorchVision's uint8 CPU convolution stores each axis in signed 16-bit coefficients.
        let peak = weights.compactMap { $0.values.max() }.max() ?? 1
        bits = 1
        while bits < precision && peak * Double(1 << (bits + 1)) < 32_767.5 { bits += 1 }
      }
      return (quantized(weights, bits: bits), bits)
    }
    let (horizontal, horizontalBits) = axis(input: width, output: toWidth)
    let (vertical, verticalBits) = axis(input: height, output: toHeight)
    let firstRow = vertical.map(\.start).min()!, lastRow = vertical.map { $0.start + $0.weights.count }.max()!
    var intermediate = [UInt8](repeating: 0, count: (lastRow - firstRow) * toWidth * 3)
    rgb.withUnsafeBufferPointer { source in
      intermediate.withUnsafeMutableBufferPointer { target in
        for row in firstRow..<lastRow {
          for column in 0..<toWidth {
            let coefficients = horizontal[column]
            for channel in 0..<3 {
              var sum: Int64 = 1 << (horizontalBits - 1)
              var index = (row * width + coefficients.start) * 3 + channel
              for weight in coefficients.weights {
                sum += Int64(source[index]) * weight
                index += 3
              }
              target[((row - firstRow) * toWidth + column) * 3 + channel] = clipped(sum, bits: horizontalBits)
            }
          }
        }
      }
    }
    var output = [UInt8](repeating: 0, count: toWidth * toHeight * 3)
    intermediate.withUnsafeBufferPointer { source in
      output.withUnsafeMutableBufferPointer { target in
        for row in 0..<toHeight {
          let coefficients = vertical[row]
          for column in 0..<toWidth {
            for channel in 0..<3 {
              var sum: Int64 = 1 << (verticalBits - 1)
              var index = ((coefficients.start - firstRow) * toWidth + column) * 3 + channel
              for weight in coefficients.weights {
                sum += Int64(source[index]) * weight
                index += toWidth * 3
              }
              target[(row * toWidth + column) * 3 + channel] = clipped(sum, bits: verticalBits)
            }
          }
        }
      }
    }
    return output
  }

  private static func clipped(_ sum: Int64, bits: Int = precision) -> UInt8 { UInt8(max(0, min(255, sum >> bits))) }

  static func resizedCrop(_ rgb: [UInt8], width: Int, height: Int, size: Int) throws -> [UInt8] {
    _ = try workingBytes(width: width, height: height, size: size)
    guard rgb.count == width * height * 3 else { throw Failure.invalid("CLIP RGB pixels do not match their dimensions.") }
    let short = min(width, height)
    let resizedWidth = width == short ? size : Int(Double(size) * Double(width) / Double(short))
    let resizedHeight = height == short ? size : Int(Double(size) * Double(height) / Double(short))
    let horizontal = try coefficients(input: width, output: resizedWidth, cropStart: (resizedWidth - size) / 2, count: size)
    let vertical = try coefficients(input: height, output: resizedHeight, cropStart: (resizedHeight - size) / 2, count: size)
    let firstRow = vertical.map(\.start).min()!, lastRow = vertical.map { $0.start + $0.weights.count }.max()!
    var intermediate = [UInt8](repeating: 0, count: (lastRow - firstRow) * size * 3)
    for row in firstRow..<lastRow {
      if row.isMultiple(of: 64) { try Task.checkCancellation() }
      for column in 0..<size {
        let coefficients = horizontal[column]
        for channel in 0..<3 {
          var sum: Int64 = 1 << (precision - 1)
          for (index, weight) in coefficients.weights.enumerated() {
            sum += Int64(rgb[(row * width + coefficients.start + index) * 3 + channel]) * weight
          }
          intermediate[((row - firstRow) * size + column) * 3 + channel] = clipped(sum)
        }
      }
    }
    var output = [UInt8](repeating: 0, count: size * size * 3)
    for row in 0..<size {
      try Task.checkCancellation()
      let coefficients = vertical[row]
      for column in 0..<size {
        for channel in 0..<3 {
          var sum: Int64 = 1 << (precision - 1)
          for (index, weight) in coefficients.weights.enumerated() {
            sum += Int64(intermediate[((coefficients.start + index - firstRow) * size + column) * 3 + channel]) * weight
          }
          output[(row * size + column) * 3 + channel] = clipped(sum)
        }
      }
    }
    return output
  }

  static func normalizedPixels(_ image: CGImage, size: Int, mean: [Float], std: [Float], maximumPixels: Int, maximumSide: Int) throws -> [Float] {
    try normalizedPixels(rgb(image, maximumPixels: maximumPixels, maximumSide: maximumSide),
      width: image.width, height: image.height, size: size, mean: mean, std: std)
  }

  private static func normalizedPixels(_ rgb: [UInt8], width: Int, height: Int, size: Int,
    mean: [Float], std: [Float]) throws -> [Float] {
    guard mean.count == 3, std.count == 3, mean.allSatisfy(\.isFinite), std.allSatisfy({ $0.isFinite && $0 > 0 }) else {
      throw Failure.invalid("CLIP normalization needs three finite means and positive deviations.")
    }
    let bytes = try resizedCrop(rgb, width: width, height: height, size: size)
    return bytes.enumerated().map { index, value in
      let scaled = Float(Double(value) * (1.0 / 255.0)), channel = index % 3
      return (scaled - mean[channel]) / std[channel]
    }
  }

  static func normalizedPixels(data: Data, width: Int, height: Int, size: Int, mean: [Float], std: [Float],
    maximumPixels: Int, maximumSide: Int) throws -> [Float] {
    guard data.count <= 10 << 20, width > 0, height > 0, width <= maximumSide, height <= maximumSide,
      width <= maximumPixels / height else {
      throw Failure.invalid("The CLIP encoded image exceeds its bounded bytes or pixel geometry.")
    }
    try Task.checkCancellation()
    if NativeCLIPJPEGDecoder.isJPEG(data) {
      return try normalizedPixels(NativeCLIPJPEGDecoder.rgb(data, width: width, height: height),
        width: width, height: height, size: size, mean: mean, std: std)
    }
    guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
      let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      properties[kCGImagePropertyPixelWidth] as? Int == width,
      properties[kCGImagePropertyPixelHeight] as? Int == height,
      let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
      image.width == width, image.height == height else {
      throw Failure.invalid("CLIP could not preserve the validated original image dimensions.")
    }
    return try normalizedPixels(image, size: size, mean: mean, std: std,
      maximumPixels: maximumPixels, maximumSide: maximumSide)
  }

#if canImport(MLX)
  static func tensor(_ image: CGImage, configuration: NativeCLIPEmbeddingSelection.Configuration) throws -> MLXArray {
    do {
      let pixels = try normalizedPixels(image, size: configuration.imageSize, mean: configuration.imageMean,
        std: configuration.imageStd, maximumPixels: EngineImageLimits.maximumSourcePixels, maximumSide: EngineImageLimits.maximumSide)
      return MLXArray(pixels).reshaped(1, configuration.imageSize, configuration.imageSize, 3)
    } catch is CancellationError { throw CancellationError() }
    catch { throw LocalAPIInputError.invalid(error.localizedDescription) }
  }

  static func tensor(_ input: LocalImageInput, configuration: NativeCLIPEmbeddingSelection.Configuration) throws -> MLXArray {
    do {
      let pixels = try normalizedPixels(data: input.data, width: input.sourceWidth, height: input.sourceHeight,
        size: configuration.imageSize, mean: configuration.imageMean, std: configuration.imageStd,
        maximumPixels: EngineImageLimits.maximumSourcePixels, maximumSide: EngineImageLimits.maximumSide)
      return MLXArray(pixels).reshaped(1, configuration.imageSize, configuration.imageSize, 3)
    } catch is CancellationError { throw CancellationError() }
    catch let error as CoreFailure { throw error }
    catch { throw LocalAPIInputError.invalid(error.localizedDescription) }
  }
#endif
}
