// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import XCTest
@testable import OrvletEngine

final class NativeKVPrecisionObservationTests: XCTestCase {
  func testMixedFloatingTypesRemainExplicit() {
    let layer = NativeKVPrecisionObservation.Layer(index: 0, keyDType: "bfloat16", valueDType: "float16", offset: 1024)
    let value = NativeKVPrecisionObservation.make(layers: [layer], outputTokens: 128)
    XCTAssertEqual(value?.layers, [layer])
    XCTAssertEqual(value?.scope, "completed_serial_mlx_full_attention")
  }
  func testAbsentUnsupportedOrInvalidEvidenceCannotQualify() {
    XCTAssertNil(NativeKVPrecisionObservation.make(layers: [], outputTokens: 128))
    for layer in [
      NativeKVPrecisionObservation.Layer(index: 0, keyDType: "uint32", valueDType: "bfloat16", offset: 1024),
      NativeKVPrecisionObservation.Layer(index: 0, keyDType: "float16", valueDType: "float16", offset: 0),
      NativeKVPrecisionObservation.Layer(index: 1, keyDType: "float16", valueDType: "float16", offset: 1024)
    ] { XCTAssertNil(NativeKVPrecisionObservation.make(layers: [layer], outputTokens: 128)) }
    let layer = NativeKVPrecisionObservation.Layer(index: 0, keyDType: "float16", valueDType: "float16", offset: 1024)
    XCTAssertNil(NativeKVPrecisionObservation.make(layers: [layer], outputTokens: 0))
  }

  private func observation(_ offset: Int) -> NativeKVPrecisionObservation {
    NativeKVPrecisionObservation.make(layers: [.init(index: 0, keyDType: "float16",
      valueDType: "float16", offset: offset)], outputTokens: 128)!
  }

  func testNewAttemptInvalidatesSameModelObservationAndCapturedStatusRevision() {
    var state = NativeKVPrecisionObservationState()
    let old = state.begin()
    state.record(observation(1024), expectedRevision: old)
    XCTAssertNotNil(state.matching(expectedRevision: old))
    let current = state.begin()
    XCTAssertNotEqual(current, old)
    XCTAssertNil(state.observation)
    XCTAssertNil(state.matching(expectedRevision: old))
    state.record(observation(2048), expectedRevision: current)
    XCTAssertEqual(state.matching(expectedRevision: current)?.layers.first?.offset, 2048)
    XCTAssertNil(state.matching(expectedRevision: old))
  }

  func testOldCallbackAndOldFailureCannotPublishOrClearNewAttempt() {
    var state = NativeKVPrecisionObservationState()
    let old = state.begin()
    let current = state.begin()
    state.record(observation(2048), expectedRevision: current)
    state.record(observation(1024), expectedRevision: old)
    state.clear(expectedRevision: old)
    XCTAssertEqual(state.revision, current)
    XCTAssertEqual(state.observation?.layers.first?.offset, 2048)
  }

  func testCurrentFailureInvalidatesSnapshotAndLateSuccess() {
    var state = NativeKVPrecisionObservationState()
    let current = state.begin()
    state.record(observation(1024), expectedRevision: current)
    state.clear(expectedRevision: current)
    XCTAssertNotEqual(state.revision, current)
    state.record(observation(2048), expectedRevision: current)
    XCTAssertNil(state.observation)
    XCTAssertNil(state.matching(expectedRevision: current))
  }

  func testUnsupportedCompletedAttemptRetainsNil() {
    var state = NativeKVPrecisionObservationState()
    let current = state.begin()
    state.record(observation(1024), expectedRevision: current)
    state.record(nil, expectedRevision: current)
    XCTAssertNil(state.matching(expectedRevision: current))
  }

}
