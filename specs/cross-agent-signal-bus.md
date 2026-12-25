# Real-Time Cross-Agent Signal Bus with Pub/Sub Queues

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Shared event bus enabling multiple concurrent local and subagent workers to publish and subscribe to domain-specific lifecycle events (task started, milestone reached, diff produced, tool completed).

## Architecture
- **Layer**: `packages/shared/src/advancedAgentSwarm.ts` defines `CrossAgentSignal`.
- **Service**: `packages/services/src/agent/advancedAgentSwarmService.ts` implements `publishSignal` with channel-scoped dispatch.
- **UI**: `packages/ui/src/agent/AdvancedAgentSwarmInspector.tsx` renders real-time event signals and swarm topology.
- **Specification**: See [specs/advanced-agent-swarm.md](advanced-agent-swarm.md).

## Verification
- Automated test suite: `tests/advanced-agent-swarm.test.ts`.
- Architecture governance: `pnpm architecture:check`.
