import type { CollaborationMode, RiskLevel } from "../interfaces/session.port.js";
import type { ModelToolSideEffectScope } from "../model/index.js";
import type { PermissionUpdate } from "../interfaces/permission.port.js";
import type {
  SessionId,
  ToolCallId,
  TraceId,
  TurnId,
} from "../interfaces/shared.js";

export const HookEventName = {
  SessionStart: "SessionStart",
  UserPromptSubmit: "UserPromptSubmit",
  PreToolUse: "PreToolUse",
  PermissionRequest: "PermissionRequest",
  PostToolUse: "PostToolUse",
  PostToolUseFailure: "PostToolUseFailure",
  Stop: "Stop",
  SubagentStop: "SubagentStop",
  PreCompact: "PreCompact",
  SessionEnd: "SessionEnd",
  Notification: "Notification",
  PreModelSwitch: "PreModelSwitch",
  PostModelSwitch: "PostModelSwitch",
  Interrupt: "Interrupt",
  PostCompact: "PostCompact",
  CwdChanged: "CwdChanged",
  FileChanged: "FileChanged",
  InstructionsLoaded: "InstructionsLoaded",
  ConfigChange: "ConfigChange",
  WorkspaceFolderAdded: "WorkspaceFolderAdded",
  StopFailure: "StopFailure",
  TaskCreated: "TaskCreated",
  ElicitationResult: "ElicitationResult",
  PermissionDenied: "PermissionDenied",
  /** Rewrites or hides an assistant message as it is shown (specs/hooks.md, "Display hooks"). */
  AssistantDisplay: "AssistantDisplay",
} as const;

/**
 * Events whose hooks only observe: their output is ignored and they can neither block, change
 * input nor add context (specs/hooks.md).
 */
export const OBSERVATIONAL_HOOK_EVENTS: ReadonlySet<HookEventName> = new Set<HookEventName>([
  "SubagentStop",
  "PreCompact",
  "SessionEnd",
  "Notification",
  "Interrupt",
  "PostCompact",
  "CwdChanged",
  "FileChanged",
  "InstructionsLoaded",
  "ConfigChange",
  "WorkspaceFolderAdded",
  "StopFailure",
  "TaskCreated",
  "ElicitationResult",
  "PermissionDenied",
]);

export type HookEventName = (typeof HookEventName)[keyof typeof HookEventName];

export const HookOutcome = {
  Success: "success",
  Blocked: "blocked",
  Failed: "failed",
  Cancelled: "cancelled",
  TimedOut: "timed_out",
} as const;

export type HookOutcome = (typeof HookOutcome)[keyof typeof HookOutcome];

export const HookSourceKind = {
  User: "user",
  Plugin: "plugin",
  Project: "project",
  /** The administrator's managed-requirements.json (specs/managed-policy.md, "Managed hooks"). */
  Managed: "managed",
  Internal: "internal",
} as const;

export type HookSourceKind = (typeof HookSourceKind)[keyof typeof HookSourceKind];

/** Runtime-only provenance attached after user/plugin config validation. */
export interface HookConfigSource {
  kind: "user" | "project" | "managed" | "internal";
  path?: string;
}

/** Client-safe metadata. Unredacted commands and execution IO must never be added here. */
export interface HookExecutionDescriptor {
  clientVisible: boolean;
  sourceKind: HookSourceKind;
  sourcePath?: string;
  pluginId?: string;
  pluginName?: string;
  statusMessage?: string;
  executionType: "process" | "command";
  executionMode: "foreground" | "background";
  commandDisplay: string;
  timeoutMs: number;
}

export const HookPermissionDecision = {
  Allow: "allow",
  Ask: "ask",
  Deny: "deny",
  /**
   * Stop a headless or SDK run at this tool call until a person decides (specs/sdk-host-control.md,
   * row 1828). Where nobody can decide later, a PreToolUse hook's `defer` is the same as `ask`.
   */
  Defer: "defer",
} as const;

export type HookPermissionDecision =
  (typeof HookPermissionDecision)[keyof typeof HookPermissionDecision];

export interface BaseHookInput {
  agentName?: string;
  cwd: string;
  hookEventName: HookEventName;
  mode: CollaborationMode;
  sessionId: SessionId;
  timestamp: string;
  traceId: TraceId;
  turnId?: TurnId;
}

export interface PreToolUseHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.PreToolUse;
  riskLevel: RiskLevel;
  sideEffectScope?: ModelToolSideEffectScope;
  toolCallId: ToolCallId | string;
  toolInput: unknown;
  toolName: string;
}

