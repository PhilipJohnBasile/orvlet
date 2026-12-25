// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
#if canImport(Metal)
import Metal
#endif

/// A measured sustained DRAM read bandwidth of this Mac: every core reads its slice of a buffer far
/// larger than any cache; the best of several passes is the ceiling.
enum EngineMemoryBandwidth {
  struct Result: Codable, Sendable, Equatable {
    let sustainedReadGBps: Double
    let bufferBytes: Int
    let passes: Int
    let threads: Int
    let method: String
  }

  static func gbps(bytes: Int, seconds: Double) -> Double? {
    guard seconds > 0, seconds.isFinite, bytes > 0 else { return nil }
    return Double(bytes) / seconds / 1e9
  }

  /// The GPU's own sustained read (decode runs on the GPU): a grid-stride kernel sums a 1 GiB buffer; the best pass.
  static func measureGPU(bufferBytes: Int = 1 << 30, passes: Int = 8,
    preferMetal4: Bool = ProcessInfo.processInfo.environment["ORVLET_ENGINE_METAL4_BANDWIDTH"] == "1",
    verifyOutput: Bool = false) -> Result? {
    #if canImport(Metal)
    guard bufferBytes >= 16, passes > 0, let count = UInt32(exactly: bufferBytes / 16),
      let device = MTLCreateSystemDefaultDevice(), bufferBytes <= device.maxBufferLength else { return nil }
    let source = """
      #include <metal_stdlib>
      using namespace metal;
      kernel void read_sum(device const uint4 *data [[buffer(0)]], device uint *out [[buffer(1)]],
        constant uint &count [[buffer(2)]], uint id [[thread_position_in_grid]], uint size [[threads_per_grid]]) {
        uint4 acc = uint4(0);
        for (uint i = id; i < count; i += size) { acc += data[i]; }
        out[id] = acc.x + acc.y + acc.z + acc.w;
      }
      """
    guard let library = try? device.makeLibrary(source: source, options: nil),
      let function = library.makeFunction(name: "read_sum"),
      let pipeline = try? device.makeComputePipelineState(function: function) else { return nil }
    let bytes = Int(count) * 16
    let threads = pipeline.maxTotalThreadsPerThreadgroup
    let grid = threads * 1024
    guard let data = device.makeBuffer(length: bytes, options: .storageModeShared),
      let out = device.makeBuffer(length: grid * 4, options: .storageModeShared) else { return nil }
    memset(data.contents(), 1, bytes)
    let gridSize = MTLSize(width: grid, height: 1, depth: 1)
    let groupSize = MTLSize(width: threads, height: 1, depth: 1)
    func measurePasses(method: String, requireEveryPass: Bool = false, pass: () -> Double?) -> Result? {
      var best = 0.0
      for _ in 0..<passes {
        guard let seconds = pass(), let rate = gbps(bytes: bytes, seconds: seconds) else {
          if requireEveryPass { return nil }
          continue
        }
        best = max(best, rate)
      }
      guard best > 0 else { return nil }
      if verifyOutput {
        let words = out.contents().assumingMemoryBound(to: UInt32.self)
        for index in 0..<grid {
          let reads = index < Int(count) ? 1 + (Int(count) - 1 - index) / grid : 0
          guard words[index] == UInt32(reads) &* 0x04040404 else { return nil }
        }
      }
      return Result(sustainedReadGBps: best, bufferBytes: bytes, passes: passes, threads: grid,
        method: "\(method) grid-stride uint4 read kernel over \(bytes) bytes, best of \(passes) passes (GPU)")
    }

    if preferMetal4, #available(macOS 26.0, *),
      let metal4 = EngineMetal4ReadPass(device: device, data: data, output: out, count: count),
      let measurement = measurePasses(method: "Metal 4", requireEveryPass: true, pass: {
        metal4.run(pipeline: pipeline, grid: gridSize, group: groupSize)
      }) {
      return measurement
    }
    guard let queue = device.makeCommandQueue() else { return nil }
    return measurePasses(method: "Metal") {
      guard let commands = queue.makeCommandBuffer(), let encoder = commands.makeComputeCommandEncoder() else { return nil }
      var elements = count
      encoder.setComputePipelineState(pipeline)
      encoder.setBuffer(data, offset: 0, index: 0)
      encoder.setBuffer(out, offset: 0, index: 1)
      encoder.setBytes(&elements, length: 4, index: 2)
      encoder.dispatchThreads(gridSize, threadsPerThreadgroup: groupSize)
      encoder.endEncoding()
      commands.commit()
      commands.waitUntilCompleted()
      return commands.status == .completed ? commands.gpuEndTime - commands.gpuStartTime : nil
    }
    #else
    return nil
    #endif
  }

  /// The GPU figure when Metal is available, else the CPU multi-thread read.
  static func measureSustained() -> Result? { measureGPU() ?? measure() }

  static func measure(bufferBytes requested: Int = 1 << 30, passes: Int = 8) -> Result? {
    let threads = max(1, ProcessInfo.processInfo.activeProcessorCount)
    let words = (requested / 8 / threads) * threads
    guard words > 0, passes > 0 else { return nil }
    let buffer = UnsafeMutablePointer<UInt64>.allocate(capacity: words)
    defer { buffer.deallocate() }
    let slice = words / threads
    DispatchQueue.concurrentPerform(iterations: threads) { index in
      let base = buffer + index * slice
      for i in 0..<slice { base[i] = UInt64(truncatingIfNeeded: i &+ index) }
    }
    var best = 0.0
    let sums = UnsafeMutablePointer<UInt64>.allocate(capacity: threads)
    defer { sums.deallocate() }
    for _ in 0..<passes {
      let started = ContinuousClock.now
      DispatchQueue.concurrentPerform(iterations: threads) { index in
        let base = buffer + index * slice
        var a: UInt64 = 0, b: UInt64 = 0, c: UInt64 = 0, d: UInt64 = 0
        var i = 0
        while i + 4 <= slice {
          a = a &+ base[i]; b = b &+ base[i + 1]; c = c &+ base[i + 2]; d = d &+ base[i + 3]
          i += 4
        }
        sums[index] = a &+ b &+ c &+ d
      }
      let elapsed = started.duration(to: .now).components
      let seconds = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
      if let rate = gbps(bytes: slice * threads * 8, seconds: seconds) { best = max(best, rate) }
    }
    guard best > 0 else { return nil }
    return Result(sustainedReadGBps: best, bufferBytes: slice * threads * 8, passes: passes, threads: threads,
      method: "multi-thread sequential UInt64 read, best of \(passes) passes")
  }
}
