// The secret-file read check (specs/tool-approvals.md, "Files that may contain secrets"). It runs
// after every other permission decision: a deny stays a deny; any other decision becomes an ask when
// the call reads a file that may contain secrets and no `SecretRead` project rule covers it.

import { isAbsolute, resolve } from "node:path";
import type { PermissionRuleset, PermissionUpdate } from "@orvlet/contracts";
import { hardLinkMayExposeSecret } from "@orvlet/shared";
import type { PermissionDecisionResult } from "../../permission/service.js";
import {
  SECRET_READ_REASON,
  SECRET_READ_RULE_ID,
  SECRET_READ_RULE_TOOL_NAME,
  findSecretPathsInCommand,
  isMetadataOnlyCommand,
  isSecretFilePath,
} from "../../permission/secret-files.js";
import { analyzeBashCommand, isBashCommandPermissionSafe } from "../handlers/bash-command-parser.js";
import { listPatchPathsLenient } from "../apply-patch/parse.js";
import type { ToolExecutorDeps } from "./types.js";
import { dataFileToolPaths } from "./data-file-tool-paths.js";

/** Most shell words checked for a symbolic link to a secret file. */
const MAX_LINK_CHECKS = 16;

export interface SecretReadTargets {
  /** Absolute paths (links resolved when the file exists) that may contain secrets. */
  paths: string[];
}

type SecretReadDeps = Pick<ToolExecutorDeps, "fileSystemPort" | "getWorkingDirectory">;

