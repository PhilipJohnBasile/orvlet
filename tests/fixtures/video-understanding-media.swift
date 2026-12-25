// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Deterministic local acceptance fixture: a red square followed by a blue circle, with optional speech.
import AVFoundation
import CoreVideo
import Foundation

@main struct VideoUnderstandingFixture {
  static func main() async throws {
    let output = URL(fileURLWithPath: CommandLine.arguments[1])
    let silent = output.deletingLastPathComponent().appendingPathComponent("silent-source.mp4")
    let writer = try AVAssetWriter(outputURL: silent, fileType: .mp4)
    let width = 320, height = 320, seconds = 14, fps: Int32 = 2
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height])
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height])
    writer.add(input)
    guard writer.startWriting() else { throw writer.error! }
    writer.startSession(atSourceTime: .zero)
    for frame in 0..<(seconds * Int(fps)) {
      while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
      var pixel: CVPixelBuffer?
      CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &pixel)
      let buffer = pixel!
      CVPixelBufferLockBaseAddress(buffer, [])
      let base = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
      let stride = CVPixelBufferGetBytesPerRow(buffer)
      for y in 0..<height { for x in 0..<width {
        let red = frame < 14
        let inside = red ? (60..<260).contains(x) && (60..<260).contains(y) : (x - 160) * (x - 160) + (y - 160) * (y - 160) < 10_000
        let at = base + y * stride + x * 4
        at[0] = inside && red ? 0 : 255; at[1] = inside ? 0 : 255; at[2] = inside && !red ? 0 : 255; at[3] = 255
      } }
      CVPixelBufferUnlockBaseAddress(buffer, [])
      guard adaptor.append(buffer, withPresentationTime: CMTime(value: Int64(frame), timescale: fps)) else { throw writer.error! }
    }
    writer.endSession(atSourceTime: CMTime(seconds: Double(seconds), preferredTimescale: 600))
    input.markAsFinished(); await writer.finishWriting()
    guard writer.status == .completed else { throw writer.error! }
    let composition = AVMutableComposition()
    let video = AVURLAsset(url: silent)
    let track = try await video.loadTracks(withMediaType: .video).first!
    try composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid)!.insertTimeRange(
      CMTimeRange(start: .zero, duration: CMTime(seconds: Double(seconds), preferredTimescale: 600)), of: track, at: .zero)
    if CommandLine.arguments.count > 2 {
      let audio = AVURLAsset(url: URL(fileURLWithPath: CommandLine.arguments[2]))
      let audioTrack = try await audio.loadTracks(withMediaType: .audio).first!
      let duration = try await audio.load(.duration)
      try composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid)!.insertTimeRange(
        CMTimeRange(start: .zero, duration: min(duration, CMTime(seconds: Double(seconds), preferredTimescale: 600))), of: audioTrack, at: .zero)
    }
    let exporter = AVAssetExportSession(asset: composition, presetName: AVAssetExportPreset640x480)!
    try await exporter.export(to: output, as: .mp4)
    print(output.path)
  }
}
