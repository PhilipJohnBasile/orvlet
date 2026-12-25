// orvlet-pdf-text --video-frames <file> --output-dir <dir> [--max-frames N] [--interval SECONDS]
// Samples still frames of a local video with hardware-accelerated AVAssetReader + VideoToolbox
// (falling back cleanly to AVAssetImageGenerator on unsupported codecs) for local file search
// (specs/local-file-search.md). Writes JPEGs (longest side 448 px) into the given folder and prints
//   { "ok": true, "durationSeconds": D, "frames": [{ "timeSeconds": T, "path": "…" }] }
// Frames are taken every `interval` seconds (default: duration / max frames, at least 1 s), at most
// `max-frames` (default 24, at most 120). No network access and no privacy permission is needed.

import AVFoundation
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import UniformTypeIdentifiers
import VideoToolbox

struct VideoFrameOutput: Encodable {
  let timeSeconds: Double
  let path: String
}

struct VideoFramesOutput: Encodable {
  let ok: Bool
  let durationSeconds: Double
  let frames: [VideoFrameOutput]
}

private struct VideoTrackDescriptor {
  let track: AVAssetTrack
  let preferredTransform: CGAffineTransform
}

private let videoFramesCIContext = CIContext(options: [.useSoftwareRenderer: false])
private let videoFrameMaxDimension: CGFloat = 448

private final class DecodedVideoSample {
  let ptsSeconds: Double
  let pixelBuffer: CVPixelBuffer

  init(ptsSeconds: Double, pixelBuffer: CVPixelBuffer) {
    self.ptsSeconds = ptsSeconds
    self.pixelBuffer = pixelBuffer
  }
}

private func loadDurationAndVideoTrack(for asset: AVURLAsset) throws -> (Double, VideoTrackDescriptor?) {
  let semaphore = DispatchSemaphore(value: 0)
  nonisolated(unsafe) var duration = 0.0
  nonisolated(unsafe) var descriptor: VideoTrackDescriptor?
  nonisolated(unsafe) var loadError: Error?
  Task {
    do {
      let loadedDuration = try await asset.load(.duration)
      duration = loadedDuration.seconds
      if let track = try await asset.loadTracks(withMediaType: .video).first {
        let transform = try await track.load(.preferredTransform)
        descriptor = VideoTrackDescriptor(track: track, preferredTransform: transform)
      }
    } catch {
      loadError = error
    }
    semaphore.signal()
  }
  semaphore.wait()
  if let loadError { throw loadError }
  return (duration, descriptor)
}

private func createHardwareDecompressionSession(
  formatDescription: CMFormatDescription
) -> VTDecompressionSession? {
  let decoderSpec: [CFString: Any] = [
    kVTVideoDecoderSpecification_EnableHardwareAcceleratedVideoDecoder: true,
  ]
  let pixelAttributes: [CFString: Any] = [
    kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
    kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
  ]
  var session: VTDecompressionSession?
  let status = VTDecompressionSessionCreate(
    allocator: kCFAllocatorDefault,
    formatDescription: formatDescription,
    decoderSpecification: decoderSpec as CFDictionary,
    imageBufferAttributes: pixelAttributes as CFDictionary,
    outputCallback: nil,
    decompressionSessionOut: &session
  )
  guard status == noErr, let session else { return nil }
  return session
}