export interface PermissionRequestHookInput extends BaseHookInput {
  permissionSuggestions?: PermissionUpdate[];
  hookEventName: typeof HookEventName.PermissionRequest;
  reason: string;
  requestId: string;
  riskLevel: RiskLevel;
  sideEffectScope?: ModelToolSideEffectScope;
  toolCallId: ToolCallId | string;
  toolInput: unknown;
  toolName: string;
}

export interface PostToolUseHookInput extends BaseHookInput {
  artifactRefs?: string[];
  hookEventName: typeof HookEventName.PostToolUse;
  toolCallId: ToolCallId | string;
  toolInput: unknown;
  toolName: string;
  toolResponse: unknown;
  toolResultPreview: string;
}

export interface PostToolUseFailureHookInput extends BaseHookInput {
  error: {
    message: string;
    type: string;
  };
  hookEventName: typeof HookEventName.PostToolUseFailure;
  isInterrupt?: boolean;
  toolCallId: ToolCallId | string;
  toolInput: unknown;
  toolName: string;
}

export interface UserPromptSubmitHookInput extends BaseHookInput {
  attachmentsSummary?: string;
  hookEventName: typeof HookEventName.UserPromptSubmit;
  prompt: string;
  /** Who authored the prompt: the user, or outside content added through ACP (specs/hooks.md). */
  promptOrigin?: "user" | "external_content";
}

export interface SessionStartHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.SessionStart;
  model?: string;
  source: "startup" | "resume" | "clear" | "compact";
}

export interface StopHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.Stop;
  responsePreview: string;
  responseText?: string;
  stopHookActive: boolean;
  toolCallCount: number;
}

export interface SubagentStopHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.SubagentStop;
  /** Subagent id as shown to the parent agent. */
  agentId: string;
  /** Agent profile, for example `general-purpose` or `Explore`. */
  agentType: string;
  /** The subagent's own session id (its transcript lives there). */
  subagentSessionId: string;
  outcome: "completed" | "failed" | "cancelled";
  responsePreview: string;
  responseText?: string;
  /** Always false: Orvlet does not keep a subagent running from a hook. */
  stopHookActive: false;
}

export interface PreCompactHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.PreCompact;
  /** `manual` for /compact, `auto` for every compaction the runtime starts itself. */
  trigger: "manual" | "auto";
  /** Orvlet's finer trigger (`manual`, `auto`, `reactive`, `partial`, `session_memory`). */
  compactTrigger: string;
  customInstructions: string;
}

export interface SessionEndHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.SessionEnd;
  reason: "clear" | "logout" | "prompt_input_exit" | "other";
}

export interface NotificationHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.Notification;
  message: string;
  title?: string;
  notificationType: "permission_prompt";
}

/** Where a model switch came from (specs/hooks.md, "Model switches"). */
export type ModelSwitchSource = "command" | "submission" | "guide";

export interface PreModelSwitchHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.PreModelSwitch;
  /** `provider/model` the task used before the switch. */
  fromModel: string;
  /** `provider/model` the task switches to. */
  toModel: string;
  source: ModelSwitchSource;
}

export interface PostModelSwitchHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.PostModelSwitch;
  fromModel: string;
  toModel: string;
  source: ModelSwitchSource;
}

export interface InterruptHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.Interrupt;
  /** `stop` for Stop/Escape/cancel, `send_now` when Send now stopped the turn. */
  trigger: "stop" | "send_now";
  /** The turn phase that was running when the user stopped it. */
  phase: string;
}

/**
 * Events the runtime raises when something happens around the task (specs/hooks.md, "Runtime
 * events"). They only observe: output is ignored and a slow hook never delays the task.
 */
export interface PostCompactHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.PostCompact;
  /** `manual` for /compact, `auto` for every compaction the runtime starts itself. */
  trigger: "manual" | "auto";
  compactTrigger: string;
  /** Messages in the conversation before and after the compaction, when known. */
  messagesBefore?: number;
  messagesAfter?: number;
}

export interface CwdChangedHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.CwdChanged;
  oldCwd: string;
  newCwd: string;
}

export interface FileChangedHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.FileChanged;
  filePath: string;
  event: "change" | "add" | "unlink";
}

export interface InstructionsLoadedHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.InstructionsLoaded;
  filePath: string;
  /** `session_start` (loaded with the task), `nested_traversal` (a folder's AGENTS.md reached by a tool) or `reload`. */
  loadReason: "session_start" | "nested_traversal" | "reload";
}

export interface ConfigChangeHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.ConfigChange;
  source: "user_settings" | "project_settings";
  filePath: string;
}

export interface WorkspaceFolderAddedHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.WorkspaceFolderAdded;
  folderPath: string;
}

export interface StopFailureHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.StopFailure;
  /** The error type of the failed turn (for example `provider_error`, `rate_limit`). */
  errorType: string;
  errorMessage: string;
}

