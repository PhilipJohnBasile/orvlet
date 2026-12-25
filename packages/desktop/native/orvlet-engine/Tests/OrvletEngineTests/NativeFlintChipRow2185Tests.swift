// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Unverified-chip fallback (specs/orvlet-engine-flint-chip-row-2185.md).
@Suite(.serialized) struct NativeFlintChipRow2185Tests {
  init() { MetalLibraryAnchor.register }

  @Test func aVerifiedChipSkipsTheCheck() throws {
    let model = try NativeFlintPrefillRows2176And2179Tests.smallModel()
    let known = try #require(NativeFlintChipCheck.verifiedArchitectures.first)
    #expect(try model.verifyChipParity(chip: known) == .verifiedChip(known))
  }

  @Test func anUnverifiedChipWhoseFastPathsAgreeKeepsThem() throws {
    let model = try NativeFlintPrefillRows2176And2179Tests.smallModel()
    guard case .checkedAndKept(let chip, let difference) = try model.verifyChipParity(chip: "applegpu_g99x") else {
      Issue.record("the fast paths agree with the native ones on this chip"); return
    }
    #expect(chip == "applegpu_g99x" && difference <= NativeFlintChipCheck.tolerance)
    #expect(model.quantizesFullAttentionKV && model.options.bandedWindowPrefill && !model.options.explicitFullMask)
    #expect(model.options.bandedMinimumQueries == 2048 && model.options.bandBlock == 512, "the check restores the tuning it borrowed")
  }

  @Test func anUnverifiedChipWhoseFastPathsDifferFallsBackToTheNativePaths() throws {
    let model = try NativeFlintPrefillRows2176And2179Tests.smallModel()
    guard case .fellBack(let chip, let difference) = try model.verifyChipParity(chip: "applegpu_g99x", injectFault: true) else {
      Issue.record("a damaged fast path must be detected"); return
    }
    #expect(chip == "applegpu_g99x" && difference > NativeFlintChipCheck.tolerance)
    #expect(!model.quantizesFullAttentionKV && !model.options.bandedWindowPrefill && !model.options.explicitFullMask)
    let cache = try model.newCache(parameters: nil)
    #expect(!cache.contains { $0 is NativeFlintMixedKVCache }, "the native paths use ordinary caches")
  }

  @Test func aChipWhoseNativePathIsNotFiniteIsRefusedByName() throws {
    let model = try NativeFlintPrefillRows2176And2179Tests.smallModel()
    var broken: [String: MLXArray] = [:]
    for (key, value) in model.parameters().flattened() where key.hasSuffix("norm.weight") && key.hasPrefix("model.norm") {
      broken[key] = MLXArray.full(value.shape, values: MLXArray(Float.nan))
    }
    try model.update(parameters: ModuleParameters.unflattened(broken), verify: [])
    do {
      _ = try model.verifyChipParity(chip: "applegpu_g99x")
      Issue.record("non-finite logits must refuse the load")
    } catch let failure as CoreFailure {
      #expect(failure.code == "unsupported_chip" && failure.message.contains("applegpu_g99x"), "\(failure.message)")
    }
  }

  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func thisChipIsVerifiedAndAForcedCheckPassesOnTheRealWeights() async throws {
    let directory = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let architecture = GPU.deviceInfo().architecture
    #expect(NativeFlintChipCheck.verifiedArchitectures.contains(architecture), "add \(architecture) to the verified list after running the Flint suites on it")
    let outcome: NativeFlintChipCheck.Outcome = try await container.perform { context in
      try #require(context.model as? NativeFlintModel).verifyChipParity(force: true)
    }
    print("FLINT_CHIP \(architecture): \(outcome)")
    guard case .checkedAndKept(_, let difference) = outcome else { Issue.record("\(outcome)"); return }
    #expect(difference <= NativeFlintChipCheck.tolerance)
  }
}
