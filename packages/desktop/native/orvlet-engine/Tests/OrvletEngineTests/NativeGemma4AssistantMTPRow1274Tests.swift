// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import MLXVLM
import Testing
import UniformTypeIdentifiers

@testable import OrvletEngine

@Suite(.serialized) struct NativeGemma4AssistantMTPRow1274Tests {
  @Test func matchesOnlyRegisteredGemma4AssistantFamilies() {
    #expect(
      NativeGemma4AssistantMTPRow1274.supports(
        targetFamily: "gemma4", assistantFamily: "gemma4_assistant"))
    #expect(
      NativeGemma4AssistantMTPRow1274.supports(
        targetFamily: "gemma4_unified", assistantFamily: "gemma4_unified_assistant"))
    #expect(
      !NativeGemma4AssistantMTPRow1274.supports(
        targetFamily: "gemma4", assistantFamily: "gemma4_unified_assistant"))
    #expect(
      !NativeGemma4AssistantMTPRow1274.supports(
        targetFamily: "qwen3_5", assistantFamily: "gemma4_assistant"))
  }

  @Test func imagesRequireTheMatchingGemma4Assistant() {
    #expect(
      NativeGemma4AssistantMTPRow1274.acceptsImages(
        targetFamily: "gemma4", assistantFamily: "gemma4_assistant", hasImages: true))
    #expect(
      NativeGemma4AssistantMTPRow1274.acceptsImages(
        targetFamily: "gemma4_unified", assistantFamily: "gemma4_unified_assistant", hasImages: true
      ))
    #expect(
      !NativeGemma4AssistantMTPRow1274.acceptsImages(
        targetFamily: "qwen3_5", assistantFamily: "qwen3_5", hasImages: true))
    #expect(
      NativeGemma4AssistantMTPRow1274.acceptsImages(
        targetFamily: "qwen3_5", assistantFamily: "qwen3_5", hasImages: false))
  }

  @Test func registersPinnedGemmaAssistantTypesWithoutModelIO() async {
    await NativeGemma4AssistantMTPRow1274.register()
    #expect(await MTPDrafterTypeRegistry.shared.contains("gemma4_assistant"))
    #expect(await MTPDrafterTypeRegistry.shared.contains("gemma4_unified_assistant"))
  }

  @Test func rejectsAMismatchedLocalFamilyBeforeFactoryLoad() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1274-mtp-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: directory) }
    try Data(#"{"model_type":"qwen3_5"}"#.utf8)
      .write(to: directory.appendingPathComponent("config.json"))

    #expect(throws: CoreFailure.self) {
      _ = try NativeGemma4AssistantMTPRow1274.prepareLocal(
        directory: directory, targetFamily: "gemma4")
    }
  }

  @Test func preparesOnlyAnInstalledAssistantWithCompletedWeights() throws {
    let directory = try assistantDirectory(family: "gemma4_assistant")
    defer { try? FileManager.default.removeItem(at: directory) }

    let prepared = try NativeGemma4AssistantMTPRow1274.prepareLocal(
      directory: directory, targetFamily: "gemma4")

    #expect(prepared.assistantFamily == "gemma4_assistant")
    #expect(prepared.weightsBytes == 4)
  }

  @Test func rejectsAssistantArtifactChangesBeforeFactoryLoad() async throws {
    let directory = try assistantDirectory(family: "gemma4_assistant")
    defer { try? FileManager.default.removeItem(at: directory) }
    let prepared = try NativeGemma4AssistantMTPRow1274.prepareLocal(
      directory: directory, targetFamily: "gemma4")
    try Data([5]).write(to: directory.appendingPathComponent("additional.safetensors"))

    await #expect(throws: CoreFailure.self) {
      _ = try await NativeGemma4AssistantMTPRow1274.load(prepared)
    }
  }

  // MARK: Request admission, presets and control parameters (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md)

  @Test func imageTurnsTakeTheMTPPathOnlyWhenTheLoadedHeadAcceptsImages() throws {
    let body = try JSONSerialization.data(withJSONObject: [
      "model": "m", "temperature": 0,
      "messages": [["role": "user", "content": [
        ["type": "text", "text": "What color is this?"],
        ["type": "image_url", "image_url": ["url": visionDataURL(visionTestImage())]],
      ]]],
    ])
    let request = try LocalAPIRequest(body: body, anthropic: false).inference
    #expect(EngineImageInput.hasImages(request))
    #expect(!NativeMTPGeneration.accepts(request, requiresGreedySampling: false))
    #expect(!NativeMTPGeneration.accepts(request, requiresGreedySampling: false, acceptsImages: false))
    #expect(NativeMTPGeneration.accepts(request, requiresGreedySampling: false, acceptsImages: true))
    #expect(NativeMTPGeneration.accepts(request, requiresGreedySampling: true, acceptsImages: true))
    let text = LocalInferenceRequest(messages: [.init(role: .user, content: "Hi")], tools: [], toolChoice: .none,
      parallelTools: false, temperature: 0)
    #expect(NativeMTPGeneration.accepts(text, requiresGreedySampling: true, acceptsImages: false))
  }

  @Test func presetsNameTheAssistantOnlyWithADepthAndADifferentModel() {
    var preset = EngineModelPreset(model: "orvlet/target", alias: "mtp")
    preset.mtpAssistant = "orvlet/assistant"
    #expect(preset.problem == "The preset 'mtp': an MTP assistant needs an MTP depth.")
    preset.mtpDepth = 1
    #expect(preset.problem == nil)
    #expect(preset.profile.mtpAssistant == "orvlet/assistant")
    #expect(preset.profile.mtpDepth == 1)
    preset.mtpAssistant = "orvlet/target"
    #expect(preset.problem == "The preset 'mtp': the MTP assistant must differ from the model.")
    preset.mtpAssistant = ""
    #expect(preset.problem == "The preset 'mtp': the MTP assistant must name a model.")
    var plain = EngineModelPreset(model: "orvlet/target")
    plain.mtpAssistant = nil
    #expect(plain.problem == nil && plain.profile.mtpAssistant == nil)
  }

  @Test func legacyLoadProfilesWithoutTheAssistantFieldStillDecode() throws {
    let legacy = try JSONDecoder().decode(NativeLoadProfile.self, from: Data(#"{"mtpDepth":2}"#.utf8))
    #expect(legacy.mtpDepth == 2 && legacy.mtpAssistant == nil)
    var profile = NativeLoadProfile(mtpDepth: 1)
    profile.mtpAssistant = "orvlet/assistant"
    let decoded = try JSONDecoder().decode(NativeLoadProfile.self, from: JSONEncoder().encode(profile))
    #expect(decoded == profile)
  }

  @Test func controlLoadParametersRequireADepthWithTheAssistant() throws {
    func profile(_ params: [String: Any]) throws -> NativeLoadProfile {
      let data = try JSONSerialization.data(withJSONObject: ["type": "request", "id": "1", "method": "load", "params": params])
      let request = try EngineControl.parseRequest(data)
      return try EngineControl.loadProfile(request.params)
    }
    #expect(throws: CoreFailure.self) { _ = try profile(["model": "orvlet/target", "mtpAssistant": "orvlet/assistant"]) }
    #expect(throws: CoreFailure.self) { _ = try profile(["model": "orvlet/target", "mtpDepth": 1, "mtpAssistant": ""]) }
    let accepted = try profile(["model": "orvlet/target", "mtpDepth": 1, "mtpAssistant": "orvlet/assistant"])
    #expect(accepted.mtpDepth == 1 && accepted.mtpAssistant == "orvlet/assistant")
  }

  private func assistantDirectory(family: String) throws -> URL {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1274-mtp-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    try Data((#"{"model_type":""# + family + #""}"#).utf8)
      .write(to: directory.appendingPathComponent("config.json"))
    try Data([1, 2, 3, 4]).write(to: directory.appendingPathComponent("model.safetensors"))
    return directory
  }
}
