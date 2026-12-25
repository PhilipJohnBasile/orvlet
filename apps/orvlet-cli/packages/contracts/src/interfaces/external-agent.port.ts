// External coding agent port (specs/external-agents.md). An external task's turns are carried out by
// an ACP agent through this port instead of the model loop; the runtime keeps owning turns, events,
// persistence and approvals. Types only.
import type {
  ExternalAgentBackgroundJobState,
  ExternalAgentGoalState,
  ExternalAgentRollbackReasonCode,
  ExternalAgentRollbackTarget,
  ExternalAgentUsageLimitsSnapshot,
} from "./external-agent-telemetry.port.js";

export type {
  ExternalAgentBackgroundJobKind,
  ExternalAgentBackgroundJobState,
  ExternalAgentBackgroundJobStatus,
  ExternalAgentGoalEventKind,
  ExternalAgentGoalState,
  ExternalAgentGoalStatus,
  ExternalAgentRollbackReasonCode,
  ExternalAgentRollbackTarget,
  ExternalAgentUsageLimitsSnapshot,
  ExternalAgentUsageLimitWindow,
} from "./external-agent-telemetry.port.js";

/** Pending questions retained by the workspace runtime across process shutdown. */
export const ACP_ELICITATION_SESSION_ENTRY_TYPE = "runtime/acp_elicitation";

/** Session entry type that stores a task's agent binding. */
export const EXTERNAL_AGENT_SESSION_ENTRY_TYPE = "external_agent";

export type ExternalAgentToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

export type ExternalAgentToolStatus = "pending" | "in_progress" | "completed" | "failed";

export type ExternalAgentToolContent =
  | { type: "text"; text: string }
  | { type: "diff"; path: string; oldText: string | null; newText: string };

/** The merged state of one ACP tool call after a `tool_call` or `tool_call_update`. */
export interface ExternalAgentToolCallState {
  /** The agent's tool call id (unique within its session). */
  id: string;
  title: string;
  kind: ExternalAgentToolKind;
  /** Unnormalized wire kind when reported (for example `task` or `batch`). */
  rawKind?: string;
  status: ExternalAgentToolStatus;
  content: ExternalAgentToolContent[];
  locations: Array<{ path: string; line?: number }>;
  rawInput?: unknown;
  rawOutput?: unknown;
  /** Issued by the connected adapter only, never copied from an agent's wire metadata. */
  externalApp?: {
    externalAppId: string;
    serverName: string;
    toolName: string;
    appResourceUri: string;
    appStructuredContentJson?: string;
  };
  /** Validated object `_meta` attached to the wire update, when present. */
  meta?: Record<string, unknown>;
}

export type ExternalAgentChildSourceKind = "task_tool" | "native_child_session" | "batch";

export type ExternalAgentChildStepStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "incomplete";

export interface ExternalAgentChildStep {
  id: string;
  title: string;
  status: ExternalAgentChildStepStatus;
  detail?: string;
}

export type ExternalAgentChildStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "incomplete";

/**
 * Provider-reported subagent, task tool, native child session, or batch child state
 * (specs/external-agents.md, "Provider-reported child tasks (row 3103)").
 */
export interface ExternalAgentChildState {
  /** Stable key within the parent turn (`rawChildId` or batch-indexed child id). */
  id: string;
  /** Exact child/tool/session identifier reported by the external agent. */
  rawChildId: string;
  /** Native child session or thread identifier reported by the agent, if any. */
  nativeSessionId?: string;
  /** Parent tool-call identifier when reported as nested or batched work. */
  parentToolCallId?: string;
  /** Batch group identifier and 0-based index when reported as part of a batch. */
  batchId?: string;
  batchIndex?: number;
  batchSize?: number;
  sourceKind: ExternalAgentChildSourceKind;
  role?: string;
  title?: string;
  prompt?: string;
  status: ExternalAgentChildStatus;
  steps: ExternalAgentChildStep[];
  stepsTruncated?: boolean;
  /** Explicit final output reported by the provider; never guessed from steps or prompt. */
  result?: string;
  /** Explicit reason when the provider marked or left the child incomplete. */
  incompleteReason?: string;
}

export interface ExternalAgentPlanEntry {
  content: string;
  priority: "high" | "medium" | "low";
  status: "pending" | "in_progress" | "completed";
}

/** One session-level notice an agent sends beside its conversation content (specs/external-agents.md). */
export interface ExternalAgentSessionNotice {
  level: "info" | "warning" | "error";
  text: string;
}