function readStringField(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

interface PathFacts {
  realPath?: string;
  /** A regular file with several hard links outside `node_modules` (see hardLinkMayExposeSecret). */
  hardLinked: boolean;
}

async function pathFactsOf(deps: SecretReadDeps, absolute: string): Promise<PathFacts | undefined> {
  if (!deps.fileSystemPort) return undefined;
  try {
    const info = await deps.fileSystemPort.stat({ path: absolute });
    const hardLinked = hardLinkMayExposeSecret(info.realPath ?? absolute, {
      isFile: info.kind === "file",
      linkCount: info.linkCount ?? 1,
    });
    return { ...(info.realPath ? { realPath: info.realPath } : {}), hardLinked };
  } catch {
    return undefined;
  }
}

/**
 * The requested path when it is secret, else its link target when that is secret, else the file
 * itself when it has other hard links (its content may be a secret file's; specs/tool-approvals.md).
 */
async function secretTargetOf(
  deps: SecretReadDeps,
  requested: string,
  workingDirectory: string,
  checkLink: boolean,
): Promise<string | undefined> {
  const absolute = isAbsolute(requested) ? resolve(requested) : resolve(workingDirectory, requested);
  const facts = checkLink ? await pathFactsOf(deps, absolute) : undefined;
  const real = facts?.realPath;
  if (isSecretFilePath(absolute)) return real ?? absolute;
  if (real && isSecretFilePath(real)) return real;
  if (facts?.hardLinked) return real ?? absolute;
  return undefined;
}

/** Shell words that may be file arguments (not options), for the symbolic-link check. */
function pathLikeShellWords(command: string): string[] {
  const analysis = analyzeBashCommand(command);
  if (!isBashCommandPermissionSafe(analysis)) return [];
  const words: string[] = [];
  for (const invocation of analysis.commands) {
    if (isMetadataOnlyCommand(invocation.argv[0])) continue;
    for (const word of invocation.argv.slice(1)) {
      if (!word.startsWith("-") && !isSecretFilePath(word)) words.push(word);
    }
    for (const redirect of invocation.redirects) words.push(redirect.target);
  }
  return words.slice(0, MAX_LINK_CHECKS);
}

/** Tools whose `path` names one file or folder they read (a folder search leaves secrets out). */
const PATH_READING_TOOLS = new Set(["Grep", "ast_grep", "ast_edit", "security_scan", "security_baseline", "ResolveConflicts"]);

/**
 * Tools that name one file whose lines reach the model, and the field that names it (HashlineEdit
 * shows edited regions; NotebookEdit's result and approval diff carry the notebook's text).
 */
const FILE_PATH_READING_TOOLS = new Map([
  ["Read", "file_path"],
  ["HashlineEdit", "file_path"],
  ["NotebookEdit", "notebook_path"],
  // scam_review (specs/scam-review.md) reads the content the user selected.
  ["scam_review", "file_path"],
]);

/**
 * Secret files a Read, NotebookEdit, Grep, structural search, ApplyPatch, Bash or terminal call would read;
 * empty for every other tool. A patch carries the lines of every file it names in its result and
 * approval diff, so each of them counts (specs/patch-and-structural-edit-tools.md).
 */
export async function resolveSecretReadTargets(
  deps: SecretReadDeps,
  toolName: string,
  input: unknown,
): Promise<SecretReadTargets> {
  const workingDirectory = deps.getWorkingDirectory();
  const found = new Set<string>();
  if (toolName === "ApplyPatch") {
    const patch = readStringField(input, "patch_text");
    // Every name and every symbolic link is checked: the handler reads each file of the patch (a
    // move copies a linked file's content into the result), so no path may skip the link check.
    for (const path of patch ? listPatchPathsLenient(patch) : []) {
      const target = await secretTargetOf(deps, path, workingDirectory, true);
      if (target) found.add(target);
    }
  } else if (dataFileToolPaths(toolName, input)) {
    // Every data file campaign_report, campaign_change_file and merchant_feeds read reaches the model.
    for (const path of dataFileToolPaths(toolName, input)!.read) {
      const target = await secretTargetOf(deps, path, workingDirectory, true);
      if (target) found.add(target);
    }
  } else if (FILE_PATH_READING_TOOLS.has(toolName) || PATH_READING_TOOLS.has(toolName)) {
    // NotebookEdit's result and approval diff carry the notebook's text, so a notebook that is (or
    // links to) a file that may contain secrets asks like a Read.
    const field = FILE_PATH_READING_TOOLS.get(toolName) ?? "path";
    const requested = readStringField(input, field);
    const target = requested
      ? await secretTargetOf(deps, requested, workingDirectory, true)
      : undefined;
    if (target) found.add(target);
  } else if (toolName === "Bash" || toolName === "TerminalStart" || toolName === "TerminalWrite") {
    // A terminal session runs shell commands too (specs/interactive-terminals.md); a write into a
    // shell terminal is checked like a command line.
    const command = readStringField(input, toolName === "TerminalWrite" ? "input" : "command");
    if (command) {
      for (const written of findSecretPathsInCommand(command)) {
        const target = await secretTargetOf(deps, written, workingDirectory, true);
        found.add(target ?? resolve(workingDirectory, written));
      }
      for (const word of pathLikeShellWords(command)) {
        const target = await secretTargetOf(deps, word, workingDirectory, true);
        if (target) found.add(target);
      }
    }
  }
  return { paths: [...found] };
}

/** Paths of `targets` that no `SecretRead` allow rule of the project covers. */
export function uncoveredSecretPaths(
  targets: SecretReadTargets,
  projectRules: PermissionRuleset | null | undefined,
): string[] {
  const allowed = new Set(
    (Array.isArray(projectRules?.allow) ? projectRules.allow : [])
      .filter((rule) => rule.toolName === SECRET_READ_RULE_TOOL_NAME && rule.ruleContent)
      .map((rule) => resolve(rule.ruleContent!)),
  );
  return targets.paths.filter((path) => !allowed.has(resolve(path)));
}

/** The project rules the "Always allow reading this file in this project" choice stores. */
export function secretReadPermissionUpdates(paths: readonly string[]): PermissionUpdate[] {
  return [
    {
      type: "addRules",
      behavior: "allow",
      rules: paths.map((path) => ({ toolName: SECRET_READ_RULE_TOOL_NAME, ruleContent: path })),
    },
  ];
}

/**
 * The decision after the secret-file check. A deny is kept; every other decision becomes the
 * secret-file ask when `uncovered` is not empty. The ask is `alwaysAsk`, so no hook turns it into a
 * silent read.
 */
export function applySecretReadPermission(
  decision: PermissionDecisionResult,
  uncovered: readonly string[],
): PermissionDecisionResult {
  if (decision.decision === "deny" || uncovered.length === 0) return decision;
  return {
    ...decision,
    decision: "ask",
    allowed: false,
    escalated: true,
    reason: SECRET_READ_REASON,
    ruleId: SECRET_READ_RULE_ID,
    alwaysAsk: true,
  };
}

/** Rule id of the read-only profile's secret-file deny (specs/dots.md). */
export const READ_ONLY_PROFILE_SECRET_RULE_ID = "profile.readOnly.secret";

/**
 * Under a read-only profile (for example the dot's research), a call that would read a file that
 * may contain secrets is denied outright, whatever a project rule allows; the prompt is not offered.
 */
export function applyReadOnlyProfileSecretDeny(
  decision: PermissionDecisionResult,
  targets: SecretReadTargets,
  readOnlyProfileName: string | undefined,
): PermissionDecisionResult {
  if (!readOnlyProfileName || targets.paths.length === 0 || decision.decision === "deny") return decision;
  return {
    ...decision,
    decision: "deny",
    allowed: false,
    escalated: false,
    reason: `The ${readOnlyProfileName} profile never reads files that may contain secrets.`,
    ruleId: READ_ONLY_PROFILE_SECRET_RULE_ID,
  };
}

export function isSecretReadDecision(decision: PermissionDecisionResult): boolean {
  return decision.decision === "ask" && decision.ruleId === SECRET_READ_RULE_ID;
}
