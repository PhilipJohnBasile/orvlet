// Project permission rules for ApplyPatch (specs/patch-and-structural-edit-tools.md): rules written
// for Edit or ApplyPatch are matched against every file the patch names. A deny or ask rule applies
// when any file matches; an allow rule applies only when every file is covered. Paths are matched
// like the other file tools (specs/tool-approvals.md, "Path rules for file tools").
import type { PermissionRuleBehavior, PermissionRuleValue } from "@orvlet/contracts";
import { filePathRuleSubjects, pathRuleMatches, type PathRuleMatchOptions } from "../../permission/path-rule-matching.js";
import type { ToolPermissionRulePolicy } from "../types.js";
import { listPatchPathsLenient } from "./parse.js";

function ruleCovers(
  subjects: readonly string[],
  rule: PermissionRuleValue,
  behavior: PermissionRuleBehavior,
  options: PathRuleMatchOptions | undefined,
): boolean {
  if (!rule.ruleContent) return true;
  return pathRuleMatches(subjects, rule.ruleContent, behavior, options);
}

export function resolvePatchRulePolicy(input: unknown, workingDirectory: string | undefined): ToolPermissionRulePolicy {
  const text =
    typeof input === "object" && input !== null && typeof (input as { patch_text?: unknown }).patch_text === "string"
      ? (input as { patch_text: string }).patch_text
      : "";
  return resolveFileRulePolicy(listPatchPathsLenient(text), workingDirectory, "ApplyPatch");
}

export function resolveFileRulePolicy(paths: readonly string[], workingDirectory: string | undefined, toolName: string): ToolPermissionRulePolicy {
  // Each file is matched as written, normalized relative to the working folder (so `./a.txt` and
  // `sub/../a.txt` meet a rule for `a.txt`) and as an absolute path. The absolute path comes last.
  const subjects = paths.map((path) => filePathRuleSubjects(path, workingDirectory));
  const absolute = subjects.map((pair) => pair.at(-1)!);
  return {
    evaluateRules: (behavior, rules, options) => {
      if (subjects.length === 0) return rules.some((rule) => !rule.ruleContent);
      if (behavior === "allow") return subjects.every((pair) => rules.some((rule) => ruleCovers(pair, rule, behavior, options)));
      return subjects.some((pair) => rules.some((rule) => ruleCovers(pair, rule, behavior, options)));
    },
    suggestedPermissionUpdates: [
      {
        type: "addRules",
        behavior: "allow",
        rules: absolute.length > 0 ? absolute.map((path) => ({ toolName, ruleContent: path })) : [{ toolName }],
      },
    ],
  };
}
