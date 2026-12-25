// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 1111: engine-owned compiled graph cache (specs/orvlet-engine-compiled-graph-cache-row-1111.md).
@Suite(.serialized) struct EngineCompiledGraphCacheTests {
  init() { MetalLibraryAnchor.register }

  typealias Cache = EngineCompiledGraphCache
  static let modelA = Cache.Owner(model: "fixture/model-a", load: UUID())
  static let modelB = Cache.Owner(model: "fixture/model-b", load: UUID())

  /// A fusable elementwise graph: approximate GELU of x plus y.
  static let gelu: @Sendable ([MLXArray]) -> [MLXArray] = { inputs in
    let x = inputs[0]
    return [x * sigmoid(1.702 * x) + inputs[1]]
  }

  static func inputs(_ shape: [Int], _ dtype: DType, seed: Int = 0) -> [MLXArray] {
    let count = shape.reduce(1, *)
    let x = MLXArray((0 ..< count).map { Float((($0 + seed) % 97) - 48) / 13 }).reshaped(shape).asType(dtype)
    let y = MLXArray((0 ..< count).map { Float((($0 * 7 + seed) % 89) - 44) / 17 }).reshaped(shape).asType(dtype)
    return [x, y]
  }

  static func tolerance(_ dtype: DType) -> Double { dtype == .bfloat16 ? 0.02 : dtype == .float16 ? 0.002 : 0.00002 }

  @Test func eligibleGraphMatchesTheUnchangedReferenceForEachPrecision() {
    #expect(Device.defaultDevice().deviceType == .gpu, "Compiled graphs qualify on the Apple Silicon GPU.")
    let cache = Cache()
    Cache.$owner.withValue(Self.modelA) {
      for dtype in [DType.float32, .float16, .bfloat16] {
        let inputs = Self.inputs([3, 1031], dtype)
        let tolerance = Self.tolerance(dtype)
        let expected = Self.gelu(inputs)[0]
        let first = cache.run("test.gelu", inputs: inputs, rtol: tolerance, atol: tolerance, reference: Self.gelu)
        #expect(first.outcome == .qualified, "\(dtype): \(first.reason ?? "")")
        let second = cache.run("test.gelu", inputs: inputs, rtol: tolerance, atol: tolerance, reference: Self.gelu)
        #expect(second.outcome == .hit)
        // A different value set with the same key reuses the compiled graph and still matches.
        let other = Self.inputs([3, 1031], dtype, seed: 5)
        let third = cache.run("test.gelu", inputs: other, rtol: tolerance, atol: tolerance, reference: Self.gelu)
        #expect(third.outcome == .hit)
        eval(first.outputs[0], second.outputs[0], third.outputs[0], expected)
        #expect(second.outputs[0].dtype == dtype && second.outputs[0].shape == [3, 1031])
        #expect(second.outputs[0].allClose(expected, rtol: tolerance, atol: tolerance).item(Bool.self))
        #expect(third.outputs[0].allClose(Self.gelu(other)[0], rtol: tolerance, atol: tolerance).item(Bool.self))
      }
    }
    let snapshot = cache.snapshot()
    #expect(snapshot.counters.qualified == 3 && snapshot.counters.hits == 6)
    #expect(snapshot.entries.map(\.dtypes) == [["float32", "float32"], ["float16", "float16"], ["bfloat16", "bfloat16"]])
    #expect(snapshot.entries.allSatisfy { $0.device.hasPrefix("gpu:") && $0.state == "qualified" && $0.hits == 2 })
  }

