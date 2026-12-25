// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the audio/STS and video pipeline registries
// in `packages/shared/src/wave-a4/audio-sts-and-video-pipeline-registries.ts`.
// No networking or I/O.

import Foundation

private func positive3380(_ value: Int) -> Bool { value > 0 }

private func safeAdd3380(_ lhs: Int, _ rhs: Int) -> Int? {
  let (result, overflow) = lhs.addingReportingOverflow(rhs)
  return overflow ? nil : result
}

private func safeMul3380(_ lhs: Int, _ rhs: Int) -> Int? {
  let (result, overflow) = lhs.multipliedReportingOverflow(by: rhs)
  return overflow ? nil : result
}

struct AudioProfile3380: Equatable, Sendable {
  let rate: Int
  let mode: String
  let frontend: String
  let seconds: Int
  let tokenizer: Bool
}

let audioRegistry3380: [String: AudioProfile3380] = [
  "moshi": .init(rate: 24_000, mode: "duplex", frontend: "mimi", seconds: 120, tokenizer: true),
  "lfm_audio": .init(rate: 16_000, mode: "turn-based", frontend: "mimi", seconds: 120, tokenizer: true),
  "lfm3_audio": .init(rate: 24_000, mode: "duplex", frontend: "mimi", seconds: 120, tokenizer: true),
  "nemotron_voicechat": .init(rate: 24_000, mode: "duplex", frontend: "audio-codec", seconds: 120, tokenizer: true),
  "mimo_audio": .init(rate: 24_000, mode: "duplex", frontend: "mimo-tokenizer", seconds: 120, tokenizer: true),
  "ming_v3_audio": .init(rate: 24_000, mode: "turn-based", frontend: "audio-tokenizer", seconds: 120, tokenizer: true),
  "step_audio_2": .init(rate: 24_000, mode: "turn-based", frontend: "step-audio-tokenizer", seconds: 120, tokenizer: true),
  "sam_audio": .init(rate: 48_000, mode: "offline", frontend: "dac-vae", seconds: 300, tokenizer: true),
  "deepfilternet": .init(rate: 48_000, mode: "offline", frontend: "stft", seconds: 300, tokenizer: false),
  "mel_roformer": .init(rate: 44_100, mode: "offline", frontend: "stft", seconds: 300, tokenizer: false),
  "mossformer2_se": .init(rate: 48_000, mode: "offline", frontend: "stft", seconds: 300, tokenizer: false),
  "minimax_music3": .init(rate: 44_100, mode: "offline", frontend: "music-codec", seconds: 300, tokenizer: true),
  "stable_audio_3": .init(rate: 44_100, mode: "offline", frontend: "audio-vae", seconds: 300, tokenizer: true),
  "native_yue2": .init(rate: 44_100, mode: "offline", frontend: "music-codec", seconds: 300, tokenizer: true),
]

struct AudioRequest3380: Equatable, Sendable {
  var rate: Int
  var mode: String
  var frontend: String
  var tokenizerSize: Int?
  var samples: Int
  var channels: Int
  var modelBytes: Int
  var workspaceBytes: Int
  var availableBytes: Int
}

func admitAudio3380(_ family: String, _ r: AudioRequest3380) -> Bool {
  guard let p = audioRegistry3380[family] else { return false }
  if r.rate != p.rate || r.mode != p.mode || r.frontend != p.frontend
      || (p.tokenizer && !positive3380(r.tokenizerSize ?? 0)) { return false }
  if ![r.samples, r.modelBytes, r.workspaceBytes, r.availableBytes].allSatisfy(positive3380)
      || ![1, 2].contains(r.channels) || r.samples > p.seconds * p.rate { return false }
  guard let sampleBytes = safeMul3380(4, r.samples).flatMap({ safeMul3380($0, r.channels) }),
        let baseBytes = safeAdd3380(r.modelBytes, r.workspaceBytes),
        let resident = safeAdd3380(baseBytes, sampleBytes) else {
    return false
  }
  return resident <= r.availableBytes
}

struct VideoVariant3380: Equatable, Sendable {
  let spatial: Int
  let temporal: Int
  let channels: Int
}

let videoRegistry3380: [String: [VideoVariant3380]] = [
  "ltx_video": [.init(spatial: 32, temporal: 8, channels: 128)],
  "ltx_2": [.init(spatial: 32, temporal: 8, channels: 128)],
  "wan2.1": [.init(spatial: 8, temporal: 4, channels: 16)],
  "wan2.2": [.init(spatial: 8, temporal: 4, channels: 16), .init(spatial: 16, temporal: 4, channels: 48)],
  "hunyuan_video": [.init(spatial: 8, temporal: 4, channels: 16)],
  "cogvideox": [.init(spatial: 8, temporal: 4, channels: 16)],
  "mochi": [.init(spatial: 8, temporal: 6, channels: 12)],
  "videox_fun": [.init(spatial: 8, temporal: 4, channels: 16), .init(spatial: 16, temporal: 4, channels: 48)],
]

struct VideoRequest3380: Equatable, Sendable {
  var width: Int
  var height: Int
  var frames: Int
  var spatial: Int
  var temporal: Int
  var channels: Int
  var cfg: Double
  var steps: Int
  var latentElementBytes: Int
  var transformerBytes: Int
  var workspaceBytes: Int
  var headroomBytes: Int
}

struct VideoPlan3380: Equatable, Sendable {
  let latentFrames: Int
  let latentBytes: Int
  let residentBytes: Int
}

func planVideo3380(_ family: String, _ r: VideoRequest3380) -> VideoPlan3380? {
  guard let variants = videoRegistry3380[family] else { return nil }
  guard variants.contains(where: { $0.spatial == r.spatial && $0.temporal == r.temporal && $0.channels == r.channels }) else {
    return nil
  }
  guard [r.width, r.height, r.frames, r.steps, r.transformerBytes, r.workspaceBytes, r.headroomBytes]
          .allSatisfy(positive3380),
        r.width % r.spatial == 0, r.height % r.spatial == 0, (r.frames - 1) % r.temporal == 0,
        r.cfg.isFinite, r.cfg >= 1, r.cfg <= 30, r.steps <= 200,
        [2, 4].contains(r.latentElementBytes) else { return nil }
  let latentFrames = 1 + (r.frames - 1) / r.temporal
  guard let channelBytes = safeMul3380(r.channels, r.latentElementBytes),
        let latentBytes = safeMul3380(r.width / r.spatial, r.height / r.spatial)
          .flatMap({ safeMul3380($0, latentFrames) })
          .flatMap({ safeMul3380($0, channelBytes) }),
        let baseBytes = safeAdd3380(r.transformerBytes, r.workspaceBytes),
        let latentResident = safeMul3380(latentBytes, r.cfg > 1 ? 3 : 2),
        let residentBytes = safeAdd3380(baseBytes, latentResident) else { return nil }
  guard residentBytes <= r.headroomBytes else { return nil }
  return .init(latentFrames: latentFrames, latentBytes: latentBytes, residentBytes: residentBytes)
}
