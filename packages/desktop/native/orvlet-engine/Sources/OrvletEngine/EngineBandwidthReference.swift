// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Metal

/// The controlled reference read (specs/orvlet-engine-effective-bandwidth-v153-row-1110.md,
/// "Controlled reference workload"). A Metal compute kernel reads a private buffer of known size
/// once per run; each run is timed with its command buffer's GPU start and end timestamps. The result
/// is what that workload achieved on this Mac: a measurement of the workload, not a hardware counter
/// and not a statement about the bus traffic of decode.
enum EngineBandwidthReference {
  struct Measurement: Codable, Sendable, Equatable {
    /// Unix seconds.
    let measuredAt: Double
    /// `metal-read-kernel`.
    let method: String
    let bufferBytes: UInt64
    /// Timed runs; the warm-up runs are not included.
    let runs: Int
    /// Buffer bytes ÷ GPU seconds, median and best of the timed runs (10⁹ bytes per second).
    let medianGBps: Double
    let bestGBps: Double
    let medianGpuSeconds: Double
    /// `MTLDevice.name`.
    let device: String
  }

  static let method = "metal-read-kernel"
  static let warmupRuns = 2
  static let timedRuns = 5
  static let maximumBufferBytes: UInt64 = 1 << 30
  static let minimumBufferBytes: UInt64 = 256 << 20
  static let threadgroups = 2048
  /// The kernel writes one 4-byte word per thread.
  static let sinkBytes = UInt64(threadgroups * 1024 * 4)

  /// 1 GiB, or a sixteenth of the recommended working set when that is smaller; at least 256 MiB,
  /// in whole 64 KiB units.
  static func bufferBytes(recommendedWorkingSet: UInt64) -> UInt64 {
    let chosen = min(maximumBufferBytes, max(minimumBufferBytes, recommendedWorkingSet / 16))
    return chosen & ~UInt64(0xFFFF)
  }

  static let kernelName = "orvlet_reference_read"
  static let source = """
    #include <metal_stdlib>
    using namespace metal;
    kernel void orvlet_reference_read(device const uint4 *source [[buffer(0)]],
                                      device uint *sink [[buffer(1)]],
                                      constant uint &count [[buffer(2)]],
                                      uint index [[thread_position_in_grid]],
                                      uint threads [[threads_per_grid]]) {
      uint4 accumulator = uint4(0);
      for (uint element = index; element < count; element += threads) {
        accumulator ^= source[element];
      }
      sink[index] = accumulator.x ^ accumulator.y ^ accumulator.z ^ accumulator.w;
    }
    """

  static func failure(_ message: String) -> CoreFailure {
    CoreFailure(code: "provider_failure", message: "The reference read could not run: \(message)")
  }

  /// Runs the workload on `device`. Synchronous; call it off the actor that owns the turn.
  static func measure(device: MTLDevice, bufferBytes: UInt64, warmups: Int = warmupRuns, runs: Int = timedRuns,
    now: () -> Date = Date.init) throws -> Measurement {
    guard bufferBytes >= 16, bufferBytes % 16 == 0, bufferBytes / 16 <= UInt64(UInt32.max), runs > 0, warmups >= 0 else {
      throw failure("the buffer size is not a whole number of 16-byte loads.")
    }
    let library: MTLLibrary
    do { library = try device.makeLibrary(source: source, options: nil) } catch {
      throw failure("Metal could not compile the kernel (\(error.localizedDescription)).")
    }
    guard let function = library.makeFunction(name: kernelName) else { throw failure("the kernel is missing.") }
    let pipeline: MTLComputePipelineState
    do { pipeline = try device.makeComputePipelineState(function: function) } catch {
      throw failure("Metal could not prepare the kernel (\(error.localizedDescription)).")
    }
    let groupWidth = min(pipeline.maxTotalThreadsPerThreadgroup, 1024)
    let gridWidth = groupWidth * threadgroups
    guard let queue = device.makeCommandQueue(),
      let sourceBuffer = device.makeBuffer(length: Int(bufferBytes), options: .storageModePrivate),
      let sinkBuffer = device.makeBuffer(length: gridWidth * 4, options: .storageModePrivate)
    else { throw failure("Metal could not allocate its buffers.") }
    queue.label = "orvlet.reference-read"

    // Touch every page once so no timed run pays for first use.
    guard let fill = queue.makeCommandBuffer(), let blit = fill.makeBlitCommandEncoder() else {
      throw failure("Metal could not encode the buffer fill.")
    }
    blit.fill(buffer: sourceBuffer, range: 0..<Int(bufferBytes), value: 0xA5)
    blit.endEncoding()
    fill.commit()
    fill.waitUntilCompleted()
    if let error = fill.error { throw failure("the buffer fill failed (\(error.localizedDescription)).") }

    var count = UInt32(bufferBytes / 16)
    var seconds: [Double] = []
    for run in 0..<(warmups + runs) {
      guard let buffer = queue.makeCommandBuffer(), let encoder = buffer.makeComputeCommandEncoder() else {
        throw failure("Metal could not encode a run.")
      }
      encoder.setComputePipelineState(pipeline)
      encoder.setBuffer(sourceBuffer, offset: 0, index: 0)
      encoder.setBuffer(sinkBuffer, offset: 0, index: 1)
      encoder.setBytes(&count, length: MemoryLayout<UInt32>.size, index: 2)
      encoder.dispatchThreads(MTLSize(width: gridWidth, height: 1, depth: 1),
        threadsPerThreadgroup: MTLSize(width: groupWidth, height: 1, depth: 1))
      encoder.endEncoding()
      buffer.commit()
      buffer.waitUntilCompleted()
      if let error = buffer.error { throw failure("a run failed (\(error.localizedDescription)).") }
      let gpuSeconds = buffer.gpuEndTime - buffer.gpuStartTime
      guard buffer.gpuStartTime > 0, gpuSeconds > 0, gpuSeconds.isFinite else {
        throw failure("Metal reported no GPU time for a run.")
      }
      if run >= warmups { seconds.append(gpuSeconds) }
    }
    let rates = seconds.map { Double(bufferBytes) / $0 / 1e9 }.sorted()
    let sortedSeconds = seconds.sorted()
    let medianGBps = round(median(rates), places: 3)
    let bestGBps = round(rates.last ?? 0, places: 3)
    let medianGpuSeconds = round(median(sortedSeconds), places: 9)
    guard medianGBps > 0, bestGBps >= medianGBps, medianGpuSeconds > 0 else {
      throw failure("the runs produced no measurable throughput.")
    }
    return Measurement(
      measuredAt: (now().timeIntervalSince1970 * 1000).rounded() / 1000, method: method, bufferBytes: bufferBytes,
      runs: runs, medianGBps: medianGBps, bestGBps: bestGBps, medianGpuSeconds: medianGpuSeconds,
      device: device.name.isEmpty ? "Metal device" : device.name)
  }

