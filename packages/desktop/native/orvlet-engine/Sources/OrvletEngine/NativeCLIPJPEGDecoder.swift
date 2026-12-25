// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import COrvletJPEG
import Foundation

/// A per-call public libjpeg client; the embedding adapter keeps the governor and model lock.
enum NativeCLIPJPEGDecoder {
  private final class Cancellation {
    let check: () -> Bool
    init(_ check: @escaping () -> Bool) { self.check = check }
  }

  static func isJPEG(_ data: Data) -> Bool {
    data.count >= 2 && data[data.startIndex] == 0xff && data[data.index(after: data.startIndex)] == 0xd8
  }

  static func workingBytes(width: Int, height: Int) throws -> UInt64 {
    guard width > 0, height > 0, width <= 16_384, height <= 16_384,
      width <= 40_000_000 / height else {
      throw NativeCLIPImagePreprocessor.Failure.invalid("The CLIP JPEG exceeds its bounded pixel geometry.")
    }
    // RGB output/copy, progressive coefficient planes, row buffers and bounded decoder overhead.
    // libjpeg's separate virtual-array budget is not an absolute cap on its entire heap.
    return UInt64(width * height) * 16 + UInt64(32 << 20)
  }

  static func rgb(_ data: Data, width: Int, height: Int, maximumBytes: Int = 10 << 20,
    cancelled: @escaping () -> Bool = { Task.isCancelled }) throws -> [UInt8] {
    let memory = try workingBytes(width: width, height: height)
    guard data.count <= maximumBytes, isJPEG(data) else {
      throw NativeCLIPImagePreprocessor.Failure.invalid("CLIP JPEG decoding needs a bounded JPEG byte buffer.")
    }
    let cancellation = Cancellation(cancelled)
    var result = OrvletJPEGResult()
    defer { orvlet_jpeg_release(&result) }
    let status = data.withUnsafeBytes { bytes in
      orvlet_jpeg_decode(bytes.bindMemory(to: UInt8.self).baseAddress, data.count,
        UInt32(width), UInt32(height), Int(memory), { context in
          guard let context else { return 0 }
          return Unmanaged<Cancellation>.fromOpaque(context).takeUnretainedValue().check() ? 1 : 0
        }, Unmanaged.passUnretained(cancellation).toOpaque(), &result)
    }
    withExtendedLifetime(cancellation) {}
    if status == ORVLET_JPEG_CANCELLED { throw CancellationError() }
    guard status == ORVLET_JPEG_OK, result.width == UInt32(width), result.height == UInt32(height),
      result.bytes == width * height * 3, let pixels = result.pixels else {
      if status == ORVLET_JPEG_RESOURCE {
        throw CoreFailure(code: "resource_exhausted", message: "CLIP JPEG decoding needs more admitted working memory.")
      }
      throw NativeCLIPImagePreprocessor.Failure.invalid("CLIP could not safely decode the original eight-bit JPEG pixels.")
    }
    return Array(UnsafeBufferPointer(start: pixels, count: result.bytes))
  }
}
