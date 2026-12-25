import { realpathSync } from "node:fs";
import { platform as currentPlatform } from "node:process";
import type { ExecutionResult } from "@orvlet/contracts";
import {
  getToolPathApi,
  normalizeToolPathForComparison,
  type ToolPathApi,
  type ToolPathPlatform,
} from "../path-normalization.js";
import type { ToolRuntimeScope } from "../types.js";

interface BashCwdPolicyInput {
  resolvedCwd: string | undefined;
  status: ExecutionResult["status"];
  exitCode: number | undefined;
  platform?: ToolPathPlatform;
  workspaceRoot: string;
  /**
   * Additional folders of a multi-folder project (specs/multi-folder-projects.md): a `cd` into one
   * of them is kept like a `cd` inside the workspace root.
   */
  projectFolders?: readonly string[];
  runtimeScope?: ToolRuntimeScope;
}

interface BashCwdPolicyDecision {
  nextWorkingDirectory?: string;
  stderrSuffix?: string;
}

interface NormalizedCwdBoundary {
  pathApi: ToolPathApi;
  resolvedCwd: string;
  workspaceRoot: string;
  equivalentPairs: Array<{ resolvedCwd: string; workspaceRoot: string }>;
}

export function decideBashCwdPolicy(input: BashCwdPolicyInput): BashCwdPolicyDecision {
  if (input.status !== "completed") return {};
  if (input.exitCode !== 0) return {};
  if (!input.resolvedCwd) return {};
  if ((input.runtimeScope ?? "main") !== "main") return {};

  const boundary = normalizeCwdBoundaryInput(input);

  if (isResolvedCwdInsideWorkspace(boundary)) {
    return { nextWorkingDirectory: boundary.resolvedCwd };
  }
  for (const folder of input.projectFolders ?? []) {
    const folderBoundary = normalizeCwdBoundaryInput({ ...input, workspaceRoot: folder });
    if (isResolvedCwdInsideWorkspace(folderBoundary)) {
      return { nextWorkingDirectory: folderBoundary.resolvedCwd };
    }
  }

  return {
    nextWorkingDirectory: boundary.workspaceRoot,
    stderrSuffix: `Shell cwd was reset to ${boundary.workspaceRoot}`,
  };
}

export function appendBashCwdStderrSuffix(stderr: string, suffix: string | undefined): string {
  if (!suffix) return stderr;
  const stderrWithoutTrailingNewlines = stderr.replace(/[\r\n]+$/, "");
  if (!stderrWithoutTrailingNewlines) return suffix;
  return `${stderrWithoutTrailingNewlines}\n${suffix}`;
}

function normalizeCwdBoundaryInput(input: BashCwdPolicyInput): NormalizedCwdBoundary {
  const platform = input.platform ?? currentPlatform;
  const pathApi = getToolPathApi(platform);
  const resolvedCwd = normalizeCwdBoundary(input.resolvedCwd ?? "");
  const workspaceRoot = normalizeCwdBoundary(input.workspaceRoot);
  const equivalentPairs = [{ resolvedCwd, workspaceRoot }];
  // cwd captured use pwd -P/realpath The physical path; session root may be symlink.
  // The unified collection of equal price boundaries will be re-judicated, to avoid misconducting the physical path within the project as a project leaving.
  const realResolvedCwd = realpathCwdBoundary(input.resolvedCwd ?? "");
  const realWorkspaceRoot = realpathCwdBoundary(input.workspaceRoot);

  if (realResolvedCwd && realWorkspaceRoot) {
    equivalentPairs.push({
      resolvedCwd: realResolvedCwd,
      workspaceRoot: realWorkspaceRoot,
    });
  }

  return {
    pathApi,
    resolvedCwd,
    workspaceRoot,
    equivalentPairs,
  };
}

function isResolvedCwdInsideWorkspace(boundary: NormalizedCwdBoundary): boolean {
  return boundary.equivalentPairs.some(({ resolvedCwd, workspaceRoot }) =>
    isInsideOrSamePath(resolvedCwd, workspaceRoot, boundary.pathApi),
  );
}

function isInsideOrSamePath(child: string, parent: string, pathApi: ToolPathApi): boolean {
  const relativePath = pathApi.relative(parent, child);
  return relativePath === "" || !isPathOutsideParent(relativePath, pathApi);
}

function isPathOutsideParent(relativePath: string, pathApi: ToolPathApi): boolean {
  return (
    relativePath === ".." ||
    relativePath.startsWith(`..${pathApi.sep}`) ||
    pathApi.isAbsolute(relativePath)
  );
}

function normalizeCwdBoundary(value: string): string {
  return normalizeToolPathForComparison(value)
    .replace(/^\/private\/var\//, "/var/")
    .replace(/^\/private\/tmp(\/|$)/, "/tmp$1");
}

function realpathCwdBoundary(value: string): string | undefined {
  try {
    return normalizeCwdBoundary(realpathSync.native(value));
  } catch {
    return undefined;
  }
}
