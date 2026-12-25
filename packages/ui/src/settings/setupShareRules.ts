// Reviewed rules of a shared setup (specs/share-my-setup.md, "Import"): the text form a shared setup
// carries, parsed into the rules editor's shape, and merged without duplicates.
import type { OrvletEditablePermissionRule, OrvletProjectPermissionRules } from "@orvlet/shared";

export type SharedRuleBehavior = keyof OrvletProjectPermissionRules;

/** `Bash(pnpm test)` → `{ toolName: "Bash", ruleContent: "pnpm test" }`. */
export function parseSharedRule(text: string): OrvletEditablePermissionRule | null {
  const match = /^([^()\s]+)(?:\((.*)\))?$/su.exec(text.trim());
  if (!match?.[1]) return null;
  return { toolName: match[1], ...(match[2]?.trim() ? { ruleContent: match[2].trim() } : {}) };
}

export function mergeSharedRules(
  current: OrvletProjectPermissionRules,
  chosen: ReadonlyArray<{ behavior: SharedRuleBehavior; rule: OrvletEditablePermissionRule }>,
): OrvletProjectPermissionRules {
  const next: OrvletProjectPermissionRules = { allow: [...current.allow], ask: [...current.ask], deny: [...current.deny] };
  for (const { behavior, rule } of chosen) {
    const same = (entry: OrvletEditablePermissionRule) =>
      entry.toolName === rule.toolName && (entry.ruleContent ?? "") === (rule.ruleContent ?? "");
    if (!next[behavior].some(same)) next[behavior].push({ ...rule, reason: "Added from a shared setup" });
  }
  return next;
}
