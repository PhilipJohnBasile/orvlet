// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Opt-in checks of the Prism Hadamard decode step on a real pack (specs/orvlet-engine-prism-hadamard-qwen35.md,
/// "Decode step"). Never downloads anything; each test skips without its variables. Run with
/// `MLX_ENABLE_TF32=0`, the engine process's own setting, and in a release build for timings.
///
/// - `ORVLET_PRISM_DECODE_PACK`: the pack folder (the real folder, not a symbolic link).
/// - `ORVLET_PRISM_DECODE_REFS`: the bundled runtime's greedy references (`make_refs.py` output) for
///   the parity test; optional for the profile (its first prompt is then the profile prompt).
/// - `ORVLET_PRISM_DECODE_PROFILE`: where the profile writes its JSON; the profile runs only with it.
@Suite(.serialized) struct PrismHadamardDecodeRealPackTests {
  init() { MetalLibraryAnchor.register }

  static var environment: [String: String] { ProcessInfo.processInfo.environment }

  static func load(_ pack: String) async throws -> ModelContainer {
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: pack))
    return try await EngineVisionLoader.load(selection, loader: .language)
  }

  static func references(_ path: String) throws -> [[String: Any]] {
    let root = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
    return try #require(root["cases"] as? [[String: Any]])
  }

  /// A stand-in for one step: the pinned decode (`plan == nil`) or a prepared engine step.
  static func step(_ model: NativePrismHadamardQwen35Model, _ plan: NativePrismHadamardDecoder.Plan?,
    _ tokens: MLXArray, _ cache: [KVCache]) -> MLXArray {
    if let plan { return plan.step(tokens: tokens, cache: cache) }
    return model.languageModel(tokens, cache: cache)
  }

  /// Teacher-forced along the reference's greedy ids: per step, the pinned decode and the engine step
  /// on separate caches from one prefill must produce identical logits, and the engine's argmax must
  /// be the reference id.
  @Test func engineStepMatchesThePinnedDecodeOnTheRealPack() async throws {
    guard let pack = Self.environment["ORVLET_PRISM_DECODE_PACK"],
      let refsPath = Self.environment["ORVLET_PRISM_DECODE_REFS"] else {
      print("skipped: set ORVLET_PRISM_DECODE_PACK and ORVLET_PRISM_DECODE_REFS")
      return
    }
    let wanted = Set((Self.environment["ORVLET_PRISM_DECODE_CASES"] ?? "p2-code-nothink,p4-system-think,p8-long-nothink")
      .split(separator: ",").map(String.init))
    let steps = Int(Self.environment["ORVLET_PRISM_DECODE_STEPS"] ?? "") ?? 48
    let container = try await Self.load(pack)
    let receipt = try await container.perform { context -> Data in
      var report: [[String: Any]] = []
      let model = try #require(context.model as? NativePrismHadamardQwen35Model)
      #expect(model.decoder.isPrepared, "\(model.decoder.refusal ?? "")")
      let all = Set(NativePrismHadamardDecodeOptions.Fusion.allCases)
      let engine = try NativePrismHadamardDecoder.plan(model: model, options: .init())
      var plans: [(String, NativePrismHadamardDecoder.Plan)] = [
        ("engine", engine),
        ("engine+fused", engine.with(.init(fusions: all))),
      ]
      if Self.environment["ORVLET_PRISM_DECODE_SKIP_CONCAT"] != "1" {
        let concatenated = try NativePrismHadamardDecoder.plan(model: model, options: .init(concatenate: true))
        plans.insert(("engine+concat", concatenated), at: 1)
        plans.append(("engine+concat+fused", concatenated.with(.init(concatenate: true, fusions: all))))
      }
      for reference in try Self.references(refsPath) {
        let id = try #require(reference["id"] as? String)
        guard wanted.contains(id) else { continue }
        let prompt = try #require(reference["prompt_ids"] as? [Int]).map(Int32.init)
        let greedy = try #require(reference["greedy_ids"] as? [Int]).map(Int32.init)
        let count = min(steps, greedy.count)
        let base = try model.newCache(parameters: nil)
        let first = model.languageModel(MLXArray(prompt)[.newAxis, .ellipsis], cache: base)[0, -1]
        eval([first] + base.flatMap(\.state))
        var row: [String: Any] = ["id": id, "promptTokens": prompt.count, "steps": count]
        let stockCache = base.map { $0.copy() }
        let caches = plans.map { _ in base.map { $0.copy() } }
        var worst = [Float](repeating: 0, count: plans.count)
        var argmaxAgree = [Int](repeating: 0, count: plans.count)
        var stockAgree = 0
        // The first generated id is the prefill's; the steps then feed the reference ids.
        for index in 0..<count {
          let token = MLXArray([index == 0 ? greedy[0] : greedy[index]])[.newAxis, .ellipsis]
          guard index + 1 < greedy.count else { break }
          let expected = greedy[index + 1]
          let stock = Self.step(model, nil, token, stockCache)[0, -1].asType(.float32)
          eval([stock] + stockCache.flatMap(\.state))
          if argMax(stock).item(Int32.self) == expected { stockAgree += 1 }
          for (p, (_, plan)) in plans.enumerated() {
            let logits = Self.step(model, plan, token, caches[p])[0, -1].asType(.float32)
            eval([logits] + caches[p].flatMap(\.state))
            worst[p] = max(worst[p], abs(logits - stock).max().item(Float.self))
            if argMax(logits).item(Int32.self) == expected { argmaxAgree[p] += 1 }
          }
        }
        row["stockArgmaxEqualsReference"] = stockAgree
        for (p, (name, plan)) in plans.enumerated() {
          row[name] = ["maxAbsLogitDifferenceVsPinned": worst[p], "argmaxEqualsReference": argmaxAgree[p]] as [String: Any]
          if NativePrismHadamardDecodeTests.roundsLikeTheCompiledDecode(plan.options) {
            #expect(worst[p] == 0, "\(id) \(name): logits differ from the pinned decode by \(worst[p])")
          } else {
            #expect(worst[p] <= NativePrismHadamardDecodeTests.compiledRoundingBound,
              "\(id) \(name): logits differ from the pinned decode by \(worst[p]) (bound \(NativePrismHadamardDecodeTests.compiledRoundingBound))")
          }
          #expect(argmaxAgree[p] == stockAgree, "\(id) \(name)")
        }
        report.append(row)
        print("[prism-decode-real] \(String(decoding: try JSONSerialization.data(withJSONObject: row, options: [.sortedKeys]), as: UTF8.self))")
      }
      return try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys])
    }
    let rows = try #require(try JSONSerialization.jsonObject(with: receipt) as? [[String: Any]])
    #expect(!rows.isEmpty)
    if let path = Self.environment["ORVLET_PRISM_DECODE_PARITY_RECEIPT"] {
      try receipt.write(to: URL(fileURLWithPath: path))
    }
  }

  // MARK: - Profile

  struct Variant {
    let name: String
    let plan: NativePrismHadamardDecoder.Plan?
  }

  static func percentile(_ values: [Double], _ p: Double) -> Double {
    guard !values.isEmpty else { return .nan }
    let sorted = values.sorted()
    let position = p * Double(sorted.count - 1)
    let low = Int(position.rounded(.down)), high = Int(position.rounded(.up))
    return sorted[low] + (sorted[high] - sorted[low]) * (position - Double(low))
  }

  static func milliseconds(since start: UInt64) -> Double {
    Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6
  }

  static func loadAverage() -> [Double] {
    var values = [Double](repeating: 0, count: 3)
    _ = getloadavg(&values, 3)
    return values
  }

  /// Per-step times of one variant from a copy of the prefilled cache: `sync` evaluates each step
  /// (graph build + GPU time), `pipelined` keeps one step in flight as the token iterator does.
  static func measure(_ model: NativePrismHadamardQwen35Model, _ variant: Variant, base: [KVCache],
    first: Int32, warmup: Int, syncSteps: Int, pipelinedSteps: Int) -> (sync: [Double], pipelined: Double) {
    let cache = base.map { $0.copy() }
    var token = MLXArray([first])[.newAxis, .ellipsis]
    var sync: [Double] = []
    for index in 0..<(warmup + syncSteps) {
      let start = DispatchTime.now().uptimeNanoseconds
      let logits = step(model, variant.plan, token, cache)
      let next = argMax(logits[0, -1], axis: -1)
      eval([next] + cache.flatMap(\.state))
      if index >= warmup { sync.append(milliseconds(since: start)) }
      token = next.reshaped(1, 1)
    }
    var y = argMax(step(model, variant.plan, token, cache)[0, -1], axis: -1).reshaped(1)
    asyncEval([y] + cache.flatMap(\.state))
    let start = DispatchTime.now().uptimeNanoseconds
    for _ in 0..<pipelinedSteps {
      let next = argMax(step(model, variant.plan, y.reshaped(1, 1), cache)[0, -1], axis: -1).reshaped(1)
      asyncEval([next] + cache.flatMap(\.state))
      _ = y.item(Int.self)
      y = next
    }
    _ = y.item(Int.self)
    return (sync, milliseconds(since: start) / Double(pipelinedSteps))
  }

  @Test func decodeStepProfile() async throws {
    guard let pack = Self.environment["ORVLET_PRISM_DECODE_PACK"],
      let output = Self.environment["ORVLET_PRISM_DECODE_PROFILE"] else {
      print("skipped: set ORVLET_PRISM_DECODE_PACK and ORVLET_PRISM_DECODE_PROFILE")
      return
    }
    func number(_ key: String, _ fallback: Int) -> Int { Int(Self.environment[key] ?? "") ?? fallback }
    let rounds = number("ORVLET_PRISM_DECODE_ROUNDS", 5)
    let warmup = number("ORVLET_PRISM_DECODE_WARMUP", 4)
    let syncSteps = number("ORVLET_PRISM_DECODE_SYNC_STEPS", 24)
    let pipelinedSteps = number("ORVLET_PRISM_DECODE_PIPELINED_STEPS", 32)
    let contexts = (Self.environment["ORVLET_PRISM_DECODE_CONTEXTS"] ?? "128").split(separator: ",").compactMap { Int($0) }
    let selected = Self.environment["ORVLET_PRISM_DECODE_VARIANTS"].map { Set($0.split(separator: ",").map(String.init)) }
    let started = ISO8601DateFormatter().string(from: Date())
    let loadAverageStart = Self.loadAverage()
    let loadStart = DispatchTime.now().uptimeNanoseconds
    let container = try await Self.load(pack)
    let loadMilliseconds = Self.milliseconds(since: loadStart)
    let written = try await container.perform { context -> Bool in
      var result: [String: Any] = [
        "started": started, "loadAverageStart": loadAverageStart, "loadMilliseconds": loadMilliseconds,
        "mlxEnableTF32": Self.environment["MLX_ENABLE_TF32"] ?? NSNull(), "rounds": rounds, "warmup": warmup,
        "syncSteps": syncSteps, "pipelinedSteps": pipelinedSteps,
      ]
      func write() throws {
        try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
          .write(to: URL(fileURLWithPath: output))
      }
      let model = try #require(context.model as? NativePrismHadamardQwen35Model)
      var memory: [String: Any] = ["afterLoadActive": MLX.Memory.activeMemory]
      // One prepared plan per weight layout; the other variants share their arrays.
      var plans: [String: NativePrismHadamardDecoder.Plan] = [:]
      func plan(_ options: NativePrismHadamardDecodeOptions) throws -> NativePrismHadamardDecoder.Plan {
        let key = "\(options.precast)-\(options.concatenate)"
        if let existing = plans[key] { return existing.with(options) }
        let before = MLX.Memory.activeMemory
        let built = try NativePrismHadamardDecoder.plan(model: model, options: options)
        memory["plan:\(key)"] = MLX.Memory.activeMemory - before
        plans[key] = built
        return built
      }
      typealias Options = NativePrismHadamardDecodeOptions
      let all = Set(Options.Fusion.allCases)
      var definitions: [(String, Options?)] = [
        ("stock", nil),
        ("engine-mirror", Options(precast: false)),
        ("engine", Options()),
        ("engine-concat", Options(concatenate: true)),
        ("engine-uncompiled", Options(compiled: false)),
        ("engine-fused", Options(fusions: all)),
        ("engine-concat-fused", Options(concatenate: true, fusions: all)),
      ]
      for fusion in Options.Fusion.allCases {
        definitions.append(("engine-fuse-\(fusion.rawValue)", Options(fusions: [fusion])))
      }
      for component in Options.Component.allCases {
        definitions.append(("engine-skip-\(component.rawValue)", Options(skip: [component])))
      }
      if let selected { definitions = definitions.filter { selected.contains($0.0) } }
      var variants: [Variant] = []
      for (name, options) in definitions {
        variants.append(Variant(name: name, plan: try options.map(plan)))
      }
      result["memory"] = memory
      result["variants"] = variants.map(\.name)
      var contextResults: [[String: Any]] = []
      for contextLength in contexts {
        let prompt = (0..<contextLength).map { Int32(1000 + ($0 * 7919) % 200_000) }
        let base = try model.newCache(parameters: nil)
        let prefillStart = DispatchTime.now().uptimeNanoseconds
        let logits = model.languageModel(MLXArray(prompt)[.newAxis, .ellipsis], cache: base)[0, -1]
        let first = argMax(logits).item(Int32.self)
        eval(base.flatMap(\.state))
        var sync: [String: [Double]] = [:], pipelined: [String: [Double]] = [:]
        for round in 0..<rounds {
          // Rotate the order each round so drift hits every variant alike.
          for offset in 0..<variants.count {
            let variant = variants[(offset + round) % variants.count]
            let (s, p) = Self.measure(model, variant, base: base, first: first, warmup: warmup,
              syncSteps: syncSteps, pipelinedSteps: pipelinedSteps)
            sync[variant.name, default: []] += s
            pipelined[variant.name, default: []].append(p)
          }
          print("[prism-decode-profile] context \(contextLength) round \(round + 1)/\(rounds) load \(Self.loadAverage())")
        }
        var rows: [[String: Any]] = []
        for variant in variants {
          let s = sync[variant.name] ?? [], p = pipelined[variant.name] ?? []
          let row: [String: Any] = [
            "variant": variant.name,
            "syncMedianMs": Self.percentile(s, 0.5), "syncP10Ms": Self.percentile(s, 0.1), "syncP90Ms": Self.percentile(s, 0.9),
            "pipelinedMedianMs": Self.percentile(p, 0.5), "pipelinedMinMs": p.min() ?? .nan, "pipelinedMaxMs": p.max() ?? .nan,
            "pipelinedTokensPerSecond": 1000 / Self.percentile(p, 0.5), "syncSamples": s.count, "pipelinedSamples": p,
          ]
          rows.append(row)
          print("[prism-decode-profile] ctx \(contextLength) \(variant.name): sync \(String(format: "%.2f", Self.percentile(s, 0.5))) ms [\(String(format: "%.2f", Self.percentile(s, 0.1)))-\(String(format: "%.2f", Self.percentile(s, 0.9)))], pipelined \(String(format: "%.2f", Self.percentile(p, 0.5))) ms (\(String(format: "%.1f", 1000 / Self.percentile(p, 0.5))) tok/s)")
        }
        contextResults.append(["context": contextLength, "prefillMilliseconds": Self.milliseconds(since: prefillStart), "rows": rows])
        result["contexts"] = contextResults
        try write()
      }
      result["peakMemory"] = MLX.Memory.peakMemory
      result["finished"] = ISO8601DateFormatter().string(from: Date())
      result["loadAverageEnd"] = Self.loadAverage()
      try write()
      return true
    }
    #expect(written)
  }
}
