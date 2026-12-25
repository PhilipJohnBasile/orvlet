# Intelligent Task-Based Model Router

> **Status: decision layer implemented (2026-10-19); not wired to live tasks.** A work-in-progress
> simulation of this feature was removed on 2026-09-29 because it returned invented results.
> The pure classifier, capability registry, strategy scoring and receipts below now exist in
> `packages/shared/src/predictive-routing.ts` (see
> `specs/predictive-router-and-harness-rows1594-1596.md`), tested with fake providers. No dialog,
> command or automatic routing exists yet; the task runtime's explicit routing and the row-1545
> shadow policy remain the only live paths.
>
> What runs tasks today is explicit, user-chosen per-task routing (a lead model for the first turns, a
> planner model for planning steps, a refusal retry model): `specs/model-routing-and-review-loops.md`.
> Nothing routes a live prompt by guessing its complexity.

## Overview

The Intelligent Task-Based Model Router dynamically selects the optimal model configuration for a given prompt, subtask, or automation. It eliminates the friction of manually switching between lightweight models (for simple tasks, quick edits, or commit messages) and deep reasoning frontier models (for complex architecture planning, multi-file refactoring, or subtle debugging).

Inspired by the Cursor Router and OpenCode adaptive effort selectors, the router supports configurable strategy modes while ensuring complete provider neutrality and local-first execution.

## Routing Strategy Modes

1. **`cost_saving`**: Prioritizes local on-device models (Apple MLX, Ollama, llama.cpp) and fast low-cost endpoints. Ideal for offline work, simple formatting, and high-frequency queries.
2. **`balanced` (Default)**: Classifies prompt complexity. Direct edits, single-file queries, and formatting go to fast models; architectural refactoring and multi-tool planning route to capable reasoning models.
3. **`max_intelligence`**: Routes all tasks to the most capable reasoning model configured (e.g. Claude Opus 5.5, GPT-6 Luna, or deep local MLX models).
4. **`manual`**: Bypasses dynamic routing and strictly respects the explicitly selected model in the composer.

## Complexity Classification Factors

The router evaluates:
- **Prompt intent**: Presence of architectural terms (`refactor`, `architecture`, `isolate`, `protocol`, `concurrency`, `race condition`).
- **Context payload**: Number and size of file attachments, diff sizes, and session turn depth.
- **Tool requirements**: Tasks requiring multi-step tool loops (e.g. bash execution, AST analysis) escalate complexity.
- **Code volume**: Editing multiple files or generating comprehensive test suites escalates complexity.

## Contract & Key Types

```typescript
export type RouterStrategyMode = "cost_saving" | "balanced" | "max_intelligence" | "manual";

export type TaskComplexityLevel = "low" | "medium" | "high" | "extreme";

export interface ModelRoutingDecision {
  selectedModelId: string;
  selectedProviderId: string;
  complexity: TaskComplexityLevel;
  strategy: RouterStrategyMode;
  reasoning: string;
  estimatedTokens: number;
}
```
