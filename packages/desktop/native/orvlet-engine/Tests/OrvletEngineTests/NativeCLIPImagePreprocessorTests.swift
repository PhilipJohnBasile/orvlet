// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreGraphics
import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeCLIPImagePreprocessorTests {
  func hash(_ bytes: [UInt8]) -> String { SHA256.hash(data: Data(bytes)).map { String(format: "%02x", $0) }.joined() }
  func gradient(width: Int, height: Int) -> [UInt8] {
    (0..<height).flatMap { y in (0..<width).flatMap { x in [UInt8(x * 60 % 256), UInt8(y * 40 % 256), UInt8((x * 30 + y * 20) % 256)] } }
  }
  func image(_ bytes: [UInt8], width: Int, height: Int, gray: Bool = false, alpha: CGImageAlphaInfo = .last,
    order: CGBitmapInfo = []) throws -> CGImage {
    let provider = try #require(CGDataProvider(data: Data(bytes) as CFData))
    let space = gray ? CGColorSpaceCreateDeviceGray() : CGColorSpaceCreateDeviceRGB()
    let result = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: gray ? 8 : 32,
      bytesPerRow: width * (gray ? 1 : 4), space: space, bitmapInfo: CGBitmapInfo(rawValue: alpha.rawValue).union(order),
      provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
    return try #require(result)
  }

  @Test func bicubicUpsampleOddCropAndDownsampleMatchOriginalPillowBytes() throws {
    // Frozen public Pillow 12.3.0 RGB Image.resize(BICUBIC), then exact center crop; no trained model.
    let two: [UInt8] = [255,0,0, 0,255,0, 0,0,255, 255,255,255]
    let first = try NativeCLIPImagePreprocessor.resizedCrop(two, width: 2, height: 2, size: 16)
    #expect(hash(first) == "12e28ec05b197b37a5ca3128d4be0b75f71035c97f4b7d67be1912bdef44b9a2")
    let odd = try NativeCLIPImagePreprocessor.resizedCrop(gradient(width: 3, height: 5), width: 3, height: 5, size: 16)
    #expect(hash(odd) == "ab011462e39068378ed3419f3a1bcd610aac54406de35c8a0d5dbd57ba422c40")
    let down = try NativeCLIPImagePreprocessor.resizedCrop(gradient(width: 37, height: 23), width: 37, height: 23, size: 16)
    #expect(hash(down) == "76c3dea336a239c71c2210dfa70135d4d45fdc4751658e5d0c9cfc159e7ae7e9")
  }

  @Test func rawRowsAndHiddenAlphaRGBRemainOriginal() throws {
    let pixels = try image([255,0,0,0, 0,255,0,128, 0,0,255,255, 255,255,255,0], width: 2, height: 2)
    #expect(try NativeCLIPImagePreprocessor.rgb(pixels, maximumPixels: 4, maximumSide: 2)
      == [255,0,0, 0,255,0, 0,0,255, 255,255,255])
    let gray = try image([0,127,255,17], width: 2, height: 2, gray: true, alpha: .none)
    #expect(try NativeCLIPImagePreprocessor.rgb(gray, maximumPixels: 4, maximumSide: 2)
      == [0,0,0, 127,127,127, 255,255,255, 17,17,17])
    let little = try image([3,2,1,0, 6,5,4,0], width: 2, height: 1, alpha: .noneSkipFirst, order: .byteOrder32Little)
    #expect(try NativeCLIPImagePreprocessor.rgb(little, maximumPixels: 2, maximumSide: 2) == [1,2,3, 4,5,6])
  }

  @Test func refusesIrrecoverablePremultipliedTransparencyAndBadGeometry() throws {
    let pixels = try image([0,0,0,0], width: 1, height: 1, alpha: .premultipliedLast)
    #expect(throws: (any Error).self) { try NativeCLIPImagePreprocessor.rgb(pixels, maximumPixels: 1, maximumSide: 1) }
    #expect(throws: (any Error).self) { try NativeCLIPImagePreprocessor.workingBytes(width: Int.max, height: 1, size: 224) }
    #expect(throws: (any Error).self) { try NativeCLIPImagePreprocessor.resizedCrop([0,0,0], width: 2, height: 1, size: 16) }
    #expect(throws: (any Error).self) { try NativeCLIPImagePreprocessor.coefficients(input: 2, output: 16, cropStart: 15, count: 2) }
    #expect(throws: (any Error).self) { try NativeCLIPImagePreprocessor.normalizedPixels(pixels, size: 16,
      mean: [0,0,0], std: [1,0,1], maximumPixels: 1, maximumSide: 1) }
  }

  @Test func extremeAspectUsesOnlyTheFinalCropAndReservesSourceMemory() throws {
    let pixels = [UInt8](repeating: 88, count: 16_384 * 3)
    let output = try NativeCLIPImagePreprocessor.resizedCrop(pixels, width: 16_384, height: 1, size: 16)
    #expect(output == [UInt8](repeating: 88, count: 16 * 16 * 3))
    let worst = try NativeCLIPImagePreprocessor.workingBytes(width: 6_000, height: 6_000, size: 224)
    #expect(worst > UInt64(6_000 * 6_000 * 7))
    #expect(NativeCLIPImagePreprocessor.identityVersion == "orvlet-clip-raw-rgb-libjpeg-3.1.4.1-pillow-bicubic-v2")
  }
}
