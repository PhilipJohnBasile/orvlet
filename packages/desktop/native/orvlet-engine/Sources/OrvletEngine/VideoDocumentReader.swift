// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

@preconcurrency import AVFoundation
import CoreImage
import CoreMedia
import CoreVideo
import CryptoKit
import Darwin
import Foundation
import VideoToolbox

/// Fixed, local media decoder. It owns no inference server or task state.
enum VideoDocumentReader {
  struct Inspection: Codable, Sendable {
    let revision: String
    let durationSeconds: Double
    let hasAudio: Bool
  }
  struct Transcript: Codable, Sendable {
    let startSeconds: Double
    let endSeconds: Double
    let text: String
    let error: String?
  }
  struct Section: Codable, Sendable {
    let startSeconds: Double
    let endSeconds: Double
    let transcript: Transcript?
  }
  struct DecodedFrame: @unchecked Sendable {
    let timeSeconds: Double
    let pixelBuffer: CVPixelBuffer
    let isIOSurfaceBacked: Bool
    let hardwareAccelerated: Bool
  }
  struct DecodedFrameSequence: Sendable {
    let startSeconds: Double
    let endSeconds: Double
    let frames: [DecodedFrame]
    let hardwareAccelerated: Bool
    let usedFallback: Bool
  }
  struct FramesSummary: Codable, Sendable {
    let startSeconds: Double
    let endSeconds: Double
    let frameCount: Int
    let hardwareAccelerated: Bool
    let iosurfaceBackedCount: Int
    let usedFallback: Bool
    let frameTimes: [Double]
  }

  private static let renderContext = CIContext(options: [.useSoftwareRenderer: false])

