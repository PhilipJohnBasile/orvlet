# GitHub App & Comment Trigger for Agent Tasks

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Parses GitHub/GitLab PR and issue comment webhook payloads targeting `@orvlet`, extracting task prompts, repository context, and dispatching agent routines with formatted markdown responses.

## Architecture
- **Layer**: `packages/shared/src/commentAgentTrigger.ts` defines webhook payloads and trigger models.
- **Service**: `packages/services/src/agent/commentAgentTriggerService.ts` parses incoming comments and formats responses.
- **UI**: Automation settings panel and trigger activity log.
- **Specification**: See [specs/automation-triggers.md](automation-triggers.md).

## Verification
- Automated test suite: `tests/comment-agent-trigger.test.ts`.
- Architecture governance: `pnpm architecture:check`.
