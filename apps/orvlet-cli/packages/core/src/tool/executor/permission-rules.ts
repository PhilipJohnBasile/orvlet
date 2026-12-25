import type { PermissionRuleset, PermissionUpdate } from "@orvlet/contracts";

export function applyPermissionUpdates(
  current: PermissionRuleset,
  updates: PermissionUpdate[],
): PermissionRuleset {
  let next: PermissionRuleset = {
    ...current,
    version: 1,
  };

  for (const update of updates) {
    if (update.type !== "addRules") continue;
    const existing = getPermissionRules(next, update.behavior);
    next = {
      ...next,
      [update.behavior]: dedupePermissionRules([...existing, ...update.rules]),
    };
  }

  return next;
}

function getPermissionRules(
  ruleset: PermissionRuleset,
  behavior: PermissionUpdate["behavior"],
): NonNullable<PermissionRuleset["allow"]> {
  const rules = ruleset[behavior];
  return Array.isArray(rules) ? rules : [];
}

function dedupePermissionRules(
  rules: NonNullable<PermissionRuleset["allow"]>,
): NonNullable<PermissionRuleset["allow"]> {
  const seen = new Map<string, number>();
  const deduped: NonNullable<PermissionRuleset["allow"]> = [];

  for (const rule of rules) {
    const key = `${rule.toolName}\u0000${rule.ruleContent ?? ""}`;
    const index = seen.get(key);
    if (index === undefined) {
      seen.set(key, deduped.length);
      deduped.push(rule);
      continue;
    }
    // A later rule that records another tool definition replaces the earlier one in place (the
    // user re-approved a changed MCP tool, or an old rule is pinned); its reason is kept.
    const existing = deduped[index]!;
    if (
      rule.toolDefinition &&
      (rule.toolDefinition.hash !== existing.toolDefinition?.hash ||
        (rule.toolDefinition.serverHash !== undefined && rule.toolDefinition.serverHash !== existing.toolDefinition?.serverHash))
    ) {
      deduped[index] = { ...existing, ...rule, ...(existing.reason && !rule.reason ? { reason: existing.reason } : {}) };
    }
  }

  return deduped;
}