private func decodeSamplesInWindow(
  asset: AVAsset,
  track: AVAssetTrack,
  windowStart: Double,
  windowDuration: Double
) -> [DecodedVideoSample]? {
  guard let reader = try? AVAssetReader(asset: asset) else { return nil }
  reader.timeRange = CMTimeRange(
    start: CMTime(seconds: max(0, windowStart), preferredTimescale: 600),
    duration: CMTime(seconds: max(0.1, windowDuration), preferredTimescale: 600)
  )
  let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
  output.alwaysCopiesSampleData = false
  guard reader.canAdd(output) else { return nil }
  reader.add(output)
  guard reader.startReading() else { return nil }

  var session: VTDecompressionSession?
  var activeFormat: CMFormatDescription?
  defer {
    if let session {
      VTDecompressionSessionInvalidate(session)
    }
    if reader.status == .reading {
      reader.cancelReading()
    }
  }

  var decoded: [DecodedVideoSample] = []
  while let sampleBuffer = output.copyNextSampleBuffer() {
    guard let formatDescription = CMSampleBufferGetFormatDescription(sampleBuffer) else { continue }
    if session == nil || activeFormat.map({ !CMFormatDescriptionEqual($0, otherFormatDescription: formatDescription) }) == true {
      if let existing = session {
        VTDecompressionSessionFinishDelayedFrames(existing)
        VTDecompressionSessionWaitForAsynchronousFrames(existing)
        VTDecompressionSessionInvalidate(existing)
      }
      session = createHardwareDecompressionSession(formatDescription: formatDescription)
      activeFormat = formatDescription
    }
    guard let session else { return nil }
    var infoFlags = VTDecodeInfoFlags()
    let status = VTDecompressionSessionDecodeFrame(
      session,
      sampleBuffer: sampleBuffer,
      flags: [],
      infoFlagsOut: &infoFlags
    ) { decodeStatus, _, imageBuffer, pts, _ in
      guard decodeStatus == noErr, let pixelBuffer = imageBuffer else { return }
      let seconds = pts.isValid && pts.seconds.isFinite ? pts.seconds : 0
      decoded.append(DecodedVideoSample(ptsSeconds: seconds, pixelBuffer: pixelBuffer))
    }
    if status != noErr {
      return nil
    }
  }
  if let session {
    VTDecompressionSessionFinishDelayedFrames(session)
    VTDecompressionSessionWaitForAsynchronousFrames(session)
  }
  guard reader.status == .completed || !decoded.isEmpty else { return nil }
  return decoded.sorted { $0.ptsSeconds < $1.ptsSeconds }
}

private func renderUprightThumbnail(
  from pixelBuffer: CVPixelBuffer,
  preferredTransform: CGAffineTransform,
  maximumSide: CGFloat
) -> CGImage? {
  var image = CIImage(cvPixelBuffer: pixelBuffer)
  let orientedTransform = preferredTransformForCI(preferredTransform, extent: image.extent)
  if !orientedTransform.isIdentity {
    image = image.transformed(by: orientedTransform)
  }
  let extent = image.extent
  guard extent.width > 0, extent.height > 0 else { return nil }
  image = image.transformed(by: CGAffineTransform(translationX: -extent.origin.x, y: -extent.origin.y))
  let scale = min(1.0, maximumSide / max(extent.width, extent.height))
  if scale < 1.0 {
    image = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
  }
  return videoFramesCIContext.createCGImage(image, from: image.extent.integral)
}

private func preferredTransformForCI(_ cgTransform: CGAffineTransform, extent: CGRect) -> CGAffineTransform {
  guard !cgTransform.isIdentity else { return .identity }
  // AVFoundation's preferredTransform operates in a top-left coordinate system.
  let toTopLeft = CGAffineTransform(translationX: 0, y: extent.height).scaledBy(x: 1, y: -1)
  let backToBottomLeft = CGAffineTransform(translationX: 0, y: extent.height).scaledBy(x: 1, y: -1)
  return toTopLeft.concatenating(cgTransform).concatenating(backToBottomLeft)
}

private func extractFramesWithVideoToolbox(
  asset: AVAsset,
  descriptor: VideoTrackDescriptor,
  duration: Double,
  times: [Double]
) -> [(requested: Double, actual: Double, image: CGImage)] {
  var results: [(requested: Double, actual: Double, image: CGImage)] = []
  // Read contiguous runs when timestamps are close to amortize reader setup while still seeking on sparse gaps.
  var batchStartIndex = 0
  while batchStartIndex < times.count {
    var batchEndIndex = batchStartIndex
    while batchEndIndex + 1 < times.count, times[batchEndIndex + 1] - times[batchEndIndex] <= 2.5 {
      batchEndIndex += 1
    }
    let windowStart = max(0, times[batchStartIndex] - 0.1)
    let windowEnd = min(duration, times[batchEndIndex] + 1.0)
    guard let samples = decodeSamplesInWindow(
      asset: asset,
      track: descriptor.track,
      windowStart: windowStart,
      windowDuration: max(0.25, windowEnd - windowStart)
    ), !samples.isEmpty else {
      batchStartIndex = batchEndIndex + 1
      continue
    }
    for index in batchStartIndex...batchEndIndex {
      let target = times[index]
      if let match = samples.min(by: { abs($0.ptsSeconds - target) < abs($1.ptsSeconds - target) }),
        abs(match.ptsSeconds - target) <= 2.0,
        let cgImage = renderUprightThumbnail(
          from: match.pixelBuffer,
          preferredTransform: descriptor.preferredTransform,
          maximumSide: videoFrameMaxDimension
        ) {
        results.append((target, match.ptsSeconds, cgImage))
      }
    }
    batchStartIndex = batchEndIndex + 1
  }
  return results
}