export interface TaskCreatedHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.TaskCreated;
  taskId: string;
  subject: string;
}

export interface ElicitationResultHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.ElicitationResult;
  serverName: string;
  action: "accept" | "decline" | "cancel";
  /** `form` for an information request, `url` for a request to open a link. */
  elicitationMode: "form" | "url";
}

export interface PermissionDeniedHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.PermissionDenied;
  toolName: string;
  toolInput: unknown;
  toolCallId: ToolCallId | string;
  reason: string;
}

/** Run when an assistant message is complete, before it is shown as final; the stored text is never changed. */
export interface AssistantDisplayHookInput extends BaseHookInput {
  hookEventName: typeof HookEventName.AssistantDisplay;
  messageId: string;
  /** The message text exactly as stored and sent to the model. */
  text: string;
}

export type HookInput =
  | AssistantDisplayHookInput
  | PostCompactHookInput
  | CwdChangedHookInput
  | FileChangedHookInput
  | InstructionsLoadedHookInput
  | ConfigChangeHookInput
  | WorkspaceFolderAddedHookInput
  | StopFailureHookInput
  | TaskCreatedHookInput
  | ElicitationResultHookInput
  | PermissionDeniedHookInput
  | PreModelSwitchHookInput
  | PostModelSwitchHookInput
  | InterruptHookInput
  | SubagentStopHookInput
  | PreCompactHookInput
  | SessionEndHookInput
  | NotificationHookInput
  | PreToolUseHookInput
  | PermissionRequestHookInput
  | PostToolUseHookInput
  | PostToolUseFailureHookInput
  | UserPromptSubmitHookInput
  | SessionStartHookInput
  | StopHookInput;

export type PermissionRequestHookDecision =
  | {
      behavior: "allow";
      permissionUpdates?: PermissionUpdate[];
      updatedPermissions?: PermissionUpdate[];
      updatedInput?: unknown;
    }
  | {
      behavior: "deny";
      interrupt?: boolean;
      message?: string;
    };

export type HookSpecificOutput =
  | {
      hookEventName: typeof HookEventName.AssistantDisplay;
      /** Replaces the text shown to the user. */
      displayText?: string;
      /** Hides the message from the user. Wins over `displayText`. */
      hide?: boolean;
    }
  | {
      additionalContext?: string;
      hookEventName: typeof HookEventName.PreToolUse;
      permissionDecision?: HookPermissionDecision;
      permissionDecisionReason?: string;
      updatedInput?: unknown;
    }
  | {
      additionalContext?: string;
      hookEventName: typeof HookEventName.UserPromptSubmit;
    }
  | {
      additionalContext?: string;
      hookEventName: typeof HookEventName.SessionStart;
    }
  | {
      additionalContext?: string;
      hookEventName: typeof HookEventName.PostToolUse;
      /** Replacement MCP tool result; honored only from user-configured hooks (specs/hooks.md). */
      updatedMCPToolOutput?: unknown;
      /**
       * Replacement result of any tool; honored only from hooks the embedding program registered
       * with the SDK (specs/sdk-host-control.md, row 1758).
       */
      updatedToolOutput?: unknown;
    }
  | {
      additionalContext?: string;
      hookEventName: typeof HookEventName.PostToolUseFailure;
    }
  | {
      decision?: PermissionRequestHookDecision;
      hookEventName: typeof HookEventName.PermissionRequest;
    }
  | {
      additionalContext?: string;
      hookEventName: typeof HookEventName.Stop;
    }
  | {
      additionalContext?: string;
      hookEventName: typeof HookEventName.PostModelSwitch;
    }
  | {
      hookEventName: typeof HookEventName.PreModelSwitch;
    }
  | {
      hookEventName:
        | typeof HookEventName.SubagentStop
        | typeof HookEventName.PreCompact
        | typeof HookEventName.SessionEnd
        | typeof HookEventName.Notification
        | typeof HookEventName.Interrupt
        | typeof HookEventName.PostCompact
        | typeof HookEventName.CwdChanged
        | typeof HookEventName.FileChanged
        | typeof HookEventName.InstructionsLoaded
        | typeof HookEventName.ConfigChange
        | typeof HookEventName.WorkspaceFolderAdded
        | typeof HookEventName.StopFailure
        | typeof HookEventName.TaskCreated
        | typeof HookEventName.ElicitationResult
        | typeof HookEventName.PermissionDenied;
    };

export interface HookJSONOutput {
  additionalContext?: string;
  additional_context?: string;
  continue?: boolean;
  decision?: "approve" | "block";
  hookSpecificOutput?: HookSpecificOutput;
  reason?: string;
  stopReason?: string;
  suppressOutput?: boolean;
  systemMessage?: string;
}
