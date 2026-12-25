// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The shared parser and public identifier contract for llama.cpp-style LoRA selection.
@Suite struct EngineLoraAdaptersAPITests {
  @Test func parsesAndOrdersRequestOrGlobalScaleArrays() throws {
    let body = try JSONSerialization.data(withJSONObject: [
      ["id": 41, "scale": -0.5], ["id": 7, "scale": 1.25], ["id": 12, "scale": 0],
    ])
    #expect(try EngineLoraAdaptersAPI.parse(body: body, field: "adapters") == [
      EngineLoraAdapterScale(id: 7, scale: 1.25),
      EngineLoraAdapterScale(id: 12, scale: 0),
      EngineLoraAdapterScale(id: 41, scale: -0.5),
    ])
    #expect(try EngineLoraAdaptersAPI.parse(try JSONSerialization.jsonObject(with: body)) == [
      EngineLoraAdapterScale(id: 7, scale: 1.25),
      EngineLoraAdapterScale(id: 12, scale: 0),
      EngineLoraAdapterScale(id: 41, scale: -0.5),
    ])
  }

  @Test func distinguishesOmittedSelectionFromAnExplicitEmptyArray() throws {
    #expect(try EngineLoraAdaptersAPI.requestSelection(in: [:]) == nil)
    #expect(try EngineLoraAdaptersAPI.requestSelection(in: ["lora": [Any]()]) == [])
    #expect(throws: (any Error).self) { try EngineLoraAdaptersAPI.requestSelection(in: ["lora": NSNull()]) }
  }

  @Test func rejectsMalformedOrUnsafeScaleLists() throws {
    for value: Any in [
      NSNull(), "not-an-array", ["id": 1, "scale": 1],
      [["id": true, "scale": 1]], [["id": 1.5, "scale": 1]],
      [["id": 1, "scale": true]], [["id": 1, "scale": 4.01]],
      [["id": -1, "scale": 1]], [["id": 1, "scale": 1, "path": "elsewhere"]],
      [["id": 1, "scale": 1], ["id": 1, "scale": 0]],
      (0..<5).map { ["id": $0, "scale": 1] as [String: Any] },
      (0..<513).map { ["id": $0, "scale": 0] as [String: Any] },
    ] {
      #expect(throws: (any Error).self) { try EngineLoraAdaptersAPI.parse(value) }
    }
  }

  @Test func publicIDsAreDeterministicAndDoNotDependOnEnumerationOrder() throws {
    let ids = ["adapter-a", "adapter-b", "adapter-c"]
    let forward = try EngineLoraAdaptersAPI.idMap(for: ids)
    let reversed = try EngineLoraAdaptersAPI.idMap(for: ids.reversed())
    #expect(forward == reversed)
    #expect(Set(forward.values) == Set(ids))
    #expect(forward.keys.allSatisfy { (0...Int(Int32.max)).contains($0) })
    #expect(throws: (any Error).self) {
      try EngineLoraAdaptersAPI.idMap(for: ["adapter-a", "adapter-b"], publicID: { _ in 17 })
    }
  }

  @Test func resolvesOnlyCatalogIDsAndDropsZeroScaleMembers() throws {
    let map = try EngineLoraAdaptersAPI.idMap(for: ["adapter-a", "adapter-b"])
    let a = try #require(map.first(where: { $0.value == "adapter-a" })?.key)
    let b = try #require(map.first(where: { $0.value == "adapter-b" })?.key)
    #expect(try EngineLoraAdaptersAPI.weights(for: [
      .init(id: b, scale: 0), .init(id: a, scale: -0.25),
    ], in: map) == [.init(id: "adapter-a", weight: -0.25)])
    #expect(try EngineLoraAdaptersAPI.weights(for: [], in: map) == [])
    #expect(throws: (any Error).self) { try EngineLoraAdaptersAPI.weights(for: [.init(id: 99, scale: 0)], in: map) }
  }
}
