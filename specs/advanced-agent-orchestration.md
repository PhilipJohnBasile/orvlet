# Advanced Agent Orchestration & Verification Harness Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Purpose & Scope
Orvlet provides autonomous, verifiable desktop agent orchestration:
1. **Goal DAG Stepper & Milestone Gatekeepers**: Decomposes requests into directed acyclic dependency graphs with automatic or human review milestones.
2. **Shadow Workspace Background Diagnostics**: Compiles and typechecks agent proposed changes in isolated background buffers before user review.
3. **Multi-Tab Sandboxed Artifact Viewer**: Hot-reloading isolated preview tabs for rendered HTML/React, SVG, and markdown artifacts.
4. **Coordinate-Based Computer Use Drag-and-Drop**: Visual boundary-validated planning for OS mouse drags.
5. **Prompt Cache Prefix Visualizer**: Byte-exact inspection of token prefix cache hits vs re-evaluated tokens to maximize inference speed.
6. **Command Impact Prediction**: Static pre-flight inspection predicting files read, modified, or deleted before shell execution.
7. **Episodic Memory Checkpointing**: Structural checkpointing of working memory allowing branching and rollbacks.

## Architecture
- **Data Models**: `@orvlet/shared/advancedAgentOrchestration.ts`.
- **Service Layer**: `AdvancedAgentOrchestrationService` (`packages/services/src/agent/advancedAgentOrchestrationService.ts`).
- **UI Surface**: `AdvancedAgentOrchestrationInspector` (`packages/ui/src/agent/AdvancedAgentOrchestrationInspector.tsx`).
