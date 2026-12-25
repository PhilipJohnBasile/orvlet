// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Metal
import ObjectiveC

/// Test-only measurement of the compute dispatches the process issues to the GPU (row 1582).
///
/// Metal GPU trace documents cannot be produced in the SwiftPM test helper (row 1212), so this counts at
/// the Metal API instead: it replaces `dispatchThreads:threadsPerThreadgroup:` and
/// `dispatchThreadgroups:threadsPerThreadgroup:` on the concrete compute-encoder class that the system
/// Metal device vends, which is the class MLX encodes through. Every compute dispatch MLX issues goes
/// through one of those two selectors, so the count is the number of kernel launches the GPU executes,
/// measured on the live process rather than read from source. It also records the GPU busy time of every
/// command buffer committed while counting (`gpuEndTime - gpuStartTime`), which is measured by the GPU.
///
/// The counter is process-global and not reentrant; use it from the serialized suite only.
final class MetalDispatchCounter: @unchecked Sendable {
  static let shared = MetalDispatchCounter()

  struct Reading: Equatable {
    var dispatches = 0
    var commandBuffers = 0
    /// Summed `gpuEndTime - gpuStartTime` of completed command buffers, seconds.
    var gpuSeconds = 0.0
    /// Dispatches per pipeline-state debug name; unnamed pipelines are grouped as "unnamed".
    var byKernel: [String: Int] = [:]
  }

  private let lock = NSLock()
  private var reading = Reading()
  private var counting = false
  private var pending = 0
  private(set) var installed = false
  private(set) var failure: String?

  private typealias DispatchThreadsFunction = @convention(c) (AnyObject, Selector, MTLSize, MTLSize) -> Void
  private typealias SetPipelineFunction = @convention(c) (AnyObject, Selector, AnyObject) -> Void
  private typealias CommitFunction = @convention(c) (AnyObject, Selector) -> Void

  private var originalDispatchThreads: DispatchThreadsFunction?
  private var originalDispatchGroups: DispatchThreadsFunction?
  private var originalSetPipeline: SetPipelineFunction?
  private var originalCommit: CommitFunction?
  private var currentKernel: [ObjectIdentifier: String] = [:]

  /// Replaces the encoder and command-buffer methods once. Returns false (with `failure`) when the
  /// system does not expose them in the expected form.
  @discardableResult func install() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if installed { return true }
    guard let device = MTLCreateSystemDefaultDevice(), let queue = device.makeCommandQueue(),
      let buffer = queue.makeCommandBuffer(), let encoder = buffer.makeComputeCommandEncoder()
    else { failure = "no Metal device"; return false }
    defer {
      encoder.endEncoding()
    }
    guard let encoderClass = object_getClass(encoder), let bufferClass = object_getClass(buffer) else {
      failure = "no encoder class"; return false
    }

    let threadsSelector = sel_registerName("dispatchThreads:threadsPerThreadgroup:")
    let groupsSelector = sel_registerName("dispatchThreadgroups:threadsPerThreadgroup:")
    let pipelineSelector = sel_registerName("setComputePipelineState:")
    let commitSelector = sel_registerName("commit")
    guard let threadsMethod = class_getInstanceMethod(encoderClass, threadsSelector),
      let groupsMethod = class_getInstanceMethod(encoderClass, groupsSelector),
      let pipelineMethod = class_getInstanceMethod(encoderClass, pipelineSelector),
      let commitMethod = class_getInstanceMethod(bufferClass, commitSelector)
    else { failure = "selectors missing on \(String(cString: class_getName(encoderClass)))"; return false }

    originalDispatchThreads = unsafeBitCast(method_getImplementation(threadsMethod), to: DispatchThreadsFunction.self)
    originalDispatchGroups = unsafeBitCast(method_getImplementation(groupsMethod), to: DispatchThreadsFunction.self)
    originalSetPipeline = unsafeBitCast(method_getImplementation(pipelineMethod), to: SetPipelineFunction.self)
    originalCommit = unsafeBitCast(method_getImplementation(commitMethod), to: CommitFunction.self)

    let threadsBlock: @convention(block) (AnyObject, MTLSize, MTLSize) -> Void = { [unowned self] object, a, b in
      self.record(encoder: object)
      self.originalDispatchThreads?(object, threadsSelector, a, b)
    }
    let groupsBlock: @convention(block) (AnyObject, MTLSize, MTLSize) -> Void = { [unowned self] object, a, b in
      self.record(encoder: object)
      self.originalDispatchGroups?(object, groupsSelector, a, b)
    }
    let pipelineBlock: @convention(block) (AnyObject, AnyObject) -> Void = { [unowned self] object, state in
      self.note(encoder: object, pipeline: state)
      self.originalSetPipeline?(object, pipelineSelector, state)
    }
    let commitBlock: @convention(block) (AnyObject) -> Void = { [unowned self] object in
      self.watch(commandBuffer: object)
      self.originalCommit?(object, commitSelector)
    }
    method_setImplementation(threadsMethod, imp_implementationWithBlock(threadsBlock))
    method_setImplementation(groupsMethod, imp_implementationWithBlock(groupsBlock))
    method_setImplementation(pipelineMethod, imp_implementationWithBlock(pipelineBlock))
    method_setImplementation(commitMethod, imp_implementationWithBlock(commitBlock))
    installed = true
    return true
  }

  private func record(encoder: AnyObject) {
    lock.lock()
    defer { lock.unlock() }
    guard counting else { return }
    reading.dispatches += 1
    reading.byKernel[currentKernel[ObjectIdentifier(encoder)] ?? "unnamed", default: 0] += 1
  }

  private func note(encoder: AnyObject, pipeline: AnyObject) {
    var name = "unnamed"
    if let state = pipeline as? MTLComputePipelineState {
      // The function name is not exposed on the state; the debug description carries the label MLX gave.
      let text = String(describing: state)
      if let range = text.range(of: "label = "), let end = text[range.upperBound...].firstIndex(of: "\n") {
        name = String(text[range.upperBound..<end])
      } else if let range = text.range(of: "Function name: ") {
        name = String(text[range.upperBound...].prefix { !$0.isNewline })
      }
    }
    lock.lock()
    currentKernel[ObjectIdentifier(encoder)] = name
    lock.unlock()
  }

  private func watch(commandBuffer: AnyObject) {
    lock.lock()
    let active = counting
    if active { pending += 1; reading.commandBuffers += 1 }
    lock.unlock()
    guard active, let buffer = commandBuffer as? MTLCommandBuffer else { return }
    buffer.addCompletedHandler { [unowned self] completed in
      self.lock.lock()
      self.reading.gpuSeconds += max(0, completed.gpuEndTime - completed.gpuStartTime)
      self.pending -= 1
      self.lock.unlock()
    }
  }

  /// Runs `body`, which must evaluate its arrays (e.g. with `eval`), and returns what the GPU ran for it.
  func measure(_ body: () throws -> Void) rethrows -> Reading {
    lock.lock()
    reading = Reading()
    pending = 0
    counting = true
    lock.unlock()
    defer {
      lock.lock()
      counting = false
      lock.unlock()
    }
    try body()
    // Completed handlers run after the GPU finishes; wait briefly for the last one.
    let deadline = Date().addingTimeInterval(5)
    while Date() < deadline {
      lock.lock()
      let done = pending <= 0
      lock.unlock()
      if done { break }
      Thread.sleep(forTimeInterval: 0.001)
    }
    lock.lock()
    defer { lock.unlock() }
    return reading
  }
}
