# Tool-Output Semantic Line Pruner Specification

> **Status: superseded in part.** Content-aware reduction of saved large tool output (JSON tables,
> diffs, logs, grouped search hits, hash-bound exact retrieval and token accounting) is implemented as
> specified in `specs/local-model-agent-aids.md` "Content-aware reduced view". The inline pruning of
> output below the spill threshold described here remains planned, not implemented.
>
> **Earlier status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## 1. Overview
The Tool-Output Semantic Line Pruner (inspired by SWE-Pruner Pro and on-device agent research) dynamically prunes noisy, repetitive lines from terminal command outputs, compiler traces, and repository search results before context injection. This reduces token consumption by 50–85% while preserving 100% of errors, warnings, diff hunks, and critical summary metrics.

## 2. Requirements
1. **Rule-Based Semantic Filtering**:
   - Always preserve lines matching error signatures (`Error:`, `FAIL`, `Traceback`, `Exception:`, `fatal:`).
   - Always preserve lines matching warning signatures (`warning:`, `WARN`).
   - Always preserve diff lines (`+`, `-`, `@@`, `diff --git`).
   - Always preserve execution summaries (`Tests:`, `Failed:`, `Build finished`, `exit code`).
   - Prune repetitive progress bars, entering/leaving directory noise, passing test lines, and empty whitespace bursts.
2. **Budget-Aware Slicing**:
   - If output exceeds `maxLines` (default 100), prune non-critical middle lines and insert an explicit truncation marker `[... X lines omitted by ToolOutputPruner ...]`.
3. **Telemetry & Verification**:
   - Return metrics: `originalLines`, `prunedLines`, `originalBytes`, `prunedBytes`, `reductionRatio`.
