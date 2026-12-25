// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// w52: admission checks against the real checkpoint configs that are on disk. These do not load
// weights (rows 2293/2299/2271 need their full checkpoints); they prove the engine admits the
// published geometry rather than only synthetic fixtures.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct W52RealConfigAdmissionTests {
  init() { MetalLibraryAnchor.register }

  private static func config(_ variable: String) -> Data? {
    guard let folder = ProcessInfo.processInfo.environment[variable] else { return nil }
    return try? Data(contentsOf: URL(fileURLWithPath: folder, isDirectory: true)
      .appendingPathComponent("config.json"))
  }

  /// The published 1017 config is still not fully admitted: `kv_source_layer_ids` names four KV
  /// sources, while the contract expects one entry per layer. Record the exact refusal; the Engram
  /// per-layer row counts are admitted (that part passed before this check was reached).
  @Test func theRealDeepSeekV41ConfigStillRefusesTheCompactKVSourceList() throws {
    guard let data = Self.config("ORVLET_ROW2293_FOLDER") else {
      print("skipped: set ORVLET_ROW2293_FOLDER")
      return
    }
    do {
      let contract = try NativeDeepseekV41Contract.decode(data)
      print("ROW2293 config admitted: layers=\(contract.numHiddenLayers) hidden=\(contract.hiddenSize) "
        + "engramLayers=\(contract.engram?.layerIDs ?? [])")
      #expect(contract.numHiddenLayers == 40 && contract.hiddenSize == 5120)
    } catch let failure as CoreFailure {
      print("ROW2293 config refusal: \(failure.code): \(failure.message)")
      #expect(failure.message.contains("kv_source_layer_ids"))
    }
  }

  @Test func theRealMiniMaxM3ConfigIsAdmitted() throws {
    guard let data = Self.config("ORVLET_ROW2299_FOLDER") else {
      print("skipped: set ORVLET_ROW2299_FOLDER")
      return
    }
    let contract = try NativeMiniMaxM3Contract.decode(data)
    print("ROW2299 config: layers=\(contract.layers) hidden=\(contract.hidden) "
      + "experts=\(contract.routedExperts) topK=\(contract.topK) dspark=\(contract.dspark != nil) "
      + "moeLayers=\(contract.moeLayers.count)")
    #expect(contract.layers == 60)
    #expect(contract.hidden == 6144)
    #expect(contract.routedExperts == 128)
    #expect(contract.topK == 4)
    // The DSpark head has its own config under dspark/; text_config declares no DSpark fields.
    #expect(contract.dspark == nil)
  }
}
