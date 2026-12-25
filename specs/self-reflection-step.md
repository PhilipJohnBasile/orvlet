# Codex Agent Self-Reflection Step Verification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview

Complex coding and refactoring tasks require explicit self-critique before presenting proposed modifications to the user. Rather than directly streaming unvalidated edits to the user interface, an autonomous agent executes a self-reflection phase evaluating the planned diff against user instructions, edge cases, and safety bounds.

## Protocol and Verification Lifecycle

```text
Code Generation Turn ──▶ Candidate Patch / Diff
                                │
                                ▼
                   Self-Reflection Step (Critique)
                                │
                ┌───────────────┴───────────────┐
                ▼                               ▼
       Verdicts: Accept                Verdicts: Reject / Revise
                │                               │
        Present to User                Feedback Loop to Model
        (Split Diff / Staging)         with Critique & Suggested Revisions
```

1. **Critique Step**:
   - The agent invokes an internal critique evaluation (`ConsensusVoteVerdict`) reviewing:
     - Adherence to user constraints and prompt requirements
     - Presence of unauthorized dependencies or leaked credentials/secrets
     - Syntax validity and absence of broken imports
2. **Consensus Tally**:
   - Multi-model self-critique or multi-perspective review tallies votes across reviewer agents (`AdvancedAgentSwarmService.tallyConsensus`).
   - If the consensus verdict is `reject` or `revise`, the critique feedback and `suggestedRevision` are injected back into the model context to regenerate a clean diff.
3. **User Presentation**:
   - Only patches that pass the self-reflection step are surfaced to the user interface in the interactive diff inspector and approval modals.

## Testing and Verification

- Unit test suite: `tests/agent-self-reflection.test.ts`
- Inspector UI: `packages/ui/src/agent/AdvancedAgentSwarmInspector.tsx`
- Service implementation: `packages/services/src/agent/advancedAgentSwarmService.ts`
