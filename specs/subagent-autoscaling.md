# Dynamic subagent auto-scaling

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Goal

Automatically scale worker subagents dynamically based on task dependency graph complexity, queue depth, and file lease isolation. Complex engineering tasks that involve disjoint subsystems (such as database migrations, UI component styling, and unit test authors) are decomposed by the planner and routed to dynamically provisioned worker subagents.

## Ownership and Architecture

- **Host & Planner (`packages/services/src/teamwork/teamworkOrchestrationService.ts`)**:
  - Analyzes the task complexity level via `classifyTaskComplexity` (`packages/shared/src/taskModelRouter.ts`).
  - Dynamically provisions worker subagent slots with isolated file ownership leases.
  - Controls parallel execution concurrency to prevent CPU/memory exhaustion on Apple Silicon hardware.
  - Automatically scales worker count from 1 up to configured maximum (default 4) depending on the number of disjoint subtasks.
- **Verification and Convergence**:
  - Worker outputs are merged into the session staging branch.
  - The verify-until-green loop runs iterative remediation passes when subagent builds or tests fail.
  - Workers are automatically reaped and dismantled once their assigned milestone reaches completion.
