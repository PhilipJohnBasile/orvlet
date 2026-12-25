# Automated Test Failure Auto-Repair Loop

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Automated Test Failure Auto-Repair Loop intercepts test runner outputs (e.g. `node:test`, `vitest`, `jest`, `pytest`), parses failing test assertions, stacks, and line numbers into structured failure diagnoses, and orchestrates an autonomous bounded feedback loop to patch code until all tests pass.

## Architecture
- **Layer**: `packages/shared/src/testAutoRepair.ts` provides runner output parsers, diagnosis schema, patch proposal types, and iteration limits.
- **Service**: `packages/services/src/testing/testAutoRepairService.ts` executes test suites, parses errors, formulates targeted repair prompts, tracks patch attempts, and validates passes.
- **UI**: `packages/ui/src/testing/TestAutoRepairModal.tsx` provides an interactive diagnosis view with live loop iterations, diff review, and failure trace analysis.

## Invariants
1. Maximum iterations limit (default 5) strictly prevents infinite repair loops.
2. The loop aborts if code modifications introduce syntax or compilation errors.
3. Every repair attempt records the exact patch applied and resulting test exit code.

## Verification
- Unit and behavioral test suite: `tests/test-auto-repair.test.ts`.
- Architecture governance: `pnpm architecture:check`.
