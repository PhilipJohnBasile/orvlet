// The run-wide tool-step budget of a bounded profile (specs/dots.md, "Bounded runs"). A root turn
// of a session whose profile sets `maxToolSteps` starts one budget; its subagents and workflow
// children receive the same object (`AgentRuntimeConfig.toolStepBudget`), so every model step of
// the parent and of all its children draws from one count. Runtime-only; never persisted.

import type { ToolStepBudget } from "./types.js";

/** The budget of each runtime's current turn, for the children that turn starts. */
const currentBudgets = new WeakMap<object, ToolStepBudget>();

interface BudgetOwner {
  config: {
    agentProfile?: { maxToolSteps?: number };
    toolStepBudget?: ToolStepBudget;
  };
}

/**
 * The budget a new turn draws from: the run's shared budget for a child, a fresh one for a root
 * turn of a bounded profile, or none.
 */
export function beginTurnToolStepBudget(runtime: BudgetOwner): ToolStepBudget | undefined {
  const limit = runtime.config.agentProfile?.maxToolSteps;
  const budget = runtime.config.toolStepBudget ?? (limit ? { limit, used: 0 } : undefined);
  if (budget) currentBudgets.set(runtime, budget);
  else currentBudgets.delete(runtime);
  return budget;
}

/** The budget a child started now shares with this runtime's current turn. */
export function toolStepBudgetForChild(runtime: object): ToolStepBudget | undefined {
  return currentBudgets.get(runtime);
}

/** Takes one step from the budget; false when it is spent. */
export function takeToolStep(budget: ToolStepBudget): boolean {
  if (budget.used >= budget.limit) return false;
  budget.used += 1;
  return true;
}
