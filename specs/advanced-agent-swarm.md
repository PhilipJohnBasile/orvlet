# Advanced Agent Swarms & Consensus Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Purpose & Scope
Orvlet empowers local multi-agent collaboration with strict security boundaries:
1. **Tool Capability Recipe Packs**: Declarative YAML/JSON tool specifications with bundled permission profiles and validation schemas.
2. **Swarm Topology & Dynamic Scaling**: Hierarchical parent-child agent topologies with automatic worker auto-scaling based on queue pressure.
3. **Reasoning Chain Tree of Thought**: Multi-branch reasoning explorer with automated pruning of low-confidence exploration steps.
4. **Multi-Agent Consensus Voting**: 3-way consensus deliberation evaluating code diffs across distinct models before committing changes.
5. **Cross-Agent Signal Bus**: High-performance in-memory and Unix-socket pub/sub event bus coordinating concurrent agent execution.
6. **Bonjour / Zeroconf MCP Auto-Discovery**: Automatic local discovery of Model Context Protocol endpoints on the subnet without manual IP/port configuration.
7. **Air-Gapped Privacy Enclave**: Total outbound socket disconnection and AES-256 encrypted weight storage.

## Architecture
- **Data Models**: `@orvlet/shared/advancedAgentSwarm.ts`.
- **Service Layer**: `AdvancedAgentSwarmService` (`packages/services/src/agent/advancedAgentSwarmService.ts`).
- **UI Surface**: `AdvancedAgentSwarmInspector` (`packages/ui/src/agent/AdvancedAgentSwarmInspector.tsx`).
