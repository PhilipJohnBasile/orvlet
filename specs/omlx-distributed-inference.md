# oMLX Multi-Mac Distributed Inference Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Context
oMLX supports multi-Mac distributed inference, allowing a large LLM (such as 70B or 120B parameter models) to be partitioned across multiple Apple Silicon Macs connected over a high-speed local network (Wi-Fi 6E/7 or 10GbE Thunderbolt bridge). Orvlet provides cluster configuration, node discovery, pipeline layer assignment, and latency health monitoring.

## Architecture & Data Flow
1. **Cluster Topology Schema (`packages/shared/src/omlxDistributedInference.ts`)**:
   - Represents cluster nodes with node ID, hostname, IP address, port, Apple Silicon chip family, and available unified memory.
   - Partitioning strategies: pipeline parallelism (layer slicing, e.g. Node A runs layers 0..39, Node B runs layers 40..79).
   - Node health and network round-trip ping status.

2. **Distributed Cluster Service (`packages/services/src/models/omlxDistributedInferenceService.ts`)**:
   - Manages node membership (register, heartbeat, remove).
   - Computes balanced layer partitions based on relative memory capacity across nodes.
   - Validates communication topology and enforces security allowlists to ensure cluster traffic stays within the user's local network.
   - Generates distributed cluster run configs and diagnostic receipts.

3. **User Interface (`packages/ui/src/models/OmlxDistributedInferenceDialog.tsx`)**:
   - Visual cluster node list with memory gauges and network latency badges.
   - Interactive layer partition visualizer showing layer allocations across Macs.
   - Node join form and cluster health test trigger.
