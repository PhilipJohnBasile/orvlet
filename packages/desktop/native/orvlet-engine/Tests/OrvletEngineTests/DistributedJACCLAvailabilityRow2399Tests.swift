// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import Testing

/// Row 2399 probe: whether the pinned MLX runtime can form a JACCL group on this Mac. It prints the
/// availability of each backend so a receipt names what a direct Thunderbolt link would use; it does
/// not form a group (that needs a second Mac and RDMA enabled in Recovery).
@Suite struct DistributedJACCLAvailabilityRow2399Tests {
  @Test func reportsWhichDistributedBackendsTheRuntimeCanInstantiate() {
    let ring = MLXDistributed.isAvailable(.ring)
    let jaccl = MLXDistributed.isAvailable(.jaccl)
    print("ROW2399 backend ring available=\(ring) jaccl available=\(jaccl)")
    #expect(ring, "the TCP ring backend is what the shipped tensor-parallel path uses")
  }
}
