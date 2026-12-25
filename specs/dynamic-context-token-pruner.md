# Dynamic File Context Auto-Pruning based on Token Budgets

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Intelligently summarizes or slices large attached files and verbose tool outputs to strictly adhere to user-specified context token budgets, preserving errors, diffs, and warnings while shedding repetitive logs.

## Architecture
- **Layer**: `packages/shared/src/toolOutputPruner.ts` defines `pruneToolOutput` and budget constraints.
- **Service**: `packages/services/src/agent/toolOutputPrunerService.ts` executes sliding window and heuristic token pruning.
- **UI**: Context budget meter and Tool Output Pruner dialog.
- **Specification**: See [specs/tool-output-pruner.md](tool-output-pruner.md).

## Verification
- Automated test suite: `tests/tool-output-pruner.test.ts`.
- Architecture governance: `pnpm architecture:check`.
