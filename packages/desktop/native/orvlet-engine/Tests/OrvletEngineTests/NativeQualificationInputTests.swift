// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import XCTest
@testable import OrvletEngine

final class NativeQualificationInputTests: XCTestCase {
  func testLiteralOrderAndDuplicatesSurviveValidation() throws {
    XCTAssertEqual(try NativeQualificationInput.validated([17, 17, 3], maxTokens: 128), [17, 17, 3])
  }
  func testInputAndOutputBoundsRefuseRatherThanTruncate() {
    for ids in [[], [-1], [Int(Int32.max) + 1], Array(repeating: 1, count: 32769)] {
      XCTAssertThrowsError(try NativeQualificationInput.validated(ids, maxTokens: 128))
    }
    for count in [0, 4097] { XCTAssertThrowsError(try NativeQualificationInput.validated([1], maxTokens: count)) }
  }
  func testVocabularyAndEntireAllowanceAreMandatory() throws {
    try NativeQualificationInput.validateRuntime([1, 2], maxTokens: 2, contextTokens: 4, vocabularySize: 3, serial: true, capture: true)
    XCTAssertThrowsError(try NativeQualificationInput.validateRuntime([1, 3], maxTokens: 2, contextTokens: 4, vocabularySize: 3, serial: true, capture: true))
    XCTAssertThrowsError(try NativeQualificationInput.validateRuntime([1, 2], maxTokens: 3, contextTokens: 4, vocabularySize: 3, serial: true, capture: true))
  }
  func testUnsupportedRouteOrUnknownVocabularyRefuses() {
    for (serial, capture, vocabulary) in [(false, true, Optional(3)), (true, false, Optional(3)), (true, true, nil), (true, true, Optional(0))] {
      XCTAssertThrowsError(try NativeQualificationInput.validateRuntime([1], maxTokens: 1, contextTokens: 4096, vocabularySize: vocabulary, serial: serial, capture: capture))
    }
  }
  func testSingleLiteralCellRequiresExplicitCaptureAndExactSettings() throws {
    var value = EngineBenchmark.Settings();value.qualificationInputTokenIDs = [1, 2];value.promptTokens = 2;value.runs = 1;value.qualificationTokenIDs = true
    XCTAssertEqual(try value.validated(), value)
    var changed=value;changed.qualificationTokenIDs=false;XCTAssertThrowsError(try changed.validated())
    changed=value;changed.runs=2;XCTAssertThrowsError(try changed.validated())
    changed=value;changed.followUp=true;XCTAssertThrowsError(try changed.validated())
    changed=value;changed.promptTokens=3;XCTAssertThrowsError(try changed.validated())
  }
  func testActualControlJSONPreservesIntegerArrayAndRefusesMalformedTypes() throws {
    let request = try EngineControl.parseRequest(Data(#"{"type":"request","id":"cell","method":"benchmark","params":{"qualificationTokenIDs":true,"qualificationInputTokenIDs":[17,17,3],"runs":1}}"#.utf8))
    XCTAssertEqual(request.params?.qualificationInputTokenIDs, [17, 17, 3])
    for array in ["[1.25]", "[true]", "[\"1\"]", "{}"] {
      let json = "{\"type\":\"request\",\"id\":\"cell\",\"method\":\"benchmark\",\"params\":{\"qualificationInputTokenIDs\":" + array + "}}"
      XCTAssertThrowsError(try EngineControl.parseRequest(Data(json.utf8)))
    }
  }
  func testOrdinaryDefaultsAndHTTPNeverAdmitLiteralInput() throws {
    XCTAssertNil(EngineBenchmark.Settings().qualificationInputTokenIDs)
    let data=Data(#"{"messages":[{"role":"user","content":"hi"}],"max_tokens":4,"qualificationInputTokenIDs":[17],"qualificationTokenIDs":true}"#.utf8)
    for anthropic in [false,true] { let request=try LocalAPIRequest(body:data,anthropic:anthropic).inference;XCTAssertNil(request.qualificationInputTokenIDs);XCTAssertFalse(request.qualificationTokenIDsRequested) }
  }
  func testReceiptEncodingKeepsLiteralInputAndOutputDistinctAndOmittedByDefault() throws {
    var run=EngineBenchmark.Run(promptTokens:3,cachedTokens:0,outputTokens:2,timeToFirstTokenMs:1,promptTokensPerSecond:3,generationTokensPerSecond:2,durationMs:2)
    let ordinary=try XCTUnwrap(JSONSerialization.jsonObject(with:JSONEncoder().encode(run)) as? [String:Any]);XCTAssertNil(ordinary["qualificationInputTokenIDs"]);XCTAssertNil(ordinary["inputTokenIdentityScope"])
    run.qualificationInputTokenIDs=[17,17,3];run.qualificationTokenIDs=[7,9];run.inputTokenIdentityScope="literal_input_token_ids_no_template";run.tokenIdentityScope="emitted_nonterminal_token_ids"
    XCTAssertEqual(try JSONDecoder().decode(EngineBenchmark.Run.self,from:JSONEncoder().encode(run)),run)
  }
}