  static func median(_ sorted: [Double]) -> Double {
    guard !sorted.isEmpty else { return 0 }
    let middle = sorted.count / 2
    return sorted.count % 2 == 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
  }

  static func round(_ value: Double, places: Int) -> Double {
    let scale = pow(10, Double(places))
    return (value * scale).rounded() / scale
  }
}

/// The last reference read of this engine process; in memory only.
final class EngineBandwidthReferenceStore: @unchecked Sendable {
  static let shared = EngineBandwidthReferenceStore()
  private let lock = NSLock()
  private var value: EngineBandwidthReference.Measurement?

  var last: EngineBandwidthReference.Measurement? { lock.withLock { value } }
  func record(_ measurement: EngineBandwidthReference.Measurement) { lock.withLock { value = measurement } }
}

/// `orvlet-engine bandwidth-reference`: the same workload once, without the control channel. Prints
/// one JSON receipt.
enum EngineBandwidthReferenceCommand {
  static let usage = "usage: orvlet-engine bandwidth-reference"

  static func run(_ arguments: [String], write: (String) -> Void) -> Int32 {
    if arguments == ["--help"] || arguments == ["-h"] {
      write(usage)
      return 0
    }
    guard arguments.isEmpty else {
      try? FileHandle.standardError.write(contentsOf: Data("orvlet-engine bandwidth-reference: takes no options.\n\(usage)\n".utf8))
      return 2
    }
    do {
      guard let device = EngineSystemMemory.device else {
        throw CoreFailure(code: "unavailable_capability", message: "This Mac has no Metal device.")
      }
      let bytes = EngineBandwidthReference.bufferBytes(recommendedWorkingSet: device.recommendedMaxWorkingSetSize)
      var estimate = NativeMemoryEstimate()
      estimate.scratchBytes = bytes + EngineBandwidthReference.sinkBytes
      let lease = try EngineGovernor(observeSystem: false).reserveModelMemory(estimate, job: "bandwidth reference")
      let measurement = try withExtendedLifetime(lease) {
        try EngineBandwidthReference.measure(device: device, bufferBytes: bytes)
      }
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
      var object = (try JSONSerialization.jsonObject(with: try encoder.encode(measurement))) as? [String: Any] ?? [:]
      object["object"] = "orvlet.bandwidth-reference"
      object["chip"] = EngineBandwidthEstimate.chipName ?? NSNull()
      object["gpuCores"] = EngineBandwidthEstimate.gpuCoreCount ?? NSNull()
      object["gpuCounterSets"] = EngineBandwidthEstimate.metalCounterSets ?? NSNull()
      object["label"] = "Reference read throughput of a controlled Metal workload; not a hardware counter."
      let data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
      write(String(decoding: data, as: UTF8.self))
      return 0
    } catch {
      try? FileHandle.standardError.write(contentsOf:
        Data("orvlet-engine bandwidth-reference: \(LocalModelServer.message(for: error))\n".utf8))
      return 1
    }
  }
}
