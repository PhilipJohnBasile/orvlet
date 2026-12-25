# Scriptable ADK Lifecycle Hooks for Local Tool Execution

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
User-defined TypeScript/Python lifecycle hooks executed before prompts, after tools, on failures, and on task completion for customized auditing, data sanitization, and workflow automation.

## Architecture
- **Layer**: `packages/shared/src/advancedEditorWorkbench.ts` defines `AdkLifecycleHookEvent`.
- **Service**: `packages/services/src/editor/advancedEditorWorkbenchService.ts` dispatches hooks via `dispatchLifecycleHook`.
- **UI**: `packages/ui/src/editor/AdvancedEditorWorkbenchInspector.tsx` renders hook invocation history and parameters.
- **Specification**: See [specs/advanced-editor-workbench.md](advanced-editor-workbench.md).

## Verification
- Automated test suite: `tests/advanced-editor-workbench.test.ts`.
- Architecture governance: `pnpm architecture:check`.
