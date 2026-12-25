// Whether deny and ask rules of a file tool call ignore case (specs/tool-approvals.md, "Path rules
// for file tools"): only for tools that name files, only when the project has a deny or ask rule
// with a pattern, and only when the workspace volume ignores case (detected once per root).
import type { PermissionRuleset } from "@orvlet/contracts";
import { detectCaseInsensitivePaths } from "../../permission/path-case-sensitivity.js";
import { FILE_PATH_RULE_FIELDS } from "../../permission/path-rule-matching.js";
import type { ToolExecutorDeps } from "./types.js";

/** Tools whose rules match file paths: the file tools plus ApplyPatch and ast_edit (own policies). */
function namesFiles(toolName: string): boolean {
  return FILE_PATH_RULE_FIELDS.has(toolName) || toolName === "ApplyPatch" || toolName === "edit_files_batch" || toolName === "ast_edit";
}

function hasPatternRule(rules: PermissionRuleset | null | undefined, behavior: "deny" | "ask"): boolean {
  const list = rules?.[behavior];
  return Array.isArray(list) && list.some((rule) => typeof rule?.ruleContent === "string" && rule.ruleContent.length > 0);
}

export async function resolveCaseInsensitivePaths(
  deps: Pick<ToolExecutorDeps, "fileSystemPort" | "getWorkingDirectory" | "getWorkspaceRoot">,
  toolName: string,
  projectRules: PermissionRuleset | null | undefined,
): Promise<boolean> {
  if (!namesFiles(toolName)) return false;
  if (!hasPatternRule(projectRules, "deny") && !hasPatternRule(projectRules, "ask")) return false;
  const root = deps.getWorkspaceRoot() || deps.getWorkingDirectory();
  const port = deps.fileSystemPort;
  return detectCaseInsensitivePaths(root, async (path) => {
    if (!port) return undefined;
    return (await port.stat({ path })).fileId;
  });
}
