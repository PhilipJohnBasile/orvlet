// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

#if canImport(Metal)
import Darwin
import Foundation
import Metal
import Synchronization

@available(macOS 26.0, *)
final class EngineMetal4ReadPass {
  private let queue: any MTL4CommandQueue
  private let allocator: any MTL4CommandAllocator
  private let commands: any MTL4CommandBuffer
  private let arguments: any MTL4ArgumentTable
  private let residency: any MTLResidencySet
  private let buffers: [any MTLBuffer]

  init?(device: any MTLDevice, data: any MTLBuffer, output: any MTLBuffer, count: UInt32) {
    guard device.supportsFamily(.metal4), let queue = device.makeMTL4CommandQueue(),
      let allocator = device.makeCommandAllocator(), let commands = device.makeCommandBuffer(),
      let constants = device.makeBuffer(length: MemoryLayout<UInt32>.size, options: .storageModeShared)
    else { return nil }
    constants.contents().storeBytes(of: count, as: UInt32.self)
    let descriptor = MTL4ArgumentTableDescriptor()
    descriptor.maxBufferBindCount = 3
    guard let arguments = try? device.makeArgumentTable(descriptor: descriptor),
      let residency = try? device.makeResidencySet(descriptor: MTLResidencySetDescriptor()) else { return nil }
    let buffers = [data, output, constants]
    for (index, buffer) in buffers.enumerated() {
      arguments.setAddress(buffer.gpuAddress, index: index)
      residency.addAllocation(buffer)
    }
    residency.commit()
    self.queue = queue
    self.allocator = allocator
    self.commands = commands
    self.arguments = arguments
    self.residency = residency
    self.buffers = buffers
  }

  /// Serial use. Feedback marks completion before another pass can reset the allocator.
  func run(pipeline: any MTLComputePipelineState, grid: MTLSize, group: MTLSize) -> Double? {
    allocator.reset()
    commands.beginCommandBuffer(allocator: allocator)
    commands.useResidencySet(residency)
    guard let encoder = commands.makeComputeCommandEncoder() else {
      commands.endCommandBuffer()
      return nil
    }
    encoder.setComputePipelineState(pipeline)
    encoder.setArgumentTable(arguments)
    encoder.dispatchThreads(threadsPerGrid: grid, threadsPerThreadgroup: group)
    encoder.endEncoding()
    commands.endCommandBuffer()

    let options = MTL4CommitOptions()
    let elapsed = Mutex<Double?>(nil)
    let complete = DispatchSemaphore(value: 0)
    options.addFeedbackHandler { feedback in
      if feedback.error == nil {
        elapsed.withLock { $0 = feedback.gpuEndTime - feedback.gpuStartTime }
      }
      complete.signal()
    }
    queue.commit([commands], options: options)
    complete.wait()
    return withExtendedLifetime(buffers) { elapsed.withLock { $0 } }
  }
}

/// Reads one bounded range of an immutable local regular file into a newly allocated shared GPU buffer.
final class EngineGPUBufferFileLoader: @unchecked Sendable {
  static let maximumReadBytes = 64 << 20
  static let defaultMaxConcurrentLoads = 8
  static let maxConcurrentLoadsRange = 4...16

  enum Backend: Equatable { case metalIO, posix }
  enum Failure: Error { case invalidRange, openFailed, allocationFailed, shortRead }

  private let device: any MTLDevice
  private let queue: (any MTLIOCommandQueue)?
  let maxConcurrentLoads: Int

  static func resolvePreferMetalIO(
    environment: [String: String] = ProcessInfo.processInfo.environment,
    defaultPreferMetalIO: Bool = AppleSiliconHardwareProfile.defaultPreferMetalIO
  ) -> Bool {
    AppleSiliconHardwareProfile.resolvePreferMetalIO(
      environment: environment,
      defaultPreferMetalIO: defaultPreferMetalIO
    )
  }

  init(
    device: any MTLDevice,
    preferMetalIO: Bool = EngineGPUBufferFileLoader.resolvePreferMetalIO(),
    maxConcurrentLoads: Int = EngineGPUBufferFileLoader.defaultMaxConcurrentLoads
  ) {
    self.device = device
    let boundedDepth = min(max(maxConcurrentLoads, Self.maxConcurrentLoadsRange.lowerBound),
      Self.maxConcurrentLoadsRange.upperBound)
    self.maxConcurrentLoads = boundedDepth
    if preferMetalIO {
      let descriptor = MTLIOCommandQueueDescriptor()
      descriptor.type = .concurrent
      descriptor.maxCommandBufferCount = boundedDepth
      queue = try? device.makeIOCommandQueue(descriptor: descriptor)
    } else {
      queue = nil
    }
  }

  var hasMetalIO: Bool { queue != nil }

  func load(from url: URL, offset: Int, count: Int) throws -> (buffer: any MTLBuffer, backend: Backend) {
    guard url.isFileURL, offset >= 0, (1...Self.maximumReadBytes).contains(count) else { throw Failure.invalidRange }
    let fd = open(url.path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW)
    guard fd >= 0 else { throw Failure.openFailed }
    defer { close(fd) }
    var file = stat()
    guard fstat(fd, &file) == 0, file.st_mode & S_IFMT == S_IFREG,
      Int64(offset) <= file.st_size, Int64(count) <= file.st_size - Int64(offset) else { throw Failure.invalidRange }
    guard let buffer = device.makeBuffer(length: count, options: .storageModeShared) else { throw Failure.allocationFailed }

    if let queue, let handle = try? device.makeIOFileHandle(url: url) {
      let command = queue.makeCommandBuffer()
      command.load(buffer, offset: 0, size: count, sourceHandle: handle, sourceHandleOffset: offset)
      command.commit()
      command.waitUntilCompleted()
      var current = stat()
      if command.status == .complete, lstat(url.path, &current) == 0,
        current.st_dev == file.st_dev, current.st_ino == file.st_ino {
        return (buffer, .metalIO)
      }
    }

    var done = 0
    while done < count {
      let read = pread(fd, buffer.contents() + done, count - done, off_t(offset + done))
      if read < 0 && errno == EINTR { continue }
      guard read > 0 else { throw Failure.shortRead }
      done += read
    }
    return (buffer, .posix)
  }
}
#endif
