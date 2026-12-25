# Shadow Workspace Background Compilation & Typecheck Validator

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Maintains an invisible background git worktree and diagnostics buffer executing typechecks and linter rules concurrently with agent thought generation before user review.

## Architecture
- **Layer**: `packages/shared/src/advancedAgentOrchestration.ts` defines `ShadowWorkspaceDiagnostic`.
- **Service**: `packages/services/src/agent/advancedAgentOrchestrationService.ts` implements `validateShadowWorkspace`.
- **UI**: `packages/ui/src/agent/AdvancedAgentOrchestrationInspector.tsx` renders shadow workspace diagnostic errors and warnings.
- **Specification**: See [specs/advanced-agent-orchestration.md](advanced-agent-orchestration.md).

## Verification
- Automated test suite: `tests/advanced-agent-orchestration.test.ts`.
- Architecture governance: `pnpm architecture:check`.
