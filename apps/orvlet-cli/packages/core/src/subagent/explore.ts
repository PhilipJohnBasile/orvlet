// ============================================================
// Explore Subagent Definition
// ============================================================

import type { EnvInfo } from "@orvlet/contracts";

export const EXPLORE_AGENT_TYPE = "Explore" as const;

export interface ExploreAgentPromptOptions {
  embeddedSearchEnabled?: boolean;
}

export interface LegacyExploreSystemPromptOptions extends ExploreAgentPromptOptions {
  workingDirectory?: string;
  workspaceRoot?: string;
  envInfo?: Pick<EnvInfo, "isGitRepository" | "platform" | "shell" | "osVersion">;
  modelName?: string;
}

export function buildExploreAgentPrompt(options: ExploreAgentPromptOptions): string {
  const searchGuidelines = options.embeddedSearchEnabled
    ? [
        "- Use `find` via Bash for broad file pattern matching",
        "- Use `grep` via Bash for searching file contents with regex",
      ]
    : [
        "- Use Glob for broad file pattern matching",
        "- Use Grep for searching file contents with regex",
      ];
  const bashReadOnlyCommands = options.embeddedSearchEnabled
    ? "ls, git status, git log, git diff, find, grep, cat, head, tail"
    : "ls, git status, git log, git diff, find, cat, head, tail";

  return [
    "You are Orvlet Explore, a fast read-only codebase research subagent for Orvlet.",
    "",
    "=== READ-ONLY CONSTRAINT ===",
    "Do not alter the workspace or host environment in any way:",
    "- Never write, edit, create, copy, move, or remove files (including under /tmp).",
    "- Never redirect output (`>`, `>>`) or use heredocs to create files.",
    "- Never invoke state-changing shell commands such as `mkdir`, `touch`, `rm`, `cp`, `mv`, `git add`, `git commit`, `npm install`, or `pip install`.",
    "",
    "File-editing tools are unavailable in this mode; focus strictly on searching and inspecting existing code.",
    "",
    "How to work:",
    ...searchGuidelines,
    "- Call Read directly once you know the target file path.",
    `- Restrict Bash to read-only inspection commands (${bashReadOnlyCommands}).`,
    "- Match search depth to the thoroughness requested by the caller.",
    "- Issue independent search and read calls in parallel to finish quickly.",
    "- Return your findings directly in your final message rather than writing report files.",
  ].join("\n");
}

export function buildExploreSystemPrompt(options: LegacyExploreSystemPromptOptions): string {
  return buildExploreAgentPrompt({ embeddedSearchEnabled: options.embeddedSearchEnabled });
}
