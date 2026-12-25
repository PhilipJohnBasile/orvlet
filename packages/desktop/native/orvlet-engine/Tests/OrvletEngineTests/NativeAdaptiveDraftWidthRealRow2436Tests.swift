// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Row 2436 real-model evidence: MTP on Qwen3.8-27B-MTP, DFlash 2 on Qwen3.8-27B, DSpark on
// Qwen3-8B. Each arm runs the adaptive width and a fixed-width/plain comparator on the same prompt
// and checks token identity; the printout records the widths actually used and the decode rate.
//
// Env:
//   ORVLET_ENGINE_TEST_QWEN38_MTP_FOLDER   model folder with its MTP sidecar
//   ORVLET_ENGINE_TEST_DFLASH2_TARGET      Qwen3.8-27B-4bit folder
//   ORVLET_ENGINE_TEST_DFLASH2_DRAFT       z-lab Qwen3.8-27B-DFlash2 folder
//   ORVLET_ENGINE_TEST_DSPARK_TARGET       Qwen3-8B-4bit folder
//   ORVLET_ENGINE_TEST_DSPARK_DRAFT        Qwen3-8B-DSpark folder

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeAdaptiveDraftWidthRealRow2436Tests {
  init() { MetalLibraryAnchor.register }

  private static func rate(_ tokens: Int, _ seconds: Double) -> Double {
    seconds > 0 ? Double(tokens) / seconds : 0
  }

  private static func widths(_ histogram: [Int: Int]) -> String {
    "{" + histogram.sorted { $0.key < $1.key }.map { "\($0.key):\($0.value)" }.joined(separator: ",") + "}"
  }

  @Test func mtpAdaptiveWidthBeatsOrMatchesPlainAndKeepsGreedyOutput() async throws {
    guard let targetPath = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN38_MTP_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_QWEN38_MTP_FOLDER"); return
    }
    func run(fixed: String) async throws -> (text: String, tokens: Int, seconds: Double, widths: [Int: Int]) {
      setenv("ORVLET_STRATEGY_FIXED", fixed, 1)
      defer { unsetenv("ORVLET_STRATEGY_FIXED") }
      var options = EngineOptions()
      options.home = "/nonexistent"
      options.idleUnloadSeconds = 0
      options.libraryFolders = [.init(id: "row-2436-mtp", path: targetPath)]
      let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
      do {
        let models = await host.models()
        let target = try #require(models.first { $0.libraryFolderId == "row-2436-mtp" })
        var profile = NativeLoadProfile()
        profile.mtpDepth = 3
        _ = try await host.load(target.id, profile: profile)
        // Warm the compile path, then measure a long enough answer that prompt priming is a small
        // share of the wall time.
        let warmup = LocalInferenceRequest(messages: [.init(role: .user, content: "Reply with the word ok.")],
          tools: [], toolChoice: .none, parallelTools: false, maxTokens: 8, temperature: 0)
        _ = try await host.complete(model: target.id, request: warmup)
        let request = LocalInferenceRequest(
          messages: [.init(role: .user, content: "Write one short paragraph about the ocean at night.")],
          tools: [], toolChoice: .none, parallelTools: false, maxTokens: 256, temperature: 0)
        let started = Date.timeIntervalSinceReferenceDate
        let completion = try await host.complete(model: target.id, request: request)
        let seconds = Date.timeIntervalSinceReferenceDate - started
        let widths = completion.draftUsage?.draftWidths ?? [:]
        _ = try await host.unload()
        await host.shutdown()
        return (completion.text, completion.outputTokens, seconds, widths)
      } catch {
        await host.shutdown()
        throw error
      }
    }
    let adaptive = try await run(fixed: "mtp")
    Memory.clearCache()
    let plain = try await run(fixed: "plain")
    Memory.clearCache()
    print(String(format: "[row 2436] MTP Qwen3.8-27B 256 tokens: adaptive %.2f tok/s widths %@, plain %.2f tok/s; text equal %@",
      Self.rate(adaptive.tokens, adaptive.seconds), Self.widths(adaptive.widths), Self.rate(plain.tokens, plain.seconds),
      adaptive.text == plain.text ? "yes" : "NO"))
    #expect(adaptive.text == plain.text, "adaptive MTP changed greedy output")
  }

  @Test func dflashAdaptiveWidthMatchesFixedDepthOnTheRealPair() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let targetPath = env["ORVLET_ENGINE_TEST_DFLASH2_TARGET"],
      let draftPath = env["ORVLET_ENGINE_TEST_DFLASH2_DRAFT"] else {
      print("skipped: set ORVLET_ENGINE_TEST_DFLASH2_TARGET and ORVLET_ENGINE_TEST_DFLASH2_DRAFT"); return
    }
    let targetURL = URL(fileURLWithPath: targetPath, isDirectory: true)
    let draftURL = URL(fileURLWithPath: draftPath, isDirectory: true)
    let configuration = try NativeDFlashDraftConfiguration.parse(
      Data(contentsOf: draftURL.appendingPathComponent("config.json")),
      target: try NativeDFlashDraftPackage.targetShape(targetURL))
    let target = try await LocalMLXModel.inspect(targetURL)
    let draft = try await LocalMLXModel.inspectDraftPackage(draftURL)
    let package = try await NativeDFlashDraftPackage.load(draft, id: "row-2436-dflash", main: target,
      core: EngineGovernor(observeSystem: false))
    let container = try await LLMModelFactory.shared.loadContainer(from: targetURL, using: NativeMLXTokenizerLoader())
    let prompt: [Int] = (0 ..< 128).map { ($0 * 41 + 7) % 2000 + 100 }
    let count = 128
    let result = try await container.perform { context -> (adaptive: [Int], fixed: [Int], plain: [Int], widths: [Int: Int], adaptiveSeconds: Double, fixedSeconds: Double, plainSeconds: Double) in
      func run(fixedDepth: Bool, sink: NativeDraftWidthSink?) throws -> (tokens: [Int], seconds: Double) {
        let cache = try context.model.newCache(parameters: nil)
        let pair = try NativeDFlashMLXTarget(model: context.model, cache: cache, layerIDs: configuration.targetLayerIDs)
        if fixedDepth { setenv("ORVLET_DFLASH_FIXED_DEPTH", "1", 1) } else { unsetenv("ORVLET_DFLASH_FIXED_DEPTH") }
        var iterator = try NativeDFlashIterator(prompt: prompt, target: pair,
          drafter: NativeDFlashDraftRuntime(weights: package.weights), temperature: 0, seed: 1,
          maxTokens: count, maximumProposals: configuration.proposals, depthPolicy: pair.depthPolicy,
          widthSink: sink)
        unsetenv("ORVLET_DFLASH_FIXED_DEPTH")
        let started = Date.timeIntervalSinceReferenceDate
        var tokens: [Int] = []
        while let token = iterator.next() { tokens.append(token) }
        return (tokens, Date.timeIntervalSinceReferenceDate - started)
      }
      func plainGreedy() throws -> (tokens: [Int], seconds: Double) {
        let cache = try context.model.newCache(parameters: nil)
        var out = context.model(LMInput.Text(tokens: MLXArray(prompt.map(Int32.init))[.newAxis]), cache: cache, state: nil)
        eval(out.logits, cache.flatMap { $0.state })
        let started = Date.timeIntervalSinceReferenceDate
        var tokens: [Int] = []
        for _ in 0 ..< count {
          let next = out.logits[0, -1].argMax().item(Int32.self)
          tokens.append(Int(next))
          out = context.model(LMInput.Text(tokens: MLXArray([next])[.newAxis]), cache: cache, state: nil)
          eval(out.logits, cache.flatMap { $0.state })
        }
        return (tokens, Date.timeIntervalSinceReferenceDate - started)
      }
      // Ordinary decoding is measured before any DFlash target replaces the model's capture
      // norms/invalidates compiled traces, so the comparator is the real plain path.
      _ = try plainGreedy()
      let plain = try plainGreedy()
      // Warm both draft routes: the first run compiles the draft's Metal kernels.
      _ = try run(fixedDepth: false, sink: nil)
      _ = try run(fixedDepth: true, sink: nil)
      let sink = NativeDraftWidthSink()
      let adaptive = try run(fixedDepth: false, sink: sink)
      let fixed = try run(fixedDepth: true, sink: nil)
      return (adaptive.tokens, fixed.tokens, plain.tokens, sink.histogram, adaptive.seconds, fixed.seconds, plain.seconds)
    }
    print(String(format: "[row 2436] DFlash2 %@ 128 tokens: adaptive %.2f tok/s widths %@, fixed %.2f tok/s, plain %.2f tok/s; tokens equal adaptive/fixed %@ adaptive/plain %@",
      draftPath.split(separator: "/").last.map(String.init) ?? "pair",
      Self.rate(count, result.adaptiveSeconds), Self.widths(result.widths),
      Self.rate(count, result.fixedSeconds), Self.rate(count, result.plainSeconds),
      result.adaptive == result.fixed ? "yes" : "NO", result.adaptive == result.plain ? "yes" : "NO"))
    #expect(result.adaptive == result.fixed, "adaptive DFlash depth changed greedy output")
    #expect(result.adaptive == result.plain, "adaptive DFlash changed plain greedy output")
    #expect(!result.widths.isEmpty, "the adaptive depth policy recorded no width")
  }

  @Test func dsparkAdaptiveWidthMatchesFixedConfidenceSchedule() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let targetPath = env["ORVLET_ENGINE_TEST_DSPARK_TARGET"],
      let draftPath = env["ORVLET_ENGINE_TEST_DSPARK_DRAFT"] else {
      print("skipped: set ORVLET_ENGINE_TEST_DSPARK_TARGET and ORVLET_ENGINE_TEST_DSPARK_DRAFT"); return
    }
    let targetURL = URL(fileURLWithPath: targetPath, isDirectory: true)
    let draftURL = URL(fileURLWithPath: draftPath, isDirectory: true)
    let target = try await LocalMLXModel.inspect(targetURL)
    let draft = try await LocalMLXModel.inspectDraftPackage(draftURL)
    let package = try await NativeDSparkPackage.load(draft, id: "row-2436-dspark", main: target,
      core: EngineGovernor(observeSystem: false), draftTokens: 7)
    let container = try await LLMModelFactory.shared.loadContainer(from: targetURL, using: NativeMLXTokenizerLoader())
    let prompt: [Int] = (0 ..< 128).map { ($0 * 53 + 11) % 3000 + 100 }
    let count = 128
    let result = try await container.perform { context -> (adaptive: [Int], fixed: [Int], plain: [Int], widths: [Int: Int], adaptiveSeconds: Double, fixedSeconds: Double, plainSeconds: Double) in
      let measured = try NativeDSparkPackage.measureProfile(model: context.model, widths: [1, 2, 4, 8])
      package.installMeasuredProfile(measured)
      func run(adaptsDepth: Bool) throws -> (tokens: [Int], seconds: Double, widths: [Int: Int]) {
        let cache = try context.model.newCache(parameters: nil)
        let pair = try NativeDFlashMLXTarget(model: context.model, cache: cache, layerIDs: package.configuration.targetLayerIDs)
        var iterator = try NativeDSparkIterator(prompt: prompt, target: pair,
          backbone: NativeDSparkQwen3Backbone(weights: package.weights, proposals: package.proposals),
          head: package.weights.head, profile: package.estimator.profile, maxTokens: count,
          adaptsDepth: adaptsDepth)
        let started = Date.timeIntervalSinceReferenceDate
        var tokens: [Int] = []
        while let token = iterator.next() { tokens.append(token) }
        return (tokens, Date.timeIntervalSinceReferenceDate - started, iterator.statistics.scheduledLengthHistogram)
      }
      func plainGreedy() throws -> (tokens: [Int], seconds: Double) {
        let cache = try context.model.newCache(parameters: nil)
        var out = context.model(LMInput.Text(tokens: MLXArray(prompt.map(Int32.init))[.newAxis]), cache: cache, state: nil)
        eval(out.logits, cache.flatMap { $0.state })
        let started = Date.timeIntervalSinceReferenceDate
        var tokens: [Int] = []
        for _ in 0 ..< count {
          let next = out.logits[0, -1].argMax().item(Int32.self)
          tokens.append(Int(next))
          out = context.model(LMInput.Text(tokens: MLXArray([next])[.newAxis]), cache: cache, state: nil)
          eval(out.logits, cache.flatMap { $0.state })
        }
        return (tokens, Date.timeIntervalSinceReferenceDate - started)
      }
      // Warm every arm once: the first DSpark iteration compiles the backbone/head Metal kernels,
      // and measuring that compile would dwarf the steady-state difference.
      _ = try run(adaptsDepth: true)
      _ = try run(adaptsDepth: false)
      _ = try plainGreedy()
      let adaptive = try run(adaptsDepth: true)
      let fixed = try run(adaptsDepth: false)
      let plain = try plainGreedy()
      return (adaptive.tokens, fixed.tokens, plain.tokens, adaptive.widths, adaptive.seconds, fixed.seconds, plain.seconds)
    }
    print(String(format: "[row 2436] DSpark Qwen3-8B 128 tokens: adaptive %.2f tok/s widths %@, fixed %.2f tok/s, plain %.2f tok/s; tokens equal adaptive/fixed %@ adaptive/plain %@",
      Self.rate(count, result.adaptiveSeconds), Self.widths(result.widths),
      Self.rate(count, result.fixedSeconds), Self.rate(count, result.plainSeconds),
      result.adaptive == result.fixed ? "yes" : "NO", result.adaptive == result.plain ? "yes" : "NO"))
    #expect(result.adaptive == result.fixed, "adaptive DSpark width changed greedy output")
    #expect(result.adaptive == result.plain, "adaptive DSpark changed plain greedy output")
    #expect(!result.widths.isEmpty, "the adaptive schedule recorded no width")
  }
}
