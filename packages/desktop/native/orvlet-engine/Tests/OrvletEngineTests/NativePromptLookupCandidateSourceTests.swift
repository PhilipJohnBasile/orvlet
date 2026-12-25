// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

/// Row 2311: prompt-copy candidates and the per-request acceptance floor
/// (specs/orvlet-engine-qwen38-speed-round2.md §3). Pure lookups, no weights.
struct NativePromptLookupCandidateSourceTests {
  @Test func promptCopyContinuesAnEarlierOccurrenceInsideThePrompt() {
    // "A B C D" ... "A B C E": the suffix "A B C" recurs earlier, so the copy is "D".
    let prompt = [10, 11, 12, 13, 90, 91, 92, 10, 11, 12, 10, 11, 12]
    let index = PromptLookupDraftIndex(history: prompt)
    let copied = index.promptCopy(suffix: [10, 11, 12], maximum: 4, promptBound: prompt.count,
      queryEnd: prompt.count)
    #expect(copied == [10, 11, 12])
  }

  @Test func promptCopyStopsAtThePromptBoundary() {
    // The only occurrence of "5 6" ends at the prompt boundary, so there is nothing to copy.
    let prompt = [0, 1, 5, 6]
    let index = PromptLookupDraftIndex(history: prompt)
    #expect(index.promptCopy(suffix: [5, 6], maximum: 4, promptBound: prompt.count,
      queryEnd: prompt.count) == nil)
  }

  @Test func promptCopyNeverProposesGeneratedText() {
    // The prompt ends with "7 8"; generated tokens repeat "7 8 9". The lookup must not use the
    // generated occurrence as a source, because the index only contains the prompt.
    let prompt = [7, 8, 9, 7, 8]
    let index = PromptLookupDraftIndex(history: prompt)
    // A longer suffix that only occurs in generated text has no prompt continuation.
    #expect(index.promptCopy(suffix: [8, 9, 42], maximum: 4, promptBound: prompt.count,
      queryEnd: prompt.count) == nil)
    // The prompt's own "7 8 9" still continues with "7 8".
    #expect(index.promptCopy(suffix: [7, 8], maximum: 4, promptBound: prompt.count,
      queryEnd: prompt.count) == [9, 7, 8])
  }

  @Test func sourceDisablesItselfWhenAcceptanceStaysBelowTheFloor() {
    let prompt = Array(repeating: [1, 2, 3, 4], count: 8).flatMap { $0 }
    let source = NativePromptLookupCandidateSource(promptTokens: prompt, maximumProposalTokens: 3,
      acceptanceFloor: 0.5)
    #expect(source.propose(limit: 3) == [1, 2, 3])
    // Eight proposals, none accepted: the source turns itself off and the round falls back to
    // the head.
    source.record(proposed: 8, accepted: 0, emitted: [5])
    #expect(!source.isActive)
    #expect(source.propose(limit: 3).isEmpty)
    #expect(source.proposedCount == 8)
    #expect(source.acceptedCount == 0)
  }

  @Test func sourceKeepsProposingWhileAcceptanceClearsTheFloor() {
    let prompt = Array(repeating: [1, 2, 3, 4], count: 8).flatMap { $0 }
    let source = NativePromptLookupCandidateSource(promptTokens: prompt, maximumProposalTokens: 3,
      acceptanceFloor: 0.5)
    source.record(proposed: 8, accepted: 6, emitted: [1, 2, 3, 4])
    #expect(source.isActive)
    #expect(source.propose(limit: 3) == [1, 2, 3])
    // Below the floor on the next window: off.
    source.record(proposed: 8, accepted: 1, emitted: [4])
    #expect(!source.isActive)
  }

  @Test func sourceKeepsTheCopyCapAndTheHistoryWindowBounded() {
    let prompt = (0..<6_000).map { $0 % 97 }
    let source = NativePromptLookupCandidateSource(promptTokens: prompt, maximumProposalTokens: 2)
    let proposals = source.propose(limit: 8)
    #expect(proposals.count == 2)
    // Recording a long emission keeps the source usable and never crashes on eviction.
    source.record(proposed: 2, accepted: 1, emitted: Array(repeating: 3, count: 5_000))
    _ = source.propose(limit: 2)
    #expect(source.proposedCount == 2)
  }
}
