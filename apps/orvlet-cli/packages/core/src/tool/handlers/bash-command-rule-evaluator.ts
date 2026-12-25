import type { PermissionRuleBehavior, PermissionRuleValue } from "@orvlet/contracts";
import { wildcardToRegExp } from "../../permission/rule-matching.js";

interface BashRuleEvaluationInput {
  allSubjectGroups: readonly (readonly string[])[];
  behavior: PermissionRuleBehavior;
  exactCommands: readonly string[];
  requiredSubjectGroups: readonly (readonly string[])[];
  rules: readonly PermissionRuleValue[];
  safe: boolean;
  /**
   * Every command the line can run, words joined (bash-command-reach.ts). Deny and ask rules match
   * against these whether or not the line is safe for prefix rules.
   */
  reachableSubjects?: readonly string[];
  /** The line cannot be followed: deny and ask rules fail closed. */
  reachFailClosed?: boolean;
}

export function evaluateBashRules(input: BashRuleEvaluationInput): boolean {
  if (input.rules.some((rule) => !rule.ruleContent)) return true;
  if (
    input.exactCommands.some((command) => command.length > 0) &&
    input.rules.some((rule) => input.exactCommands.includes(rule.ruleContent ?? ""))
  ) {
    return true;
  }
  if (input.behavior !== "allow") {
    // Deny and ask (specs/tool-approvals.md, "What deny and ask rules see").
    if (input.reachFailClosed) return true;
    const subjects = [
      ...(input.safe ? input.allSubjectGroups.flat() : []),
      ...(input.reachableSubjects ?? []),
    ];
    return subjects.some((subject) =>
      input.rules.some((rule) => matchesInvocationRule(subject, rule.ruleContent)),
    );
  }
  if (!input.safe) return false;
  const subjectGroups = input.requiredSubjectGroups;
  if (subjectGroups.length === 0) return false;
  return subjectGroups.every((subjects) =>
    subjects.some((subject) =>
      input.rules.some((rule) => matchesInvocationRule(subject, rule.ruleContent)),
    ),
  );
}

function matchesInvocationRule(subject: string, ruleContent: string | undefined): boolean {
  if (!ruleContent) return true;
  if (ruleContent.endsWith(":*")) {
    const prefix = ruleContent.slice(0, -2);
    return (
      subject === prefix || subject.startsWith(`${prefix} `) || subject.startsWith(`${prefix}\t`)
    );
  }
  if (ruleContent.includes("*")) return wildcardToRegExp(ruleContent).test(subject);
  return subject === ruleContent;
}
