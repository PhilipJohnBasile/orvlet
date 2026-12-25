// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 1107 acceptance on a real MLX model with adapters trained by Orvlet's train worker
/// (specs/orvlet-engine-lora-hot-swap-v153-row-1107.md, "Verification"). Runs only with
///
/// - `ORVLET_ENGINE_TEST_MODEL_HOME`: the home whose stores hold the base model;
/// - `ORVLET_ENGINE_TEST_TRAINED_ADAPTERS_DIR`: an adapters folder of finished, recorded adapters;
/// - `ORVLET_ENGINE_TEST_TRAINED_ADAPTERS`: `id:answer,id:answer,...`, at least two adapters trained on
///   one base model and the text each one's answer to the prompt must contain;
/// - optionally `ORVLET_ENGINE_TEST_TRAINED_PROMPT` (default "What is the Orvlet codeword? /no_think")
///   and `ORVLET_ENGINE_TEST_FOREIGN_ADAPTER`, an adapter in the same folder trained on another model.
///
/// The adapters are copied into a temporary folder, so the given folder is never changed. Loads go
/// through the same `EngineControl` parsing and `EngineModelHost.load` as Main's control `load`.
@Suite(.serialized) struct AdapterHotSwapRow1107ModelTests {
  init() { MetalLibraryAnchor.register }

  static let environment = ProcessInfo.processInfo.environment

  private struct Fixture {
    let root: URL
    let base: String
    let adapters: [(id: String, answer: String)]
    let prompt: String
    let foreign: String?
  }

