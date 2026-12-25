# Multi-Turn Prompt Prefix Caching with Shared State Trees

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Persists and shares system prompt KV activations across multiple conversational branches and forks, eliminating recomputation when exploring alternative agent solutions.

## Architecture
- **Layer**: `packages/shared/src/conversationBranchDiff.ts` defines branch comparisons and message divergence trees.
- **Service**: `packages/services/src/conversation/conversationBranchDiffService.ts` maintains branch graphs and differences.
- **UI**: Conversation branch navigator with visual divergence trees.
- **Specification**: See [specs/conversation-branch-diff.md](conversation-branch-diff.md).

## Verification
- Automated test suite: `tests/conversation-branch-diff.test.ts`.
- Architecture governance: `pnpm architecture:check`.
