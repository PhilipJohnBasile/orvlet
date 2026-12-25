# Zero-Config Compute Node Discovery via Bonjour/mDNS

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Automatic discovery of nearby inference nodes and peer agents on the local network using mDNS and zero-configuration networking. Peers advertise available VRAM, model weights, and compute capabilities.

## Architecture
- **Layer**: `packages/shared/src/advancedAgentSwarm.ts` defines discovery records and topology models.
- **Service**: `packages/services/src/agent/advancedAgentSwarmService.ts` queries local compute peers and discovers distributed nodes.
- **UI**: `packages/ui/src/agent/AdvancedAgentSwarmInspector.tsx` renders compute node topology and Bonjour service records.
- **Specification**: See [specs/advanced-agent-swarm.md](advanced-agent-swarm.md).

## Verification
- Automated test suite: `tests/advanced-agent-swarm.test.ts`.
- Architecture governance: `pnpm architecture:check`.
