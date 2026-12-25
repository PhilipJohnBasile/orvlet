// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import AVFoundation
import CoreVideo
import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// A short H.264 MP4 of solid-color frames, written with AVAssetWriter (no camera, no screen).
func videoTestClip(seconds: Int = 2, fps: Int32 = 4, width: Int = 256, height: Int = 256,
  red: UInt8 = 230, green: UInt8 = 20, blue: UInt8 = 20) async throws -> Data {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-video-test-\(UUID().uuidString).mp4")
  defer { try? FileManager.default.removeItem(at: url) }
  let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
  let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264,
    AVVideoWidthKey: width, AVVideoHeightKey: height])
  let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: width,
    kCVPixelBufferHeightKey as String: height])
  writer.add(input)
  guard writer.startWriting() else { throw writer.error ?? CoreFailure(code: "test", message: "writer") }
  writer.startSession(atSourceTime: .zero)
  for frame in 0..<(seconds * Int(fps)) {
    while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
    var buffer: CVPixelBuffer?
    CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &buffer)
    guard let buffer else { throw CoreFailure(code: "test", message: "pixel buffer") }
    CVPixelBufferLockBaseAddress(buffer, [])
    let base = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
    let stride = CVPixelBufferGetBytesPerRow(buffer)
    for y in 0..<height {
      for x in 0..<width {
        let pixel = base + y * stride + x * 4
        pixel[0] = blue; pixel[1] = green; pixel[2] = red; pixel[3] = 255
      }
    }
    CVPixelBufferUnlockBaseAddress(buffer, [])
    adaptor.append(buffer, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: fps))
  }
  input.markAsFinished()
  await writer.finishWriting()
  guard writer.status == .completed else { throw writer.error ?? CoreFailure(code: "test", message: "writer failed") }
  return try Data(contentsOf: url)
}

func videoDataURL(_ data: Data) -> String { "data:video/mp4;base64," + data.base64EncodedString() }

struct VideoInputTests {
  @Test func framesAreBoundedPerModelTypeAndChargedAtTheirCost() async throws {
    // A 10-minute clip on Qwen-VL is 32 frames (not the runtime's ~1,200 at 2 fps), 4,096 tokens.
    #expect(LocalVideoInput.plan(modelType: "qwen2_5_vl", duration: 600) == .init(frames: 32, maximumSide: 448, tokens: 4096))
    #expect(LocalVideoInput.plan(modelType: "qwen3_vl", duration: 2.2) == .init(frames: 4, maximumSide: 448, tokens: 512))
    #expect(LocalVideoInput.plan(modelType: "qwen2_vl", duration: 0.1) == .init(frames: 2, maximumSide: 448, tokens: 256))
    #expect(LocalVideoInput.plan(modelType: "smolvlm", duration: 600) == .init(frames: nil, maximumSide: nil, tokens: 1920))
    for family in ["qwen3_5", "qwen3_5_moe"] {
      #expect(LocalVideoInput.videoModelTypes.contains(family))
      let plan = LocalVideoInput.plan(modelType: family, duration: 600)
      #expect(plan.frames == 32)
      #expect(plan.maximumSide == 448)
      #expect(plan.tokens >= 32 / 2 * (448 / 16 / 2) * (448 / 16 / 2), "Qwen3.5 16-pixel merged patches fit the admission estimate")
    }
    #expect(!LocalVideoInput.videoModelTypes.contains("qwen3_5_text"))
    #expect(!LocalVideoInput.videoModelTypes.contains("qwen3_5_moe_text"))

    // The plan reaches the model's input: an explicit frame count and a downscale bound.
    let clip = try await videoTestClip(seconds: 3, fps: 4)
    let request = try parse([["type": "video_url", "video_url": ["url": videoDataURL(clip)]], ["type": "text", "text": "Color?"]])
    let video = try #require(request.inference.messages.last?.videos.first)
    try await video.check()
    #expect(abs((video.duration ?? 0) - 3) < 0.3)
    video.plan = LocalVideoInput.plan(modelType: "qwen2_5_vl", duration: video.duration ?? 0)
    #expect(EngineImageInput.admissionTokens(request.inference) == 6 / 2 * 256, "admission charges the planned frames")
    let (input, _) = try NativeChatInput.userInput(configuration: ModelConfiguration(id: "fixture"), request: request.inference)
    #expect(input.processing.video.targetFrames == 6)
    #expect(input.processing.resize == CGSize(width: 448, height: 448))
  }

