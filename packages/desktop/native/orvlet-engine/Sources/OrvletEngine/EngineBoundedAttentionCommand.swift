// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Metal
import MLX
import Synchronization

/// `orvlet-engine attention-op`: the one-shot caller of `EngineBoundedAttention`. It validates the
/// requested shape before creating any array, generates seeded inputs, runs the operator, compares
/// it with MLX's fused attention (and optionally a float64 CPU reference), and prints one JSON
/// receipt with provenance, latency samples, memory and cancellation outcomes.
enum EngineBoundedAttentionCommand {
  static let usage = """
    usage: orvlet-engine attention-op --batch B --heads Hq --kv-heads Hkv --q-len Lq --kv-len Lk --head-dim D
      [--dtype float16|bfloat16|float32] [--causal] [--scale S] [--chunk-rows N] [--runs N] [--warmups N]
      [--seed N] [--cancel-after-chunks N] [--cpu-reference]
    """
  static let maximumRuns = 50
  static let maximumWarmups = 10
  /// The float64 CPU reference is only offered for small problems (B·Hq·Lq·Lk·D multiply-adds).
  static let maximumCPUReferenceWork = 1 << 28

  static let cancelRequested = Atomic<Bool>(false)

  struct Options: Equatable {
    var shape: EngineBoundedAttention.Shape
    var runs = 5
    var warmups = 1
    var seed: UInt64 = 0
    var cancelAfterChunks: Int?
    var cpuReference = false
  }

  struct RunSample: Codable, Equatable {
    let index: Int
    let status: String
    let chunksCompleted: Int
    let wallMilliseconds: Double
    let peakActiveBytes: Int
    let activeBytesAfter: Int
    let cacheBytesAfter: Int
  }

  struct Receipt: Codable {
    var object = "orvlet.bounded-attention.receipt"
    var operatorID = EngineBoundedAttention.operatorID
    var operatorVersion = EngineBoundedAttention.operatorVersion
    var kernelName = EngineBoundedAttention.kernelName
    var kernelSHA256 = EngineBoundedAttention.kernelSHA256
    var engineVersion = OrvletEngineMain.version
    var device: String
    var operatingSystem: String
    var mlxEnableTF32: String
    var shape: EngineBoundedAttention.Shape?
    var refused = false
    var message: String?
    var dispatches = 0
    var seed: UInt64 = 0
    var warmups = 0
    var cancelAfterChunks: Int?
    var runs: [RunSample] = []
    var medianMilliseconds: Double?
    var minimumMilliseconds: Double?
    var maximumMilliseconds: Double?
    var referenceMedianMilliseconds: Double?
    var mlxReference: EngineBoundedAttention.Comparison?
    var cpuReference: EngineBoundedAttention.Comparison?
    var activeBytesBeforeInputs = 0
    var inputBytes = 0
    var activeBytesWithInputs = 0
    var maximumActiveBytesAfterRun = 0
    var maximumPeakActiveBytes = 0
    var activeBytesAfterRelease = 0
    var cacheBytesAfterRelease = 0
  }

