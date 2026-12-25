# Context Shift and KV Cache Reuse Protocol

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
The Context Shift and KV Cache Reuse Protocol enables high-performance local multi-turn inference by reusing key-value cache states across turns. When context limits are approached, a dynamic context shift algorithm preserves pinned system prompts and recent conversation turns while pruning older intermediate turns without re-evaluating prompt prefixes.

## Architecture
- **Layer**: `packages/shared/src/contextShiftKv.ts` defines context turn representations, shift planning algorithms, and cache eviction boundaries.
- **Service**: `packages/services/src/models/contextShiftKvService.ts` maintains KV cache statistics, executes eviction plans, and provides memory telemetry.
- **UI**: `packages/ui/src/models/ContextShiftInspector.tsx` and `ContextShiftVisualizer.tsx` provide developers with real-time visibility into active KV cache usage, token allocations, and shift events.

## Invariants
1. Pinned turns (e.g. system instructions, workspace guidelines) are never evicted during context shifts.
2. Context shifts maintain token thresholds strictly within designated memory and context length limits.
3. Operations run locally and deterministically with zero remote dependencies.

## Verification
- Unit and behavioral test suite: `tests/context-shift-kv.test.ts`.
- Architecture governance: `pnpm architecture:check`.
