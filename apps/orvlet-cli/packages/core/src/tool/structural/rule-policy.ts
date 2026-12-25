// Project permission rules for ast_edit (specs/patch-and-structural-edit-tools.md, "ast_edit"): a
// rewrite of a folder changes files the permission layer cannot list before it runs, so an Edit
// deny or ask rule applies when the file or folder it names may lie inside the rewritten path. An
// allow rule applies only when it names the rewritten path itself (or has no content).
import { extname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { STRUCTURAL_LANGUAGE_EXTENSIONS, type PermissionRuleValue } from "@orvlet/contracts";
import { ignoresCase, matchesPathRuleContent, type PathRuleMatchOptions } from "../../permission/path-rule-matching.js";
import type { ToolPermissionRulePolicy } from "../types.js";

const FILE_EXTENSIONS = new Set(Object.values(STRUCTURAL_LANGUAGE_EXTENSIONS).flat());

function isInsideOrEqual(root: string, path: string, ignoreCase = false, usePosix = false): boolean {
  const r = usePosix ? root.replace(/\\/gu, "/") : root;
  const p = usePosix ? path.replace(/\\/gu, "/") : path;
  const rel = usePosix
    ? posix.relative(ignoreCase ? r.toLowerCase() : r, ignoreCase ? p.toLowerCase() : p)
    : relative(ignoreCase ? r.toLowerCase() : r, ignoreCase ? p.toLowerCase() : p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${usePosix ? "/" : sep}`) && !(usePosix ? rel.startsWith("/") : isAbsolute(rel)));
}

export function resolveAstEditRulePolicy(input: unknown, workingDirectory: string | undefined): ToolPermissionRulePolicy {
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const written = typeof record.path === "string" && record.path.trim() ? record.path.trim() : ".";
  const apply = record.apply === true;
  const usePosix = Boolean(workingDirectory?.startsWith("/"));
  const base = workingDirectory ?? "";
  const target = workingDirectory
    ? (usePosix ? posix.resolve(workingDirectory, written.replace(/\\/gu, "/")) : resolve(workingDirectory, written))
    : written;
  const normalized = workingDirectory
    ? (usePosix ? posix.relative(workingDirectory, target) : relative(workingDirectory, target))
    : "";
  const subjects = [
    ...new Set([written, ...(normalized && isInsideOrEqual(base, target, false, usePosix) ? [normalized] : []), target]),
  ];
  // A path with a structural file extension names one file; anything else may be a folder.
  const namesOneFile = FILE_EXTENSIONS.has(extname(target).slice(1).toLowerCase());

  const ruleApplies = (
    behavior: "allow" | "deny" | "ask",
    rule: PermissionRuleValue,
    options: PathRuleMatchOptions | undefined,
  ): boolean => {
    const content = rule.ruleContent;
    if (!content) return true;
    // Deny and ask rules ignore case on a case-insensitive volume; allow rules stay exact.
    const ignoreCase = ignoresCase(behavior, options);
    if (subjects.some((subject) => matchesPathRuleContent(subject, content, ignoreCase))) return true;
    if (behavior === "allow" || !apply || namesOneFile || !workingDirectory) return false;
    // The literal part of the rule (before any wildcard) names a file or folder; it is affected
    // when it lies inside the rewritten folder, or the folder lies inside it.
    const literal = content.includes("*") ? content.slice(0, content.indexOf("*")) : content;
    const rulePath = usePosix ? posix.resolve(workingDirectory, literal.replace(/\\/gu, "/")) : resolve(workingDirectory, literal);
    return isInsideOrEqual(target, rulePath, ignoreCase, usePosix) || isInsideOrEqual(rulePath, target, ignoreCase, usePosix);
  };

  return {
    evaluateRules: (behavior, rules, options) => rules.some((rule) => ruleApplies(behavior, rule, options)),
    suggestedPermissionUpdates: [
      { type: "addRules", behavior: "allow", rules: [{ toolName: "ast_edit", ruleContent: target }] },
    ],
  };
}