  @Test func aVideoWithoutAPlanNeverReachesTheProcessor() async throws {
    // Every rendering path (generation, /apply-template, count_tokens, input_tokens) goes through
    // NativeChatInput.userInput; without the engine's plan the runtime's unbounded default would apply.
    let clip = try await videoTestClip(seconds: 1, fps: 2)
    let request = try parse([["type": "video_url", "video_url": ["url": videoDataURL(clip)]]])
    #expect(throws: CoreFailure.self) { _ = try NativeChatInput.userInput(configuration: ModelConfiguration(id: "fixture"), request: request.inference) }
    request.inference.messages.last?.videos.first?.plan = LocalVideoInput.plan(modelType: "smolvlm", duration: 1)
    _ = try NativeChatInput.userInput(configuration: ModelConfiguration(id: "fixture"), request: request.inference)
  }

  @Test func anOversizedTrackIsRefusedBeforeDecoding() async throws {
    let clip = try await videoTestClip(seconds: 1, fps: 2, width: 4112, height: 16)
    let request = try parse([["type": "video_url", "video_url": ["url": videoDataURL(clip)]]])
    await #expect(throws: LocalAPIInputError.self) { try await request.inference.messages.last?.videos.first?.check() }
  }

  private func parse(_ content: [[String: Any]], extra: [[String: Any]] = []) throws -> LocalAPIRequest {
    let body: [String: Any] = ["messages": extra + [["role": "user", "content": content]]]
    return try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false)
  }

  @Test func videoPartsAreParsedCheckedAndCleanedUp() async throws {
    let clip = try await videoTestClip()
    var path = ""
    do {
      let request = try parse([["type": "video_url", "video_url": ["url": videoDataURL(clip)]], ["type": "text", "text": "What color?"]])
      let video = try #require(request.inference.messages.last?.videos.first)
      path = video.url.path
      #expect(FileManager.default.fileExists(atPath: path))
      #expect((try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? NSNumber)?.intValue == 0o600)
      try await video.check()
      #expect(EngineImageInput.admissionTokens(request.inference) == LocalVideoInput.admissionTokens)
      #expect(EngineImageInput.hasVideo(request.inference))
    }
    #expect(!FileManager.default.fileExists(atPath: path), "the temporary file goes with the request")

    let image = ["type": "image_url", "image_url": ["url": visionDataURL(visionTestImage())]] as [String: Any]
    let video = ["type": "video_url", "video_url": ["url": videoDataURL(clip)]] as [String: Any]
    #expect(throws: LocalAPIInputError.self, "images and a video together") { _ = try parse([image, video]) }
    #expect(throws: LocalAPIInputError.self, "two videos") { _ = try parse([video], extra: [["role": "user", "content": [video]]]) }
    #expect(throws: LocalAPIInputError.self, "remote URLs are never fetched") {
      _ = try parse([["type": "video_url", "video_url": ["url": "https://example.com/a.mp4"]]])
    }
    #expect(throws: LocalAPIInputError.self, "unsupported type") {
      _ = try parse([["type": "video_url", "video_url": ["url": "data:video/webm;base64," + clip.base64EncodedString()]]])
    }
    let junk = try parse([["type": "video_url", "video_url": ["url": "data:video/mp4;base64," + Data(repeating: 7, count: 4096).base64EncodedString()]]])
    await #expect(throws: LocalAPIInputError.self, "not a playable video") { try await junk.inference.messages.last?.videos.first?.check() }
    #expect(throws: LocalAPIInputError.self, "no video on Anthropic Messages") {
      _ = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: ["max_tokens": 5,
        "messages": [["role": "user", "content": [video]]]]), anthropic: true)
    }
    // A text model and a vision model without video support refuse it.
    let request = try parse([video])
    #expect(throws: CoreFailure.self) { try EngineVisionLoader.checkImages(request.inference, acceptsImages: false, gguf: false) }
    #expect(throws: CoreFailure.self) { try EngineVisionLoader.checkImages(request.inference, acceptsImages: true, gguf: false, acceptsVideo: false) }
    #expect(throws: CoreFailure.self) { try EngineVisionLoader.checkImages(request.inference, acceptsImages: false, gguf: true) }
    try EngineVisionLoader.checkImages(request.inference, acceptsImages: true, gguf: false, acceptsVideo: true)
  }
}
