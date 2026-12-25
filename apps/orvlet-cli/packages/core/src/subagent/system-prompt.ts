import type { EnvInfo, Model } from "@orvlet/contracts";
import { isEnvInfoGitRepository } from "../context/sections/env-info.js";

export interface SubagentEnvironmentContextOptions {
  agentPrompt: string;
  envInfo: EnvInfo;
  model?: Model;
}

export function buildSubagentCommonNotes(): string {
  return [
    "Notes:",
    "- Shell working directory resets on every Bash invocation in subagent runs, so always pass absolute paths.",
    "- Report relevant absolute file paths in your closing message, and include code excerpts only when exact lines matter (such as a failing assertion or requested signature).",
    "- Keep wording plain and direct without emojis, and end lead-in notes before tool calls with a period rather than a trailing colon.",
    "- Deliver findings directly in your final reply instead of creating temporary summary Markdown files on disk.",
  ].join("\n");
}

export function buildSubagentEnvironmentContext(
  options: SubagentEnvironmentContextOptions,
): string {
  const { envInfo, model } = options;
  const modelLine = model
    ? [`You are powered by the model named ${model.providerId}/${model.modelId}.`]
    : [];

  return [
    "Here is useful information about the environment you are running in:",
    "<env>",
    `Working directory: ${envInfo.cwd}`,
    `Is directory a git repo: ${isEnvInfoGitRepository(envInfo) ? "Yes" : "No"}`,
    `Platform: ${envInfo.platform}`,
    `Shell: ${envInfo.shell}`,
    `OS Version: ${envInfo.osVersion}`,
    "</env>",
    ...modelLine,
  ].join("\n");
}
