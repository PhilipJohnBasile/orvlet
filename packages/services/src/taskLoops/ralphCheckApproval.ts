// Approval of a Ralph loop's check command (specs/task-loops.md "Ralph check"): the same inputs
// as the agent's Bash tool (permission mode and project rules), decided before every run.
import type { RalphCheckPreflight } from "@orvlet/shared";
import type { TaskLoopRuleDecision } from "./taskLoopPorts.js";

export const RALPH_PLAN_MODE_REASON =
  "Ralph loops need a mode that can make changes; the task is in Plan mode.";

export type RalphCheckDecision =
  | { kind: "run" }
  | { kind: "ask" }
  | { kind: "needs-dialog" }
  | { kind: "refuse"; reason: string };

/**
 * `dialogApproved` is true when the user confirmed this exact command in the start dialog; it
 * approves the command for this loop only and never overrides a deny or ask rule or Plan mode.
 */
export function decideRalphCheck(input: {
  mode: string | null;
  rule: TaskLoopRuleDecision;
  dialogApproved: boolean;
}): RalphCheckDecision {
  if (input.mode === "plan") return { kind: "refuse", reason: RALPH_PLAN_MODE_REASON };
  if (input.rule.behavior === "deny") {
    return { kind: "refuse", reason: `A project rule denies this command${input.rule.rule ? `: ${input.rule.rule}` : ""}.` };
  }
  if (input.rule.behavior === "ask") return { kind: "ask" };
  if (input.rule.behavior === "allow") return { kind: "run" };
  if (input.mode === "yolo") return { kind: "run" };
  return input.dialogApproved ? { kind: "run" } : { kind: "needs-dialog" };
}

/** What the start dialog shows (ITaskLoopService.describeCheck). */
export function describeRalphApproval(input: {
  mode: string | null;
  rule: TaskLoopRuleDecision;
  sandbox: { ok: true; label: string } | { ok: false; reason: string };
}): RalphCheckPreflight {
  const decision = decideRalphCheck({ mode: input.mode, rule: input.rule, dialogApproved: false });
  if (decision.kind === "refuse") return { ok: false, reason: decision.reason };
  if (!input.sandbox.ok) return { ok: false, reason: input.sandbox.reason };
  const approval: Extract<RalphCheckPreflight, { ok: true }>["approval"] =
    decision.kind === "ask"
      ? "every-run"
      : decision.kind === "needs-dialog"
        ? "this-dialog"
        : input.rule.behavior === "allow"
          ? "rule-allow"
          : "full-access";
  return {
    ok: true,
    mode: input.mode,
    approval,
    ...(input.rule.rule ? { rule: input.rule.rule } : {}),
    sandbox: input.sandbox.label,
  };
}

/** A rule tester that cannot be reached counts as "ask" (specs/task-loops.md). */
export async function testRuleOrAsk(
  test: () => Promise<TaskLoopRuleDecision>,
): Promise<TaskLoopRuleDecision> {
  try {
    return await test();
  } catch {
    return { behavior: "ask" };
  }
}

const RULE_STRICTNESS: Readonly<Record<TaskLoopRuleDecision["behavior"], number>> = { allow: 0, none: 1, ask: 2, deny: 3 };

/**
 * Named verification stages (specs/task-loops.md): every stage command is tested and the strictest
 * decision wins (deny, then ask, then none, then allow), so one stage can never approve another.
 */
export async function testStageRules(
  commands: readonly string[],
  test: (command: string) => Promise<TaskLoopRuleDecision>,
): Promise<TaskLoopRuleDecision> {
  const decisions = await Promise.all(commands.map((command) => testRuleOrAsk(() => test(command))));
  return decisions.reduce((strictest, decision) =>
    RULE_STRICTNESS[decision.behavior] > RULE_STRICTNESS[strictest.behavior] ? decision : strictest,
  );
}