  @Test func exactKeyReusesAndAnyChangedKeyComponentMisses() {
    let cache = Cache(limits: .init(maximumShapesPerGraph: 2))
    let base = Self.inputs([2, 64], .float32)
    func run(_ inputs: [MLXArray], graph: String = "test.gelu") -> Cache.Outcome {
      cache.run(graph, inputs: inputs, reference: Self.gelu).outcome
    }
    Cache.$owner.withValue(Self.modelA) {
      #expect(run(base) == .qualified)
      #expect(run(base) == .hit)
      #expect(run(Self.inputs([2, 65], .float32)) == .qualified, "Changed shape")
      #expect(run(Self.inputs([2, 64], .float16)) == .qualified, "Changed dtype")
      #expect(run(base, graph: "test.other") == .qualified, "Changed graph")
    }
    Cache.$owner.withValue(Self.modelB) {
      #expect(run(base) == .qualified, "Changed model")
    }
    // The CPU device is not eligible: the reference runs and says why.
    let cpu = Cache.$owner.withValue(Self.modelA) {
      Device.withDefaultDevice(.cpu) { cache.run("test.gelu", inputs: Self.inputs([2, 64], .float32), reference: Self.gelu) }
    }
    #expect(cpu.outcome == .fallback && cpu.reason == "The default MLX device is not the Apple Silicon GPU.")
    // Unsupported dtype and no owner fall back as well.
    let integers = Cache.$owner.withValue(Self.modelA) {
      cache.run("test.int", inputs: [MLXArray([1, 2, 3] as [Int32])], reference: { [$0[0] + 1] })
    }
    #expect(integers.outcome == .fallback && integers.reason == "Only float32, float16 and bfloat16 graphs (with int32 or uint32 auxiliary inputs) are compiled.")
    #expect(cache.run("test.gelu", inputs: base, reference: Self.gelu).reason == "No loaded model owns this graph.")
    let snapshot = cache.snapshot()
    // Three shapes/dtypes of test.gelu for model A beyond the bound of two: the oldest was invalidated.
    #expect(snapshot.counters.invalidations == 1)
    #expect(!snapshot.entries.contains { $0.model == Self.modelA.model && $0.graph == "test.gelu" && $0.shapes == [[2, 64], [2, 64]] && $0.dtypes == ["float32", "float32"] })
    #expect(snapshot.counters.fallbacks == 3)
  }

  /// Qualification (reference evaluation plus compile and compare) happens once per key, never per call.
  @Test func qualificationRunsOncePerKeyNeverPerCall() {
    let cache = Cache()
    final class Calls: @unchecked Sendable { var count = 0 }
    let calls = Calls()
    let counted: @Sendable ([MLXArray]) -> [MLXArray] = { inputs in calls.count += 1; return Self.gelu(inputs) }
    Cache.$owner.withValue(Self.modelA) {
      let first = cache.run("test.counted", inputs: Self.inputs([1, 257], .float32), reference: counted)
      #expect(first.outcome == .qualified)
      // One reference evaluation and one trace of the same function while compiling.
      #expect(calls.count == 2)
      for seed in 0 ..< 50 {
        let hit = cache.run("test.counted", inputs: Self.inputs([1, 257], .float32, seed: seed), reference: counted)
        #expect(hit.outcome == .hit)
      }
      #expect(calls.count == 2, "a hit never calls or compares against the reference")
      // A new key qualifies once more; its hits again do not.
      _ = cache.run("test.counted", inputs: Self.inputs([1, 258], .float32), reference: counted)
      for _ in 0 ..< 10 { _ = cache.run("test.counted", inputs: Self.inputs([1, 258], .float32), reference: counted) }
      #expect(calls.count == 4)
    }
    let counters = cache.snapshot().counters
    #expect(counters.qualified == 2 && counters.hits == 60 && counters.rejected == 0)
  }

  @Test func mismatchAndCompileFailureAreRejectedTruthfully() {
    let cache = Cache()
    // A reference that is not a pure function: the traced call differs from the reference call.
    final class Calls: @unchecked Sendable { var count = 0 }
    let calls = Calls()
    let impure: @Sendable ([MLXArray]) -> [MLXArray] = { inputs in
      calls.count += 1
      return [inputs[0] + Float(calls.count)]
    }
    let inputs = Self.inputs([4, 16], .float32)
    Cache.$owner.withValue(Self.modelA) {
      let first = cache.run("test.impure", inputs: inputs, reference: impure)
      #expect(first.outcome == .rejected)
      #expect(first.reason?.contains("differs from the reference") == true)
      let again = cache.run("test.impure", inputs: inputs, reference: impure)
      #expect(again.outcome == .fallback && again.reason == first.reason)

      // Evaluating a value while tracing cannot be compiled; the reference still answers.
      let reading: @Sendable ([MLXArray]) -> [MLXArray] = { inputs in
        let scale = inputs[0].max().item(Float.self)
        return [inputs[0] / scale]
      }
      let failed = cache.run("test.reading", inputs: inputs, reference: reading)
      #expect(failed.outcome == .rejected)
      #expect(failed.reason?.hasPrefix("MLX could not compile this graph") == true, "\(failed.reason ?? "")")
      eval(failed.outputs[0])
      #expect(failed.outputs[0].allClose(reading(inputs)[0]).item(Bool.self))
    }
    let snapshot = cache.snapshot()
    #expect(snapshot.counters.rejected == 2 && snapshot.counters.qualified == 0)
    #expect(snapshot.entries.allSatisfy { $0.state == "rejected" && $0.reservedBytes == 0 })
  }

