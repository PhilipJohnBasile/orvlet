// The project's permission rules as they bear on client-protocol file and command requests
// (specs/client-protocol-extensions.md; specs/tool-approvals.md). The same rules, in the same order
// (deny, ask, allow), that decide the agent's own `Read`, `Write`, `Edit` and `Bash` calls.
import type { PermissionRuleset } from "@orvlet/contracts";
import { testToolCallAgainstPermissionRules } from "@orvlet/core";
import { pathRefusal } from "./workspace-paths.js";

export type PermissionRulesPort = (workspaceRoot: string) => Promise<PermissionRuleset | null>;

/** The behavior the rules give one tool call: `none` when no rule matches. */
export async function ruleBehavior(
  rules: PermissionRulesPort | undefined,
  workspaceRoot: string,
  toolNames: readonly string[],
  input: Record<string, unknown>,
): Promise<{ behavior: "deny" | "ask" | "allow" | "none"; rule?: string }> {
  if (!rules) return { behavior: "none" };
  let ruleset: PermissionRuleset | null;
  try {
    ruleset = await rules(workspaceRoot);
  } catch {
    // Rules that cannot be read are not guessed: the request is refused.
    throw pathRefusal("permission_rule", "The project's permission rules could not be read, so the request was not run.");
  }
  let result: { behavior: "deny" | "ask" | "allow" | "none"; rule?: string } = { behavior: "none" };
  for (const toolName of toolNames) {
    const decision = testToolCallAgainstPermissionRules(toolName, input, ruleset);
    const rank = { deny: 3, ask: 2, allow: 1, none: 0 } as const;
    if (rank[decision.behavior] > rank[result.behavior])
      result = { behavior: decision.behavior, ...(decision.rule ? { rule: `${decision.rule.toolName}${decision.rule.ruleContent ? `(${decision.rule.ruleContent})` : ""}` } : {}) };
  }
  return result;
}
