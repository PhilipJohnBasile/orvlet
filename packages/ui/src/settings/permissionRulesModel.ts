import {
  PERMISSION_RULE_REASON_MAX_CHARS,
  formatPermissionRuleLabel,
  type OrvletEditablePermissionRule,
  type OrvletPermissionRulesTestResult,
  type OrvletProjectPermissionRules,
} from "@orvlet/shared";

/**
 * Pure helpers of Settings → Command sandbox → Permission rules (specs/tool-approvals.md, "Rule
 * reasons and the rule tester"): adding and removing rules, and the tester's result line.
 */

export type PermissionRuleBehavior = keyof OrvletProjectPermissionRules;

/** Shown in this order: what is refused first, then what asks, then what is allowed. */
export const PERMISSION_RULE_BEHAVIORS: readonly PermissionRuleBehavior[] = ["deny", "ask", "allow"];

export const PERMISSION_RULE_BEHAVIOR_LABELS: Record<PermissionRuleBehavior, string> = {
  deny: "Deny",
  ask: "Ask",
  allow: "Allow",
};

/** Tool name used by "Always allow reading this file in this project" (secret files). */
const SECRET_READ_RULE_TOOL_NAME = "SecretRead";

export interface PermissionRuleDraft {
  behavior: PermissionRuleBehavior;
  toolName: string;
  ruleContent: string;
  reason: string;
}

export type PermissionRuleDraftResult =
  | { ok: true; rules: OrvletProjectPermissionRules }
  | { ok: false; error: string };

/** The rules with the draft added at the end of its behavior; duplicates and bad input refused. */
export function addPermissionRule(
  rules: OrvletProjectPermissionRules,
  draft: PermissionRuleDraft,
): PermissionRuleDraftResult {
  const toolName = draft.toolName.trim();
  const ruleContent = draft.ruleContent.trim();
  const reason = draft.reason.replace(/\s+/gu, " ").trim();
  if (!toolName) return { ok: false, error: "Enter the tool the rule applies to, for example Bash." };
  if (/[()]/u.test(toolName)) {
    return { ok: false, error: "Enter only the tool name, and the pattern in its own field." };
  }
  if (reason.length > PERMISSION_RULE_REASON_MAX_CHARS) {
    return { ok: false, error: `Keep the reason under ${PERMISSION_RULE_REASON_MAX_CHARS} characters.` };
  }
  const duplicate = rules[draft.behavior].some(
    (rule) => rule.toolName === toolName && (rule.ruleContent ?? "") === ruleContent,
  );
  if (duplicate) return { ok: false, error: "This rule already exists." };
  const rule: OrvletEditablePermissionRule = {
    toolName,
    ...(ruleContent ? { ruleContent } : {}),
    ...(reason ? { reason } : {}),
  };
  return { ok: true, rules: { ...rules, [draft.behavior]: [...rules[draft.behavior], rule] } };
}

export function removePermissionRule(
  rules: OrvletProjectPermissionRules,
  behavior: PermissionRuleBehavior,
  index: number,
): OrvletProjectPermissionRules {
  return { ...rules, [behavior]: rules[behavior].filter((_rule, position) => position !== index) };
}

/** How a rule reads in the list: `Bash(npm:*)`, or "Read secret file: /repo/.env". */
export function describePermissionRule(rule: OrvletEditablePermissionRule): string {
  if (rule.toolName === SECRET_READ_RULE_TOOL_NAME && rule.ruleContent) {
    return `Read secret file: ${rule.ruleContent}`;
  }
  return formatPermissionRuleLabel(rule);
}

/**
 * Added to a deny or ask result for a line the rules cannot follow (specs/tool-approvals.md, "Shell
 * scripts are opaque"), so `sh plan.sh` is not read as matching `Bash(sh deny.sh)` by name.
 */
export const PERMISSION_RULE_TEST_FAIL_CLOSED_NOTE =
  "Orvlet cannot read every command this runs (such as a shell script file), so every deny and ask rule applies to it.";

/** The tester's result line. */
export function describePermissionRuleTest(result: OrvletPermissionRulesTestResult): string {
  if (result.behavior === "none" || !result.rule) {
    return "No rule matches: the task's permission mode decides.";
  }
  const label = describePermissionRule(result.rule);
  const reason = result.rule.reason ? `: ${result.rule.reason}` : "";
  const note = result.failClosed ? `. ${PERMISSION_RULE_TEST_FAIL_CLOSED_NOTE}` : "";
  switch (result.behavior) {
    case "deny":
      return `Denied by ${label}${reason}${note}`;
    case "ask":
      return `Asks: ${label}${reason}${note}`;
    case "allow":
      return `Allowed by ${label}${reason}`;
  }
}
