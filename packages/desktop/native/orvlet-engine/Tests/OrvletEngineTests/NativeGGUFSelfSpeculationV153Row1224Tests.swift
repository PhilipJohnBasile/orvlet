// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation
import Testing
@testable import OrvletEngine

/// Configuration, validation and accounting for GGUF self-speculation and GGUF MTP
/// (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md). No model, provider or user data.
struct NativeGGUFSelfSpeculationV153Row1224Tests {
  @Test func eachModeBuildsTheBridgesBoundedRequestObject() {
    let simple = NativeGGUFSelfSpeculation.Mode.ngram(.ngramSimple).sampling
    #expect(simple["type"] as? String == "ngram-simple")
    #expect(simple["max_tokens"] as? Int == 8)
    #expect(simple["size_n"] as? Int == 4)
    #expect(simple["size_m"] as? Int == 8)
    let mod = NativeGGUFSelfSpeculation.Mode.ngram(.ngramMod).sampling
    #expect(mod["type"] as? String == "ngram-mod")
    #expect(mod["n_match"] as? Int == 24)
    #expect(mod["max_tokens"] as? Int == 16)
    let mtp = NativeGGUFSelfSpeculation.Mode.mtp(depth: 2).sampling
    #expect(mtp["type"] as? String == "draft-mtp")
    #expect(mtp["max_tokens"] as? Int == 2)
    #expect(Set(mtp.keys) == ["type", "max_tokens"])
    #expect(NativeGGUFSelfSpeculation.Mode.mtp(depth: 3).candidateLimit == 3)
  }

