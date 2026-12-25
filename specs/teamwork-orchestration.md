# Teamwork Orchestration (/teamwork) Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview

The Teamwork Orchestration service provides an integrated planner-worker multi-agent execution loop with explicit file ownership boundaries and automated test-driven verify-until-green cycles (up to 3 iterative fix rounds). In accordance with Orvlet's standalone desktop workbench principles, all teamwork coordination, file leases, and verification passes run locally through the owning Host.

## Key Capabilities

1. **Planner & Worker Decomposition**:
   - Planner agent parses user objective into disjoint subtasks with designated file ownership boundaries.
   - Workers execute concurrently or sequentially within their granted file leases to eliminate write conflicts.

2. **Verify-Until-Green Execution Loop**:
   - Runs workspace test suite or verification script after each worker batch.
   - If tests fail, feeds test error traces back to responsible workers for targeted remediation (up to configured max fix rounds, default 3).
   - Halts and returns success receipt once all verification gates pass green.

3. **Status & Provenance Telemetry**:
   - Live stage tracking (`planning`, `executing`, `verifying`, `remediating`, `completed`, `failed`).
   - Detailed per-round report containing worker diffs and verification output.

## Architecture

```
+-------------------------------------------------------------+
|                     Orvlet Workbench                        |
|                                                             |
|  +------------------------------+  +---------------------+  |
|  | TeamworkOrchestrationDialog  |  | /teamwork Command   |  |
|  +--------------+---------------+  +----------+----------+  |
|                 |                             |             |
|  +--------------v-----------------------------v----------+  |
|  | TeamworkOrchestrationService                          |  |
|  +--------------+-----------------------------+----------+  |
|                 |                             |             |
|  +--------------v-------------+  +------------v----------+  |
|  | File Lease Coordinator     |  | Verify-Until-Green    |  |
|  +----------------------------+  +-----------------------+  |
+-------------------------------------------------------------+
```

## Security & Privacy

- Worker operations run under existing workspace sandbox permissions.
- No network requests are made outside authorized provider and local Host boundaries.