  static func revision(_ file: URL) throws -> String {
    let values = try file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey, .fileResourceIdentifierKey])
    guard values.isRegularFile == true, let size = values.fileSize, size > 0, size <= 64 * 1024 * 1024 * 1024,
      let modified = values.contentModificationDate else {
      throw LocalAPIInputError.invalid("Choose a regular local video file of at most 64 GiB.")
    }
    let identity = "\(file.resolvingSymlinksInPath().path)|\(size)|\(modified.timeIntervalSince1970)|\(String(describing: values.fileResourceIdentifier))"
    return SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  static func inspect(_ file: URL) async throws -> Inspection {
    let revision = try revision(file)
    let asset = AVURLAsset(url: file)
    let duration = try await asset.load(.duration).seconds
    guard duration.isFinite, duration > 0, duration <= 43_200,
      let track = try await asset.loadTracks(withMediaType: .video).first else {
      throw LocalAPIInputError.invalid("Choose a decodable video lasting no more than twelve hours.")
    }
    let size = try await track.load(.naturalSize)
    guard size.width > 0, size.height > 0, size.width <= 8192, size.height <= 8192 else {
      throw LocalAPIInputError.invalid("Video dimensions must be at most 8192 pixels per side.")
    }
    return Inspection(revision: revision, durationSeconds: duration,
      hasAudio: !(try await asset.loadTracks(withMediaType: .audio)).isEmpty)
  }

  /// Decodes a bounded video section into `IOSurface`-backed `CVPixelBuffer`s using `AVAssetReader`
  /// + hardware `VideoToolbox` without writing any temp MP4 file, falling back cleanly on codec mismatch.
  static func extractPixelBuffers(
    _ file: URL, expectedRevision: String, start: Double, duration: Double,
    sampleRateFps: Double = 2.0, maxFrames: Int = 20
  ) async throws -> DecodedFrameSequence {
    let info = try await inspect(file)
    guard info.revision == expectedRevision else {
      throw LocalAPIInputError.invalid("The video changed during analysis. Attach it again to analyze the current file.")
    }
    guard start.isFinite, duration.isFinite, sampleRateFps.isFinite, start >= 0,
      duration > 0, duration <= 10, sampleRateFps > 0, maxFrames > 0,
      start + duration <= info.durationSeconds + 0.05 else { throw LocalAPIInputError.invalid("Invalid video section range.") }
    let asset = AVURLAsset(url: file)
    guard let videoTrack = try await asset.loadTracks(withMediaType: .video).first else {
      throw LocalAPIInputError.invalid("Choose a decodable video lasting no more than twelve hours.")
    }
    let rawFrames: [(pts: Double, buffer: CVPixelBuffer)]
    let hardwareAccelerated: Bool
    let usedFallback: Bool
    if let vtResult = try? decodeSectionWithVideoToolbox(asset: asset, track: videoTrack, start: start, duration: duration),
      !vtResult.frames.isEmpty {
      rawFrames = vtResult.frames
      hardwareAccelerated = vtResult.hardwareAccelerated
      usedFallback = false
    } else {
      rawFrames = try decodeSectionUncompressedFallback(asset: asset, track: videoTrack, start: start, duration: duration)
      hardwareAccelerated = false
      usedFallback = true
    }
    let sampled = sampleFrames(rawFrames, start: start, duration: duration, fps: sampleRateFps, maxFrames: maxFrames)
      .map { DecodedFrame(timeSeconds: $0.pts, pixelBuffer: $0.buffer,
        isIOSurfaceBacked: CVPixelBufferGetIOSurface($0.buffer) != nil, hardwareAccelerated: hardwareAccelerated) }
    guard !sampled.isEmpty else {
      throw LocalAPIInputError.invalid("macOS cannot decode this video's codec. Try an MP4 or MOV file.")
    }
    guard try revision(file) == expectedRevision else { throw LocalAPIInputError.invalid("The video changed during analysis.") }
    return DecodedFrameSequence(startSeconds: start, endSeconds: start + duration, frames: sampled,
      hardwareAccelerated: hardwareAccelerated, usedFallback: usedFallback)
  }

  static func section(_ file: URL, expectedRevision: String, start: Double, duration: Double,
    audioSeconds: Double, directory: URL) async throws -> Section {
    let info = try await inspect(file)
    guard info.revision == expectedRevision else { throw LocalAPIInputError.invalid("The video changed during analysis. Attach it again to analyze the current file.") }
    guard start.isFinite, duration.isFinite, audioSeconds.isFinite, start >= 0,
      duration > 0, duration <= 10, audioSeconds >= 0, audioSeconds <= 60,
      start + duration <= info.durationSeconds + 0.05 else { throw LocalAPIInputError.invalid("Invalid video section range.") }
    let asset = AVURLAsset(url: file)
    let clipDestination = directory.appendingPathComponent("clip.mp4")
    if let track = try? await asset.loadTracks(withMediaType: .video).first,
      (try? await transcodeClipWithVideoToolbox(asset: asset, track: track, start: start, duration: duration, destination: clipDestination)) == true {
      // Hardware clip written cleanly.
    } else {
      try? FileManager.default.removeItem(at: clipDestination)
      try await export(asset, start: start, duration: duration, preset: AVAssetExportPreset640x480,
        type: .mp4, destination: clipDestination)
    }
    var transcript: Transcript?
    if info.hasAudio, audioSeconds > 0 {
      let length = min(audioSeconds, info.durationSeconds - start)
      let audioFile = directory.appendingPathComponent("audio.m4a")
      defer { try? FileManager.default.removeItem(at: audioFile) }
      do {
        try await export(asset, start: start, duration: length, preset: AVAssetExportPresetAppleM4A,
          type: .m4a, destination: audioFile)
        let result = try await AppleSpeechTranscriber().transcribe(file: audioFile, language: nil)
        transcript = Transcript(startSeconds: start, endSeconds: start + length, text: result.text, error: nil)
      } catch {
        try Task.checkCancellation()
        transcript = Transcript(startSeconds: start, endSeconds: start + length, text: "",
          error: String(LocalModelServer.message(for: error).prefix(700)))
      }
    }
    guard try revision(file) == expectedRevision else { throw LocalAPIInputError.invalid("The video changed during analysis.") }
    return Section(startSeconds: start, endSeconds: start + duration, transcript: transcript)
  }

  private static func decodeSectionWithVideoToolbox(
    asset: AVAsset, track: AVAssetTrack, start: Double, duration: Double
  ) throws -> (frames: [(pts: Double, buffer: CVPixelBuffer)], hardwareAccelerated: Bool) {
    let reader = try AVAssetReader(asset: asset)
    reader.timeRange = CMTimeRange(start: CMTime(seconds: start, preferredTimescale: 600),
      duration: CMTime(seconds: duration, preferredTimescale: 600))
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else {
      throw reader.error ?? LocalAPIInputError.invalid("Failed to attach video track reader.")
    }
    reader.add(output)
    guard reader.startReading() else {
      throw reader.error ?? LocalAPIInputError.invalid("Failed to start asset reader.")
    }
    var session: VTDecompressionSession?
    var activeFormat: CMFormatDescription?
    var hardwareUsed = false
    defer {
      if let session { VTDecompressionSessionInvalidate(session) }
      if reader.status == .reading { reader.cancelReading() }
    }
    var decoded: [(pts: Double, buffer: CVPixelBuffer)] = []
    while let sampleBuffer = output.copyNextSampleBuffer() {
      try Task.checkCancellation()
      guard let fmt = CMSampleBufferGetFormatDescription(sampleBuffer) else { continue }
      if session == nil || activeFormat.map({ !CMFormatDescriptionEqual($0, otherFormatDescription: fmt) }) == true {
        if let existing = session {
          VTDecompressionSessionFinishDelayedFrames(existing)
          VTDecompressionSessionWaitForAsynchronousFrames(existing)
          VTDecompressionSessionInvalidate(existing)
        }
        let decoderSpec: [CFString: Any] = [kVTVideoDecoderSpecification_EnableHardwareAcceleratedVideoDecoder: true]
        let attributes: [CFString: Any] = [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
          kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary]
        var created: VTDecompressionSession?
        let status = VTDecompressionSessionCreate(allocator: kCFAllocatorDefault, formatDescription: fmt,
          decoderSpecification: decoderSpec as CFDictionary, imageBufferAttributes: attributes as CFDictionary,
          outputCallback: nil, decompressionSessionOut: &created)
        guard status == noErr, let validSession = created else {
          throw LocalAPIInputError.invalid("VideoToolbox unavailable for codec (\(status)).")
        }
        session = validSession
        activeFormat = fmt
        var usingHW: CFTypeRef?
        VTSessionCopyProperty(validSession, key: kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder,
          allocator: kCFAllocatorDefault, valueOut: &usingHW)
        if (usingHW as? Bool) == true { hardwareUsed = true }
      }
      guard let session else { continue }
      var infoFlags = VTDecodeInfoFlags()
      let decodeStatus = VTDecompressionSessionDecodeFrame(session, sampleBuffer: sampleBuffer, flags: [], infoFlagsOut: &infoFlags) { status, _, imageBuffer, pts, _ in
        guard status == noErr, let buffer = imageBuffer else { return }
        decoded.append((pts: pts.isValid && pts.seconds.isFinite ? pts.seconds : start, buffer: buffer))
      }
      if decodeStatus != noErr { throw LocalAPIInputError.invalid("VideoToolbox decode failed (\(decodeStatus)).") }
    }
    if let session {
      VTDecompressionSessionFinishDelayedFrames(session)
      VTDecompressionSessionWaitForAsynchronousFrames(session)
    }
    let sorted = decoded.sorted { $0.pts < $1.pts }
    let spanning = sorted.last(where: { $0.pts <= start })
    let inRange = sorted.filter { $0.pts > start && $0.pts <= start + duration + 0.05 }
    let kept = (spanning.map { [$0] } ?? []) + inRange
    return (kept.isEmpty ? sorted : kept, hardwareUsed)
  }

  private static func decodeSectionUncompressedFallback(
    asset: AVAsset, track: AVAssetTrack, start: Double, duration: Double
  ) throws -> [(pts: Double, buffer: CVPixelBuffer)] {
    let reader = try AVAssetReader(asset: asset)
    reader.timeRange = CMTimeRange(start: CMTime(seconds: start, preferredTimescale: 600),
      duration: CMTime(seconds: duration, preferredTimescale: 600))
    let settings: [String: Any] = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any]]
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: settings)
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else {
      throw reader.error ?? LocalAPIInputError.invalid("macOS cannot decode this video's codec. Try an MP4 or MOV file.")
    }
    reader.add(output)
    guard reader.startReading() else {
      throw reader.error ?? LocalAPIInputError.invalid("macOS cannot decode this video's codec. Try an MP4 or MOV file.")
    }
    defer { if reader.status == .reading { reader.cancelReading() } }
    var frames: [(pts: Double, buffer: CVPixelBuffer)] = []
    while let sampleBuffer = output.copyNextSampleBuffer() {
      try Task.checkCancellation()
      guard let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { continue }
      let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer).seconds
      frames.append((pts: pts.isFinite ? pts : start, buffer: imageBuffer))
    }
    return frames.filter { $0.pts + 0.05 >= start }.sorted { $0.pts < $1.pts }
  }

  private static func sampleFrames(
    _ frames: [(pts: Double, buffer: CVPixelBuffer)], start: Double, duration: Double, fps: Double, maxFrames: Int
  ) -> [(pts: Double, buffer: CVPixelBuffer)] {
    guard !frames.isEmpty else { return [] }
    let step = max(1.0 / fps, duration / Double(maxFrames))
    var picked: [(pts: Double, buffer: CVPixelBuffer)] = []
    var nextTarget = start
    let end = start + duration
    for entry in frames {
      if picked.count >= maxFrames { break }
      if entry.pts + 0.02 >= nextTarget || picked.isEmpty {
        picked.append(entry)
        nextTarget = max(nextTarget + step, entry.pts + step)
        if nextTarget > end + 0.05 { break }
      }
    }
    return picked
  }

  private static func transcodeClipWithVideoToolbox(
    asset: AVAsset, track: AVAssetTrack, start: Double, duration: Double, destination: URL
  ) async throws -> Bool {
    let decoded = try decodeSectionWithVideoToolbox(asset: asset, track: track, start: start, duration: duration).frames
    guard !decoded.isEmpty else { return false }
    let preferredTransform = try await track.load(.preferredTransform)
    let rawRect = CGRect(x: 0, y: 0, width: CVPixelBufferGetWidth(decoded[0].buffer),
      height: CVPixelBufferGetHeight(decoded[0].buffer)).applying(preferredTransform)
    let orientedW = max(2, Int(abs(rawRect.width).rounded()))
    let orientedH = max(2, Int(abs(rawRect.height).rounded()))
    let scale = min(1.0, min(640.0 / CGFloat(orientedW), 480.0 / CGFloat(orientedH)))
    let outW = max(2, (Int((CGFloat(orientedW) * scale).rounded()) / 2) * 2)
    let outH = max(2, (Int((CGFloat(orientedH) * scale).rounded()) / 2) * 2)

    try? FileManager.default.removeItem(at: destination)
    let writer = try AVAssetWriter(outputURL: destination, fileType: .mp4)
    let videoSettings: [String: Any] = [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: outW, AVVideoHeightKey: outH,
      AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: 1_500_000, kVTCompressionPropertyKey_RealTime as String: false]]
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
    input.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any],
      kCVPixelBufferWidthKey as String: outW, kCVPixelBufferHeightKey as String: outH])
    guard writer.canAdd(input) else { return false }
    writer.add(input)
    guard writer.startWriting() else { return false }
    writer.startSession(atSourceTime: .zero)
    var lastTime = CMTime.invalid
    var lastDestBuffer: CVPixelBuffer?
    for entry in decoded {
      try Task.checkCancellation()
      while !input.isReadyForMoreMediaData { try await Task.sleep(nanoseconds: 5_000_000) }
      guard let pool = adaptor.pixelBufferPool else { return false }
      var outBuffer: CVPixelBuffer?
      guard CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &outBuffer) == kCVReturnSuccess,
        let destBuffer = outBuffer else { return false }
      var ciImage = CIImage(cvPixelBuffer: entry.buffer)
      if !preferredTransform.isIdentity {
        let ext = ciImage.extent
        let tx = CGAffineTransform(translationX: 0, y: ext.height).scaledBy(x: 1, y: -1)
          .concatenating(preferredTransform).concatenating(CGAffineTransform(translationX: 0, y: ext.height).scaledBy(x: 1, y: -1))
        ciImage = ciImage.transformed(by: tx)
      }
      let ext = ciImage.extent
      let normalized = ciImage.transformed(by: CGAffineTransform(translationX: -ext.origin.x, y: -ext.origin.y))
        .transformed(by: CGAffineTransform(scaleX: CGFloat(outW) / max(1, ext.width), y: CGFloat(outH) / max(1, ext.height)))
      renderContext.render(normalized, to: destBuffer)
      var pts = CMTime(seconds: max(0, entry.pts - start), preferredTimescale: 600)
      if lastTime.isValid, pts <= lastTime { pts = lastTime + CMTime(value: 1, timescale: 600) }
      lastTime = pts
      lastDestBuffer = destBuffer
      adaptor.append(destBuffer, withPresentationTime: pts)
    }
    if let tailBuffer = lastDestBuffer, lastTime.isValid, lastTime.seconds < duration - 0.02 {
      while !input.isReadyForMoreMediaData { try await Task.sleep(nanoseconds: 5_000_000) }
      let tailTime = CMTime(seconds: max(lastTime.seconds + 1.0 / 600.0, duration), preferredTimescale: 600)
      adaptor.append(tailBuffer, withPresentationTime: tailTime)
    }
    writer.endSession(atSourceTime: CMTime(seconds: duration, preferredTimescale: 600))
    input.markAsFinished()
    await writer.finishWriting()
    return writer.status == .completed
  }

  private static func export(_ asset: AVAsset, start: Double, duration: Double, preset: String,
    type: AVFileType, destination: URL) async throws {
    guard let exporter = AVAssetExportSession(asset: asset, presetName: preset) else {
      throw LocalAPIInputError.invalid("macOS cannot decode this video's codec. Try an MP4 or MOV file.")
    }
    exporter.timeRange = CMTimeRange(start: CMTime(seconds: start, preferredTimescale: 600),
      duration: CMTime(seconds: duration, preferredTimescale: 600))
    exporter.metadata = []
    try await exporter.export(to: destination, as: type)
    try Task.checkCancellation()
  }

  static func start(_ arguments: [String]) {
    Task {
      do {
        let output: Data
        if arguments.count == 2, arguments[0] == "inspect", arguments[1].hasPrefix("/") {
          output = try await JSONEncoder().encode(inspect(URL(fileURLWithPath: arguments[1])))
        } else if arguments.count == 7, arguments[0] == "section", arguments[1].hasPrefix("/"),
          arguments[6].hasPrefix("/"), let start = Double(arguments[3]), let duration = Double(arguments[4]),
          let audio = Double(arguments[5]) {
          output = try await JSONEncoder().encode(section(URL(fileURLWithPath: arguments[1]),
            expectedRevision: arguments[2], start: start, duration: duration, audioSeconds: audio,
            directory: URL(fileURLWithPath: arguments[6], isDirectory: true)))
        } else if arguments.count == 7, arguments[0] == "frames", arguments[1].hasPrefix("/"),
          let start = Double(arguments[3]), let duration = Double(arguments[4]),
          let fps = Double(arguments[5]), let maxFrames = Int(arguments[6]) {
          let seq = try await extractPixelBuffers(URL(fileURLWithPath: arguments[1]),
            expectedRevision: arguments[2], start: start, duration: duration, sampleRateFps: fps, maxFrames: maxFrames)
          output = try JSONEncoder().encode(FramesSummary(startSeconds: seq.startSeconds, endSeconds: seq.endSeconds,
            frameCount: seq.frames.count, hardwareAccelerated: seq.hardwareAccelerated,
            iosurfaceBackedCount: seq.frames.filter(\.isIOSurfaceBacked).count, usedFallback: seq.usedFallback,
            frameTimes: seq.frames.map(\.timeSeconds)))
        } else { throw LocalAPIInputError.invalid("Invalid video decoder arguments.") }
        FileHandle.standardOutput.write(output)
        exit(0)
      } catch {
        try? FileHandle.standardError.write(contentsOf: Data("\(LocalModelServer.message(for: error))\n".utf8))
        exit(1)
      }
    }
  }
}
