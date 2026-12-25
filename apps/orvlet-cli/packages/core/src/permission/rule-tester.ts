// "Test a command" in Settings (specs/tool-approvals.md, "Rule reasons and the rule tester"): which
// project rule decides a shell command, evaluated with the runtime's own Bash rule policy in the
// permission service's order (deny, then ask, then allow). It never runs anything and ignores modes,
// the command sandbox and the secret-file check.

import type { PermissionRuleBehavior, PermissionRuleValue, PermissionRuleset } from "@orvlet/contracts";
import { resolveBashPermissionRulePolicy } from "../tool/handlers/bash-command-permission-policy.js";
import { reachableCommands } from "../tool/handlers/bash-command-reach.js";
import { pickReportedRule } from "./rule-reasons.js";

export interface PermissionRuleTestResult {
  /** The deciding behavior, or `none` when no rule matches and the permission mode decides. */
  behavior: PermissionRuleBehavior | "none";
  /** The rule reported for the decision (the first matching one with a reason, else the first). */
  rule?: PermissionRuleValue;
  /** Every rule of the deciding behavior that matches a part of the command. */
  matchingRules: PermissionRuleValue[];
  /**
   * A deny or ask decision for a line the rules cannot follow (a shell script file, a computed
   * command name, …): every deny and ask rule matches it, not only the reported one.
   */
  failClosed?: true;
}

const ORDER: readonly PermissionRuleBehavior[] = ["deny", "ask", "allow"];

export function testCommandAgainstPermissionRules(
  command: string,
  ruleset: PermissionRuleset | null | undefined,
): PermissionRuleTestResult {
  const policy = resolveBashPermissionRulePolicy({ command });
  if (!policy || command.trim().length === 0) return { behavior: "none", matchingRules: [] };
  for (const behavior of ORDER) {
    const rules = (Array.isArray(ruleset?.[behavior]) ? ruleset[behavior] : []).filter(
      (rule) => rule.toolName === "Bash",
    );
    if (rules.length === 0 || !policy.evaluateRules(behavior, rules)) continue;
    if (behavior === "ask") {
      const specificAsk = rules.filter((rule) => Boolean(rule.ruleContent?.trim()));
      const exactAllow = (Array.isArray(ruleset?.allow) ? ruleset.allow : []).filter(
        (rule) => rule.toolName === "Bash" && Boolean(rule.ruleContent?.trim()) && !rule.ruleContent!.includes("*"),
      );
      if (
        exactAllow.length > 0 &&
        (specificAsk.length === 0 || !policy.evaluateRules("ask", specificAsk)) &&
        policy.evaluateRules("allow", exactAllow)
      ) {
        continue;
      }
    }
    // "ask" evaluates a single rule against any part of the command, which is what the list shows.
    const matchingRules = rules.filter((rule) => policy.evaluateRules("ask", [rule]));
    const reported = pickReportedRule(matchingRules) ?? rules[0];
    const failClosed = behavior !== "allow" && reachableCommands(command).failClosed;
    return {
      behavior,
      ...(reported ? { rule: reported } : {}),
      matchingRules,
      ...(failClosed ? { failClosed: true as const } : {}),
    };
  }
  return { behavior: "none", matchingRules: [] };
}
