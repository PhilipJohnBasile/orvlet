// Files outside the project (specs/tool-approvals.md, "Files outside the project"). A file tool call
// that names a path outside the workspace asks, naming the folder, unless the folder was allowed for
// this task or project, or the task is in Full access. It runs after the other permission decisions
// (a deny stays a deny) and before the secret-file check.

import { tmpdir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import type { PermissionRuleValue, PermissionRuleset, PermissionUpdate } from "@orvlet/contracts";
import type { PermissionDecisionResult } from "../../permission/service.js";
import { listPatchPathsLenient } from "../apply-patch/parse.js";
import { isInside, resolveRealPath } from "../multi-file-change.js";
import type { ToolExecutorDeps } from "./types.js";
import { dataFileToolPaths } from "./data-file-tool-paths.js";

export const EXTERNAL_DIRECTORY_RULE_TOOL_NAME = "ExternalDirectory";
export const EXTERNAL_DIRECTORY_RULE_ID = "path.externalDirectory";
/** The reason of the ask starts with this; the UI reads the folders after it (one per line). */
export const EXTERNAL_DIRECTORY_REASON_PREFIX = "Outside this project: ";

export type ExternalDirectoryAccess = "read" | "write";

export interface ExternalDirectoryTargets {
  access: ExternalDirectoryAccess;
  /** Resolved folders outside the workspace that the call needs, without duplicates. */
  directories: string[];
}

type ExternalDirectoryDeps = Pick<
  ToolExecutorDeps,
  "fileSystemPort" | "getWorkingDirectory" | "getWorkspaceRoot" | "getMemoryRoot" | "externalDirectoryExemptions"
> &
  Partial<Pick<ToolExecutorDeps, "executionPort" | "workspaceIdentity" | "registry">>;

/**
 * The project's additional folders (specs/multi-folder-projects.md): each is inside the project like
 * the workspace root, so it never asks as "outside the project". None when the execution port cannot
 * tell.
 */
async function projectFolderRoots(deps: ExternalDirectoryDeps, workspaceRoot: string): Promise<string[]> {
  const port = deps.executionPort;
  if (!port?.resolveProjectFolders) return [];
  try {
    const state = await port.resolveProjectFolders({
      workspaceRoot,
      ...(deps.workspaceIdentity ? { workspaceIdentity: deps.workspaceIdentity } : {}),
    });
    return state.folders.map((folder) => resolve(folder));
  } catch {
    return [];
  }
}

export interface ToolPathShape {
  access: ExternalDirectoryAccess;
  paths: string[];
  /** The path names a folder when it is one (Grep, Glob, structural search). */
  mayBeFolder: boolean;
}

function stringField(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** The paths a file tool call names and whether it reads or writes them (also used by approval-controls.ts). */
export function fileToolPathShape(toolName: string, input: unknown): ToolPathShape | undefined {
  const one = (key: string): string[] => {
    const value = stringField(input, key);
    return value ? [value] : [];
  };
  switch (toolName) {
    case "Read":
      return { access: "read", paths: one("file_path"), mayBeFolder: false };
    case "Grep":
    case "Glob":
    case "ast_grep":
    // security_scan and ResolveConflicts (wave 8) read the file or folder their `path` names.
    case "security_scan":
    case "ResolveConflicts":
      return { access: "read", paths: one("path"), mayBeFolder: true };
    case "ast_edit": {
      const apply = input && typeof input === "object" && (input as Record<string, unknown>).apply === true;
      return { access: apply ? "write" : "read", paths: one("path"), mayBeFolder: true };
    }
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "HashlineEdit":
    case "CreateDocument":
    case "SpecCreate":
    case "SpecEditFrontmatter":
    case "EditDocumentElements":
      return { access: "write", paths: one("file_path"), mayBeFolder: false };
    case "NotebookEdit":
      return { access: "write", paths: one("notebook_path"), mayBeFolder: false };
    // The baseline it writes and the folder it scans (specs/security-scan.md); one write access
    // covers both, which is stricter than a read for the scan folder. The handler also refuses
    // either outside the workspace.
    case "security_baseline":
      return { access: "write", paths: [...one("baseline"), ...one("path")], mayBeFolder: true };
    // GenerateImage writes a new PNG at `path` under Write's permission (specs/orvlet-engine-images.md);
    // its handler checks the path only as written, so a link out of the project must ask here.
    case "GenerateImage":
      return { access: "write", paths: one("path"), mayBeFolder: false };
    case "ApplyPatch": {
      const patch = stringField(input, "patch_text");
      return { access: "write", paths: patch ? listPatchPathsLenient(patch) : [], mayBeFolder: false };
    }
    default: {
      // Tools reading several user data files (specs/campaign-workbench.md, specs/merchant-feed-cart.md);
      // one write access covers the change file and the exports it is based on.
      const data = dataFileToolPaths(toolName, input);
      if (!data) return undefined;
      return { access: data.write.length > 0 ? "write" : "read", paths: [...data.read, ...data.write], mayBeFolder: false };
    }
  }
}

/** Folders that never ask: temporary folders (read and write) and Orvlet's data folder (read). */
export function externalDirectoryExemptions(
  env: NodeJS.ProcessEnv = process.env,
): { readWrite: readonly string[]; readOnly: readonly string[] } {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  const storage = env.ORVLET_STORAGE_DIR?.trim();
  return {
    readWrite: [tmpdir()],
    readOnly: [...(home ? [resolve(home, ".orvlet")] : []), ...(storage ? [resolve(storage)] : [])],
  };
}

/** Adds the paths the tool's own `readPaths` declaration reports (read access, may name folders). */
function withDeclaredReadPaths(
  shape: ToolPathShape | undefined,
  deps: ExternalDirectoryDeps,
  toolName: string,
  input: unknown,
): ToolPathShape | undefined {
  let declared: string[] = [];
  try {
    const reported = deps.registry?.get(toolName)?.readPaths?.(input) ?? [];
    declared = reported.filter((path) => typeof path === "string" && path.trim().length > 0);
  } catch {
    declared = [];
  }
  if (declared.length === 0) return shape;
  if (!shape) return { access: "read", paths: [...new Set(declared)], mayBeFolder: true };
  return { ...shape, paths: [...new Set([...shape.paths, ...declared])], mayBeFolder: true };
}

async function isFolder(deps: ExternalDirectoryDeps, path: string): Promise<boolean> {
  try {
    return (await deps.fileSystemPort!.stat({ path })).kind === "directory";
  } catch {
    return false;
  }
}

/**
 * The folders outside the workspace that a file tool call names, or undefined for any other tool or a
 * call inside the workspace. Paths are resolved against the working folder, and symbolic links of the
 * path or its nearest existing parent are followed.
 */
export async function resolveExternalDirectoryTargets(
  deps: ExternalDirectoryDeps,
  toolName: string,
  input: unknown,
  exemptions = deps.externalDirectoryExemptions ?? externalDirectoryExemptions(),
): Promise<ExternalDirectoryTargets | undefined> {
  const shape = withDeclaredReadPaths(fileToolPathShape(toolName, input), deps, toolName, input);
  if (!shape || shape.paths.length === 0 || !deps.fileSystemPort || !deps.getWorkspaceRoot) return undefined;
  const workingDirectory = deps.getWorkingDirectory();
  const workspaceRoot = resolve(deps.getWorkspaceRoot());
  const roots = await Promise.all(
    [workspaceRoot, ...(await projectFolderRoots(deps, workspaceRoot))].map(async (root) => ({
      lexical: root,
      real: await resolveRealPath(deps.fileSystemPort!, root).catch(() => root),
    })),
  );
  const memoryRoot = deps.getMemoryRoot?.();
  const exempt = [
    ...exemptions.readWrite,
    ...(shape.access === "read" ? exemptions.readOnly : []),
    ...(memoryRoot ? [memoryRoot] : []),
  ];
  const realExempt = await Promise.all(
    exempt.map((root) => resolveRealPath(deps.fileSystemPort!, root).catch(() => root)),
  );
  const directories = new Set<string>();
  for (const written of shape.paths) {
    const absolute = isAbsolute(written) ? resolve(written) : resolve(workingDirectory, written);
    const real = await resolveRealPath(deps.fileSystemPort, absolute).catch(() => absolute);
    // Inside only when both the path as written and its resolved target are inside the workspace
    // root or one of the project's folders.
    const inside = roots.some(
      (root) => (isInside(root.lexical, absolute) || isInside(root.real, absolute)) && isInside(root.real, real),
    );
    if (inside) continue;
    if ([...exempt, ...realExempt].some((root) => isInside(root, real))) continue;
    directories.add(shape.mayBeFolder && (await isFolder(deps, real)) ? real : dirname(real));
  }
  return directories.size > 0 ? { access: shape.access, directories: [...directories] } : undefined;
}

/** Folders allowed by `ExternalDirectory` allow rules (project rules or task grants). */
export function allowedExternalDirectories(rules: readonly PermissionRuleValue[] | undefined): string[] {
  return (rules ?? [])
    .filter((rule) => rule.toolName === EXTERNAL_DIRECTORY_RULE_TOOL_NAME && rule.ruleContent?.trim())
    .map((rule) => resolve(rule.ruleContent!.trim()));
}

/** The folders of `targets` that no allowed folder covers (a folder covers everything below it). */
export function uncoveredExternalDirectories(
  targets: ExternalDirectoryTargets | undefined,
  projectRules: PermissionRuleset | null | undefined,
  taskGrants: readonly PermissionRuleValue[],
): string[] {
  if (!targets) return [];
  const allowed = [
    ...allowedExternalDirectories(Array.isArray(projectRules?.allow) ? projectRules.allow : []),
    ...allowedExternalDirectories(taskGrants),
  ];
  return targets.directories.filter((directory) => !allowed.some((root) => isInside(root, directory)));
}

/** The task's granted folders (in-memory `ExternalDirectory` session rules). */
export function taskExternalDirectoryGrants(
  deps: Pick<ToolExecutorDeps, "permissionService">,
): PermissionRuleValue[] {
  const service = deps.permissionService as { sessionAllowRules?: (toolName: string) => PermissionRuleValue[] };
  return typeof service.sessionAllowRules === "function"
    ? service.sessionAllowRules(EXTERNAL_DIRECTORY_RULE_TOOL_NAME)
    : [];
}

/** Resolves the call's outside folders and returns the ones not yet allowed. */
export async function uncoveredExternalDirectoriesForCall(
  deps: ExternalDirectoryDeps & Pick<ToolExecutorDeps, "permissionService">,
  toolName: string,
  input: unknown,
  projectRules: PermissionRuleset | null | undefined,
): Promise<string[]> {
  const targets = await resolveExternalDirectoryTargets(deps, toolName, input);
  return uncoveredExternalDirectories(targets, projectRules, taskExternalDirectoryGrants(deps));
}

/**
 * Every folder the task may write outside the workspace: task grants, project rules and the
 * folders exempt for writing (the temporary folder), so handlers agree with the check above.
 */
export function allowedExternalDirectoriesForTask(
  deps: Pick<ToolExecutorDeps, "permissionService" | "externalDirectoryExemptions">,
  projectRules: PermissionRuleset | null | undefined,
): string[] {
  const all = [
    ...allowedExternalDirectories(Array.isArray(projectRules?.allow) ? projectRules.allow : []),
    ...allowedExternalDirectories(taskExternalDirectoryGrants(deps)),
    ...(deps.externalDirectoryExemptions ?? externalDirectoryExemptions()).readWrite,
  ];
  return [...new Set(all)];
}

/** Updates stored by "Allow <folder> for this project" (and applied in memory for "this task"). */
export function externalDirectoryPermissionUpdates(directories: readonly string[]): PermissionUpdate[] {
  return [
    {
      type: "addRules",
      behavior: "allow",
      rules: directories.map((directory) => ({ toolName: EXTERNAL_DIRECTORY_RULE_TOOL_NAME, ruleContent: directory })),
    },
  ];
}

export function externalDirectoryReason(directories: readonly string[]): string {
  return `${EXTERNAL_DIRECTORY_REASON_PREFIX}${directories.join("\n")}`;
}

/**
 * The decision after the check. A deny is kept; Full access (outside plan mode) does not ask; any
 * other decision becomes the outside-the-project ask when a folder is not allowed. The ask is
 * `alwaysAsk`, so no hook turns it into a silent allow.
 */
export function applyExternalDirectoryPermission(
  decision: PermissionDecisionResult,
  uncovered: readonly string[],
  context: { fullAccess: boolean },
): PermissionDecisionResult {
  if (decision.decision === "deny" || uncovered.length === 0 || context.fullAccess) return decision;
  return {
    ...decision,
    decision: "ask",
    allowed: false,
    escalated: true,
    reason: externalDirectoryReason(uncovered),
    ruleId: EXTERNAL_DIRECTORY_RULE_ID,
    alwaysAsk: true,
  };
}

export function isExternalDirectoryDecision(decision: PermissionDecisionResult): boolean {
  return decision.decision === "ask" && decision.ruleId === EXTERNAL_DIRECTORY_RULE_ID;
}
