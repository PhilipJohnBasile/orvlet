// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Metal
import Testing
@testable import OrvletEngine

@Suite struct WaveB4HardwareTests {
  @Test func placementAndExclusiveHandoff() {
    func report(_ devices: [String?]) -> CoreMLComputePlanReportRow1122 {
      .summarize(modelStructure: "program", usages: devices.map { .init(preferred: $0, supported: []) })
    }
    #expect(report(["cpu", "neuralEngine"]).qualifiesForConcurrentANE)
    #expect(!report(["cpu"]).qualifiesForConcurrentANE)
    #expect(!report(["neuralEngine", "gpu"]).qualifiesForConcurrentANE)
    #expect(!report(["neuralEngine", nil]).qualifiesForConcurrentANE)
    var permit = ANEUtilityTurn()
    let idleRelease = permit.deferExclusiveRelease()
    let admitted = permit.tryEnter()
    let second = permit.tryEnter()
    let deferred = permit.deferExclusiveRelease()
    let releaseAfterDrain = permit.leave()
    let reused = permit.tryEnter()
    let releaseBeforeChatFinishes = permit.leave()
    #expect(!idleRelease && admitted && !second && deferred && releaseAfterDrain && reused && !releaseBeforeChatFinishes)
  }

  @Test func overlapRespectsGovernorPressureAndCapacity() throws {
    let scratch: UInt64 = 16 << 20
    let governor = EngineGovernor(observeSystem: false, systemAvailable: { scratch },
      graphCache: EngineCompiledGraphCache(enabled: false))
    do {
      let lease = try #require(ANEUtilityTurn.reserve(governor: governor, scratchBytes: scratch))
      #expect(governor.reservedBytes == scratch)
      withExtendedLifetime(lease) {}
    }
    #expect(governor.reservedBytes == 0)
    #expect(ANEUtilityTurn.reserve(governor: governor, scratchBytes: scratch + 1) == nil)
    for pressure in [UInt32(1), 2] {
      governor.record(.init(memoryPressure: pressure, thermalState: 0, lowPowerMode: false))
      #expect(ANEUtilityTurn.reserve(governor: governor, scratchBytes: scratch) == nil)
    }
  }

  @Test func metal4MatchesConventionalKernel() throws {
    let device = try #require(MTLCreateSystemDefaultDevice())
    guard #available(macOS 26.0, *), device.supportsFamily(.metal4) else { return }
    let bytes = (17 << 20) + 48
    let conventional = try #require(EngineMemoryBandwidth.measureGPU(bufferBytes: bytes, passes: 2,
      preferMetal4: false, verifyOutput: true))
    let metal4 = try #require(EngineMemoryBandwidth.measureGPU(bufferBytes: bytes, passes: 2,
      preferMetal4: true, verifyOutput: true))
    #expect(metal4.method.hasPrefix("Metal 4 "))
    #expect(metal4.bufferBytes == conventional.bufferBytes)
    #expect(metal4.threads == conventional.threads)
  }

  @Test func metalIOReadsSameBytesAsPOSIX() throws {
    let device = try #require(MTLCreateSystemDefaultDevice())
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    let bytes = Data((0..<65_536).map { UInt8(truncatingIfNeeded: $0 ^ ($0 >> 8) ^ ($0 >> 16)) })
    try bytes.write(to: url)
    let offset = 16_384, count = 32_768
    let ordinary = EngineGPUBufferFileLoader(device: device, preferMetalIO: false)
    let reference = try ordinary.load(from: url, offset: offset, count: count)
    #expect(reference.backend == .posix)
    let fast = EngineGPUBufferFileLoader(device: device, preferMetalIO: true)
    if device.supportsFamily(.apple7) { try #require(fast.hasMetalIO) }
    let candidate = try fast.load(from: url, offset: offset, count: count)
    #expect(candidate.backend == (fast.hasMetalIO ? .metalIO : .posix))
    #expect(Data(bytes: reference.buffer.contents(), count: count) == bytes.subdata(in: offset..<(offset + count)))
    #expect(Data(bytes: candidate.buffer.contents(), count: count) == Data(bytes: reference.buffer.contents(), count: count))
    #expect(throws: EngineGPUBufferFileLoader.Failure.self) {
      try fast.load(from: url, offset: bytes.count - 1, count: 2)
    }
  }
}
