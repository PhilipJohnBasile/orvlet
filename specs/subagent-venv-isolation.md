# Subagent Sandboxed Virtual Environment Isolation

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Provides sandboxed, isolated sub-shell execution environments for worker agents. Each subagent session can run within scoped virtual environment variables, ephemeral directory mounts, and strict environment overrides without mutating or polluting the parent developer workspace.

## Architecture
- **Layer**: `packages/shared/src/shellEnvironment.ts` validates literal environment maps, reserved runtime controls, and variable expansions.
- **Service**: `packages/services/src/terminal/` enforces literal policy variables and isolates remote identities.
- **Specification**: See [specs/shell-environment-policy.md](shell-environment-policy.md).

## Verification
- Automated test suite: `tests/shell-environment-set.test.ts`.
- Architecture governance: `pnpm architecture:check`.