  static func parse(_ arguments: [String]) throws -> Options {
    var values: [String: String] = [:]
    var causal = false
    var cpuReference = false
    var index = 0
    let valued: Set<String> = [
      "--batch", "--heads", "--kv-heads", "--q-len", "--kv-len", "--head-dim", "--dtype", "--scale",
      "--chunk-rows", "--runs", "--warmups", "--seed", "--cancel-after-chunks",
    ]
    while index < arguments.count {
      let argument = arguments[index]
      if argument == "--causal" { causal = true; index += 1; continue }
      if argument == "--cpu-reference" { cpuReference = true; index += 1; continue }
      guard valued.contains(argument), index + 1 < arguments.count, values[argument] == nil else {
        throw EngineBoundedAttention.refused("unknown, repeated or incomplete argument \(argument).")
      }
      values[argument] = arguments[index + 1]
      index += 2
    }
    func integer(_ name: String, default fallback: Int? = nil) throws -> Int {
      guard let text = values[name] else {
        if let fallback { return fallback }
        throw EngineBoundedAttention.refused("\(name) is required.")
      }
      guard let value = Int(text) else { throw EngineBoundedAttention.refused("\(name) must be an integer.") }
      return value
    }
    var scale: Double?
    if let text = values["--scale"] {
      guard let value = Double(text) else { throw EngineBoundedAttention.refused("--scale must be a number.") }
      scale = value
    }
    let shape = EngineBoundedAttention.Shape(
      batch: try integer("--batch"), queryHeads: try integer("--heads"), keyValueHeads: try integer("--kv-heads"),
      queryLength: try integer("--q-len"), keyLength: try integer("--kv-len"), headDim: try integer("--head-dim"),
      dtype: values["--dtype"] ?? "float16", causal: causal, scale: scale,
      chunkRows: values["--chunk-rows"] == nil ? nil : try integer("--chunk-rows"))
    var options = Options(shape: shape)
    options.runs = try integer("--runs", default: 5)
    options.warmups = try integer("--warmups", default: 1)
    guard (1...maximumRuns).contains(options.runs), (0...maximumWarmups).contains(options.warmups) else {
      throw EngineBoundedAttention.refused("--runs must be 1 to \(maximumRuns) and --warmups 0 to \(maximumWarmups).")
    }
    let seed = try integer("--seed", default: 0)
    guard seed >= 0 else { throw EngineBoundedAttention.refused("--seed must not be negative.") }
    options.seed = UInt64(seed)
    if values["--cancel-after-chunks"] != nil {
      let chunks = try integer("--cancel-after-chunks")
      guard chunks >= 0 else { throw EngineBoundedAttention.refused("--cancel-after-chunks must not be negative.") }
      options.cancelAfterChunks = chunks
    }
    options.cpuReference = cpuReference
    if cpuReference {
      // Validate the bounded dimensions first, then multiply with overflow checks.
      try EngineBoundedAttention.validate(shape)
      var work = 1
      for factor in [shape.batch, shape.queryHeads, shape.queryLength, shape.keyLength, shape.headDim] {
        let (next, overflow) = work.multipliedReportingOverflow(by: factor)
        guard !overflow else { throw EngineBoundedAttention.refused("the --cpu-reference work size overflows.") }
        work = next
      }
      guard work <= maximumCPUReferenceWork else {
        throw EngineBoundedAttention.refused("--cpu-reference is limited to \(maximumCPUReferenceWork) multiply-adds.")
      }
    }
    return options
  }

