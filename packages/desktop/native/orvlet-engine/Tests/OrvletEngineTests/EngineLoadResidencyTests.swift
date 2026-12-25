// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// A slot's own pin and idle time from a control `load` or a loading request's `ttl`
/// (specs/orvlet-engine-runtime-parity.md, "Residency set at load or by a request").
@Suite struct EngineLoadResidencyTests {
  private func params(_ json: String) throws -> EngineControl.Params? {
    try EngineControl.parseRequest(Data(#"{"type":"request","id":"1","method":"load","params":\#(json)}"#.utf8)).params
  }

  @Test func controlLoadCarriesResidency() throws {
    let residency = try EngineControl.loadResidency(try params(#"{"model":"m","keepLoaded":true,"idleUnloadSeconds":120}"#))
    #expect(residency == EngineSlotResidency(keepLoaded: true, idleUnloadSeconds: 120))
    #expect(try EngineControl.loadResidency(try params(#"{"model":"m"}"#)) == EngineSlotResidency())
    #expect(throws: CoreFailure.self) { try EngineControl.loadResidency(try params(#"{"model":"m","idleUnloadSeconds":86401}"#)) }
    #expect(throws: CoreFailure.self) { try EngineControl.loadResidency(try params(#"{"model":"m","idleUnloadSeconds":-1}"#)) }
  }

  @Test func presetLoadNamesOnlyThePreset() throws {
    #expect(try EngineControl.validatePresetLoad(try params(#"{"model":"m"}"#)) == nil)
    #expect(try EngineControl.validatePresetLoad(try params(#"{"preset":"fast","keepLoaded":true,"idleUnloadSeconds":5}"#)) == "fast")
    for other in [#""model":"m""#, #""contextTokens":8192"#, #""kvBits":8"#, #""draftModel":"d""#, #""parallel":2"#,
      #""flashAttention":"on""#, #""prefillChunk":256"#, #""adapter":"a""#] {
      #expect(throws: CoreFailure.self) { try EngineControl.validatePresetLoad(try params(#"{"preset":"fast",\#(other)}"#)) }
    }
    #expect(throws: CoreFailure.self) { try EngineControl.validatePresetLoad(try params(#"{"preset":""}"#)) }
    #expect(throws: CoreFailure.self) {
      try EngineControl.validatePresetLoad(try params(#"{"preset":"\#(String(repeating: "a", count: 65))"}"#))
    }
  }

  @Test func idleSecondsPrecedence() {
    // Pinned by the preset or the slot: no idle limit.
    #expect(EngineModelSlots.idleSeconds(presetKeepLoaded: true, presetSeconds: 30, slot: .init(idleUnloadSeconds: 5), engineDefault: 900) == 0)
    #expect(EngineModelSlots.idleSeconds(presetKeepLoaded: false, presetSeconds: 30, slot: .init(keepLoaded: true), engineDefault: 900) == 0)
    // The slot's own seconds win over the preset's and the engine default.
    #expect(EngineModelSlots.idleSeconds(presetKeepLoaded: false, presetSeconds: 30, slot: .init(idleUnloadSeconds: 5), engineDefault: 900) == 5)
    #expect(EngineModelSlots.idleSeconds(presetKeepLoaded: false, presetSeconds: 30, slot: .init(), engineDefault: 900) == 30)
    #expect(EngineModelSlots.idleSeconds(presetKeepLoaded: false, presetSeconds: nil, slot: nil, engineDefault: 900) == 900)
    // An explicit keepLoaded: false on the slot does not unpin a preset pin.
    // (Plain values, not `!call(.init(...))`: swift-testing's expansion of that form records `()`.)
    let unpinnedSlot = EngineSlotResidency(keepLoaded: false)
    let presetPinned = EngineModelSlots.isPinned(presetKeepLoaded: true, slot: unpinnedSlot)
    let slotOnly = EngineModelSlots.isPinned(presetKeepLoaded: false, slot: unpinnedSlot)
    #expect(presetPinned == true)
    #expect(slotOnly == false)
    #expect(EngineModelSlots.isPinned(presetKeepLoaded: false, slot: EngineSlotResidency(keepLoaded: true)) == true)
  }

  @Test func residencyMergesOnlyNamedFields() {
    let current = EngineSlotResidency(keepLoaded: true, idleUnloadSeconds: 60)
    #expect(current.merging(.init(idleUnloadSeconds: 10)) == EngineSlotResidency(keepLoaded: true, idleUnloadSeconds: 10))
    #expect(current.merging(.init(keepLoaded: false)) == EngineSlotResidency(keepLoaded: false, idleUnloadSeconds: 60))
    #expect(current.merging(.init()) == current)
  }

  @Test func residentSlotEncodingOmitsAbsentFields() throws {
    let slot = EngineResidentSlot(id: "m", name: "M", format: "mlx", alias: nil, sizeBytes: 1, contextTokens: nil,
      selected: true, keepLoaded: false, idleUnloadSeconds: 0, expiresAt: nil, busy: false)
    let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(slot)) as? [String: Any]
    #expect(object?["expiresAt"] == nil)
    #expect(object?["alias"] == nil)
    #expect(object?["selected"] as? Bool == true)
  }
}
