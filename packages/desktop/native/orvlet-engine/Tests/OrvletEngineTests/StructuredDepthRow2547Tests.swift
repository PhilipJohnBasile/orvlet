// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2547: a grammar whose nesting or recursion exceeds the fixed depth is refused with a clear error, and a
/// recursive schema never lets generation open more levels than the limit (no stack overflow). No model, no Metal.
@Suite struct StructuredDepthRow2547Tests {
  private static func nested(levels: Int) -> String {
    var schema = #"{"type":"string"}"#
    for _ in 0..<levels { schema = #"{"type":"array","items":"# + schema + "}" }
    return schema
  }

  @Test func refusesAStaticSchemaNestedBeyondTheLimitWithAClearMessage() {
    let message = StructuredOutputTests.refusal(Self.nested(levels: StructuredSchema.maximumDepth + 8))
    #expect(message?.contains("nests deeper than \(StructuredSchema.maximumDepth) levels") == true)
  }

  @Test func acceptsASchemaWithinTheLimit() throws {
    let compiled = try StructuredOutputTests.schema(Self.nested(levels: 10))
    #expect(compiled.validate(text: String(repeating: "[", count: 10) + #""x""# + String(repeating: "]", count: 10)))
  }

  @Test func aRecursiveSchemaCompilesButGenerationCannotOpenMoreLevelsThanTheLimit() throws {
    let tree = ##"{"$ref":"#/$defs/node","$defs":{"node":{"type":"array","items":{"$ref":"#/$defs/node"}}}}"##
    let compiled = try StructuredOutputTests.schema(tree)
    let matcher = StructuredOutputMatcher(schema: compiled)
    let within = String(repeating: "[", count: StructuredSchema.maximumDepth)
    #expect(matcher.advance(matcher.initial, bytes: Array(within.utf8)) != nil)
    let beyond = String(repeating: "[", count: StructuredSchema.maximumDepth + 1)
    #expect(matcher.advance(matcher.initial, bytes: Array(beyond.utf8)) == nil, "a level past the limit is not allowed")
  }
}