  static func baseReceipt() -> Receipt {
    Receipt(
      device: MTLCreateSystemDefaultDevice()?.name ?? "unavailable",
      operatingSystem: ProcessInfo.processInfo.operatingSystemVersionString,
      mlxEnableTF32: ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] ?? "unset")
  }

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    var receipt = baseReceipt()
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    // A refused request may carry a non-finite --scale; record it as a string instead of failing.
    encoder.nonConformingFloatEncodingStrategy = .convertToString(
      positiveInfinity: "inf", negativeInfinity: "-inf", nan: "nan")
    /// Returns `status`, or 1 when the receipt cannot be encoded (reported on stderr, never silently).
    func emit(_ receipt: Receipt, status: Int32) -> Int32 {
      do {
        let data = try encoder.encode(receipt)
        write(String(decoding: data, as: UTF8.self))
        return status
      } catch {
        FileHandle.standardError.write(Data("orvlet-engine attention-op: could not encode the receipt: \(error)\n".utf8))
        return 1
      }
    }
    receipt.activeBytesBeforeInputs = Memory.activeMemory
    let dispatchesBefore = EngineBoundedAttention.dispatchCount
    let options: Options
    do {
      options = try parse(arguments)
      receipt.shape = options.shape
      try EngineBoundedAttention.validate(options.shape)
    } catch {
      receipt.refused = true
      receipt.message = (error as? CoreFailure)?.message ?? "\(error)"
      receipt.dispatches = EngineBoundedAttention.dispatchCount - dispatchesBefore
      receipt.activeBytesAfterRelease = Memory.activeMemory
      FileHandle.standardError.write(Data((usage + "\n").utf8))
      return emit(receipt, status: 2)
    }
    do {
      try execute(options, receipt: &receipt)
      receipt.dispatches = EngineBoundedAttention.dispatchCount - dispatchesBefore
      let completed = receipt.runs.allSatisfy { $0.status == "completed" }
      let accurate = (receipt.mlxReference?.withinTolerance ?? true) && (receipt.cpuReference?.withinTolerance ?? true)
      return emit(receipt, status: !accurate ? 1 : completed ? 0 : 130)
    } catch {
      receipt.message = (error as? CoreFailure)?.message ?? "\(error)"
      receipt.dispatches = EngineBoundedAttention.dispatchCount - dispatchesBefore
      return emit(receipt, status: 1)
    }
  }

  static func execute(_ options: Options, receipt: inout Receipt) throws {
    receipt.seed = options.seed
    receipt.warmups = options.warmups
    receipt.cancelAfterChunks = options.cancelAfterChunks
    try measure(options, receipt: &receipt)
    // Every array created by `measure` has been released with its frame.
    Stream.gpu.synchronize()
    Memory.clearCache()
    receipt.activeBytesAfterRelease = Memory.activeMemory
    receipt.cacheBytesAfterRelease = Memory.cacheMemory
  }

  /// Seeded standard-normal inputs in the requested dtype. Generation temporaries die with this frame.
  static func makeInputs(_ shape: EngineBoundedAttention.Shape, seed: UInt64) -> (MLXArray, MLXArray, MLXArray) {
    let dtype = EngineBoundedAttention.dtype(named: shape.dtype)!
    let parts = MLXRandom.split(key: MLXRandom.key(seed), into: 3)
    let queries = MLXRandom.normal(shape.queryShape, key: parts[0]).asType(dtype)
    let keys = MLXRandom.normal(shape.keyValueShape, key: parts[1]).asType(dtype)
    let values = MLXRandom.normal(shape.keyValueShape, key: parts[2]).asType(dtype)
    eval(queries, keys, values)
    return (queries, keys, values)
  }

  private static func measure(_ options: Options, receipt: inout Receipt) throws {
    let shape = options.shape
    let (queries, keys, values) = makeInputs(shape, seed: options.seed)
    Stream.gpu.synchronize()
    Memory.clearCache()
    receipt.inputBytes = queries.nbytes + keys.nbytes + values.nbytes
    receipt.activeBytesWithInputs = Memory.activeMemory

    for _ in 0..<options.warmups {
      _ = try EngineBoundedAttention.attention(queries: queries, keys: keys, values: values, shape: shape)
    }
    // Timed runs measure only the operator; accuracy is checked afterwards on a separate run.
    var samples: [Double] = []
    for index in 0..<options.runs {
      Memory.clearCache()
      Memory.peakMemory = 0
      var chunks = 0
      let cancelAfter = options.cancelAfterChunks
      let started = DispatchTime.now().uptimeNanoseconds
      var status = "completed"
      do {
        _ = try EngineBoundedAttention.attention(
          queries: queries, keys: keys, values: values, shape: shape,
          shouldCancel: { cancelRequested.load(ordering: .relaxed) || (cancelAfter.map { chunks >= $0 } ?? false) },
          progress: { chunks = $0.chunksCompleted })
      } catch let failure as CoreFailure where failure.code == "cancelled" {
        status = "cancelled"
      }
      let elapsed = Double(DispatchTime.now().uptimeNanoseconds - started) / 1e6
      let peak = Memory.peakMemory
      // Buffers are returned when their command buffers complete; wait for that before reading.
      Stream.gpu.synchronize()
      Memory.clearCache()
      let sample = RunSample(
        index: index, status: status, chunksCompleted: chunks, wallMilliseconds: elapsed,
        peakActiveBytes: peak, activeBytesAfter: Memory.activeMemory, cacheBytesAfter: Memory.cacheMemory)
      receipt.runs.append(sample)
      receipt.maximumActiveBytesAfterRun = max(receipt.maximumActiveBytesAfterRun, sample.activeBytesAfter)
      receipt.maximumPeakActiveBytes = max(receipt.maximumPeakActiveBytes, sample.peakActiveBytes)
      if status == "completed" { samples.append(elapsed) }
      if cancelRequested.load(ordering: .relaxed) { break }
    }
    guard !samples.isEmpty, !cancelRequested.load(ordering: .relaxed) else { return }
    let sorted = samples.sorted()
    receipt.medianMilliseconds = sorted[sorted.count / 2]
    receipt.minimumMilliseconds = sorted.first
    receipt.maximumMilliseconds = sorted.last
    try check(options, queries: queries, keys: keys, values: values, receipt: &receipt)
  }

  private static func check(_ options: Options, queries: MLXArray, keys: MLXArray, values: MLXArray,
    receipt: inout Receipt) throws {
    let shape = options.shape
    let output = try EngineBoundedAttention.attention(queries: queries, keys: keys, values: values, shape: shape)
    var referenceSamples: [Double] = []
    var expected: MLXArray?
    for _ in 0..<options.runs {
      let started = DispatchTime.now().uptimeNanoseconds
      expected = EngineBoundedAttention.reference(queries: queries, keys: keys, values: values, shape: shape)
      referenceSamples.append(Double(DispatchTime.now().uptimeNanoseconds - started) / 1e6)
    }
    receipt.referenceMedianMilliseconds = referenceSamples.sorted()[referenceSamples.count / 2]
    receipt.mlxReference = EngineBoundedAttention.compare(output, expected!, dtype: shape.dtype)
    if options.cpuReference {
      let cpu = cpuAttention(queries: queries, keys: keys, values: values, shape: shape)
      receipt.cpuReference = EngineBoundedAttention.compare(output, cpu, dtype: shape.dtype)
    }
  }

  /// An independent float64 CPU reference over the same (already rounded) inputs.
  static func cpuAttention(queries: MLXArray, keys: MLXArray, values: MLXArray, shape: EngineBoundedAttention.Shape) -> MLXArray {
    let q = queries.asType(.float32).asArray(Float.self)
    let k = keys.asType(.float32).asArray(Float.self)
    let v = values.asType(.float32).asArray(Float.self)
    let d = shape.headDim, lq = shape.queryLength, lk = shape.keyLength
    let group = shape.queryHeads / shape.keyValueHeads
    let scale = shape.resolvedScale
    var out = [Float](repeating: 0, count: q.count)
    var scores = [Double](repeating: 0, count: lk)
    for b in 0..<shape.batch {
      for h in 0..<shape.queryHeads {
        let kvBase = (b * shape.keyValueHeads + h / group) * lk * d
        for i in 0..<lq {
          let qBase = ((b * shape.queryHeads + h) * lq + i) * d
          let end = shape.causal ? i + (lk - lq) + 1 : lk
          var maximum = -Double.infinity
          for j in 0..<end {
            var dot = 0.0
            for c in 0..<d { dot += Double(q[qBase + c]) * Double(k[kvBase + j * d + c]) }
            scores[j] = dot * scale
            maximum = max(maximum, scores[j])
          }
          var total = 0.0
          for j in 0..<end { scores[j] = Foundation.exp(scores[j] - maximum); total += scores[j] }
          for c in 0..<d {
            var sum = 0.0
            for j in 0..<end { sum += scores[j] * Double(v[kvBase + j * d + c]) }
            out[qBase + c] = Float(sum / total)
          }
        }
      }
    }
    return MLXArray(out).reshaped(shape.queryShape)
  }
}
