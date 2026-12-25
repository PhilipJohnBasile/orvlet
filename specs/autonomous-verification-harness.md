# Autonomous multi-turn verification harness

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Goal

Provide a structured verification protocol that runs linters, unit tests, and runtime smoke checks prior to marking an agent task as complete. If any checks fail, the verification harness captures stdout/stderr diagnostics, isolates failing test assertions, and feeds structured error reports back to the agent for targeted remediation rounds.

## Ownership and Architecture

- **Host & Test Diagnostics (`packages/shared/src/testAutoRepair.ts`, `packages/services/src/testing/testAutoRepairService.ts`)**:
  - Executes repo-level test commands (e.g. `node --test`, `pnpm test`, `oxlint`).
  - `parseNodeTestFailures` parses test runner output into structured `FailureReport` objects containing failing test names, exact error messages, file paths, and stack traces.
  - Controls repair session state machines (`diagnosing`, `patching`, `resolved`, `failed`) and enforces strict maximum remediation iterations (default 3 rounds).
- **Renderer / UI (`packages/ui/src/agent/TestAutoRepairInspector.tsx`)**:
  - Displays live test execution runs, failing assertions, diff comparisons, and remediation progress.
  - Enables user override, manual rerun, or selective test isolation.
- **Safety Invariants**:
  - No synthetic passes: a task is only certified as resolved when all automated test suites exit with code 0.
  - Bounded iteration loops prevent runaway token spend.
