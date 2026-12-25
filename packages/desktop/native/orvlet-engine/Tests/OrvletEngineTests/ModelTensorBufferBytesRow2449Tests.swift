// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing

@testable import OrvletEngine

@Suite("Row 2449: tensor buffer memory is reported apart from cache and scratch")
struct ModelTensorBufferBytesRow2449Tests {
  @Test func mlxSplitsWeightsKVAndScratch() {
    let r = EngineStatus.tensorBufferBytes(weightsBytes: 100, hostBytes: nil, metalBytes: nil, mlxActiveBytes: 150, kvCacheBytes: 30)
    #expect(r.tensor == 100 && r.scratch == 20)
  }
  @Test func tensorBytesNeverExceedLiveMemory() {
    let r = EngineStatus.tensorBufferBytes(weightsBytes: 500, hostBytes: nil, metalBytes: nil, mlxActiveBytes: 200, kvCacheBytes: nil)
    #expect(r.tensor == 200 && r.scratch == 0)
  }
  @Test func ggufReportsAllocatedBuffers() {
    let r = EngineStatus.tensorBufferBytes(weightsBytes: 900, hostBytes: 10, metalBytes: 70, mlxActiveBytes: 0, kvCacheBytes: 5)
    #expect(r.tensor == 80 && r.scratch == 0)
  }
}
