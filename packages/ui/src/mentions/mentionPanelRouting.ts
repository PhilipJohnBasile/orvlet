import type { PromptInputTrigger } from "@/lib/promptInputTriggers.js";

export type MentionPanelGroupId =
  | "plugins"
  | "files"
  | "sessions"
  | "whiteboards"
  | "skills"
  | "context"
  | "pullRequests";
export type SessionMentionWorkspaceScope = "current-workspace" | "same-authority-workspaces";

const CONTEXT_GROUP_ORDER: readonly MentionPanelGroupId[] = [
  "plugins",
  "files",
  "sessions",
  "whiteboards",
  // `@diff`, `@git:` and MCP resources (specs/composer-context-references.md).
  "context",
];
// Row 3140: `#` lists the project's pull requests (GitHub) before tasks.
const SESSION_GROUP_ORDER: readonly MentionPanelGroupId[] = ["pullRequests", "sessions"];
const SKILL_GROUP_ORDER: readonly MentionPanelGroupId[] = ["skills"];

/**
 * The input trigger is only responsible for finding the input, not changing the candidate after canonical mention.
 * `#` and `$`(With the entrance layer `¥` / `￥`)Continue to keep the old single group panel.
 */
export function getMentionPanelGroupOrder(
  trigger: PromptInputTrigger | null | undefined,
): readonly MentionPanelGroupId[] {
  if (trigger === "@") {
    return CONTEXT_GROUP_ORDER;
  }
  if (trigger === "#") {
    return SESSION_GROUP_ORDER;
  }
  if (trigger === "$") {
    return SKILL_GROUP_ORDER;
  }
  return [];
}

/**
 * `@` and `#` reuse the Session provider, but their scopes differ.
 * If they shared the provider, workspace expansion would be unconditional; `@` would attach to the extension, so the scope must be determined by router routing.
 */
export function getSessionMentionWorkspaceScope(
  trigger: PromptInputTrigger | null | undefined,
): SessionMentionWorkspaceScope {
  return trigger === "#" ? "same-authority-workspaces" : "current-workspace";
}
