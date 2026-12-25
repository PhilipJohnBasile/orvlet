// Which project rule decides one tool call, for calls the user runs by hand outside a task (the MCP
// tool inspector, specs/mcp-server-mode.md). Same order as the permission service (deny, then ask,
// then allow) and the same matching as `PermissionService.matchesRule`: the rule's tool name equals
// the call's tool name, and a rule with a pattern matches the call's first subject field
// (`command`, `url`, `file_path`, `path`, `pattern`, `patch_text`). No mode applies here: when no
// rule matches, the caller asks.

import type { PermissionRuleBehavior, PermissionRuleValue, PermissionRuleset } from "@orvlet/contracts";
import { webFetchRuleSubjects, wildcardToRegExp } from "./rule-matching.js";
import { pickReportedRule } from "./rule-reasons.js";

const ORDER: readonly PermissionRuleBehavior[] = ["deny", "ask", "allow"];
const SUBJECT_KEYS = ["command", "url", "file_path", "notebook_path", "path", "pattern", "patch_text"] as const;

function ruleSubjects(input: unknown, toolName: string): string[] {
  if (typeof input === "string") return [input];
  if (!input || typeof input !== "object") return [];
  const record = input as Record<string, unknown>;
  if (toolName === "WebFetch" && typeof record.url === "string") return webFetchRuleSubjects(record.url);
  for (const key of SUBJECT_KEYS) {
    const value = record[key];
    if (typeof value === "string") return [value];
  }
  return [];
}

function matchesContent(subject: string, ruleContent: string): boolean {
  if (ruleContent.endsWith(":*")) {
    const prefix = ruleContent.slice(0, -2);
    return subject === prefix || subject.startsWith(`${prefix} `) || subject.startsWith(`${prefix}\t`);
  }
  if (ruleContent.includes("*")) return wildcardToRegExp(ruleContent).test(subject);
  return subject === ruleContent;
}

function matches(rule: PermissionRuleValue, toolName: string, input: unknown): boolean {
  if (rule.toolName !== toolName) return false;
  if (!rule.ruleContent) return true;
  return ruleSubjects(input, toolName).some((subject) => matchesContent(subject, rule.ruleContent!));
}

export interface ToolCallRuleTestResult {
  behavior: PermissionRuleBehavior | "none";
  rule?: PermissionRuleValue;
}

export function testToolCallAgainstPermissionRules(
  toolName: string,
  input: unknown,
  ruleset: PermissionRuleset | null | undefined,
): ToolCallRuleTestResult {
  for (const behavior of ORDER) {
    const rules = Array.isArray(ruleset?.[behavior]) ? ruleset[behavior] : [];
    const matching = rules.filter((rule) => typeof rule?.toolName === "string" && matches(rule, toolName, input));
    if (matching.length === 0) continue;
    const reported = pickReportedRule(matching) ?? matching[0];
    return { behavior, ...(reported ? { rule: reported } : {}) };
  }
  return { behavior: "none" };
}
