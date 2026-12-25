// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

/// Admission for the ordinary no-tool model call used by the file editor's edit suggestions.
/// The Engine still owns token verification: this test only keeps that real request shape eligible
/// for the paired draft path; it does not simulate model output or claim a speedup.
@Suite struct Row1066SpeculativeEditAdmissionTests {
  @Test func plainEditSuggestionRequestCanUseTargetVerifiedDraftTokens() {
    let request = LocalInferenceRequest(
      messages: [.init(role: .user, content: "Rewrite only the editable region between markers.\n<|editable_region_start|>let count = 0\n<|editable_region_end|>")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 256, temperature: 0)

    #expect(!request.needsToolProtocol, "Edit suggestions use an ordinary target-model text request")
    #expect(!NativeSpeculativeGeneration.accepts(request), "The existing tool-protocol predicate stays tool-only")
    #expect(NativeSpeculativeGeneration.acceptsPlainText(request), "The loaded local draft model should propose tokens for this plain-text edit")

    // An edit request carries its region as an original-text prediction; with a resident draft it
    // uses the paired single-row iterator, never the two-branch parallel candidates.
    #expect(NativeSpeculativeGeneration.prefersParallelCandidates(request))
    var editRequest = request
    editRequest.prediction = "let count = 0\n"
    #expect(NativeSpeculativeGeneration.acceptsPlainText(editRequest))
    #expect(NativeSpeculativeGeneration.acceptsParallelCandidates(editRequest), "still greedy for the adaptive cut-off")
    #expect(!NativeSpeculativeGeneration.prefersParallelCandidates(editRequest))

    var rawCompletion = request
    rawCompletion.rawPrompt = "<|fim_prefix|>"
    #expect(!NativeSpeculativeGeneration.acceptsPlainText(rawCompletion))
    var logprobRequest = request
    logprobRequest.logprobs = 1
    #expect(!NativeSpeculativeGeneration.acceptsPlainText(logprobRequest))
  }
}
