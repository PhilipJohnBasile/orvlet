// ============================================================
// Environment Info Section Builder
// ============================================================

import type { ContextSection, EnvInfo } from "../types.js";
import type { Model } from "@orvlet/contracts";
import { estimateTokens } from "../utils.js";

const ENVIRONMENT_HEADING = "# Environment";
const WORKING_DIRECTORY_LABEL = "Primary working directory";
const ADDITIONAL_FOLDERS_LABEL = "Additional project folders";
const ADDITIONAL_FOLDERS_NOTE =
  "These folders belong to the same project: search and change files in them like in the primary working directory (use absolute paths; the git status above describes only the primary directory).";
const SCRATCH_FOLDER_LABEL = "Scratch folder for this task";
const SCRATCH_FOLDER_NOTE =
  "Put notes, intermediate data and throwaway scripts there (file tools may write there without asking); they are not deliverables and stay out of review. Write deliverables in the project.";
const IS_GIT_REPOSITORY_LABEL = "Is a git repository";
const PLATFORM_LABEL = "Platform";
const SHELL_LABEL = "Shell";
const OS_VERSION_LABEL = "OS Version";
// const NODE_VERSION_LABEL = "Node version";
// const OPERATING_SYSTEM_LABEL = "Operating system";
const YES_LABEL = "yes";
const NO_LABEL = "no";
const GIT_SYSTEM_CONTEXT_PREFIX =
  "gitStatus: Point-in-time git snapshot captured when this session opened; it does not refresh automatically as work progresses.";
const CURRENT_BRANCH_LABEL = "Current branch";
const MAIN_BRANCH_LABEL = "Main branch (you will usually use this for PRs)";
const GIT_USER_LABEL = "Git user";
const STATUS_LABEL = "Status";
const RECENT_COMMITS_LABEL = "Recent commits";
const CLEAN_GIT_STATUS = "(clean)";
const DIRTY_GIT_STATUS = "(dirty)";
const UNKNOWN_GIT_STATUS = "(unknown)";

export function buildEnvInfoSection(envInfo: EnvInfo, model?: Model): ContextSection {
  const content = buildEnvInfoContent(envInfo, model);

  return {
    name: "Environment Info",
    source: "env_info",
    injectionTarget: "system",
    cacheHint: "dynamic",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}

export interface GitSystemContextLimits {
  statusLines: number;
  recentCommits: number;
}

export function buildGitSystemContextSection(
  envInfo: EnvInfo,
  limits?: GitSystemContextLimits,
): ContextSection | null {
  if (!isEnvInfoGitRepository(envInfo)) {
    return null;
  }

  const content = buildGitSystemContextContent(envInfo, limits);

  return {
    name: "System Context",
    source: "system_context",
    injectionTarget: "system",
    cacheHint: "dynamic",
    chars: content.length,
    tokens: estimateTokens(content),
    content,
    preview: content.slice(0, 100),
  };
}

function buildEnvInfoContent(info: EnvInfo, model?: Model): string {
  const hasGitRepository = isEnvInfoGitRepository(info);
  const lines: string[] = [
    ENVIRONMENT_HEADING,
    "You have been invoked in the following environment:",
    `- ${WORKING_DIRECTORY_LABEL}: ${info.cwd}`,
    `- ${IS_GIT_REPOSITORY_LABEL}: ${hasGitRepository ? YES_LABEL : NO_LABEL}`,
    ...(info.additionalDirectories && info.additionalDirectories.length > 0
      ? [
          `- ${ADDITIONAL_FOLDERS_LABEL}:`,
          ...info.additionalDirectories.map((folder) => `  - ${folder}`),
          `  ${ADDITIONAL_FOLDERS_NOTE}`,
        ]
      : []),
    ...(info.scratchDirectory ? [`- ${SCRATCH_FOLDER_LABEL}: ${info.scratchDirectory}`, `  ${SCRATCH_FOLDER_NOTE}`] : []),
    `- ${PLATFORM_LABEL}: ${info.platform}`,
    `- ${SHELL_LABEL}: ${info.shell}`,
    `- ${OS_VERSION_LABEL}: ${info.osVersion}`,
    // The old environmental fast-selling may carry historical model fields; rendering only read this step actually performed Model.
    ...(model
      ? [`- You are powered by the model named ${model.providerId}/${model.modelId}.`]
      : []),
  ];

  return lines.join("\n");
}

function buildGitSystemContextContent(info: EnvInfo, limits?: GitSystemContextLimits): string {
  const lines: string[] = [GIT_SYSTEM_CONTEXT_PREFIX];

  if (info.gitBranch) {
    lines.push("", `${CURRENT_BRANCH_LABEL}: ${info.gitBranch}`);
  }
  if (info.gitMainBranch) {
    lines.push("", `${MAIN_BRANCH_LABEL}: ${info.gitMainBranch}`);
  }
  if (info.gitUser) {
    lines.push("", `${GIT_USER_LABEL}: ${info.gitUser}`);
  }

  lines.push("", `${STATUS_LABEL}:\n${formatGitStatus(info, limits?.statusLines)}`);
  lines.push("", `${RECENT_COMMITS_LABEL}:\n${formatRecentCommits(info, limits?.recentCommits)}`);

  return lines.join("\n");
}

export function isEnvInfoGitRepository(info: EnvInfo): boolean {
  return (
    info.isGitRepository ??
    (info.gitStatus !== undefined ? info.gitStatus !== "not_repo" : Boolean(info.gitBranch))
  );
}

function formatGitStatus(info: EnvInfo, lineLimit?: number): string {
  if (info.gitStatusLines && info.gitStatusLines.length > 0) {
    return limitLines(info.gitStatusLines, lineLimit).join("\n");
  }
  if (info.gitStatus === "dirty") {
    return DIRTY_GIT_STATUS;
  }
  if (info.gitStatus === "clean") {
    return CLEAN_GIT_STATUS;
  }
  return UNKNOWN_GIT_STATUS;
}

function formatRecentCommits(info: EnvInfo, commitLimit?: number): string {
  if (info.recentCommits && info.recentCommits.length > 0) {
    return (
      commitLimit === undefined ? info.recentCommits : info.recentCommits.slice(0, commitLimit)
    ).join("\n");
  }
  return "";
}

function limitLines(lines: readonly string[], limit: number | undefined): readonly string[] {
  if (limit === undefined || lines.length <= limit) return lines;
  return [...lines.slice(0, limit), `... (${lines.length - limit} more)`];
}
