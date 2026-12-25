// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2144 (specs/orvlet-engine-structured-output.md, "Masks before speculative acceptance"):
/// structured output keeps the speculative speedup — a json_schema reply is admitted to the MTP
/// and DFlash 2 routes, which apply the request's token mask to every verify row before
/// speculative acceptance, while every route that applies no mask still refuses it. Deterministic
/// fixtures only; the real-weight identity and 1.3x speed gate is the row receipt's named run.
struct NativeStructuredSpeculationRow2144Tests {
  private func request(_ format: LocalResponseFormat? = .jsonSchema(schema: #"{"type":"object"}"#)) -> LocalInferenceRequest {
    var value = LocalInferenceRequest(messages: [.init(role: .user, content: "hi")], tools: [], toolChoice: .none,
      parallelTools: false, maxTokens: 32, temperature: 0)
    value.responseFormat = format
    return value
  }

  @Test func aResponseFormatIsAdmittedOnlyToTheRoutesThatApplyTheMask() {
    let formatted = request()
    // The masked routes (row 2144).
    #expect(NativeMTPGeneration.accepts(formatted, requiresGreedySampling: false))
    #expect(NativeMTPGeneration.accepts(formatted, requiresGreedySampling: true), "greedy admission is unchanged")
    #expect(NativeDFlashGeneration.accepts(formatted))
    #expect(NativeSpeculativeGeneration.acceptsPlainText(formatted, allowResponseFormat: true))
    // The generic draft-model path applies no mask and keeps refusing.
    #expect(!NativeSpeculativeGeneration.accepts(formatted))
    #expect(!NativeSpeculativeGeneration.acceptsPlainText(formatted))
    #expect(!NativeSpeculativeGeneration.prefersParallelCandidates(formatted))
    // The draft trees never serve a response format.
    #expect(!NativeMTPGeneration.acceptsDraftTree(formatted))
    // Unchanged refusals: logprobs, thinking, and their combination with a format.
    var withLogprobs = formatted
    withLogprobs.logprobs = 1
    #expect(!NativeMTPGeneration.accepts(withLogprobs, requiresGreedySampling: false))
    #expect(!NativeDFlashGeneration.accepts(withLogprobs))
    var thinking = formatted
    thinking.thinking = true
    #expect(!NativeMTPGeneration.accepts(thinking, requiresGreedySampling: false))
    #expect(!NativeDFlashGeneration.accepts(thinking))
    // And an unformatted request keeps every route it had before.
    let plain = request(nil)
    #expect(NativeSpeculativeGeneration.acceptsPlainText(plain))
    #expect(NativeMTPGeneration.accepts(plain, requiresGreedySampling: false))
    #expect(NativeDFlashGeneration.accepts(plain))
    // Every format shape takes the same route.
    #expect(NativeMTPGeneration.accepts(request(.jsonObject), requiresGreedySampling: false))
    #expect(NativeMTPGeneration.accepts(request(.regex(pattern: "[0-9]+")), requiresGreedySampling: false))
  }

  private struct RecordingMask: LogitProcessor, Sendable {
    let forbidden: Int
    let box = LockedBox(0)
    mutating func prompt(_ prompt: MLXArray) {}
    func process(logits: MLXArray) -> MLXArray {
      box.value += 1
      var values = logits.asArray(Float.self)
      guard forbidden < values.count else { return logits }
      values[forbidden] = -.infinity
      return MLXArray(values).reshaped(logits.shape)
    }
    mutating func didSample(token: MLXArray) {}
  }

  @Test func theMtpChainAppendsTheMaskAfterTheSamplingPipeline() throws {
    let parameters = GenerateParameters(temperature: 0.6, seed: 2144)
    let mask = RecordingMask(forbidden: 3)
    let components = NativeMTPGeneration.components(parameters: parameters, promptTokens: [1, 2, 3], mask: mask)
    let combined = try #require(components.logitProcessor(parameters: parameters))
    let row = MLXArray([Float](repeating: 1, count: 16)).reshaped(1, 16)
    let values = combined.process(logits: row).asArray(Float.self)
    #expect(values[3] == -.infinity, "the mask must reach every verify row as a hard -inf")
    #expect(values[0] == 1, "allowed ids stay untouched")
    #expect(mask.box.value == 1, "the mask runs exactly once per row")
    // No mask: the pipeline alone still serves the row.
    let unmasked = NativeMTPGeneration.components(parameters: parameters, promptTokens: [1, 2, 3], mask: nil)
    _ = unmasked.logitProcessor(parameters: parameters)?.process(logits: row)
  }
}

// MARK: Real gate (env-gated, never downloads)

extension NativeStructuredSpeculationRow2144Tests {
  /// The row's real gate: one json_schema reply through the MTP route and the same request
  /// through the ordinary route must be token-identical, schema-valid, and the MTP route's decode
  /// must be at least 1.3x the ordinary route's. Needs an installed target with a native MTP
  /// sidecar (`ORVLET_ENGINE_TEST_MTP_TARGET_FOLDER`); never downloads.
  @Test func structuredMtpReplyIsTokenIdenticalAndFasterThanConstrainedPlain() async throws {
    guard let targetPath = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MTP_TARGET_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MTP_TARGET_FOLDER to an installed target folder with a native MTP sidecar")
      return
    }
    MetalLibraryAnchor.register
    let schema = #"{"type":"object","properties":{"answer":{"type":"string"},"steps":{"type":"array","items":{"type":"string"}}},"required":["answer","steps"]}"#
    func makeRequest() -> LocalInferenceRequest {
      var value = LocalInferenceRequest(
        messages: [.init(role: .user, content: "Explain how a hash table handles collisions. Answer as JSON with 'answer' and 'steps'.")],
        tools: [], toolChoice: .none, parallelTools: false, maxTokens: 384, temperature: 0)
      value.responseFormat = .jsonSchema(schema: schema)
      return value
    }
    func seconds(since start: ContinuousClock.Instant) -> Double {
      let parts = start.duration(to: .now).components
      return Double(parts.seconds) + Double(parts.attoseconds) / 1e18
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "row-2144", path: targetPath)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    do {
      let models = await host.models()
      let target = try #require(models.first { $0.libraryFolderId == "row-2144" })
      var profile = NativeLoadProfile()
      profile.mtpDepth = 3
      _ = try await host.load(target.id, profile: profile)
      let speculativeStart = ContinuousClock.now
      let speculative = try await host.complete(model: target.id, request: makeRequest())
      let speculativeSeconds = seconds(since: speculativeStart)
      _ = try await host.unload()
      _ = try await host.load(target.id, profile: NativeLoadProfile())
      let plainStart = ContinuousClock.now
      let plain = try await host.complete(model: target.id, request: makeRequest())
      let plainSeconds = seconds(since: plainStart)
      _ = try await host.unload()
      await host.shutdown()
      let ratio = plainSeconds / max(speculativeSeconds, 1e-6)
      print("[row2144] " + String(decoding: try JSONSerialization.data(withJSONObject: [
        "mtpTokens": speculative.outputTokens, "plainTokens": plain.outputTokens,
        "mtpSeconds": speculativeSeconds, "plainSeconds": plainSeconds, "ratio": ratio,
        "identical": speculative.text == plain.text,
      ], options: [.sortedKeys]), as: UTF8.self))
      #expect(speculative.text == plain.text, "the masked MTP reply must be token-identical to constrained plain")
      #expect(speculative.text.hasPrefix("{") && speculative.text.contains("answer"),
        "the reply must be JSON under the schema mask")
      #expect((try? JSONSerialization.jsonObject(with: Data(speculative.text.utf8))) != nil,
        "the reply must parse as JSON")
      #expect(ratio >= 1.3, "the MTP route was only \(ratio)x the constrained plain route")
    } catch {
      await host.shutdown()
      throw error
    }
  }
}
