// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/// Pure admission policy; the native expert owners retain model and training state.
enum NativeMoEPrefillPackingPolicy {
  enum Layout { case residentJANGH, glm5NextSwitch }

  static func admits(
    layout: Layout, enabled: Bool, training: Bool, gpu: Bool,
    tokens: Int, routes: Int, width: Int, payloadBits: Int, uint32Indices: Bool
  ) -> Bool {
    guard enabled, !training, gpu, uint32Indices,
      (2...32768).contains(tokens), (1...16).contains(routes),
      (32...16384).contains(width), width.isMultiple(of: 32),
      payloadBits == 16 || payloadBits == 32,
      layout != .residentJANGH || payloadBits == 32
    else { return false }
    let pairs = tokens.multipliedReportingOverflow(by: routes)
    guard !pairs.overflow, (64...524288).contains(pairs.partialValue) else { return false }
    let elements = pairs.partialValue.multipliedReportingOverflow(by: width)
    return !elements.overflow && elements.partialValue <= Int(Int32.max)
  }
}
