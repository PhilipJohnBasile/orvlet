// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Stop sequences (OpenAI `stop`, Anthropic `stop_sequences`): where generation ends, what the
/// answer keeps, and what a stream may show while a stop sequence could still be forming.
struct LocalStopSequencesTests {
  @Test func emptySequencesAreIgnored() {
    #expect(LocalStopSequences([]).isEmpty)
    #expect(LocalStopSequences(["", ""]).isEmpty)
    #expect(LocalStopSequences(["", "END"]).sequences == ["END"])
  }

  @Test func theEarliestOccurrenceEndsTheAnswer() {
    let stops = LocalStopSequences(["Observation:", "\n\n"])
    let match = stops.firstMatch(in: "Thought: look it up\nAction: search\nObservation: invented\n\nmore")
    #expect(match?.prefix == "Thought: look it up\nAction: search\n")
    #expect(match?.sequence == "Observation:")
    #expect(stops.firstMatch(in: "no stop here") == nil)
    // The sequence itself is not part of the answer, even at the very start.
    #expect(stops.firstMatch(in: "Observation: x")?.prefix == "")
  }

  @Test func atTheSamePlaceTheFirstListedWins() {
    let stops = LocalStopSequences(["ab", "abc"])
    #expect(stops.firstMatch(in: "xxabcyy")?.sequence == "ab")
    let reversed = LocalStopSequences(["abc", "ab"])
    #expect(reversed.firstMatch(in: "xxabcyy")?.sequence == "abc")
    #expect(reversed.firstMatch(in: "xxabcyy")?.prefix == "xx")
  }

  @Test func matchingIsLiteral() {
    let stops = LocalStopSequences([".*", "END"])
    #expect(stops.firstMatch(in: "abc") == nil, "not a pattern")
    #expect(stops.firstMatch(in: "a.*b")?.prefix == "a")
    #expect(stops.firstMatch(in: "the end") == nil, "case matters")
  }

  @Test func aStreamHoldsBackWhatCouldStartAStopSequence() {
    let stops = LocalStopSequences(["Observation:"])
    #expect(stops.publishable("Action: search\nObs") == "Action: search\n")
    #expect(stops.publishable("Action: search\nObservation") == "Action: search\n")
    #expect(stops.publishable("Action: search\nO") == "Action: search\n")
    // Text that can no longer begin the sequence is released.
    #expect(stops.publishable("Action: search\nOb1") == "Action: search\nOb1")
    // Once the sequence appears, only the text before it is ever shown.
    #expect(stops.publishable("Action: search\nObservation: 42 and more") == "Action: search\n")
    #expect(LocalStopSequences([]).publishable("anything") == "anything")
  }

  @Test func theLongestPossibleStartIsHeldAcrossSequences() {
    let stops = LocalStopSequences(["STOP", "\n\nUser:"])
    #expect(stops.publishable("hello\n\nUs") == "hello")
    #expect(stops.publishable("hello ST") == "hello ")
    // A trailing newline could begin "\n\nUser:", so it waits; other text does not.
    #expect(stops.publishable("hello S\n") == "hello S")
    #expect(stops.publishable("hello S!") == "hello S!")
  }

  @Test func aStreamNeverShowsPartOfAStopSequenceAndEndsWithTheAnswer() {
    // Token by token, what has been shown only ever grows and never contains a piece of the
    // sequence; the final answer is the text before it.
    let stops = LocalStopSequences(["</answer>"])
    let tokens = ["The", " result", " is", " 4", "2", "</", "ans", "wer", ">", " trailing"]
    var generated = ""
    var shown = ""
    var ended = false
    for token in tokens where !ended {
      generated += token
      let publishable = stops.publishable(generated)
      #expect(publishable.hasPrefix(shown), "shown text only grows")
      shown = publishable
      #expect(!shown.contains("</"))
      if stops.firstMatch(in: generated) != nil { ended = true }
    }
    #expect(ended)
    #expect(shown == "The result is 42")
    #expect(stops.firstMatch(in: generated)?.prefix == "The result is 42")
  }

  @Test func unicodeIsHeldByCharacter() {
    let stops = LocalStopSequences(["Ωμέγα"])
    #expect(stops.publishable("café Ωμέ") == "café ")
    #expect(stops.firstMatch(in: "café Ωμέγα déjà")?.prefix == "café ")
  }
}
