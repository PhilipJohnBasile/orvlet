// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import COrvletJPEG
import CryptoKit
import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeCLIPJPEGDecoderTests {
  // Frozen public Pillow 12.3.0/libjpeg-turbo 3.1.4.1 fixtures; no trained model or Python at test runtime.
  private func hash(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
  private func bytes(_ value: String) throws -> Data {
    try #require(Data(base64Encoded: value.filter { !$0.isWhitespace }))
  }

  private let rgb = """
    /9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAgMDAwMDBAcFBAQEBAkGBwUHCgkLCwoJCgoMDREODAwQDAoKDhQPEBES
    ExMTCw4UFhQSFhESExL/2wBDAQMDAwQEBAgFBQgSDAoMEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhIS
    EhISEhISEhL/wAARCAAFAAMDAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUF
    BAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVW
    V1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi
    4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAEC
    AxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVm
    Z2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq
    8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDg/Cv7OXhn/hHbD5P+WQ/5Zj1+tTQxlT2aODhvxDzX+yaGv2e5/9k=
    """

  private let progressive = """
    /9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAgMDAwMDBAcFBAQEBAkGBwUHCgkLCwoJCgoMDREODAwQDAoKDhQPEBES
    ExMTCw4UFhQSFhESExL/2wBDAQMDAwQEBAgFBQgSDAoMEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhIS
    EhISEhISEhL/wgARCAAFAAMDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAABf/EABUBAQEAAAAAAAAAAAAAAAAAAAEE/9oA
    DAMBAAIQAxAAAAEEn//EABYQAQEBAAAAAAAAAAAAAAAAAAQGFP/aAAgBAQABBQIs4bP/AP/EABoRAAAHAAAAAAAAAAAAAAAAAAAC
    BAUGFHH/2gAIAQMBAT8BbZCqqEwf/8QAFxEBAAMAAAAAAAAAAAAAAAAAAgADEv/aAAgBAgEBPwEXLM//xAAXEAADAQAAAAAAAAAA
    AAAAAAAAAlFx/9oACAEBAAY/AkyH/8QAFRABAQAAAAAAAAAAAAAAAAAAADH/2gAIAQEAAT8hlx//2gAMAwEAAgADAAAAED//xAAW
    EQADAAAAAAAAAAAAAAAAAAAAMZH/2gAIAQMBAT8QbaP/xAAVEQEBAAAAAAAAAAAAAAAAAAAAEf/aAAgBAgEBPxCQ/8QAFxAAAwEA
    AAAAAAAAAAAAAAAAAEFxUf/aAAgBAQABPxCJ02n/2Q==
    """

  private let gray = """
    /9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAgMDAwMDBAcFBAQEBAkGBwUHCgkLCwoJCgoMDREODAwQDAoKDhQPEBES
    ExMTCw4UFhQSFhESExL/wAALCAAFAAMBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUF
    BAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVW
    V1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi
    4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APLfAXwi0b/hDtK+X/l3H8A9TX//2Q==
    """

  private let exif6 = """
    /9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAMCAgMCAgMDAgMDAwMD
    BAcFBAQEBAkGBwUHCgkLCwoJCgoMDREODAwQDAoKDhQPEBESExMTCw4UFhQSFhESExL/2wBDAQMDAwQEBAgFBQgSDAoMEhISEhIS
    EhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhL/wAARCAAFAAMDAREAAhEBAxEB/8QAHwAAAQUBAQEB
    AQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAk
    M2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKj
    pKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAA
    AAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl
    8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmq
    srO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDg/Cv7OXhn/hHbD5P+WQ/5
    Zj1+tTQxlT2aODhvxDzX+yaGv2e5/9k=
    """

  private let cmyk = """
    /9j/7gAOQWRvYmUAZAAAAAAA/9sAQwADAgIDAgIDAwIDAwMDAwQHBQQEBAQJBgcFBwoJCwsKCQoKDA0RDgwMEAwKCg4UDxAREhMT
    EwsOFBYUEhYREhMS/8AAFAgABQADBEMRAE0RAFkRAEsRAP/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIB
    AwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZH
    SElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV
    1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/aAA4EQwBNAFkASwAAPwD9MK/QCvruvRa//9k=
    """

  @Test func originalRGBGrayscaleProgressiveAndOrientationAreExact() throws {
    #expect(String(cString: orvlet_jpeg_decoder_version()) == "3.1.4.1")
    let fixtures: [(String, String, String)] = [
      (rgb, "841c5d93ccad92696b7936fe0247c6759888ddb0e113823a23dbf2a93c552e72", "5023f29ca222745d050840c0f415c3049f25d458b98fab8ceea9bdc3633ddb52"),
      (progressive, "372fa34de214c4424409bf6229d89bed0b3e3cd65409b04ddc4b3a720d78a22e", "5023f29ca222745d050840c0f415c3049f25d458b98fab8ceea9bdc3633ddb52"),
      (gray, "84b6160b365f1ad55975876033214ba07ac2a5ef0486b61806433c5f66817e65", "586e908f257d150d1b38b06705e7ffc0c4085fbd00fc0e52dc556119fdd106b2"),
      (exif6, "a58296c40d6e8227ad451277d478d8a6aeaac3c48c164839c935add07973b82b", "5023f29ca222745d050840c0f415c3049f25d458b98fab8ceea9bdc3633ddb52"),
    ]
    for (encoded, inputHash, outputHash) in fixtures {
      let input = try bytes(encoded)
      #expect(hash(input) == inputHash)
      let output = try NativeCLIPJPEGDecoder.rgb(input, width: 3, height: 5)
      #expect(output.count == 45)
      #expect(hash(Data(output)) == outputHash)
    }
    // EXIF6 is ignored, matching original PIL.Image.open without explicit transpose.
    #expect(try NativeCLIPJPEGDecoder.rgb(bytes(rgb), width: 3, height: 5)
      == NativeCLIPJPEGDecoder.rgb(bytes(exif6), width: 3, height: 5))
  }

  @Test func truncationUnsupportedColorAndChangedGeometryAreRefused() throws {
    let input = try bytes(rgb)
    for invalid in [Data(input.prefix(100)), Data(input.prefix(input.count / 2)), Data(input.dropLast(2)), Data([0xff,0xd8,0xff,0xe0])] {
      #expect(throws: (any Error).self) { try NativeCLIPJPEGDecoder.rgb(invalid, width: 3, height: 5) }
    }
    #expect(throws: (any Error).self) { try NativeCLIPJPEGDecoder.rgb(bytes(cmyk), width: 3, height: 5) }
    #expect(throws: (any Error).self) { try NativeCLIPJPEGDecoder.rgb(input, width: 5, height: 3) }
    #expect(throws: (any Error).self) { try NativeCLIPJPEGDecoder.rgb(Data([1,2,3]), width: 3, height: 5) }
    #expect(throws: (any Error).self) { try NativeCLIPJPEGDecoder.rgb(input, width: 0, height: 5) }
    #expect(throws: (any Error).self) { try NativeCLIPJPEGDecoder.rgb(input, width: 16_385, height: 5) }
    #expect(throws: (any Error).self) { try NativeCLIPJPEGDecoder.rgb(input, width: 16_384, height: 16_384) }
  }

  @Test func decoderCancellationUnwindsAndRepeatStillMatches() throws {
    let input = try bytes(progressive)
    #expect(throws: CancellationError.self) { try NativeCLIPJPEGDecoder.rgb(input, width: 3, height: 5, cancelled: { true }) }
    var callbacks = 0
    #expect(throws: CancellationError.self) {
      try NativeCLIPJPEGDecoder.rgb(input, width: 3, height: 5, cancelled: { callbacks += 1; return callbacks > 4 })
    }
    #expect(callbacks == 5)
    for _ in 0..<8 {
      #expect(hash(Data(try NativeCLIPJPEGDecoder.rgb(input, width: 3, height: 5)))
        == "5023f29ca222745d050840c0f415c3049f25d458b98fab8ceea9bdc3633ddb52")
    }
  }

  @Test func currentTaskCancellationUsesTheDefaultCallback() async throws {
    let input = try bytes(rgb)
    let cancelled = await Task {
      withUnsafeCurrentTask { $0?.cancel() }
      do { _ = try NativeCLIPJPEGDecoder.rgb(input, width: 3, height: 5); return false }
      catch is CancellationError { return true }
      catch { return false }
    }.value
    #expect(cancelled)
  }

  @Test func resourceAdmissionAndReleaseAreBounded() throws {
    let estimate = try NativeCLIPImagePreprocessor.workingBytes(width: 6_000, height: 6_000, size: 224)
    let sourceBytes = UInt64(6_000 * 6_000) * 16
    let targetBytes = UInt64(224 * 224) * 16
    let expected = sourceBytes + targetBytes + UInt64(32 << 20)
    #expect(estimate == expected)
    #expect(try NativeCLIPJPEGDecoder.workingBytes(width: 6_000, height: 6_000) < estimate)
    let input = try bytes(rgb)
    for budget in [0, (1 << 20) - 1, (1 << 30) + 1] {
      var output = OrvletJPEGResult()
      let status = input.withUnsafeBytes { buffer in
        orvlet_jpeg_decode(buffer.bindMemory(to: UInt8.self).baseAddress, input.count, 3, 5, budget, nil, nil, &output)
      }
      #expect(status == ORVLET_JPEG_INVALID)
      #expect(output.pixels == nil && output.bytes == 0 && output.width == 0 && output.height == 0)
      orvlet_jpeg_release(&output)
      orvlet_jpeg_release(&output)
      #expect(output.pixels == nil && output.bytes == 0)
    }
  }

  @Test func encodedDataProcessorKeepsOriginalJPEGGeometryAndNormalization() throws {
    let input = try bytes(rgb), orientation = try bytes(exif6)
    let first = try NativeCLIPImagePreprocessor.normalizedPixels(data: input, width: 3, height: 5, size: 16,
      mean: [0,0,0], std: [1,1,1], maximumPixels: 15, maximumSide: 5)
    let other = try NativeCLIPImagePreprocessor.normalizedPixels(data: orientation, width: 3, height: 5, size: 16,
      mean: [0,0,0], std: [1,1,1], maximumPixels: 15, maximumSide: 5)
    #expect(first == other && first.count == 16 * 16 * 3 && first.allSatisfy(\.isFinite))
    #expect(throws: (any Error).self) {
      try NativeCLIPImagePreprocessor.normalizedPixels(data: input, width: 3, height: 5, size: 16,
        mean: [0,0,0], std: [1,0,1], maximumPixels: 15, maximumSide: 5)
    }
    #expect(throws: (any Error).self) {
      try NativeCLIPImagePreprocessor.normalizedPixels(data: input, width: 3, height: 5, size: 16,
        mean: [0,0,0], std: [1,1,1], maximumPixels: 14, maximumSide: 5)
    }
  }
}