export type ExternalAgentUpdate =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_call"; toolCall: ExternalAgentToolCallState }
  | { type: "child"; child: ExternalAgentChildState }
  | { type: "plan"; entries: ExternalAgentPlanEntry[] }
  | { type: "goal"; goal: ExternalAgentGoalState }
  | { type: "background_job"; job: ExternalAgentBackgroundJobState }
  | { type: "usage"; used: number; size: number }
  | { type: "usage_limits"; limits: ExternalAgentUsageLimitsSnapshot }
  /** An AG-UI state snapshot or the result of applying an AG-UI state delta (specs/ag-ui-agents.md). */
  | { type: "state"; mode: "snapshot" | "delta"; state: unknown; ops?: readonly unknown[] }
  /** AG-UI interrupts a closed run is waiting on; Orvlet renders them and never answers them. */
  | { type: "interrupt"; interrupts: ExternalAgentInterrupt[] };

/** One thing a closed AG-UI run waits for (specs/ag-ui-agents.md, "Interrupts"). */
export interface ExternalAgentInterrupt {
  id: string;
  reason: string;
  message?: string;
  toolCallId?: string;
}

export interface ExternalAgentPermissionRequest {
  toolCall: ExternalAgentToolCallState;
  /** False when the agent offers no one-time allow option; Allow is then answered as cancelled. */
  hasAllowOnce: boolean;
  /** True only when the agent itself sent an allow_always/session option; the user may then choose it. */
  hasAllowAlways?: boolean;
  /** Receives the user's typed reason for a denial; set only by adapters whose agent accepts it. */
  denyFeedback?: (text: string) => void;
}

/**
 * Orvlet answers once (allow this call, or reject it). `allow_always` is sent only when the agent
 * offered that option and the user chose it; policy answers are never `allow_always`.
 */
export type ExternalAgentPermissionAnswer = "allow_once" | "allow_always" | "reject" | "cancelled";

/** Wire identity is local to one ACP process; it is never a reusable response address. */
export interface ExternalAgentElicitationCorrelation {
  connectionId: string;
  rpcId: string | number;
  sessionId: string;
  toolCallId?: string;
}

/** A validated ACP `elicitation/create` form or URL request (specs/external-agents.md, row 3105). */
export type ExternalAgentElicitationRequest =
  | {
      correlation?: ExternalAgentElicitationCorrelation;
      mode: "form";
      elicitationId: string;
      message: string;
      requestedSchema: unknown;
      /** Set only by the recognized question-extension adapter branch. */
      presentation?: "askUserQuestion";
    }
  | {
      correlation?: ExternalAgentElicitationCorrelation;
      mode: "url";
      elicitationId: string;
      message: string;
      url: string;
    };

/**
 * The user's own answer to an agent's elicitation. `cancel` is transport/turn cancellation: it carries
 * no content and is never treated as consent.
 */
export type ExternalAgentElicitationAnswer =
  | { action: "accept"; content: Record<string, unknown> }
  | { action: "decline" }
  | { action: "cancel" };

export interface ExternalAgentTurnHandlers {
  /** Called in the order the agent sent its updates. */
  onUpdate(update: ExternalAgentUpdate): void;
  /** A user-visible note about the connection (for example a session that could not be resumed). */
  onNotice(message: string): void;
  /**
   * A session notice the agent itself sent (title and mode changes, a notice update). Absent
   * implementations fall back to {@link onNotice}.
   */
  onAgentNotice?(notice: ExternalAgentSessionNotice): void;
  /** The stored native session could not be resumed and a new one started (row 3227): shown as a turn-level notice. */
  onResumeFallback?(): void;
  /** The agent's own project files are (not) trusted for this task's folder: shown as a turn-level notice outside the work group (row 3115). */
  onFolderTrust?(state: { trusted: boolean }): void;
  requestForm?(request: { message: string; schema: unknown }, signal: AbortSignal): Promise<Record<string, unknown> | undefined>;
  requestPermission(
    request: ExternalAgentPermissionRequest,
    signal: AbortSignal,
  ): Promise<ExternalAgentPermissionAnswer>;
  /**
   * An ACP `elicitation/create` question, form or URL access request (row 3105).
   * The adapter advertises the capability only when this explicit-user-answer handler exists.
   */
  requestElicitation?(
    request: ExternalAgentElicitationRequest,
    signal: AbortSignal,
  ): Promise<ExternalAgentElicitationAnswer>;
}

export type ExternalAgentPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type ExternalAgentStopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled";

export interface ExternalAgentTurnResult {
  stopReason: ExternalAgentStopReason;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
}

export interface ExternalAgentWorktree {
  path: string;
  branch: string;
  baseCommit: string;
}

/** One value an agent offers for a session option (a model, a mode, an effort level). */
export interface ExternalAgentOptionValue {
  id: string;
  name: string;
  description?: string;
}

/**
 * One session option an external agent reports: its models, modes and configuration options
 * (reasoning effort, approval mode, plan/build). Provider-neutral: the agent's own ids are kept.
 */
