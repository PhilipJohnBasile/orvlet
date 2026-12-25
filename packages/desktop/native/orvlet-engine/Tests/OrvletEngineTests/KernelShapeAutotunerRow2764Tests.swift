// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private final class FakeClock: @unchecked Sendable {
  private let lock = NSLock()
  private var now = 0.0
  func read() -> Double { lock.withLock { now } }
  func advance(_ seconds: Double) { lock.withLock { now += seconds } }
}

private let row2764Folders: [(name: String, path: String)] = {
  let env = ProcessInfo.processInfo.environment
  return [("ORVLET_ENGINE_TEST_AUTOTUNE_MODEL_A", env["ORVLET_ENGINE_TEST_AUTOTUNE_MODEL_A"]),
    ("ORVLET_ENGINE_TEST_AUTOTUNE_MODEL_B", env["ORVLET_ENGINE_TEST_AUTOTUNE_MODEL_B"])].compactMap { pair in pair.1.map { (pair.0, $0) } }
}()

/// Row 2764: the per-shape kernel autotuner (specs/orvlet-engine-kernel-shape-autotuner-row-2764.md).
@Suite(.serialized) struct KernelShapeAutotunerRow2764Tests {
  init() { MetalLibraryAnchor.register }

  private func makeTuner(_ clock: FakeClock, budget: Double = 10_000, runs: Int = 3) throws -> (KernelShapeAutotuner, URL) {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("autotune-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let identity = KernelChipIdentity(chip: "test-chip", gpuCores: 40, os: "test-os", engineVersion: "test")
    return (KernelShapeAutotuner(stateDirectory: dir, identity: identity, budgetSeconds: budget, warmups: 1, runs: runs,
      margin: 0.02, clock: { clock.read() }), dir)
  }

  private let value = MLXArray([1, 2, 3, 4] as [Float])

  @Test func fastestMatchingVariantWinsAndIsCached() throws {
    let clock = FakeClock()
    let (tuner, dir) = try makeTuner(clock)
    defer { try? FileManager.default.removeItem(at: dir) }
    let cost = ["a": 4.0, "b": 2.0, "c": 3.0]
    var calls = 0
    let chosen = try tuner.select(op: "op", quant: "q", shape: "s", variants: ["a", "b", "c"]) { id in
      calls += 1; clock.advance(cost[id]!); return value
    }
    #expect(chosen == "b")
    #expect(tuner.receipt.shapesTuned == 1 && tuner.receipt.variantsRejected == 0)
    let before = calls
    let again = try tuner.select(op: "op", quant: "q", shape: "s", variants: ["a", "b", "c"]) { _ in calls += 1; return value }
    #expect(again == "b" && calls == before && tuner.receipt.cacheHits == 1)
  }

  @Test func outputGuardRejectsAFasterWrongVariant() throws {
    let clock = FakeClock()
    let (tuner, dir) = try makeTuner(clock)
    defer { try? FileManager.default.removeItem(at: dir) }
    let chosen = try tuner.select(op: "op", quant: "q", shape: "s", variants: ["a", "fast-wrong", "ok"]) { id in
      clock.advance(id == "fast-wrong" ? 1 : id == "ok" ? 3 : 5)
      return id == "fast-wrong" ? value + 1 : value
    }
    #expect(chosen == "ok")
    #expect(tuner.receipt.variantsRejected == 1)
  }

  @Test func tiesAndNoiseKeepTheDefault() throws {
    let clock = FakeClock()
    let (tuner, dir) = try makeTuner(clock)
    defer { try? FileManager.default.removeItem(at: dir) }
    let chosen = try tuner.select(op: "op", quant: "q", shape: "s", variants: ["a", "b"]) { id in
      clock.advance(id == "a" ? 1.0 : 0.99); return value
    }
    #expect(chosen == "a" && tuner.receipt.shapesKeptDefault == 1)
  }

  @Test func noisyPrefillTileIsRejectedDuringConfirmation() throws {
    let clock = FakeClock()
    let (tuner, dir) = try makeTuner(clock, runs: 1)
    defer { try? FileManager.default.removeItem(at: dir) }
    var candidateLaunch = 0
    let tile = tuner.select(op: "prefill", quant: "bf16", shape: "512", variants: ["32", "64"]) { id in
      if id == "32" { clock.advance(2) }
      else {
        // First output, warmup and timing batch precede the five confirmation pairs.
        let pair = (candidateLaunch - 33) / KernelShapeAutotuner.dispatchesPerSample
        clock.advance(candidateLaunch >= 33 && pair == 2 ? 0.8 : 1.9)
        candidateLaunch += 1
      }
      return value
    }
    #expect(tile == "32")
    #expect(tuner.cached(op: "prefill", quant: "bf16", shape: "512", legal: ["32", "64"])?.variant == "32")
  }

  @Test func prefillChunkCannotWinOnAnExpiredConfirmation() async throws {
    let clock = FakeClock()
    let profile = try await EngineModelTuner.run(goal: .fastest, budget: .quick, capabilities: .init(format: .mlx),
      key: EngineModelTunerTests.key, plan: EngineModelTunerTests.plan, clock: { clock.read() }, progress: { _ in }) { knobs, _ in
      clock.advance(40)
      return EngineModelTunerTests.measurement(decode: knobs.prefillChunk == nil ? 100 : 120)
    }
    #expect(profile.chosen.isDefault)
    #expect(profile.byGoal?.values.allSatisfy { $0.prefillChunk == nil } == true)
    #expect(profile.budgetExhausted == true)
    #expect(clock.read() <= EngineModelTuner.Budget.quick.seconds)
  }

  @Test func fasterDecodeCannotHideAPrefillRegression() async throws {
    let clock = FakeClock()
    let profile = try await EngineModelTuner.run(goal: .fastest, budget: .standard, capabilities: .init(format: .mlx),
      key: EngineModelTunerTests.key, plan: EngineModelTunerTests.plan, clock: { clock.read() }, progress: { _ in }) { knobs, _ in
      clock.advance(1)
      return EngineModelTunerTests.measurement(decode: knobs.prefillChunk == nil ? 5 : 50,
        prefill: knobs.prefillChunk == nil ? 1000 : 800)
    }
    #expect(profile.chosen.isDefault)
    #expect(profile.byGoal?.values.allSatisfy { $0.prefillChunk == nil } == true)
  }

  @Test func aDifferentContextCannotConfirmAPrefillChunk() async throws {
    let clock = FakeClock()
    let profile = try await EngineModelTuner.run(goal: .fastest, budget: .standard, capabilities: .init(format: .mlx),
      key: EngineModelTunerTests.key, plan: EngineModelTunerTests.plan, clock: { clock.read() }, progress: { _ in }) { knobs, _ in
      clock.advance(1)
      var sample = EngineModelTunerTests.measurement(decode: knobs.prefillChunk == nil ? 5 : 50)
      if knobs.prefillChunk != nil { sample.points?[0].context /= 2 }
      return sample
    }
    #expect(profile.chosen.isDefault)
    #expect(profile.byGoal?.values.allSatisfy { $0.prefillChunk == nil } == true)
  }

  @Test func budgetStopsTheSearchAndKeepsTheDefault() throws {
    let clock = FakeClock()
    let (tuner, dir) = try makeTuner(clock, budget: 10)
    defer { try? FileManager.default.removeItem(at: dir) }
    // Every run costs 3 s, so the default's own timing (1 warm-up + 3 runs + 1) uses the budget.
    let chosen = try tuner.select(op: "op", quant: "q", shape: "s1", variants: ["a", "b"]) { id in
      clock.advance(3); return value
    }
    #expect(chosen == "a")
    let second = try tuner.select(op: "op", quant: "q", shape: "s2", variants: ["a", "b"]) { _ in clock.advance(3); return value }
    #expect(second == "a" && tuner.receipt.budgetExhausted)
    // The cut-short and skipped shapes are not cached.
    #expect(tuner.cached(op: "op", quant: "q", shape: "s2", legal: ["a", "b"]) == nil)
  }

  @Test func deadlineInterruptsBaselineLaunchesWithoutCachingPartialTiming() throws {
    let clock = FakeClock()
    let (tuner, dir) = try makeTuner(clock, budget: 10)
    defer { try? FileManager.default.removeItem(at: dir) }
    var calls = 0
    let chosen = tuner.select(op: "deadline", quant: "q", shape: "baseline", variants: ["a", "b"]) { _ in
      calls += 1; clock.advance(3); return value
    }
    #expect(chosen == "a" && calls == 4)
    #expect(tuner.receipt.budgetExhausted && tuner.receipt.shapesKeptDefault == 1)
    #expect(tuner.cached(op: "deadline", quant: "q", shape: "baseline", legal: ["a", "b"]) == nil)
  }

  @Test func deadlineInterruptsConfirmationAndRejectsUnconfirmedWinner() throws {
    let clock = FakeClock()
    let (tuner, dir) = try makeTuner(clock, budget: 250, runs: 1)
    defer { try? FileManager.default.removeItem(at: dir) }
    var calls = 0
    let chosen = tuner.select(op: "deadline", quant: "q", shape: "confirmation", variants: ["a", "b"]) { id in
      calls += 1; clock.advance(id == "a" ? 4 : 2); return value
    }
    #expect(chosen == "a", "a candidate with incomplete confirmation must not be accepted")
    #expect(calls < 226 && tuner.receipt.budgetExhausted)
    #expect(tuner.cached(op: "deadline", quant: "q", shape: "confirmation", legal: ["a", "b"]) == nil)
  }

  @Test func unreadableOrStaleCacheIsIgnored() throws {
    let clock = FakeClock()
    let (tuner, dir) = try makeTuner(clock)
    defer { try? FileManager.default.removeItem(at: dir) }
    let url = tuner.cacheURL(op: "op", quant: "q", shape: "s")
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try Data("not json".utf8).write(to: url)
    #expect(tuner.cached(op: "op", quant: "q", shape: "s", legal: ["a", "b"]) == nil)
    let chosen = try tuner.select(op: "op", quant: "q", shape: "s", variants: ["a", "b"]) { id in
      clock.advance(id == "a" ? 2 : 1); return value
    }
    #expect(chosen == "b")
    // An entry naming a variant that is no longer legal is stale.
    #expect(tuner.cached(op: "op", quant: "q", shape: "s", legal: ["a", "z"]) == nil)
    // Another chip hashes to another file.
    let other = KernelShapeAutotuner(stateDirectory: dir, identity: KernelChipIdentity(chip: "other", gpuCores: 10, os: "test-os", engineVersion: "test"))
    #expect(other.cacheURL(op: "op", quant: "q", shape: "s") != url)
    // Deleting the file reverts to searching.
    try FileManager.default.removeItem(at: url)
    #expect(tuner.cached(op: "op", quant: "q", shape: "s", legal: ["a", "b"]) == nil)
  }

  @Test(arguments: [(4, 64, DType.bfloat16), (8, 64, DType.float16), (4, 32, DType.bfloat16)])
  func everyTileVariantOfTheRowExactKernelIsBitExact(bits: Int, groupSize: Int, dtype: DType) throws {
    let weight = (MLXRandom.normal([1536, 1536], key: MLXRandom.key(UInt64(bits + groupSize))) * 0.05).asType(dtype)
    let (packed, scales, biases) = MLX.quantized(weight, groupSize: groupSize, bits: bits)
    let layer = MLXRowExactQuantizedLinear(QuantizedLinear(weight: packed, bias: nil, scales: scales, biases: biases, groupSize: groupSize, bits: bits))
    let clock = FakeClock()
    let (tuner, dir) = try makeTuner(clock)
    defer { try? FileManager.default.removeItem(at: dir) }
    defer { MLXRowExactQuantizedMatvec.clearTileOverrides() }
    let x = (MLXRandom.normal([4, 1536], key: MLXRandom.key(7)) * 0.5).asType(dtype)
    let before = layer(x)
    let variants = MLXRowExactQuantizedMatvec.tileVariants(n: 1536)
    #expect(variants.count > 1 && variants[0] == MLXRowExactQuantizedMatvec.tile)
    let chosen = MLXRowExactQuantizedMatvec.autotune(layer, rows: 4, with: tuner)
    let entry = tuner.cached(op: "orvlet_row_exact_qmv", quant: "b\(bits)g\(groupSize)",
      shape: "1536x1536/g\(groupSize)/b\(bits)/r4/\(dtype)", legal: variants.map(MLXRowExactQuantizedMatvec.tileID))
    // Some variants (one output row per simdgroup on 4-bit weights) compile to a different
    // contraction and are not bit-equal; the guard must drop exactly those and keep the others.
    print("ROW2764 rejected bits=\(bits) gs=\(groupSize) \(dtype): \(entry?.rejected ?? [])")
    #expect(tuner.receipt.variantsRejected < variants.count - 1, "every tile variant changed the arithmetic")
    #expect((entry?.rejected ?? []).allSatisfy { $0.hasPrefix("1x") }, "an unexpected variant changed the arithmetic: \(entry?.rejected ?? [])")
    #expect(tuner.receipt.variantsTried == variants.count - 1)
    // The tuned layer returns the default's bits.
    let after = layer(x)
    #expect(MLX.all(before .== after).item(Bool.self), "tuned tile \(chosen) changed the output")
  }

  /// The real A/B: untuned default against the tuned tiles on two architectures' own weights.
  /// Measured through `lane.sh run`; the receipt line is printed for the ledger.
  @Test(.enabled(if: row2764Folders.count == 2))
  func realModelsTunedMatchesUntunedTokensAndReportsSpeed() async throws {
    await NativeQwenArchitectureRegistration.register()
    for (variable, path) in row2764Folders {
      let container = try await LLMModelFactory.shared.loadContainer(from: URL(fileURLWithPath: path), using: NativeMLXTokenizerLoader())
      let report: String = try await container.perform { context in
        let model = try #require(context.model)
        let tokens = MLXArray([Int32(9707), 11, 1879, 13, 3492, 374, 279, 6864])[.newAxis, .ellipsis]
        func forward(_ rows: Int) throws -> MLXArray {
          let cache = try model.newCache(parameters: nil)
          return model(LMInput.Text(tokens: tokens[0..., 0..<rows].reshaped(rows, 1)), cache: cache, state: nil).logits
        }
        func measure(_ rows: Int) throws -> Double {
          for _ in 0..<5 { eval(try forward(rows)) }
          var samples: [Double] = []
          for _ in 0..<9 {
            let start = ContinuousClock.now
            for _ in 0..<10 { eval(try forward(rows)) }
            let elapsed = start.duration(to: .now).components
            samples.append((Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18) / 10)
          }
          return EngineModelTuner.median(samples) ?? .infinity
        }
        let rows = 4
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("autotune-real-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let tuner = KernelShapeAutotuner(stateDirectory: dir)
        // Untuned: the row-exact kernel at its default tile.
        MLXRowExactQuantizedMatvec.clearTileOverrides()
        _ = try #require(try MLXRowExactQuantizedMatvec.install(on: model, rows: rows, maximumRows: 8, autotuner: nil))
        let untunedLogits = try forward(rows)
        eval(untunedLogits)
        let untuned = try measure(rows)
        let untunedAgain = try measure(rows)
        // Tuned: re-run install with the tuner so every distinct shape picks its tile.
        _ = try #require(try MLXRowExactQuantizedMatvec.install(on: model, rows: rows, maximumRows: 8, autotuner: tuner))
        let tunedLogits = try forward(rows)
        eval(tunedLogits)
        #expect(MLX.all(untunedLogits .== tunedLogits).item(Bool.self), "tuned logits differ from the untuned default")
        let tuned = try measure(rows)
        let tunedAgain = try measure(rows)
        let r = tuner.receipt
        defer { MLXRowExactQuantizedMatvec.clearTileOverrides() }
        return "ROW2764 \(variable) rows=\(rows) untuned=\(untuned),\(untunedAgain) tuned=\(tuned),\(tunedAgain) shapesTuned=\(r.shapesTuned) keptDefault=\(r.shapesKeptDefault) rejected=\(r.variantsRejected) tried=\(r.variantsTried) searchSeconds=\(r.searchSeconds) budgetExhausted=\(r.budgetExhausted) identical=true"
      }
      print(report)
    }
  }
}
