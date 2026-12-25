// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import XCTest
@testable import OrvletEngine

final class Flux2KleinScheduleRow1414Tests: XCTestCase {
  private let configuration: [String: Any] = [
    "_class_name": "FlowMatchEulerDiscreteScheduler",
    "use_dynamic_shifting": true,
    "time_shift_type": "exponential",
    "use_beta_sigmas": false,
    "use_exponential_sigmas": false,
    "use_karras_sigmas": false,
    "invert_sigmas": false,
    "stochastic_sampling": false,
  ]

  func testEmpiricalMuUsesTheKleinStepAndSequenceFormula() {
    let atTen = Flux2KleinScheduleRow1414.empiricalMu(imageSequenceLength: 4096, steps: 10)
    let atTwoHundred = Flux2KleinScheduleRow1414.empiricalMu(imageSequenceLength: 4096, steps: 200)
    XCTAssertEqual(atTen, 8.73809524e-05 * 4096 + 1.89833333, accuracy: 1e-12)
    XCTAssertEqual(atTwoHundred, 0.00016927 * 4096 + 0.45666666, accuracy: 1e-12)
  }

  func testScheduleIsMonotonicIncludesZeroAndUsesFloat32Values() throws {
    let schedule = try Flux2KleinScheduleRow1414(steps: 4, imageTokens: 4096, configuration: configuration)
    XCTAssertEqual(schedule.steps, 4)
    XCTAssertEqual(schedule.sigmas.last, 0)
    XCTAssertEqual(schedule.sigmas[0], 1, accuracy: 1e-6)
    XCTAssertEqual(schedule.sigmas.count, 5)
    for pair in zip(schedule.sigmas, schedule.sigmas.dropFirst()) {
      XCTAssertGreaterThanOrEqual(pair.0, pair.1)
    }
    XCTAssertGreaterThan(schedule.sigmas[3], 0)
  }

  func testScheduleRejectsUnsupportedSchedulerVariants() {
    var unsupported = configuration
    unsupported["time_shift_type"] = "linear"
    XCTAssertThrowsError(try Flux2KleinScheduleRow1414(steps: 4, imageTokens: 4096, configuration: unsupported))

    unsupported = configuration
    unsupported["use_karras_sigmas"] = true
    XCTAssertThrowsError(try Flux2KleinScheduleRow1414(steps: 4, imageTokens: 4096, configuration: unsupported))

    unsupported = configuration
    unsupported["use_beta_sigmas"] = "false"
    XCTAssertThrowsError(try Flux2KleinScheduleRow1414(steps: 4, imageTokens: 4096, configuration: unsupported))

    unsupported = configuration
    unsupported["time_shift_type"] = 1
    XCTAssertThrowsError(try Flux2KleinScheduleRow1414(steps: 4, imageTokens: 4096, configuration: unsupported))
  }

  func testScheduleRejectsInvalidStepAndTokenCounts() {
    XCTAssertThrowsError(try Flux2KleinScheduleRow1414(steps: 0, imageTokens: 4096, configuration: configuration))
    XCTAssertThrowsError(try Flux2KleinScheduleRow1414(steps: 4, imageTokens: 0, configuration: configuration))
    XCTAssertThrowsError(try Flux2KleinScheduleRow1414(steps: 51, imageTokens: 4096, configuration: configuration))
  }
}