export interface ExternalAgentOption {
  id: string;
  name: string;
  /** `model`, `mode` and `thought_level` get dedicated controls; anything else is shown by name. */
  category: "model" | "mode" | "thought_level" | "other";
  description?: string;
  currentValue: string;
  values: ExternalAgentOptionValue[];
  /** True for a model option that accepts a custom model id the agent did not list. */
  allowCustom?: boolean;
}

/** A slash command or skill the agent announced (`available_commands_update`). */
export interface ExternalAgentCommandInfo {
  name: string;
  description: string;
  inputHint?: string;
}

export interface ExternalAgentSessionOptions {
  execution?: { transport: "opencode-http"; planMode: boolean };
  options: ExternalAgentOption[];
  commands: ExternalAgentCommandInfo[];
}

export type ExternalAgentIdleCompactionMode =
  | "when-you-return"
  | "before-cache-expires"
  | "never";

/**
 * The small interface through which any AI's options and models are discovered and changed. The ACP
 * adapter implements it; other adapters (and Multi-AI Chat's capability descriptions) can too.
 */
export interface ExternalAgentOptionDiscovery {
  /** The latest options, or undefined until the agent's session is open. */
  sessionOptions(): ExternalAgentSessionOptions | undefined;
  /** Explicit catalog discovery without a session or prompt. */
  discoverSessionOptions?(): Promise<ExternalAgentSessionOptions>;
  /** Sends the user's choice to the agent and returns the updated options; the choice persists with the binding. */
  setSessionOption(optionId: string, value: string, persist?: (binding: ExternalAgentBindingData) => Promise<void>): Promise<ExternalAgentSessionOptions>;
  /** Called when the agent announces a change. Returns an unsubscribe function. */
  subscribeSessionOptions(listener: (options: ExternalAgentSessionOptions) => void): () => void;
}

/** What is stored in the `external_agent` session entry. */
export interface ExternalAgentBindingData {
  /** Immutable narrowing for transcript participants (`text-only`) or read-only child tasks (`read-only`). */
  executionRole?: "text-only" | "read-only";
  version: 1;
  /** The instance id: work routes by it (specs/multi-ai-chat.md, "Instances"). */
  agentId: string;
  title: string;
  /** The integration of a named instance; absent means the agent is its own default instance. */
  integration?: string;
  /** Folder holding this agent's threads; "" is the default folder. A task moves between instances only when equal (rows 3066, 3067). */
  accountHome?: string;
  useWorktree: boolean;
  acpSessionId?: string;
  /** The AG-UI `threadId` of an endpoint agent's task (specs/ag-ui-agents.md). */
  aguiThreadId?: string;
  /** Frozen existing-server target; contains no credentials. */
  /** Chosen at task creation, even before the first native session exists. */
  openCodeServerUrl?: string;
  openCodeTarget?: import("@orvlet/shared/opencode-server").OpenCodeTaskTarget;
  cwd?: string;
  /** The user's choices (option id → value) restored when the session opens again. */
  selectedOptions?: Record<string, string>;
  /** When to offer Compact/Keep after a Claude task has been idle. */
  idleCompactionMode?: ExternalAgentIdleCompactionMode;
  /** Timestamp when the latest prompt was sent to this agent. */
  lastPromptAt?: number;
  /** Timestamp when the latest prompt's turn ended. */
  lastTurnEndedAt?: number;
  /** Prompt timestamp for which the user chose Compact or Keep. */
  compactionHandledForPromptAt?: number;
  worktree?: ExternalAgentWorktree;
  /** false: the task switched back to Orvlet; the binding is kept for reference only. */
  active?: false;
}

export interface ExternalAgentWorkingDirectory {
  cwd: string;
  worktree?: ExternalAgentWorktree;
  /** True when this call created the worktree (the runtime shows it in the timeline). */
  createdWorktree: boolean;
}

/** A user-facing failure; `message` is shown as the turn error. */
export interface ExternalAgentErrorLike {
  readonly name: "ExternalAgentError";
  readonly message: string;
  readonly code:
    | "not_installed"
    | "unknown_agent"
    | "spawn_failed"
    | "crashed"
    | "protocol"
    | "auth_required"
    | "timeout"
    | "agent_error"
    | "worktree"
    | "unsupported_input";
}

/** The result of forking or rolling back an external task's native session (specs/external-agents.md, "Native sessions"). */
export interface ExternalAgentSessionBranch {
  /** True when the agent's own method did it; false when Orvlet fell back (rollback starts a fresh session). */
  native: boolean;
  /** The new native session id when one exists (a fork); a rollback has none until the next turn. */
  acpSessionId?: string;
  /** Structured reason code when a native rollback/rewind could not be performed. */
  reasonCode?: ExternalAgentRollbackReasonCode;
  /** A user-visible line for the timeline. */
  message: string;
}