  @Test func unloadReleasesOnlyThatModelAndTheCapHolds() {
    let cache = Cache(limits: .init(maximumEntries: 4, maximumReservedBytes: 4 * 2 * 4 * 128))
    for (index, owner) in [Self.modelA, Self.modelB, Self.modelA, Self.modelB, Self.modelA].enumerated() {
      Cache.$owner.withValue(owner) {
        #expect(cache.run("test.gelu.\(index)", inputs: Self.inputs([128], .float32), reference: Self.gelu).outcome == .qualified)
      }
    }
    var snapshot = cache.snapshot()
    #expect(snapshot.entries.count == 4 && snapshot.counters.evictions == 1)
    #expect(snapshot.reservedBytes <= snapshot.limits.maximumReservedBytes)
    #expect(cache.release(owner: Self.modelA) == 2)
    snapshot = cache.snapshot()
    #expect(snapshot.entries.allSatisfy { $0.model == Self.modelB.model } && snapshot.entries.count == 2)
    #expect(snapshot.reservedBytes == 2 * 2 * 4 * 128)
    // Model B's entries still hit.
    Cache.$owner.withValue(Self.modelB) {
      #expect(cache.run("test.gelu.1", inputs: Self.inputs([128], .float32), reference: Self.gelu).outcome == .hit)
    }
  }

  @Test func cancellationAndUnloadDuringQualificationKeepNothing() async {
    let cache = Cache()
    let task = Task {
      await Task.yield()
      while !Task.isCancelled { await Task.yield() }
      let result = Cache.$owner.withValue(Self.modelA) {
        cache.run("test.gelu", inputs: Self.inputs([2, 32], .float32), reference: Self.gelu)
      }
      return (outcome: result.outcome, reason: result.reason)
    }
    task.cancel()
    let cancelled = await task.value
    #expect(cancelled.outcome == .fallback && cancelled.reason == "The request was cancelled while its graph was qualified.")
    var snapshot = cache.snapshot()
    #expect(snapshot.entries.isEmpty && snapshot.pendingReservations == 0 && snapshot.reservedBytes == 0)
    #expect(snapshot.counters.cancelled == 1)

    // The owner is unloaded while its graph is being qualified (the reference releases it mid-way).
    let unloading: @Sendable ([MLXArray]) -> [MLXArray] = { inputs in
      cache.release(owner: Self.modelA)
      return Self.gelu(inputs)
    }
    let unloaded = Cache.$owner.withValue(Self.modelA) {
      cache.run("test.gelu", inputs: Self.inputs([2, 32], .float32), reference: unloading)
    }
    #expect(unloaded.outcome == .fallback && unloaded.reason == "The model was unloaded while its graph was qualified.")
    snapshot = cache.snapshot()
    #expect(snapshot.entries.isEmpty && snapshot.pendingReservations == 0 && snapshot.reservedBytes == 0)
  }

  /// Pressure arrives through the governor's handler, the entry point `NativeResourceMonitor` calls.
  @Test func memoryPressureFromTheGovernorReleasesEntriesAndStopsNewCompilation() {
    let cache = Cache()
    let governor = EngineGovernor(observeSystem: false, graphCache: cache)
    let inputs = Self.inputs([2, 32], .float32)
    func conditions(_ events: DispatchSource.MemoryPressureEvent) -> NativeSystemConditions {
      var value = NativeSystemConditions(thermalState: 0, lowPowerMode: false)
      value.recordPressure(events)
      return value
    }
    Cache.$owner.withValue(Self.modelA) {
      #expect(cache.run("test.gelu", inputs: inputs, reference: Self.gelu).outcome == .qualified)
      for level: DispatchSource.MemoryPressureEvent in [.warning, .critical] {
        governor.record(conditions(level))
        #expect(cache.snapshot().entries.isEmpty && cache.snapshot().memoryPressure > 0)
        let refused = cache.run("test.gelu", inputs: inputs, reference: Self.gelu)
        #expect(refused.outcome == .fallback && refused.reason == "macOS reports memory pressure; no new graph is compiled.")
        governor.record(conditions(.normal))
        #expect(cache.run("test.gelu", inputs: inputs, reference: Self.gelu).outcome == .qualified)
      }
    }
    #expect(cache.snapshot().counters.released == 2)
  }

