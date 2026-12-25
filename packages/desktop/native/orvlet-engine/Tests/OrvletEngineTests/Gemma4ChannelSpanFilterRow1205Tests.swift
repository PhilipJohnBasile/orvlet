// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Gemma 4 channel markers never reach a thinking-off answer (specs/orvlet-engine-audio-input.md,
// "Gemma 4 channel markers"; row 1205).

import MLXLMCommon
import Testing

@testable import OrvletEngine

@Suite struct Gemma4ChannelSpanFilterRow1205Tests {
  private func filtered(_ chunks: [String]) -> String {
    var filter = ChannelSpanFilter()
    return chunks.map { filter.append($0) }.joined() + filter.finish()
  }

  @Test func emptyAndRepeatedThoughtChannelsAreRemoved() {
    #expect(filtered(["<|channel>thought\n<channel|>color: red; code word: tangerine"]) == "color: red; code word: tangerine")
    #expect(filtered([String(repeating: "<|channel>thought\n<channel|>", count: 3) + "Mango"]) == "Mango")
    #expect(filtered(["<|channel>thought\nplanning the answer\n<channel|>\nRed."]) == "Red.")
  }

  @Test func markersSplitAcrossChunksAreHeldUntilTheyResolve() {
    #expect(filtered(["<|chan", "nel>thought\n<chan", "nel|>Blue"]) == "Blue")
    #expect(filtered(["The answer is ", "<", "|channel>x<channel|>", " 4"]) == "The answer is  4")
    // A lone `<` that never becomes a marker stays in the answer.
    #expect(filtered(["a < b"]) == "a < b")
    #expect(filtered(["ends with <|chan"]) == "ends with <|chan")
    // An unterminated span is dropped rather than leaked.
    #expect(filtered(["Hi<|channel>thought never closed"]) == "Hi")
  }

  @Test func appliesOnlyToTheGemma4Convention() {
    #expect(ChannelSpanFilter.applies(toolCallFormat: .gemma4))
    #expect(!ChannelSpanFilter.applies(toolCallFormat: .gemma))
    #expect(!ChannelSpanFilter.applies(toolCallFormat: nil))
  }
}
