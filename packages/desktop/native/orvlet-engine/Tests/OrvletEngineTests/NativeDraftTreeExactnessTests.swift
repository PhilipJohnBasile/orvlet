// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

/// The exact verify width of draft trees (specs/orvlet-engine-dynamic-draft-trees.md, "Exact verification").
struct NativeDraftTreeExactnessTests {
  @Test func exactRowsFollowThePinnedMLXKernelLimits() {
    #expect(NativeDraftTreeExactness.exactRows(architecture: "applegpu_g17s") == 8)
    #expect(NativeDraftTreeExactness.exactRows(architecture: "applegpu_g16p") == 8)
    #expect(NativeDraftTreeExactness.exactRows(architecture: "applegpu_g14d") == 8)
    #expect(NativeDraftTreeExactness.exactRows(architecture: "applegpu_g13g") == 5)
    #expect(NativeDraftTreeExactness.exactRows(architecture: "Unknown") == 8)
  }
}
