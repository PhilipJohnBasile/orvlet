# Subagent Goal Tree Visualization

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Hierarchical directed acyclic graph (DAG) visualizer displaying parent goals, child subagent milestones, active execution statuses, and prerequisite dependency edges with milestone gating controls.

## Architecture
- **Layer**: `packages/shared/src/advancedAgentOrchestration.ts` defines `AgentGoalDag` and `AgentGoalNode`.
- **Service**: `packages/services/src/agent/advancedAgentOrchestrationService.ts` implements `buildGoalDag` and `advanceGoalDag` to progress through milestone prerequisites.
- **UI**: `packages/ui/src/agent/AdvancedAgentOrchestrationInspector.tsx` visualizes DAG goal cards, prerequisite status pills, and interactive progression triggers.
- **Specification**: See [specs/advanced-agent-orchestration.md](advanced-agent-orchestration.md).

## Verification
- Automated test suite: `tests/advanced-agent-orchestration.test.ts`.
- Architecture governance: `pnpm architecture:check`.
