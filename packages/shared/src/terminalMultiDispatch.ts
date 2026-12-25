/**
 * Terminal overview and multi-session command dispatch models and validation.
 * See specs/terminal-multi-dispatch.md for behavioral requirements.
 */

export type TerminalOverviewStatus = "idle" | "running" | "terminated";

export interface TerminalSessionOverview {
  id: string;
  nickname: string;
  cwd: string;
  status: TerminalOverviewStatus;
  lastCommand?: string;
  lastActivityAt: string;
  previewLines: string[];
}

export interface MultiDispatchPlan {
  id: string;
  command: string;
  targetSessionIds: string[];
  createdAt: string;
  confirmed: boolean;
}

export interface MultiDispatchItemResult {
  sessionId: string;
  success: boolean;
  error?: string;
  dispatchedAt: string;
}

export interface MultiDispatchResult {
  planId: string;
  command: string;
  totalTargets: number;
  succeededCount: number;
  failedCount: number;
  results: MultiDispatchItemResult[];
  completedAt: string;
}

/**
 * Filters terminal sessions by nickname, directory, or status string.
 */
export function filterTerminalSessions(
  sessions: readonly TerminalSessionOverview[],
  query: string,
): TerminalSessionOverview[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...sessions];

  return sessions.filter((session) => {
    return (
      session.nickname.toLowerCase().includes(normalized) ||
      session.cwd.toLowerCase().includes(normalized) ||
      session.status.toLowerCase().includes(normalized) ||
      (session.lastCommand && session.lastCommand.toLowerCase().includes(normalized))
    );
  });
}

/**
 * Creates and validates a multi-session command dispatch plan.
 * Throws an Error if command is blank or target list is empty.
 */
export function createMultiDispatchPlan(
  command: string,
  targetSessionIds: readonly string[],
): MultiDispatchPlan {
  const trimmed = command.trim();
  if (!trimmed) {
    throw new Error("Dispatch command cannot be empty.");
  }

  const uniqueTargets = [...new Set(targetSessionIds.map((s) => s.trim()).filter(Boolean))];
  if (uniqueTargets.length === 0) {
    throw new Error("At least one target terminal session must be selected.");
  }

  return {
    id: `dispatch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    command: trimmed,
    targetSessionIds: uniqueTargets,
    createdAt: new Date().toISOString(),
    confirmed: false,
  };
}

/**
 * Executes a verified multi-session dispatch plan across target terminals.
 * Never halts entire batch on individual session failure.
 */
export async function executeMultiDispatchPlan(
  plan: MultiDispatchPlan,
  dispatchFn: (sessionId: string, command: string) => Promise<void>,
): Promise<MultiDispatchResult> {
  // specs/terminal-workbench.md, "Overview and dispatch": nothing is sent without the confirmation.
  if (!plan.confirmed) throw new Error("Confirm the command before it is sent to several terminals.");
  const results: MultiDispatchItemResult[] = [];

  for (const sessionId of plan.targetSessionIds) {
    const timestamp = new Date().toISOString();
    try {
      await dispatchFn(sessionId, plan.command);
      results.push({
        sessionId,
        success: true,
        dispatchedAt: timestamp,
      });
    } catch (err) {
      results.push({
        sessionId,
        success: false,
        error: err instanceof Error ? err.message : String(err),
        dispatchedAt: timestamp,
      });
    }
  }

  const succeededCount = results.filter((r) => r.success).length;

  return {
    planId: plan.id,
    command: plan.command,
    totalTargets: plan.targetSessionIds.length,
    succeededCount,
    failedCount: plan.targetSessionIds.length - succeededCount,
    results,
    completedAt: new Date().toISOString(),
  };
}

/** The plan after the user confirmed it in the confirmation dialog. */
export function confirmMultiDispatchPlan(plan: MultiDispatchPlan): MultiDispatchPlan {
  return { ...plan, confirmed: true };
}
