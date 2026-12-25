// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import AVFoundation
import Foundation

/// One video of a request (specs/orvlet-engine-vision.md, "Video input"): its bytes in a private
/// temporary file, removed when the request (the last reference) ends.
public final class LocalVideoInput: @unchecked Sendable, Equatable {
  static let maximumBytes = 24 * 1024 * 1024
  static let maximumSeconds: Double = 600
  /// What memory admission counts for a video before its plan is known (the largest plan).
  static let admissionTokens = 4096
  /// The largest video track side decoded (pixels).
  static let maximumTrackSide: CGFloat = 4096
  /// Qwen-VL frame bounds: 2 frames per second, an even count from 2 to 32, each within 448 pixels.
  static let qwenMaximumFrames = 32
  static let qwenFrameSide = 448
  /// Tokens per pair of Qwen-VL frames at 448 × 448 (14-pixel patches merged 2 × 2, 2 frames per patch).
  static let qwenTokensPerFramePair = 256
  /// SmolVLM's processor samples at most 20 frames at its fixed size; tokens it spends per frame.
  static let smolFrames = 20
  static let smolTokensPerFrame = 96

  /// How a video is sampled and charged for one model type (specs/orvlet-engine-vision.md).
  struct Plan: Sendable, Equatable {
    /// Frames to sample, or nil to leave it to the processor (which bounds it itself).
    let frames: Int?
    /// The side each frame is downscaled to fit, or nil for the processor's own fixed size.
    let maximumSide: Int?
    /// Tokens memory admission counts.
    let tokens: Int
  }

  static func plan(modelType: String, duration: Double) -> Plan {
    if modelType == "smolvlm" { return Plan(frames: nil, maximumSide: nil, tokens: smolFrames * smolTokensPerFrame) }
    let wanted = Int((max(duration, 0) * 2).rounded())
    let even = min(qwenMaximumFrames, max(2, wanted + wanted % 2))
    return Plan(frames: even, maximumSide: qwenFrameSide, tokens: even / 2 * qwenTokensPerFramePair)
  }

  private let lock = NSLock()
  private var checkedDuration: Double?
  private var chosenPlan: Plan?
  /// The duration AVFoundation read in `check()`.
  var duration: Double? { lock.withLock { checkedDuration } }
  /// The sampling plan the engine chose for the loaded model (set before generation).
  var plan: Plan? {
    get { lock.withLock { chosenPlan } }
    set { lock.withLock { chosenPlan = newValue } }
  }
  static let fileExtensions = ["video/mp4": "mp4", "video/quicktime": "mov", "video/x-m4v": "m4v"]
  /// The `model_type`s whose processor reads video in the pinned MLX runtime.
  static let videoModelTypes: Set<String> = ["smolvlm", "qwen2_vl", "qwen2_5_vl", "qwen3_vl", "qwen3_vl_moe", "qwen3_5", "qwen3_5_moe", "glm5_next", "qwen4_exp"]

  let url: URL
  let bytes: Int
  let encodedBytes: Int

  init(data: Data, mediaType: String, encodedBytes: Int) throws {
    guard let fileExtension = Self.fileExtensions[mediaType] else {
      throw LocalAPIInputError.invalid("Videos must be video/mp4, video/quicktime or video/x-m4v.")
    }
    guard data.count <= Self.maximumBytes else {
      throw LocalAPIInputError.invalid("A video exceeds \(Self.maximumBytes >> 20) MiB. Send a shorter or smaller video.")
    }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-engine-video-\(UUID().uuidString).\(fileExtension)")
    guard FileManager.default.createFile(atPath: url.path, contents: data, attributes: [.posixPermissions: 0o600]) else {
      throw CoreFailure(code: "provider_failure", message: "The video could not be written to a temporary file.")
    }
    self.url = url
    bytes = data.count
    self.encodedBytes = encodedBytes
  }

  deinit { try? FileManager.default.removeItem(at: url) }

  public static func == (lhs: LocalVideoInput, rhs: LocalVideoInput) -> Bool { lhs === rhs }

  /// A playable video with a video track and at most the length limit, read by AVFoundation.
  func check() async throws {
    let asset = AVURLAsset(url: url)
    let playable = (try? await asset.load(.isPlayable)) ?? false
    let tracks = (try? await asset.loadTracks(withMediaType: .video)) ?? []
    guard playable, !tracks.isEmpty else { throw LocalAPIInputError.invalid("The video could not be read: send an MP4 or QuickTime file with a video track.") }
    let duration = (try? await asset.load(.duration)).map(CMTimeGetSeconds) ?? .nan
    guard duration.isFinite, duration > 0, duration <= Self.maximumSeconds else {
      throw LocalAPIInputError.invalid("A video must be at most \(Int(Self.maximumSeconds / 60)) minutes long.")
    }
    // The track's size from its header: an oversized frame is refused before any frame is decoded.
    for track in tracks {
      let size = (try? await track.load(.naturalSize)) ?? .zero
      guard abs(size.width) <= Self.maximumTrackSide, abs(size.height) <= Self.maximumTrackSide else {
        throw LocalAPIInputError.invalid("A video's frames must be at most \(Int(Self.maximumTrackSide)) pixels on a side.")
      }
    }
    lock.withLock { checkedDuration = duration }
  }

  /// An OpenAI-style `video_url` part's value: `{"url": "data:video/…;base64,…"}` or the bare URL.
  static func openAI(_ value: Any?) throws -> LocalVideoInput {
    let url: String
    if let bare = value as? String { url = bare }
    else if let object = value as? [String: Any], let value = object["url"] as? String, Set(object.keys).isSubset(of: ["url"]) { url = value }
    else { throw LocalAPIInputError.invalid("video_url must be {\"url\": \"data:video/mp4;base64,…\"}.") }
    guard url.count >= 5, url.prefix(5).lowercased() == "data:", let comma = url.firstIndex(of: ",") else {
      throw LocalAPIInputError.invalid("Videos must be sent as data: URLs; the Orvlet Engine never fetches a URL.")
    }
    let header = url[url.index(url.startIndex, offsetBy: 5)..<comma].lowercased()
    let parts = header.split(separator: ";").map(String.init)
    guard parts.last == "base64", let mediaType = parts.first else { throw LocalAPIInputError.invalid("A video data URL must be base64.") }
    let payload = url[url.index(after: comma)...]
    guard payload.utf8.count / 4 * 3 <= maximumBytes + 3 else {
      throw LocalAPIInputError.invalid("A video exceeds \(maximumBytes >> 20) MiB. Send a shorter or smaller video.")
    }
    guard let data = Data(base64Encoded: String(payload)) else { throw LocalAPIInputError.invalid("The video data is not valid base64.") }
    return try LocalVideoInput(data: data, mediaType: mediaType, encodedBytes: payload.utf8.count)
  }

  /// Video parts in a request's messages, counted from the JSON before any video is decoded.
  static func countParts(_ messages: [[String: Any]]) -> Int {
    messages.reduce(0) { total, message in
      total + ((message["content"] as? [[String: Any]])?.filter { $0["type"] as? String == "video_url" }.count ?? 0)
    }
  }
}
