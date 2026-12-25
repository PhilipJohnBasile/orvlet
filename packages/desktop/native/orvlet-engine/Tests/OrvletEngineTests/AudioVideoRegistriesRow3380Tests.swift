// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for the audio/STS
// and video pipeline registries, mirroring the shared TypeScript
// reference in `packages/shared/test/council-r4-seat2-wave-a4b.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct AudioVideoRegistriesRow3380Tests {
  @Test func registryKeySetsMatchTS() {
    #expect(audioRegistry3380.keys.sorted() == [
      "deepfilternet", "lfm3_audio", "lfm_audio", "mel_roformer", "mimo_audio",
      "ming_v3_audio", "minimax_music3", "moshi", "mossformer2_se", "native_yue2",
      "nemotron_voicechat", "sam_audio", "stable_audio_3", "step_audio_2",
    ])
    #expect(videoRegistry3380.keys.sorted() == [
      "cogvideox", "hunyuan_video", "ltx_2", "ltx_video", "mochi", "videox_fun",
      "wan2.1", "wan2.2",
    ])
  }

  @Test func everyAudioProfileChargesSampleBuffersAndEnforcesLimits() {
    for (family, p) in audioRegistry3380 {
      var r = AudioRequest3380(rate: p.rate, mode: p.mode, frontend: p.frontend,
                               tokenizerSize: 32, samples: 10, channels: 2,
                               modelBytes: 1000, workspaceBytes: 100, availableBytes: 1180)
      #expect(admitAudio3380(family, r))
      r.availableBytes = 1179
      #expect(!admitAudio3380(family, r))
      r = AudioRequest3380(rate: p.rate, mode: p.mode, frontend: "missing",
                           tokenizerSize: 32, samples: 10, channels: 2,
                           modelBytes: 1000, workspaceBytes: 100, availableBytes: 1180)
      #expect(!admitAudio3380(family, r))
      r = AudioRequest3380(rate: p.rate, mode: p.mode, frontend: p.frontend,
                           tokenizerSize: 32, samples: p.seconds * p.rate + 1, channels: 2,
                           modelBytes: 1000, workspaceBytes: 100, availableBytes: 1180)
      #expect(!admitAudio3380(family, r))
      r = AudioRequest3380(rate: 123, mode: p.mode, frontend: p.frontend,
                           tokenizerSize: 32, samples: 10, channels: 2,
                           modelBytes: 1000, workspaceBytes: 100, availableBytes: 1180)
      #expect(!admitAudio3380(family, r))
      if p.tokenizer {
        r = AudioRequest3380(rate: p.rate, mode: p.mode, frontend: p.frontend,
                             tokenizerSize: 0, samples: 10, channels: 2,
                             modelBytes: 1000, workspaceBytes: 100, availableBytes: 1180)
        #expect(!admitAudio3380(family, r))
      }
      r = AudioRequest3380(rate: p.rate, mode: p.mode == "offline" ? "duplex" : "offline",
                           frontend: p.frontend, tokenizerSize: 32, samples: 10, channels: 2,
                           modelBytes: 1000, workspaceBytes: 100, availableBytes: 1180)
      #expect(!admitAudio3380(family, r))
    }
    #expect(!admitAudio3380("unknown_family", AudioRequest3380(
      rate: 24000, mode: "duplex", frontend: "mimi", tokenizerSize: 32,
      samples: 10, channels: 2, modelBytes: 1000, workspaceBytes: 100, availableBytes: 1180)))
  }

  @Test func videoVariantsAccountForFirstLatentFrameCFGAndHeadroom() {
    for (family, profiles) in videoRegistry3380 {
      for p in profiles {
        let r = VideoRequest3380(width: p.spatial * 2, height: p.spatial * 3,
                                 frames: 1 + p.temporal, spatial: p.spatial, temporal: p.temporal,
                                 channels: p.channels, cfg: 7, steps: 20, latentElementBytes: 2,
                                 transformerBytes: 1000, workspaceBytes: 100,
                                 headroomBytes: 1100 + 72 * p.channels)
        #expect(planVideo3380(family, r) == VideoPlan3380(
          latentFrames: 2, latentBytes: 24 * p.channels, residentBytes: r.headroomBytes),
          "\(family) \(p)")
        var bad = r
        bad.width = r.width + 1
        #expect(planVideo3380(family, bad) == nil)
        bad = r
        bad.frames = r.frames + 1
        #expect(planVideo3380(family, bad) == nil)
        bad = r
        bad.headroomBytes = r.headroomBytes - 1
        #expect(planVideo3380(family, bad) == nil)
        bad = r
        bad.height = 0
        #expect(planVideo3380(family, bad) == nil)
        bad = r
        bad.steps = 201
        #expect(planVideo3380(family, bad) == nil)
        bad = r
        bad.channels = p.channels + 1
        #expect(planVideo3380(family, bad) == nil)
        bad = r
        bad.cfg = .infinity
        #expect(planVideo3380(family, bad) == nil)
        bad = r
        bad.transformerBytes = Int.max
        #expect(planVideo3380(family, bad) == nil)
      }
    }
    #expect(planVideo3380("unknown_family", VideoRequest3380(
      width: 64, height: 96, frames: 9, spatial: 32, temporal: 8, channels: 128,
      cfg: 7, steps: 20, latentElementBytes: 2, transformerBytes: 1000,
      workspaceBytes: 100, headroomBytes: 1100 + 72 * 128)) == nil)
  }
}
