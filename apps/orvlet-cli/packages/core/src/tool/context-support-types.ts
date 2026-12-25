import type {
  TraceContext,
  JsonSchema,
  DiffHunk,
  EmbeddedSearchBackend,
} from "@orvlet/contracts";
import type {
  ModelsClassifyRawResponse,
  ModelsClassifyRequest,
} from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";

export type ToolRuntimeScope = "main" | "subagent";

export interface BackgroundTaskControlStopOptions {
  /** Who stops it: TaskStop fills in "model"; the final notification follows this value. */
  initiator?: "user" | "model";
  strict: true;
  traceContext?: TraceContext;
}

export interface BackgroundTaskControlStopResult {
  command?: string;
  ok: boolean;
  reason?:
    | "background_task_cancel_not_supported"
    | "background_task_not_found"
    | "background_task_not_running";
  status?: string;
  taskId: string;
  type?: string;
}

export interface BackgroundTaskControlPort {
  stopBackgroundTask(
    taskId: string,
    options: BackgroundTaskControlStopOptions,
  ): Promise<BackgroundTaskControlStopResult>;
}

/** Answer to a network allowlist ask (specs/command-sandbox.md, "Asking"). */
export type NetworkAccessAnswer = "once" | "session" | "project" | "deny";

export interface NetworkAccessDecisionLog {
  host: string;
  port: number;
  allowed: boolean;
  /** allowlist, rule, answer, local-address, no-prompt, cancelled. */
  source: string;
}

/**
 * Lets a running Bash command in network allowlist mode read the project's `NetworkAccess` rules
 * and ask the user about an unlisted host, in the task that ran the command.
 */
export interface NetworkAccessApprovalPort {
  rules(): Promise<{ allow: string[]; deny: string[] }>;
  ask(
    request: { host: string; port: number; command: string; protocol?: "http" | "https" },
    signal: AbortSignal,
  ): Promise<NetworkAccessAnswer>;
  log(entry: NetworkAccessDecisionLog): void;
}

/**
 * One-time asks that widen the command sandbox (specs/command-sandbox.md, "Asking to run outside the
 * sandbox"; specs/request-permissions-tool.md). Always the user's decision: never a mode, a rule, a
 * hook or the approval reviewer. Resolves true only for an explicit "Allow".
 */
export interface SandboxEscalationApprovalPort {
  ask(
    request: {
      toolName: "SandboxRetry" | "RequestPermissions";
      input: Record<string, unknown>;
      reason: string;
    },
    signal: AbortSignal,
  ): Promise<boolean>;
}

/** Folders outside the workspace a call may use (specs/tool-approvals.md). */
export interface ExternalDirectoryAccessGrant {
  /** Full access: the folder is not restricted. */
  unrestricted: boolean;
  /** Absolute folders; each covers everything below it. */
  directories: readonly string[];
}

export interface NestedToolDescriptor {
  name: string;
  description?: string;
  inputSchema: JsonSchema;
}

export interface NestedToolCallResult {
  ok: boolean;
  toolName: string;
  /** The text the model would have received (on failure: the error text). */
  text: string;
  durationMs: number;
  /** Invocation order, stable even when concurrent nested calls finish in another order. */
  sequence?: number;
  /** Validated file snapshots retained for checkpointing, never sent to the program process. */
  fileMutations?: NestedToolFileMutation[];
}

export interface NestedToolFileMutation {
  filePath: string;
  originalFile: string | null;
  content: string | null;
  structuredPatch: DiffHunk[];
}

/** Internal task history carried to checkpoint persistence; never serialized to the model. */
export interface ToolCheckpointHistoryEntry {
  reason: "nested_tool_mutations" | "automatic_rollback";
  checkpointFiles: NestedToolFileMutation[];
}

/**
 * Runs tool calls on behalf of a program through the same executor, with the parent call's
 * offered tools (specs/programmatic-tool-calling.md). Every call keeps the offered-tool gate,
 * hooks, permission checks and approvals of a model call.
 */
export interface NestedToolCallPort {
  /** The tools a program may call, in a stable order. */
  readonly tools: readonly NestedToolDescriptor[];
  call(name: string, input: unknown, signal?: AbortSignal): Promise<NestedToolCallResult>;
}

/**
 * Session-side backend for `models.classify()` in a RunCode program
 * (specs/council-cpu-cli-proof-and-owner-preflight.md, "#3401"). The program context has no
 * provider access, so the session supplies this port; the program-runner bridge validates
 * the request, refuses `multiLabel`, and normalizes the raw response through the shared
 * `validateAndNormalizeClassifyResult`. Absent means `models.classify()` fails closed.
 */
export interface ModelsClassifyPort {
  classify(request: ModelsClassifyRequest, signal?: AbortSignal): Promise<ModelsClassifyRawResponse>;
}

export interface ToolEmbeddedSearchContext {
  backend?: EmbeddedSearchBackend;
  enabled: boolean;
  findAndGrepEnabled?: boolean;
}

export interface ReadFileStateEntry {
  path: string;
  /** Raw `file_path` as supplied by the tool input, retained when distinct from normalized `path` for deny-rule checks. */
  requestedPath?: string;
  /** Live in-memory file text; omitted on hash-only entries hydrated from persisted tool metadata. */
  content?: string;
  /** Lowercase hex SHA-256 of UTF-16LE encoded content (lone-surrogate exact). */
  contentSha256?: string;
  /** UTF-16 code-unit length (`content.length`) for O(1) mismatch rejection on hash-only stale checks. */
  contentLength?: number;
  offset?: number;
  limit?: number;
  isPartialView: boolean;
  readAt: Date;
  sourceTool?: "Read" | "Write" | "Edit" | "Grep";
  revisionId?: string;
  mtimeMs?: number;
  sizeBytes?: number;
  /** Monotonic per-state write sequence assigned synchronously when updating ReadFileState. */
  snapshotIndex?: number;
  /** In-memory marker for entries restored from a persisted session (never persisted in metadata). */
  restoredFromSession?: true;
  /** In-memory marker for context-seeded entries such as `MEMORY.md` (never persisted in metadata). */
  seededFromContext?: true;
}

export type ReadFileStateMap = Map<string, ReadFileStateEntry>;

// -----------------------------------------------
// Tool Handler
// -----------------------------------------------

// tool handler With this return value expressed the expected business failure; success output Do not use this reserve form.
export interface ToolHandlerFailure {
  result: false;
  errorCode: number;
  message: string;
  /** Internal only; the executor keeps this non-enumerable and the runtime persists it. */
  checkpointHistory?: ToolCheckpointHistoryEntry[];
}
