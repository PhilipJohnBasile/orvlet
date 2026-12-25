// Skill and workflow scenario harness (specs/skill-scenario-eval.md): the three budgets.
// `maxTurns` bounds the assistant turns of one message's run, `maxToolCalls` and `maxWallTimeMs`
// bound the whole scenario. The harness spends what a run used and stops instead of starting a run
// that cannot fit; an in-run stop arrives as the `cap` of the run's partial result line.

export interface ScenarioBudgets {
  /** Assistant turns one message's run may spend (the headless run's `maxTurns` cap). */
  maxTurns: number;
  /** Tool calls the whole scenario may spend. */
  maxToolCalls: number;
  /** Wall-clock budget of the whole scenario. */
  maxWallTimeMs: number;
}

export type AbortReason = "turn" | "tool-call" | "wall-time";

/** What a headless run receives: its per-run caps (`RunCapsRequest`'s shape, renamed fields kept). */
export interface RunCapsBudget {
  maxTurns: number;
  maxToolCalls: number;
  wallTimeMs: number;
}

export interface BudgetAbort {
  reason: AbortReason;
  detail: string;
}

/** The caps of the caps field that stop a run: the closed set `prompt-run-outcome.ts` writes. */
export const RUN_CAP_VALUES = ["max_turns", "budget_exhausted", "tool_call_cap", "wall_time"] as const;

/** What one partial run already tells the harness, before any derived check. */
export function abortForRunCap(cap: unknown, budgets: ScenarioBudgets): BudgetAbort | undefined {
  if (cap === "max_turns") {
    return {
      reason: "turn",
      detail: `The run stopped at the turn budget: ${budgets.maxTurns} assistant turns for one message.`,
    };
  }
  if (cap === "tool_call_cap") {
    return {
      reason: "tool-call",
      detail: `The run stopped at the tool-call budget of ${budgets.maxToolCalls} calls.`,
    };
  }
  if (cap === "wall_time") {
    return {
      reason: "wall-time",
      detail: `The run stopped at the wall-time budget of ${budgets.maxWallTimeMs} ms.`,
    };
  }
  return undefined;
}

export interface BudgetTracker {
  readonly budgets: ScenarioBudgets;
  elapsedMs(now?: number): number;
  /** Caps for the next run: everything the scenario still has. Never called on an exhausted budget. */
  capsForNextRun(toolCallsSpent: number): RunCapsBudget;
  /**
   * Why no further message may be issued: a partial run's cap first, then the scenario-wide
   * tool-call and wall-time budgets the harness has recorded. `null` while the scenario may go on.
   */
  exhausted(input: {
    toolCallsSpent: number;
    cap?: unknown;
    now?: number;
  }): BudgetAbort | undefined;
}

export function createBudgetTracker(
  budgets: ScenarioBudgets,
  options: { startedAt?: number; now?: () => number } = {},
): BudgetTracker {
  const now = options.now ?? Date.now;
  const startedAt = options.startedAt ?? now();
  const elapsedMs = (at: number = now()): number => at - startedAt;
  return {
    budgets,
    elapsedMs,
    capsForNextRun(toolCallsSpent: number): RunCapsBudget {
      return {
        maxTurns: budgets.maxTurns,
        // A fully spent tool budget hands the run 0: its first tool call then exceeds it, so the
        // run stops instead of getting a call the scenario no longer has.
        maxToolCalls: Math.max(0, budgets.maxToolCalls - toolCallsSpent),
        wallTimeMs: Math.max(1, budgets.maxWallTimeMs - elapsedMs()),
      };
    },
    exhausted({ toolCallsSpent, cap, now: at }): BudgetAbort | undefined {
      const fromCap = abortForRunCap(cap, budgets);
      if (fromCap) return fromCap;
      if (toolCallsSpent > budgets.maxToolCalls) {
        return {
          reason: "tool-call",
          detail: `The scenario spent ${toolCallsSpent} of ${budgets.maxToolCalls} tool calls.`,
        };
      }
      const spent = elapsedMs(at);
      if (spent > budgets.maxWallTimeMs) {
        return {
          reason: "wall-time",
          detail: `The scenario spent ${spent} ms of its ${budgets.maxWallTimeMs} ms wall-time budget.`,
        };
      }
      return undefined;
    },
  };
}