/** The result of asking an agent to compact its own context (specs/external-agents.md). */
export interface ExternalAgentCompactResult {
  /** False when the agent does not implement the request (it is an Orvlet ACP extension). */
  supported: boolean;
  /** A user-visible line: what happened, or why the request could not be made. */
  message: string;
}

export interface ExternalAgentPort extends Partial<ExternalAgentOptionDiscovery> {
  /** The current live owner. A read never starts an agent or resumes a session. */
  readonly mcpApps?: {
    readResource(input: {
      externalAppId: string; serverName: string; uri: string;
    }): Promise<import("@orvlet/shared").OrvletMcpAppReadResourceResult>;
    callTool(input: {
      externalAppId: string; serverName: string; toolName: string; arguments: Record<string, unknown>;
    }, approve: (signal: AbortSignal) => Promise<boolean>): Promise<import("@orvlet/shared").OrvletMcpAppCallToolResult>;
  } | undefined;
  readonly agentId: string;
  readonly title: string;
  /**
   * Opt-in (row 3098): true when this agent's approval requests follow the task's permission mode.
   * Read at each request; absent means every request asks the user.
   */
  followsPermissionMode?: () => Promise<boolean>;
  /** Current binding, for the session entry and the conversation snapshot. */
  binding(): ExternalAgentBindingData;
  /** Marks the current prompt handled after a successful Compact or an explicit Keep. */
  markCompactionHandledForPrompt?(promptAt: number): boolean;
  /** What this agent can do (specs/multi-ai-chat.md); absent ports are described as an assumed ACP agent. */
  capabilities?(): import("@orvlet/shared/ai-participants").AiCapabilities;
  /**
   * Resolves the agent's working directory: the recorded one, or a new worktree (through the Host)
   * or the workspace. Throws an ExternalAgentError when the recorded worktree is gone.
   */
  prepareWorkingDirectory(signal: AbortSignal): Promise<ExternalAgentWorkingDirectory>;
  /** Runs one prompt; starts the agent and its ACP session first when needed. */
  runTurn(input: {
    mode?: string;
    prompt: ExternalAgentPromptBlock[];
    /**
     * Sent instead of `prompt` when the agent was bound to a stored native session that it could not resume
     * (row 3227): `prompt` then carries only what changed since the agent was last active, and this carries
     * the bounded selection of the conversation a fresh session needs.
     */
    freshStartPrompt?: ExternalAgentPromptBlock[];
    cwd: string;
    signal: AbortSignal;
    handlers: ExternalAgentTurnHandlers;
    /**
     * Called with the ready native binding before sending the prompt. When supplied, await it
     * and refuse the prompt if it rejects or the turn/connection becomes stale. The runtime
     * supplies this to durably save the native session identity through its single session owner.
     */
    onSessionReady?(binding: ExternalAgentBindingData): Promise<void>;
  }): Promise<ExternalAgentTurnResult>;
  /** Forks the native session with the agent's own `session/fork`; absent or unsupported: `native: false`. */
  forkSession?(cwd: string): Promise<ExternalAgentSessionBranch>;
  /**
   * Rolls the task back. Agents advertising native rewind (for example Cursor or Antigravity)
   * attempt a native checkpoint/turn rewind to `target`; unsupported agents start a fresh session
   * and return a structured reason code.
   */
  rollbackSession?(target?: ExternalAgentRollbackTarget): Promise<ExternalAgentSessionBranch>;
  /**
   * Offers the agent a read-only tool for the task's messages that a handoff left out, for this task only
   * (specs/multi-ai-chat.md, row 3178). `messages` are already redacted. Resolves true only when the tool will
   * really be available to the agent's next session; absent ports do not offer it.
   */
  offerHandoffTranscript?(input: { taskId: string; title: string; messages: readonly string[] }): Promise<boolean>;
  /**
   * Asks the bound agent to compact its own context. A native CLI may resume its stored session
   * after an explicit request; it must never start a fresh task. Absent ports do not support it.
   */
  compactContext?(): Promise<ExternalAgentCompactResult>;
  /** Text-only guide for the live native turn; false means no active supported target. Never starts a turn or retries. */
  steerTurn?(message: string): Promise<boolean>;
  /**
   * Explicitly restarts the agent's local runtime process and opens a fresh session without losing
   * the task's transcript or saved options (row 3109). Terminates any live child process group cleanly.
   */
  restartSession?(cwd: string, signal?: AbortSignal): Promise<{ sessionId?: string; message: string }>;
  /** Ends the agent process (idempotent). */
  close(): Promise<void>;
}