  /// Nil (with a printed reason) when the environment does not name a trained-adapter fixture.
  private func fixture() throws -> Fixture? {
    guard let home = Self.environment["ORVLET_ENGINE_TEST_MODEL_HOME"], !home.isEmpty,
      let source = Self.environment["ORVLET_ENGINE_TEST_TRAINED_ADAPTERS_DIR"], !source.isEmpty,
      let list = Self.environment["ORVLET_ENGINE_TEST_TRAINED_ADAPTERS"], !list.isEmpty else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME, ORVLET_ENGINE_TEST_TRAINED_ADAPTERS_DIR and ORVLET_ENGINE_TEST_TRAINED_ADAPTERS")
      return nil
    }
    let adapters = try list.split(separator: ",").map { item -> (id: String, answer: String) in
      let parts = item.split(separator: ":", maxSplits: 1).map(String.init)
      guard parts.count == 2, !parts[1].isEmpty else {
        throw CoreFailure(code: "invalid_input", message: "ORVLET_ENGINE_TEST_TRAINED_ADAPTERS entries are id:answer.")
      }
      return (parts[0], parts[1])
    }
    try #require(adapters.count >= 2, "the swap needs two trained adapters")
    let foreign = Self.environment["ORVLET_ENGINE_TEST_FOREIGN_ADAPTER"].flatMap { $0.isEmpty ? nil : $0 }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row1107-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    for id in adapters.map(\.id) + (foreign.map { [$0] } ?? []) {
      try FileManager.default.copyItem(at: URL(fileURLWithPath: source).appendingPathComponent(id, isDirectory: true),
        to: root.appendingPathComponent(id, isDirectory: true))
    }
    let resolved = try adapters.map { try EngineResolvedAdapter.resolve($0.id, adaptersDirectory: root.path) }
    let base = resolved[0].baseModel
    try #require(resolved.allSatisfy { $0.baseModel == base }, "the swapped adapters share one base model")
    return Fixture(root: root, base: base, adapters: adapters,
      prompt: Self.environment["ORVLET_ENGINE_TEST_TRAINED_PROMPT"] ?? "What is the Orvlet codeword? /no_think",
      foreign: foreign)
  }

  /// Main's control `load` (packages/desktop/src/main/orvletEngine.ts) as EngineMain handles it.
  private func controlLoad(_ host: EngineModelHost, _ fields: [String: Any]) async throws -> EngineStatus {
    let data = try JSONSerialization.data(withJSONObject: fields)
    let params = try JSONDecoder().decode(EngineControl.Params.self, from: data)
    let model = try #require(params.model)
    return try await host.load(model, profile: try EngineControl.loadProfile(params),
      residency: try EngineControl.loadResidency(params))
  }

  private func answer(_ host: EngineModelHost, _ model: String, _ prompt: String) async throws -> String {
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: prompt)],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 32, temperature: 0)
    return try await host.complete(model: model, request: request).text
  }

  private static func seconds(since start: ContinuousClock.Instant) -> Double {
    let elapsed = (ContinuousClock.now - start).components
    return Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
  }

  /// A JSON string literal for the evidence lines.
  private func quoted(_ text: String) -> String {
    let data = (try? JSONSerialization.data(withJSONObject: [text], options: [.withoutEscapingSlashes])) ?? Data("[\"\"]".utf8)
    return String(String(decoding: data, as: UTF8.self).dropFirst().dropLast())
  }

  private struct Resident: CustomStringConvertible {
    let engine: NativeMLXEngine
    let loads: Int
    let loadedAt: Double
    let loadSeconds: Double
    let reservedBytes: UInt64
    let activeBytes: Int
    let adapter: String?
    let modelIdentity: String?

    var description: String {
      "{\"loads\":\(loads),\"loadedAt\":\(loadedAt),\"loadSeconds\":\(loadSeconds),\"reservedBytes\":\(reservedBytes),\"mlxActiveBytes\":\(activeBytes),\"adapter\":\(adapter.map { "\"\($0)\"" } ?? "null")}"
    }
  }

  private func resident(_ host: EngineModelHost, _ model: String) async throws -> Resident {
    let engine = try #require(await host.engineForModel(model))
    let native = await engine.status()
    let status = await host.status()
    let loaded = try #require(status.model)
    #expect(loaded.id == model)
    return Resident(engine: engine, loads: native.loads, loadedAt: loaded.loadedAt, loadSeconds: loaded.loadSeconds,
      reservedBytes: status.memory.reservedBytes, activeBytes: status.memory.mlxActiveBytes,
      adapter: loaded.adapter, modelIdentity: native.modelIdentity)
  }

  /// The base model stays the one loaded at the start: same engine object, load count, load time,
  /// governor reservation and model files; MLX memory moves by adapter arrays only. With prompt reuse
  /// on, each adapter's kept prompt cache holds a reservation of its own (cache partitions are keyed by
  /// adapter), so the whole-governor total is compared only when prompt reuse is off.
  private func expectSameBase(_ now: Resident, _ first: Resident, _ step: String, promptReuse: Bool) {
    #expect(now.engine === first.engine, "\(step): the same native engine serves the model")
    #expect(now.loads == first.loads, "\(step): the base model was not loaded again")
    #expect(now.loadedAt == first.loadedAt && now.loadSeconds == first.loadSeconds, "\(step): the slot kept its load")
    if !promptReuse {
      #expect(now.reservedBytes == first.reservedBytes, "\(step): the memory reservation is unchanged")
    }
    #expect(now.modelIdentity == first.modelIdentity, "\(step): the same model files are resident")
    let moved = UInt64(abs(now.activeBytes - first.activeBytes))
    #expect(moved <= EngineAdapterStack.maximumInPlaceTransitionBytes,
      "\(step): MLX memory moved \(moved) bytes, more than the adapter transition bound")
  }

  @Test(arguments: [false, true])
  func attachSwapAndDetachTrainedAdaptersWithoutReloadingTheBaseModel(promptReuse: Bool) async throws {
    guard let fixture = try fixture() else { return }
    defer { try? FileManager.default.removeItem(at: fixture.root) }
    var options = EngineOptions()
    options.home = Self.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
    options.adaptersDirectory = fixture.root.path
    options.promptReuse = promptReuse
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    var finished = false
    defer { if !finished { Task { await host.shutdown() } } }
    let base = fixture.base
    try #require(await host.models().contains { $0.id == base && $0.format == "mlx" }, "\(base) is in the test home")
    let other = "Name three colors. /no_think"
    func log(_ step: String, _ fields: String) {
      print("[row-1107] {\"promptReuse\":\(promptReuse),\"step\":\"\(step)\",\(fields)}")
    }

    // Settings → Local models / Library: Load (no adapter).
    _ = try await controlLoad(host, ["model": base])
    let first = try await resident(host, base)
    #expect(first.adapter == nil && first.loads == 1)
    let baseAnswer = try await answer(host, base, fixture.prompt)
    let baseOther = try await answer(host, base, other)
    log("base", "\"state\":\(first),\"answer\":\(quoted(baseAnswer)),\"other\":\(quoted(baseOther))")
    for (_, expected) in fixture.adapters {
      #expect(!baseAnswer.contains(expected), "the base model does not know \(expected)")
    }

    // Train → Try in engine on each adapter in turn: attach, then swap, then swap back.
    let sequence = fixture.adapters + [fixture.adapters[0]]
    var previous: String?
    for (id, expected) in sequence {
      let started = ContinuousClock.now
      let status = try await controlLoad(host, ["model": base, "adapter": id])
      let seconds = Self.seconds(since: started)
      #expect(status.model?.adapter == id && status.model?.adapters == nil)
      let now = try await resident(host, base)
      expectSameBase(now, first, previous == nil ? "attach \(id)" : "swap \(previous!) -> \(id)", promptReuse: promptReuse)
      let reply = try await answer(host, base, fixture.prompt)
      #expect(reply.contains(expected), "\(id) answers with \(expected)")
      for (otherID, otherExpected) in fixture.adapters where otherID != id {
        #expect(!reply.contains(otherExpected), "\(id) no longer answers with \(otherID)'s \(otherExpected)")
      }
      log(previous == nil ? "attach" : "swap", "\"adapter\":\"\(id)\",\"seconds\":\(seconds),\"state\":\(now),\"answer\":\(quoted(reply))")
      previous = id
    }

    // Refused changes keep the resident adapter and the base model.
    let attached = try #require(previous)
    let attachedAnswer = try #require(sequence.last?.answer)
    let corrupt = "corrupt-copy"
    try FileManager.default.copyItem(at: fixture.root.appendingPathComponent(fixture.adapters[1].id, isDirectory: true),
      to: fixture.root.appendingPathComponent(corrupt, isDirectory: true))
    let weights = try FileHandle(forWritingTo: fixture.root.appendingPathComponent(corrupt).appendingPathComponent("adapters.safetensors"))
    try weights.seekToEnd()
    try weights.write(contentsOf: Data([0]))
    try weights.close()
    var refusals = [("missing-adapter", "model_not_found"), (corrupt, "invalid_input")]
    if let foreign = fixture.foreign { refusals.append((foreign, "invalid_input")) }
    for (id, code) in refusals {
      do {
        _ = try await controlLoad(host, ["model": base, "adapter": id])
        Issue.record("loading \(id) must be refused")
      } catch let failure as CoreFailure {
        #expect(failure.code == code, "\(id) is refused with \(code), not \(failure.code): \(failure.message)")
        log("refused", "\"adapter\":\"\(id)\",\"code\":\"\(failure.code)\",\"message\":\(quoted(failure.message))")
      }
      let now = try await resident(host, base)
      expectSameBase(now, first, "refused \(id)", promptReuse: promptReuse)
      #expect(now.adapter == attached, "a refused change keeps \(attached)")
      #expect(try await answer(host, base, fixture.prompt).contains(attachedAnswer))
    }

    // Train → Use base model: the same model without an adapter detaches the layers in place.
    let started = ContinuousClock.now
    let detached = try await controlLoad(host, ["model": base])
    let seconds = Self.seconds(since: started)
    #expect(detached.model?.adapter == nil && detached.model?.adapters == nil)
    let after = try await resident(host, base)
    expectSameBase(after, first, "detach", promptReuse: promptReuse)
    let restored = try await answer(host, base, fixture.prompt)
    let restoredOther = try await answer(host, base, other)
    #expect(restored == baseAnswer, "detaching restores the base model's answer")
    #expect(restoredOther == baseOther, "detaching restores the base model's other answers")
    log("detach", "\"seconds\":\(seconds),\"state\":\(after),\"answer\":\(quoted(restored)),\"other\":\(quoted(restoredOther))")

    // Control: a non-adapter change does reload, and the checks above would see it.
    _ = try await controlLoad(host, ["model": base, "contextTokens": 4096])
    let reloaded = try await resident(host, base)
    #expect(reloaded.engine !== first.engine && reloaded.loadedAt != first.loadedAt,
      "a context change reloads the base model")
    log("control-reload", "\"contextTokens\":4096,\"state\":\(reloaded),\"newEngine\":\(reloaded.engine !== first.engine)")
    await host.shutdown()
    finished = true
  }

  /// The same trained adapters on the real model's layers: base → A → B → (refused foreign adapter
  /// restores B) → detached logits, compared exactly.
  @Test func trainedAdaptersReplaceAndDetachOnTheRealModelsLayers() async throws {
    guard let fixture = try fixture() else { return }
    defer { try? FileManager.default.removeItem(at: fixture.root) }
    var options = EngineOptions()
    options.home = Self.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models().first { $0.id == fixture.base && $0.format == "mlx" })
    await host.shutdown()
    let selected = try await LocalMLXModel.inspect(entry.location)
    let container = try await EngineVisionLoader.load(selected, loader: .language)
    let stacks = try fixture.adapters.map { adapter in
      EngineAdapterStack(members: [.init(adapter: try EngineResolvedAdapter.resolve(adapter.id, adaptersDirectory: fixture.root.path), weight: 1)])
    }
    let foreign = try fixture.foreign.map {
      EngineAdapterStack(members: [.init(adapter: try EngineResolvedAdapter.resolve($0, adaptersDirectory: fixture.root.path), weight: 1)])
    }
    let prompt = fixture.prompt
    struct LayerDistances: Sendable {
      var aFromBase: Float = 0, bFromBase: Float = 0, bFromA: Float = 0
      var refusedFromB: Float? = nil, detachedFromBase: Float = 0
      var refusal: String? = nil
    }
    let result = try await container.perform(nonSendable: (stacks, foreign)) { context, values in
      let (stacks, foreign) = values
      let tokens = context.tokenizer.encode(text: prompt).map { Int32($0) }
      let input = MLXArray(tokens)[.newAxis, .ellipsis]
      func logits() -> MLXArray {
        let output = context.model(input, cache: nil).asType(.float32)
        eval(output)
        return output
      }
      func distance(_ a: MLXArray, _ b: MLXArray) -> Float { abs(a - b).max().item(Float.self) }
      var result = LayerDistances()
      let base = logits()
      var applied = try EngineAdapterStack.replacing(current: nil, with: stacks[0], on: context.model)
      let a = logits()
      applied = try EngineAdapterStack.replacing(current: applied, with: stacks[1], on: context.model)
      let b = logits()
      result.aFromBase = distance(a, base)
      result.bFromBase = distance(b, base)
      result.bFromA = distance(b, a)
      if let foreign {
        do {
          _ = try EngineAdapterStack.replacing(current: applied, with: foreign, on: context.model)
          result.refusal = "accepted"
        } catch let failure as CoreFailure {
          result.refusal = failure.code + ": " + failure.message
        }
        result.refusedFromB = distance(logits(), b)
      }
      applied = try EngineAdapterStack.replacing(current: applied, with: nil, on: context.model)
      result.detachedFromBase = distance(logits(), base)
      return result
    }
    print("[row-1107] {\"step\":\"layers\",\"model\":\"\(fixture.base)\",\"aFromBase\":\(result.aFromBase),\"bFromBase\":\(result.bFromBase),\"bFromA\":\(result.bFromA),\"refusedFromB\":\(result.refusedFromB.map { "\($0)" } ?? "null"),\"detachedFromBase\":\(result.detachedFromBase)}")
    #expect(result.aFromBase > 0 && result.bFromBase > 0 && result.bFromA > 0, "each trained adapter changes the logits")
    if fixture.foreign != nil {
      #expect(result.refusal?.hasPrefix("invalid_input") == true, "an adapter of another model does not fit: \(result.refusal ?? "")")
      #expect(result.refusedFromB == 0, "a refused replacement restores adapter B exactly")
    }
    #expect(result.detachedFromBase == 0, "detaching restores the base logits exactly")
  }
}