private func fallbackImage(generator: AVAssetImageGenerator, at seconds: Double) -> (Double, CGImage)? {
  let frameSemaphore = DispatchSemaphore(value: 0)
  nonisolated(unsafe) var image: CGImage?
  nonisolated(unsafe) var actual = seconds
  Task {
    if let result = try? await generator.image(at: CMTime(seconds: seconds, preferredTimescale: 600)) {
      image = result.image
      actual = result.actualTime.seconds
    }
    frameSemaphore.signal()
  }
  frameSemaphore.wait()
  guard let image else { return nil }
  return (actual, image)
}

func runVideoFrames(_ arguments: [String]) -> Never {
  var input: String?
  var outputDirectory: String?
  var maximumFrames = 24
  var interval: Double?
  var index = 1
  while index < arguments.count {
    let argument = arguments[index]
    switch argument {
    case "--output-dir":
      index += 1
      outputDirectory = index < arguments.count ? arguments[index] : nil
    case "--max-frames":
      index += 1
      maximumFrames = index < arguments.count ? Int(arguments[index]) ?? -1 : -1
    case "--interval":
      index += 1
      interval = index < arguments.count ? Double(arguments[index]) : nil
    default:
      if input == nil { input = argument } else { fail("usage", "Unexpected argument \(argument).") }
    }
    index += 1
  }
  guard let input, let outputDirectory else {
    fail("usage", "Usage: orvlet-pdf-text --video-frames <file> --output-dir <dir> [--max-frames N] [--interval SECONDS]")
  }
  guard (1...120).contains(maximumFrames) else { fail("usage", "--max-frames must be 1–120.") }
  if let interval, !(interval.isFinite && interval >= 0.25) { fail("usage", "--interval must be at least 0.25 seconds.") }

  let asset = AVURLAsset(url: URL(fileURLWithPath: input))
  let duration: Double
  let descriptor: VideoTrackDescriptor?
  do {
    (duration, descriptor) = try loadDurationAndVideoTrack(for: asset)
  } catch {
    fail("unreadable", "The video could not be read: \(error.localizedDescription)")
  }
  guard duration.isFinite, duration > 0 else { fail("unreadable", "The video has no duration.") }

  let step = interval ?? max(1, duration / Double(maximumFrames))
  var times: [Double] = []
  var time = min(step / 2, duration / 2)
  while time < duration, times.count < maximumFrames {
    times.append(time)
    time += step
  }

  var decodedByIndex: [Int: (actual: Double, image: CGImage)] = [:]
  if let descriptor {
    let hwResults = extractFramesWithVideoToolbox(
      asset: asset,
      descriptor: descriptor,
      duration: duration,
      times: times
    )
    for (index, target) in times.enumerated() {
      if let match = hwResults.first(where: { abs($0.requested - target) < 0.001 }) {
        decodedByIndex[index] = (match.actual, match.image)
      }
    }
  }

  let needsFallback = decodedByIndex.count < times.count
  var generator: AVAssetImageGenerator?
  if needsFallback {
    let gen = AVAssetImageGenerator(asset: asset)
    gen.appliesPreferredTrackTransform = true
    gen.maximumSize = CGSize(width: videoFrameMaxDimension, height: videoFrameMaxDimension)
    gen.requestedTimeToleranceBefore = CMTime(seconds: 0.1, preferredTimescale: 600)
    gen.requestedTimeToleranceAfter = CMTime(seconds: 0.1, preferredTimescale: 600)
    generator = gen
  }

  var frames: [VideoFrameOutput] = []
  for (number, seconds) in times.enumerated() {
    let resolved: (Double, CGImage)? = decodedByIndex[number]
      ?? generator.flatMap { fallbackImage(generator: $0, at: seconds) }
    guard let (actual, image) = resolved else { continue }
    let path = (outputDirectory as NSString).appendingPathComponent(String(format: "frame-%03d.jpg", number))
    guard let destination = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
      continue
    }
    CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
    if CGImageDestinationFinalize(destination) {
      frames.append(VideoFrameOutput(timeSeconds: (actual * 100).rounded() / 100, path: path))
    }
  }
  if frames.isEmpty { fail("unreadable", "No frame of the video could be decoded.") }
  emit(VideoFramesOutput(ok: true, durationSeconds: duration, frames: frames))
  exit(0)
}
