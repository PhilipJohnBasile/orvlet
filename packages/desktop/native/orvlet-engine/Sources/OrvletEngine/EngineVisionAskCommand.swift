// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import CoreGraphics
import Foundation
import ImageIO

/// `orvlet-engine vision-ask --model <gguf> --projector <mmproj gguf> --image <png|jpg> --question <text>
/// [--max-tokens N] [--output <json>]` (row 2459): loads a GGUF vision model with its projector, answers one
/// image question greedily and prints the answer with the measured decode speed.
enum EngineVisionAskCommand {
  private final class Sink {
    var text = Data()
    var firstSnapshot: Date?
    var lastSnapshot: Date?
  }

  static func run(_ arguments: [String]) -> Never {
    func option(_ name: String) -> String? {
      guard let index = arguments.firstIndex(of: name), index + 1 < arguments.count else { return nil }
      return arguments[index + 1]
    }
    guard let model = option("--model"), let projector = option("--projector"), let imagePath = option("--image"),
      let question = option("--question")
    else {
      FileHandle.standardError.write(Data("usage: orvlet-engine vision-ask --model <gguf> --projector <mmproj> --image <file> --question <text> [--max-tokens N] [--output <json>]\n".utf8))
      exit(64)
    }
    let maximumTokens = Int32(option("--max-tokens") ?? "128") ?? 128
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: imagePath) as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else {
      FileHandle.standardError.write(Data("cannot read image \(imagePath)\n".utf8))
      exit(65)
    }
    let width = image.width, height = image.height
    var rgba = [UInt8](repeating: 0, count: width * height * 4)
    guard let context = CGContext(
      data: &rgba, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { exit(65) }
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    var rgb = [UInt8](repeating: 0, count: width * height * 3)
    for pixel in 0..<(width * height) {
      rgb[pixel * 3] = rgba[pixel * 4]
      rgb[pixel * 3 + 1] = rgba[pixel * 4 + 1]
      rgb[pixel * 3 + 2] = rgba[pixel * 4 + 2]
    }
    guard let control = lab_gguf_control_create() else { exit(70) }
    var error = [CChar](repeating: 0, count: 2048)
    let loadStart = Date()
    guard let native = lab_gguf_vision_load(model, projector, control, &error, error.count) else {
      FileHandle.standardError.write(Data("load failed: \(String(cString: error))\n".utf8))
      exit(1)
    }
    let loadSeconds = Date().timeIntervalSince(loadStart)
    let sink = Sink()
    var usage = lab_gguf_usage()
    let started = Date()
    let status = rgb.withUnsafeBufferPointer { pixels in
      lab_gguf_vision_answer(native, pixels.baseAddress, UInt32(width), UInt32(height), question, maximumTokens,
        control, { bytes, count, opaque in
          guard let opaque, count == 0 || bytes != nil else { return false }
          let sink = Unmanaged<Sink>.fromOpaque(opaque).takeUnretainedValue()
          sink.text = count > 0 ? Data(bytes: bytes!, count: count) : Data()
          let now = Date()
          if sink.firstSnapshot == nil, count > 0 { sink.firstSnapshot = now }
          sink.lastSnapshot = now
          return true
        }, Unmanaged.passUnretained(sink).toOpaque(), &usage, &error, error.count)
    }
    let total = Date().timeIntervalSince(started)
    guard status == 0 else {
      FileHandle.standardError.write(Data("answer failed (\(status)): \(String(cString: error))\n".utf8))
      exit(1)
    }
    var decodeSeconds = 0.0
    if let first = sink.firstSnapshot, let last = sink.lastSnapshot { decodeSeconds = last.timeIntervalSince(first) }
    let outputTokens = Int(usage.output_tokens)
    let report: [String: Any] = [
      "model": URL(fileURLWithPath: model).lastPathComponent,
      "projector": URL(fileURLWithPath: projector).lastPathComponent,
      "image": URL(fileURLWithPath: imagePath).lastPathComponent,
      "imagePixels": [width, height],
      "question": question,
      "answer": String(decoding: sink.text, as: UTF8.self),
      "promptTokens": Int(usage.prompt_tokens),
      "outputTokens": outputTokens,
      "loadSeconds": loadSeconds,
      "totalSeconds": total,
      "timeToFirstTokenSeconds": sink.firstSnapshot.map { $0.timeIntervalSince(started) } ?? NSNull(),
      "decodeTokensPerSecond": decodeSeconds > 0 && outputTokens > 1 ? Double(outputTokens - 1) / decodeSeconds : NSNull(),
      "greedy": true,
    ]
    let data = (try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])) ?? Data()
    if let output = option("--output") { try? data.write(to: URL(fileURLWithPath: output)) }
    print(String(decoding: data, as: UTF8.self))
    lab_gguf_vision_free(native)
    lab_gguf_control_free(control)
    exit(0)
  }
}
