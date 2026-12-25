import type { SettingsDirectoryLocation } from "./settings-source.js";
import type { WorkspaceHookReviewTrustState } from "./orvlet-protocol-v4/workspace-hook-review.js";

export type HookEvent =
  | "SessionStart"
  | "UserPromptSubmit"
  | "PreToolUse"
  | "PermissionRequest"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "Stop"
  | "SubagentStop"
  | "PreCompact"
  | "SessionEnd"
  | "Notification"
  | "PreModelSwitch"
  | "PostModelSwitch"
  | "Interrupt"
  | "PostCompact"
  | "CwdChanged"
  | "FileChanged"
  | "InstructionsLoaded"
  | "ConfigChange"
  | "WorkspaceFolderAdded"
  | "StopFailure"
  | "TaskCreated"
  | "ElicitationResult"
  | "PermissionDenied"
  | "AssistantDisplay";

export type HookType = "command" | "process";

/** If this hook fails: `allow` (default) lets the action continue; `block` denies it (specs/hooks.md). */
export type HookFailurePolicy = "allow" | "block";

export interface HookConfiguredState {
  sourceRootEnabled: boolean;
  declarationEnabled: boolean;
  runtimeHooksEnabled: boolean;
  configuredEnabled: boolean;
  sourcePath: string;
}

export interface WorkspaceHookDiscoveryState extends HookConfiguredState {
  reviewItemId: string;
  workspaceIdentity: string;
  bundleDigest: string;
  hookDeclarationDigest: string;
  sourceFileIndex: number;
  /** Read-only Settings evaluation; a live Runtime review projection overrides this value. */
  trustState?: WorkspaceHookReviewTrustState;
  /** True when an identifiable direct entry script is missing or unreadable (fail-closed). */
  scriptUnavailable?: true;
}

export interface Hook {
  id: string;
  event: HookEvent;
  matcher?: string;
  type: HookType;
  command: string;
  args?: string[];
  async?: boolean;
  shell?: true | string;
  statusMessage?: string;
  timeout?: number;
  /** User hooks only; project hooks always fail open (specs/hooks.md, "Fail-closed hooks"). */
  onFailure?: HookFailurePolicy;
  enabled: boolean;
  editable?: boolean;
  configuredState?: HookConfiguredState;
  workspaceHook?: WorkspaceHookDiscoveryState;
  custom?: Record<string, unknown>;
  location?: SettingsDirectoryLocation;
}

export interface HookConfig {
  event: HookEvent;
  matcher?: string;
  type: HookType;
  command: string;
  args?: string[];
  async?: boolean;
  shell?: true | string;
  statusMessage?: string;
  timeout?: number;
  onFailure?: HookFailurePolicy;
  enabled?: boolean;
  custom?: Record<string, unknown>;
  storageLevel?: "user" | "project";
}

/**
 * Metadata for hook identification in tool calls.
 * Used in both chat-panel.types.ts and conversationStore.ts.
 */
export interface ToolCallHookMeta {
  isHook?: boolean;
  hookEvent?: string;
  hookCommand?: string;
  hookMatcher?: string;
  hookToolName?: string;
  hookExitCode?: number | null;
  hookError?: string;
  hookStdout?: string;
  hookName?: string;
  hookFeedback?: string;
  hookStderr?: string;
  /** Skill-related metadata */
  "orvlet/isSkill"?: boolean;
  "orvlet/skillName"?: string;
  [key: string]: unknown;
}