  /// Row 1114: the GGUF depth sweep measures only depths whose verification batch stays below the
  /// 4-row K-quant kernel switch, unless the caller explicitly includes the inexact depth.
  @Test func ggufMTPTuningSweepsExactDepthsUnlessInexactIsRequested() throws {
    #expect(NativeGGUFSelfSpeculation.exactMTPDepths == [1, 2])
    #expect(NativeGGUFSelfSpeculation.tunedMTPDepths(includeInexact: false) == [1, 2])
    #expect(NativeGGUFSelfSpeculation.tunedMTPDepths(includeInexact: true) == [1, 2, 3])
    #expect(try EngineMTPDepthAutotuner.candidates(supportedDepths: NativeGGUFSelfSpeculation.tunedMTPDepths(includeInexact: false))
      == [nil, 1, 2])
    let defaults = try JSONSerialization.jsonObject(with: JSONEncoder().encode(EngineMTPDepthAutotuner.Settings())) as? [String: Any]
    #expect(defaults?["includeInexactDepths"] == nil, "the default receipt keeps its existing settings shape")
    let decoded = try JSONDecoder().decode(EngineMTPDepthAutotuner.Settings.self,
      from: Data(#"{"promptTokens":128,"maxTokens":128,"runs":3}"#.utf8))
    #expect(decoded.includeInexactDepths == nil)
  }

  @Test func bridgeUsageIsReadOnlyWhenARequestAskedForAMode() throws {
    var usage = lab_gguf_usage()
    #expect(NativeGGUFSelfSpeculation.Usage(usage) == nil, "a request without a mode reports nothing")
    usage.spec_fallback = 1
    usage.spec_type = 4
    usage.spec_rounds = 10
    usage.spec_proposed = 30
    usage.spec_accepted = 21
    usage.spec_target_calls = 12
    usage.spec_verified_positions = 42
    usage.spec_head_calls = 10
    usage.output_tokens = 33
    let read = try #require(NativeGGUFSelfSpeculation.Usage(usage))
    #expect(read.method == "draft-mtp")
    #expect(!read.fellBack)
    let verification = try #require(read.verification)
    #expect(verification.roundCount == 10)
    #expect(verification.draftTokenCount == 30)
    #expect(verification.acceptedDraftTokenCount == 21)
    #expect(verification.rejectedDraftTokenCount == 9)
    #expect(verification.targetModelCallCount == 12)
    #expect(verification.draftModelCallCount == 10)
    #expect(verification.targetVerifiedTokenCount == 42)
    #expect(verification.emittedTokenCount == 33)
    let json = read.response.json
    #expect(json["method"] as? String == "draft-mtp")
    #expect(json["rejected_tokens"] as? Int == 9)
    #expect(json["mtp_head_calls"] as? Int == 10)
    #expect(json["fallback"] == nil)

    usage.spec_fallback = 2
    usage.spec_type = 0
    let fellBack = try #require(NativeGGUFSelfSpeculation.Usage(usage))
    #expect(fellBack.method == nil)
    #expect(fellBack.fellBack)
    #expect(fellBack.verification == nil)
    #expect(fellBack.response.json["fallback"] as? String == "request_shape")

    // Counts the bridge could never produce are clamped, not trusted.
    usage.spec_fallback = 1; usage.spec_type = 1; usage.spec_proposed = 2; usage.spec_accepted = 9
    #expect(try #require(NativeGGUFSelfSpeculation.Usage(usage)).accepted == 2)
  }

  @Test func telemetryKeepsCumulativeAcceptanceAndTheLatestSummary() {
    let telemetry = NativeGGUFSpeculationTelemetry()
    #expect(telemetry.acceptance == nil)
    telemetry.record(.init(method: "ngram-mod", fellBack: false, rounds: 2, proposed: 10, accepted: 5,
      targetCalls: 4, verifiedPositions: 14, headCalls: 0, emitted: 9))
    telemetry.record(.init(method: nil, fellBack: true, rounds: 0, proposed: 0, accepted: 0,
      targetCalls: 3, verifiedPositions: 3, headCalls: 0, emitted: 3))
    telemetry.record(.init(method: "ngram-mod", fellBack: false, rounds: 1, proposed: 10, accepted: 10,
      targetCalls: 1, verifiedPositions: 11, headCalls: 0, emitted: 11))
    #expect(telemetry.acceptance == 0.75)
    #expect(telemetry.latestVerification?.draftTokenCount == 10)
    #expect(telemetry.latestVerification?.acceptedDraftTokenCount == 10)
  }

  @Test func presetsRefuseConflictingOrUnknownStrategies() {
    var preset = EngineModelPreset(model: "fixture.gguf")
    preset.selfSpeculation = "ngram-mod"
    #expect(preset.problem == nil)
    #expect(preset.profile.selfSpeculation == .ngramMod)
    preset.selfSpeculation = "early-exit"
    #expect(preset.problem?.contains("selfSpeculation") == true)
    preset.selfSpeculation = "ngram-cache"
    #expect(preset.problem != nil, "lookup-cache mode needs persistent files and is not offered")
    preset.selfSpeculation = "ngram-simple"
    preset.mtpDepth = 1
    #expect(preset.problem?.contains("choose one") == true)
    preset.mtpDepth = nil
    preset.draftModel = "draft"
    #expect(preset.problem?.contains("choose one") == true)
    preset.draftModel = nil
    preset.parallel = 2
    #expect(preset.problem?.contains("one request at a time") == true)
    preset.parallel = nil
    preset.kvCacheMode = "turbo-quant-balanced"
    #expect(preset.problem != nil)
  }

  @Test func loadOptionsParseTheStrategyAndRefuseCombinations() throws {
    func params(_ json: String) throws -> EngineControl.Params {
      try JSONDecoder().decode(EngineControl.Params.self, from: Data(json.utf8))
    }
    #expect(try EngineControl.loadProfile(params(#"{"selfSpeculation":"ngram-map-k"}"#)).selfSpeculation == .ngramMapK)
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(#"{"selfSpeculation":"layer-skip"}"#)) }
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(#"{"selfSpeculation":"ngram-mod","mtpDepth":1}"#)) }
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(#"{"selfSpeculation":"ngram-mod","parallel":2}"#)) }
    #expect(try EngineControl.loadProfile(params(#"{"mtpDepth":2}"#)).mtpDepth == 2)
  }

  @Test func savedProfilesWithoutTheNewFieldsDecodeUnchanged() throws {
    let saved = try JSONEncoder().encode(NativeLoadProfile(mtpDepth: 1))
    let object = try #require(JSONSerialization.jsonObject(with: saved) as? [String: Any])
    #expect(object["selfSpeculation"] == nil && object["mtpTuning"] == nil, "an older setting has neither field")
    let decoded = try JSONDecoder().decode(NativeLoadProfile.self, from: saved)
    #expect(decoded.mtpDepth == 1)
    #expect(decoded.selfSpeculation == nil)
    #expect(decoded.mtpTuning == nil)
    var profile = NativeLoadProfile()
    profile.selfSpeculation = .ngramSimple
    let roundTrip = try JSONDecoder().decode(NativeLoadProfile.self, from: JSONEncoder().encode(profile))
    #expect(roundTrip == profile)
  }

  @Test func tuningBindingsBindDeviceAndModelContent() {
    let identity = String(repeating: "ab", count: 32)
    let binding = NativeMTPTuningBinding(device: "Apple M5 Max / 137438953472", modelIdentity: identity, depth: 2,
      measuredAt: "2026-10-06T23:00:00Z")
    #expect(binding.problem == nil)
    #expect(binding.staleness(device: "Apple M5 Max / 137438953472", modelIdentity: identity) == nil)
    #expect(binding.staleness(device: "Apple M4 Pro / 51539607552", modelIdentity: identity) == "device")
    #expect(binding.staleness(device: "Apple M5 Max / 137438953472", modelIdentity: String(repeating: "cd", count: 32)) == "model")
    #expect(NativeMTPTuningBinding(device: "x", modelIdentity: "not-hex", depth: 1, measuredAt: "t").problem != nil)
    #expect(NativeMTPTuningBinding(device: "x", modelIdentity: identity, depth: 4, measuredAt: "t").problem != nil)
    #expect(NativeMTPTuningBinding.currentDevice.contains(String(ProcessInfo.processInfo.physicalMemory)))

    var preset = EngineModelPreset(model: "fixture")
    preset.mtpDepth = 2
    preset.mtpTuning = binding
    #expect(preset.problem == nil)
    #expect(preset.profile.mtpTuning == binding)
    preset.mtpDepth = 1
    #expect(preset.problem?.contains("does not match") == true)
  }

  @Test func speculativeTurnsReserveRollbackSnapshotsAndTheMTPHeadCells() throws {
    let hybrid = try GGUFModelMetadataFixture.make(recurrentLayers: 24, attentionLayers: 8, draftLayers: 1,
      kvBytesPerToken: 8 * 4096, recurrentStateBytes: 50 << 20)
    let mtp = try NativeGGUFSelfSpeculation.turnBytes(.mtp(depth: 3), metadata: hybrid, contextTokens: 1000)
    // 3 rollback snapshots + one MTP layer of 4096 bytes per token for 1000 tokens + 256 MiB of buffers.
    #expect(mtp == 3 * (50 << 20) + 4096 * 1000 + (256 << 20))
    let ngram = try NativeGGUFSelfSpeculation.turnBytes(.ngram(.ngramMod), metadata: hybrid, contextTokens: 1000)
    #expect(ngram == 8 * (50 << 20), "n-gram rollback on a hybrid model is bounded to 8 snapshots")
    let attention = try GGUFModelMetadataFixture.make(recurrentLayers: 0, attentionLayers: 16, draftLayers: 0,
      kvBytesPerToken: 16 * 4096, recurrentStateBytes: 0)
    #expect(try NativeGGUFSelfSpeculation.turnBytes(.ngram(.ngramSimple), metadata: attention, contextTokens: 1000) == 0)
  }
}

/// Builds GGUF metadata values for accounting tests without a model file.
enum GGUFModelMetadataFixture {
  static func make(recurrentLayers: Int, attentionLayers: Int, draftLayers: Int, kvBytesPerToken: UInt64,
    recurrentStateBytes: UInt64) throws -> GGUFModelMetadata {
    GGUFModelMetadata(architecture: "fixture", contextTokens: 4096, kvBytesPerToken: kvBytesPerToken,
      recurrentStateBytes: recurrentStateBytes, attentionLayers: attentionLayers, recurrentLayers: recurrentLayers,
      draftLayers: draftLayers, tensorBytes: 1, template: "{{ messages }}", artifactURLs: [], artifactFiles: [])
  }
}
