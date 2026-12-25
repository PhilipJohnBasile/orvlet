// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 1708 (specs/orvlet-engine-mlx-upstream-fixes-row-1708.md): two upstream MLX fixes carried in
/// the pinned MLX 1f8e74e as reviewed local patches.
/// - ml-explore/mlx PR 3922: the sorted-RHS affine NAX `gather_qmm` kernel narrowed the remaining
///   row count to `short` before clamping, so above 32,768 rows early tiles left rows unwritten.
/// - ml-explore/mlx PR 4453: assigning over the last reference to one output of a multi-output
///   primitive (copy/move assignment, `overwrite_descriptor`) never broke the sibling cycle, so the
///   outputs' buffers leaked. MLX Swift reaches that path through `mlx_array_set`.
/// The model cycle needs `ORVLET_ENGINE_TEST_MODEL_HOME` holding
/// mlx-community/OLMoE-1B-7B-0125-Instruct-4bit (it prints a skip line otherwise).
@Suite(.serialized) struct MLXUpstreamFixesRow1708Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)
  static let moeModel = "mlx-community/OLMoE-1B-7B-0125-Instruct-4bit"

  /// The upstream regression: E=16 experts, N=K=64, group 32, 4-bit, float16, rows sorted by expert,
  /// against a float32 `gather_mm` over the dequantized weights. Two allocator poison values make an
  /// unwritten row visible whatever the allocator hands back.
  @Test(arguments: [32767, 32768, 32769, 32832])
  func sortedGatherQMMAbove32KRowsMatchesFloat32(rows: Int) {
    let experts = 16, outputs = 64, reduction = 64, groupSize = 32
    let weight = (MLXRandom.normal([experts, outputs, reduction], key: MLXRandom.key(3922)) * 0.1).asType(.float16)
    let (packed, scales, biases) = quantized(weight, groupSize: groupSize, bits: 4)
    let dequantizedWeight = dequantized(packed, scales: scales, biases: biases, groupSize: groupSize, bits: 4)
    let x = (MLXRandom.normal([rows, 1, reduction], key: MLXRandom.key(3923)) * 0.1).asType(.float16)
    let indices = (MLXArray(0 ..< Int32(rows)) * Int32(experts) / Int32(rows)).asType(.uint32)
    let reference = gatherMM(x.asType(.float32), dequantizedWeight.swappedAxes(-1, -2).asType(.float32),
      rhsIndices: indices, sortedIndices: true)
    eval(reference)
    Stream.gpu.synchronize()
    var worst: Float = 0
    for poison in [Float(-31), 47] {
      do {
        let fill = full(reference.shape, values: poison, type: Float16.self)
        eval(fill)
        Stream.gpu.synchronize()
      }
      let y = gatherQuantizedMM(x, packed, scales: scales, biases: biases, rhsIndices: indices, transpose: true,
        groupSize: groupSize, bits: 4, sortedIndices: true)
      let error = abs(y.asType(.float32) - reference).max().item(Float.self)
      worst = max(worst, error.isFinite ? error : .infinity)
    }
    print("[row 1708 gather_qmm] M=\(rows) max|err| \(worst) device \(GPU.deviceInfo().architecture)")
    #expect(worst < 0.05, "sorted gather_qmm at M=\(rows) differs from float32 by \(worst)")
  }

  /// PR 4453's assignment seam through the MLX Swift API: both outputs of an unevaluated `split` are
  /// replaced by `mlx_array_set` (MLXArray._updateInternal) while they are the last references to the
  /// pair. Unpatched, the pair's sibling cycle keeps the primitive and its evaluated 64 MB input alive.
  @Test func assigningOverSplitOutputsReleasesTheirInput() {
    Memory.clearCache()
    let baseline = Memory.activeMemory
    let bytes = 64 << 20
    let replacement = MLXArray.zeros([1])
    eval(replacement)
    for round in 0 ..< 8 {
      var parts: [MLXArray] = []
      do {
        let source = MLXRandom.uniform(0 ..< 1, [2, bytes / 8], key: MLXRandom.key(UInt64(4453 + round)))
        eval(source)
        parts = split(source, parts: 2, axis: 0)
      }
      parts[0]._updateInternal(replacement)
      parts[1]._updateInternal(replacement)
      parts.removeAll()
    }
    Memory.clearCache()
    let after = Memory.activeMemory
    print("[row 1708 siblings] active before \(baseline) after \(after) bytes")
    #expect(after - baseline < bytes / 2, "split outputs replaced by assignment leaked \(after - baseline) bytes")
  }

  /// Twenty load / answer / unload cycles of one quantized MoE model through the Engine's model host.
  /// After each unload (and a cache clear) MLX active memory is back within 1% of the pre-load baseline.
  @Test func loadUnloadCyclesReturnActiveMemoryToBaseline() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skip: set ORVLET_ENGINE_TEST_MODEL_HOME with \(Self.moeModel)"); return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.modelsDirectory = URL(fileURLWithPath: home).appendingPathComponent(".orvlet/models").path
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let listed = await host.models(refresh: true)
    guard let model = listed.first(where: {
      $0.kind == "chat" && $0.id.contains("OLMoE-1B-7B-0125-Instruct-4bit")
    })?.id else {
      print("skip: \(Self.moeModel) is not in \(home): \(listed.filter { $0.id.lowercased().contains("olmoe") }.map { "\($0.id) \($0.kind)" })"); return
    }
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    Memory.clearCache()
    let baseline = Memory.activeMemory
    var samples: [Int] = []
    var loadedPeak = 0
    for cycle in 1 ... 20 {
      _ = try await host.load(model)
      let body: [String: Any] = ["model": model, "temperature": 0, "max_tokens": 8,
        "messages": [["role": "user", "content": "Name one planet."]]]
      let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
      #expect(reply.status == 200, "cycle \(cycle): \(String(decoding: reply.body.prefix(300), as: UTF8.self))")
      loadedPeak = max(loadedPeak, Memory.activeMemory)
      _ = try await host.unload()
      Memory.clearCache()
      samples.append(Memory.activeMemory)
    }
    await host.shutdown()
    let worst = samples.max() ?? 0
    // The baseline is near zero (nothing resident), so 1% alone is meaningless: allow 1% of the
    // baseline or 1 MiB, whichever is larger. The model itself is 3.9 GB, so 1 MiB is 0.03% of a leak-free cycle.
    let limit = max(Double(baseline) * 1.01, Double(baseline) + 1_048_576)
    print("[row 1708 cycles] baseline \(baseline) loaded \(loadedPeak) after-unload \(samples) worst \(worst) limit \(Int(limit))")
    if let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ROW1708_EXPORT"] {
      let report: [String: Any] = ["model": model, "baselineActiveBytes": baseline, "loadedActiveBytes": loadedPeak,
        "afterUnloadActiveBytes": samples, "cycles": samples.count, "limitBytes": Int(limit),
        "device": GPU.deviceInfo().architecture, "passed": Double(worst) <= limit]
      try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
        .write(to: URL(fileURLWithPath: path))
    }
    #expect(loadedPeak > baseline, "the model was resident during each cycle")
    #expect(Double(worst) <= limit, "active memory after unload \(worst) exceeds baseline \(baseline) by more than 1%")
  }
}