  /// A pressure event (or switching the cache off) while a key is being qualified drops that
  /// reservation: the request gets the reference output and nothing is stored, even when pressure has
  /// returned to normal before qualification finishes.
  @Test func pressureOrDisableDuringQualificationKeepsNothing() {
    let cache = Cache()
    let governor = EngineGovernor(observeSystem: false, graphCache: cache)
    let inputs = Self.inputs([2, 32], .float32)
    func conditions(_ events: DispatchSource.MemoryPressureEvent) -> NativeSystemConditions {
      var value = NativeSystemConditions(thermalState: 0, lowPowerMode: false)
      value.recordPressure(events)
      return value
    }
    func expectEmpty() {
      let snapshot = cache.snapshot()
      #expect(snapshot.entries.isEmpty && snapshot.pendingReservations == 0 && snapshot.reservedBytes == 0)
    }
    Cache.$owner.withValue(Self.modelA) {
      for (level, recovers) in [(DispatchSource.MemoryPressureEvent.warning, false), (.critical, false), (.warning, true)] {
        let event = conditions(level), normal = conditions(.normal)
        let pressured: @Sendable ([MLXArray]) -> [MLXArray] = { inputs in
          governor.record(event)
          if recovers { governor.record(normal) }
          return Self.gelu(inputs)
        }
        let result = cache.run("test.gelu", inputs: inputs, reference: pressured)
        #expect(result.outcome == .fallback && result.reason == "macOS reported memory pressure while this graph was qualified.")
        eval(result.outputs[0])
        #expect(result.outputs[0].allClose(Self.gelu(inputs)[0]).item(Bool.self))
        expectEmpty()
        governor.record(conditions(.normal))
      }
      let disabling: @Sendable ([MLXArray]) -> [MLXArray] = { inputs in
        cache.setEnabled(false)
        return Self.gelu(inputs)
      }
      let disabled = cache.run("test.gelu", inputs: inputs, reference: disabling)
      #expect(disabled.outcome == .fallback && disabled.reason == "Compiled graphs were turned off while this graph was qualified.")
      expectEmpty()
      cache.setEnabled(true)
      #expect(cache.run("test.gelu", inputs: inputs, reference: Self.gelu).outcome == .qualified)
    }
    #expect(cache.snapshot().counters.cancelled == 4)
  }

  /// The `compiledGraphs` load option, its preset field, saved-profile decoding and the test override.
  @Test func compiledGraphsIsAnOptInLoadOption() throws {
    func params(_ json: String) throws -> EngineControl.Params { try JSONDecoder().decode(EngineControl.Params.self, from: Data(json.utf8)) }
    #expect(try EngineControl.loadProfile(params(#"{"compiledGraphs":true}"#)).compiledGraphs == true)
    #expect(try EngineControl.loadProfile(params(#"{"compiledGraphs":false}"#)).compiledGraphs == nil)
    #expect(try EngineControl.loadProfile(params("{}")).compiledGraphs == nil)
    #expect(throws: CoreFailure.self) { try EngineControl.validatePresetLoad(params(#"{"preset":"fast","compiledGraphs":true}"#)) }
    let saved = try JSONDecoder().decode(NativeLoadProfile.self, from: Data(#"{"kvPrecision":"fp16"}"#.utf8))
    #expect(saved.compiledGraphs == nil)
    let roundTrip = try JSONDecoder().decode(NativeLoadProfile.self,
      from: JSONEncoder().encode(NativeLoadProfile(prefillChunk: 64).with { $0.compiledGraphs = true }))
    #expect(roundTrip.compiledGraphs == true)
    // Off unless a load asks; the process override wins either way.
    #expect(!Cache().allows(loadOption: false) && Cache().allows(loadOption: true))
    #expect(Cache(override: true).allows(loadOption: false) && !Cache(override: false).allows(loadOption: true))
    #expect(!Cache(override: false).isEnabled)
  }

  @Test func graphsRouteReportsTheSharedCache() async {
    #expect(EngineCacheAPI.route(for: "/orvlet/cache/graphs") == EngineCacheAPI.graphsRoute)
    #expect(EngineCacheAPI.readRoutes.contains(EngineCacheAPI.graphsRoute))
    let reply = await EngineCacheAPI.serve(method: "GET", path: "/orvlet/cache/graphs", route: EngineCacheAPI.graphsRoute,
      body: Data(), engine: nil, controls: EngineRequestControls())
    #expect(reply.status == 200)
    #expect(reply.body["object"] as? String == "orvlet.compiled_graph_cache")
    #expect(reply.body["counters"] is [String: Any] && reply.body["entries"] is [[String: Any]])
    let post = await EngineCacheAPI.serve(method: "POST", path: "/orvlet/cache/graphs", route: EngineCacheAPI.graphsRoute,
      body: Data(), engine: nil, controls: EngineRequestControls())
    #expect(post.status == 405)
  }
}

private extension NativeLoadProfile {
  func with(_ change: (inout Self) -> Void) -> Self { var copy = self; change(&copy); return copy }
}
