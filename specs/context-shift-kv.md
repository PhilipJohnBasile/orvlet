# Dynamic Context Shifting KV Cache Protocol

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Dynamic Context Shifting KV Cache Protocol implements sliding-window memory management for local and cloud models. When conversations approach context capacity limits, the engine shifts past dialogue turns while preserving the system prompt prefix and recent context window, preventing context-overflow exceptions.

## Architecture
- **Layer**: `packages/shared/src/contextShiftKv.ts` defines context token bounds, prefix pinning heuristics, eviction thresholds, and token shifting arithmetic.
- **Service**: `packages/services/src/models/contextShiftKvService.ts` tracks token counts per conversational turn, triggers shifts when reaching threshold (e.g. 90% capacity), and maintains memory savings telemetry.
- **UI**: `packages/ui/src/models/ContextShiftVisualizer.tsx` displays an interactive memory map showing pinned prefix tokens, active window tokens, evicted history, and memory saved.

## Invariants
1. System prompt tokens and pinned instructional context must never be evicted.
2. Evictions happen strictly in chronological order across historical assistant/user turns.
3. Telemetry records total tokens reclaimed and number of context shift operations.

## Verification
- Unit and behavioral test suite: `tests/context-shift-kv.test.ts`.
- Architecture governance: `pnpm architecture:check`.

## AX-5: Leyline in-place KV splice with closed-form RoPE delta rotation

`NativeLeylineKVSplicer` (`NativeLeylineKVSplice.swift`) deletes an interior token span from every
supplied `KVCacheSimple` layer and rotates the surviving trailing keys by the closed-form inverse
RoPE delta rotation `R(-Δ · θ)`. It replaces the layers' key and value arrays through their public
state setter. The directive type and splicer are standalone. Connecting them to request decoding
and generation is follow-up work.

### Declarative `kvDirectives`

`LeylineKVDirective` is a 4-tuple: `kind` (`.spliceDelete` for an interior span, `.prefixTrim` for a
leading span), `startToken`, `endToken` (a half-open `[start, end)` range over absolute token
positions) and a human-readable `reason`. A caller passes a sorted, non-overlapping list; the splicer
refuses anything else before mutating a cache.

### Closed-form RoPE delta rotation

Deleting `[start, end)` shifts every surviving key at `j >= end` left by `delta = end - start`. Those
keys were RoPE-encoded at position `j`; to read as position `j - delta` without re-prefilling the
suffix, the splicer applies `R(-delta · θ)` directly — the inverse rotation, because RoPE angles are
additive and `R(jθ) · R(-Δθ) == R((j-Δ)θ)`. Both NeoX half-split and traditional interleaved RoPE are
supported. The rotation is a vectorized MLX op so the correction is exact to fp32 rounding
(`< 1e-5`); values carry no RoPE and are only shifted.

### Invariants

1. Sorted, non-overlapping, in-bounds interior spans only; out-of-bounds, overlapping, unsorted and
   reversed spans fail closed.
2. Every layer's `offset` shrinks by exactly the sum of the deleted deltas.
3. Surviving prefix keys and all values are byte-identical; surviving suffix keys match fresh RoPE at
   their shifted positions to `< 1e-5`.

### Verification

`NativeLeylineKVSpliceTests` exercises the closed-form identity in both RoPE modes, the multi-layer
offset shrink, prefix/suffix preservation, and directive validation on synthetic MLX arrays.
