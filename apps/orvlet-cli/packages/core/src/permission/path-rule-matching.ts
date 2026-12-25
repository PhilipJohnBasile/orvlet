// Project rules for tools that name files (specs/tool-approvals.md, "Path rules for file tools").
// A path is matched as written, normalized relative to the working folder (so `./a.txt` and
// `sub/../a.txt` meet a rule for `a.txt`) and as an absolute path. On a case-insensitive volume
// deny and ask rules also ignore case (`A.TXT` is the same file as `a.txt`); allow rules stay exact,
// so a case variant never widens what the user allowed.
import { isAbsolute, posix, relative, resolve, sep, win32 } from "node:path";
import type { PermissionRuleBehavior } from "@orvlet/contracts";
import { wildcardToRegExp } from "./rule-matching.js";

/** Input field that holds the file or folder a tool names, for the tools that name one. */
export const FILE_PATH_RULE_FIELDS: ReadonlyMap<string, string> = new Map([
  ["Read", "file_path"],
  ["Edit", "file_path"],
  ["Write", "file_path"],
  // CsvFanout writes the output CSV it names (specs/subagent-delegation-controls.md).
  ["CsvFanout", "file_path"],
  // GenerateImage writes a PNG (specs/orvlet-engine-images.md).
  ["GenerateImage", "path"],
  ["CreateDocument", "file_path"],
  // specs/spec-graph.md: both write a markdown spec file.
  ["SpecCreate", "file_path"],
  ["SpecEditFrontmatter", "file_path"],
  ["EditDocumentElements", "file_path"],
  ["MultiEdit", "file_path"],
  ["NotebookEdit", "notebook_path"],
  ["Grep", "path"],
  ["Glob", "path"],
  ["ast_grep", "path"],
  // specs/hashline-edits.md, specs/security-scan.md, specs/merge-conflicts.md
  ["HashlineEdit", "file_path"],
  ["security_scan", "path"],
  // The baseline file security_baseline writes.
  ["security_baseline", "baseline"],
  ["ResolveConflicts", "path"],
]);

export interface PathRuleMatchOptions {
  /** The workspace volume ignores case (see path-case-sensitivity.ts). */
  caseInsensitivePaths?: boolean;
}

function toSlashPath(value: string): string {
  return value.replace(/\\/gu, "/");
}

function isWindowsDrivePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(value);
}

/** True when `path` lies inside `root` (not equal to it). */
function relativeInside(root: string, path: string): string | undefined {
  if (isWindowsDrivePath(root) && isWindowsDrivePath(path)) {
    const normRoot = toSlashPath(root).replace(/\/+$/u, "");
    const normPath = toSlashPath(path);
    const rootPrefix = `${normRoot}/`;
    if (normPath.toLowerCase().startsWith(rootPrefix.toLowerCase())) {
      const rest = normPath.slice(rootPrefix.length);
      return rest.length > 0 && !rest.split("/").includes("..") ? rest : undefined;
    }
    return undefined;
  }
  const inside = relative(root, path);
  return inside && inside !== ".." && !inside.startsWith(`..${sep}`) && !inside.startsWith("../") && !isAbsolute(inside)
    ? inside
    : undefined;
}

/**
 * The subjects a path rule is matched against: the path as written, its normalized form relative to
 * the working folder when it lies inside it, and its absolute form (always last), including
 * slash-normalized equivalents so Windows backslashes never bypass POSIX-style deny/ask rules.
 */
export function filePathRuleSubjects(path: string, workingDirectory: string | undefined): string[] {
  const slashPath = toSlashPath(path);
  if (!workingDirectory) return [...new Set([path, slashPath])];
  if (isWindowsDrivePath(workingDirectory)) {
    const resolvedRoot = win32.resolve(workingDirectory);
    const resolvedAbsolute = win32.resolve(resolvedRoot, path);
    const normRoot = toSlashPath(resolvedRoot).replace(/\/+$/u, "");
    const slashAbsolute = toSlashPath(resolvedAbsolute);
    const inside = relativeInside(normRoot, slashAbsolute);
    return [
      ...new Set([
        path,
        slashPath,
        ...(inside ? [inside] : []),
        slashAbsolute,
        resolvedAbsolute,
      ]),
    ];
  }
  const usePosix = workingDirectory.startsWith("/") && !isWindowsDrivePath(path);
  const absolute = usePosix ? posix.resolve(workingDirectory, slashPath) : resolve(workingDirectory, slashPath);
  const inside = usePosix
    ? (() => {
        const rel = posix.relative(workingDirectory, absolute);
        return rel && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("/") ? rel : undefined;
      })()
    : relativeInside(workingDirectory, absolute);
  const slashInside = inside ? toSlashPath(inside) : undefined;
  const slashAbsolute = toSlashPath(absolute);
  return [
    ...new Set([
      path,
      slashPath,
      ...(inside ? [inside] : []),
      ...(slashInside ? [slashInside] : []),
      slashAbsolute,
      absolute,
    ]),
  ];
}

/** Whether rules of `behavior` compare paths without case. */
export function ignoresCase(behavior: PermissionRuleBehavior, options: PathRuleMatchOptions | undefined): boolean {
  return behavior !== "allow" && options?.caseInsensitivePaths === true;
}

/** One subject against one rule's content (`*` is a wildcard). */
export function matchesPathRuleContent(subject: string, ruleContent: string, ignoreCase: boolean): boolean {
  const normSubject = toSlashPath(subject);
  const normRule = toSlashPath(ruleContent);
  if (normRule.includes("*")) return wildcardToRegExp(normRule, { ignoreCase }).test(normSubject);
  return ignoreCase ? normSubject.toLowerCase() === normRule.toLowerCase() : normSubject === normRule;
}

function hasParentSegment(path: string): boolean {
  return path.split(/[\\/]/).includes("..");
}

/** Whether any of `subjects` matches the rule's content. */
export function pathRuleMatches(
  subjects: readonly string[],
  ruleContent: string,
  behavior: PermissionRuleBehavior,
  options: PathRuleMatchOptions | undefined,
): boolean {
  const ignoreCase =
    ignoresCase(behavior, options) ||
    (behavior !== "allow" && subjects.some(isWindowsDrivePath));
  // An allow rule never meets a path through a written form with `..` segments (`src/../../x`);
  // its normalized forms are still matched (specs/tool-approvals.md, "Editable approval scope").
  const candidates = behavior === "allow" ? subjects.filter((subject) => !hasParentSegment(subject)) : subjects;
  return candidates.some((subject) => matchesPathRuleContent(subject, ruleContent, ignoreCase));
}
