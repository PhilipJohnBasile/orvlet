import { appControlTaskPendingReadResultSchema } from "./app-control-task-pending.js";
// Runtime-validated messages of the local MCP bridge (specs/mcp-server-mode.md): the bridge file
// the CLI reads, the newline-delimited JSON spoken on the Unix socket between `orvlet mcp serve`
// and Main, the requests Main relays to a window's renderer, and the Settings state. Main relays;
// it never owns task state. Nothing here carries a credential except the bridge token itself,
// which only appears in the bridge file and in the `hello` line.
import { z } from "zod";
import { externalAgentIdSchema } from "./external-agents.js";
import {
  ideContextSchema,
  ideContextSequenceSchema,
  ideContextSourceSchema,
  ideRelativePathSchema,
  ideWorkspaceFolderSchema,
} from "./ide-context.js";
import { remoteTaskDetailSchema } from "./remoteControl.js";
import { taskLinkTargetSchema } from "./shortcuts-spotlight.js";
import { ARTIFACT_ID_PATTERN, ARTIFACT_VIEW_ANCHOR_PATTERN } from "./artifactViews.js";
import { mcpBridgeGitOpenParamsSchema } from "./mcp-bridge-git.js";
import { mcpBridgeKnowledgeSearchParamsSchema, mcpBridgeKnowledgeSearchResultSchema } from "./mcp-bridge-knowledge.js";
import { mcpBridgeSecretsRequestParamsSchema, mcpBridgeSecretsRequestResultSchema } from "./mcp-bridge-secrets.js";
import { mcpBridgeProjectParamsSchemas, mcpBridgeProjectResultSchemas } from "./mcp-bridge-project.js";
import { mcpBridgeIssueParamsSchemas, mcpBridgeIssueResultSchemas } from "./mcp-bridge-issues.js";
import { taskReadReceiptSchema, taskReadRevisionSchema } from "./task-read-receipt.js";
import { mcpBridgeUsageReadResultSchema } from "./mcp-bridge-usage.js";
import { APP_USAGE_RANGES } from "./usage-stats.js";
import { mcpBridgeTaskSchema, mcpBridgeTaskControlParamsSchemas, mcpBridgeTaskControlResultSchemas } from "./mcp-bridge-control.js";
import { mcpBridgeVisualReplyParamsSchemas, mcpBridgeVisualReplyResultSchemas } from "./visual-replies.js";
import { mcpBridgePrCiParamsSchemas, mcpBridgePrCiResultSchemas } from "./mcp-bridge-pr-ci.js";
import { mcpBridgeOrchestratorParamsSchemas, mcpBridgeOrchestratorResultSchemas } from "./mcp-bridge-orchestrator.js";
import { mcpBridgeDeviceParamsSchemas, mcpBridgeDeviceResultSchemas } from "./mcp-bridge-device.js";
import { mcpBridgeThemeParamsSchemas, mcpBridgeThemeResultSchemas } from "./mcp-bridge-theme.js";
import { mcpBridgeOutputSchemaField, mcpBridgeTaskDetailOutputFields, refineMcpBridgeOutputRequest } from "./mcp-bridge-output.js";

export const MCP_BRIDGE_PROTOCOL_VERSION = 1;
/** Longest accepted line on the socket, in bytes (the newline excluded; sized for inline visual-reply HTML and max prompt + 32 KB outputSchema). */
export const MCP_BRIDGE_MAX_LINE_BYTES = 1024 * 1024;
export const MCP_BRIDGE_MAX_PROMPT_CHARS = 20_000;
export const MCP_BRIDGE_MAX_TASKS = 200;
export const MCP_BRIDGE_MAX_MODELS = 500;
export const MCP_BRIDGE_MAX_WORKSPACES = 200;
export const MCP_BRIDGE_MAX_TASK_DIFF_FILES = 8;
export const MCP_BRIDGE_MAX_TASK_DIFF_PATCH_CHARS = 5_000;
export const MCP_BRIDGE_MAX_TASK_DIFF_CHARS = 40_000;
export const MCP_BRIDGE_MAX_TASK_DIFF_OMITTED_FILES = 100_000;
export const MCP_BRIDGE_MAX_IN_FLIGHT = 4;
export const MCP_BRIDGE_HELLO_TIMEOUT_MS = 5_000;
export const MCP_BRIDGE_IDLE_TIMEOUT_MS = 5 * 60_000;
/** How long a window has to answer a relayed request. */
export const MCP_BRIDGE_WINDOW_TIMEOUT_MS = 20_000;
/**
 * How long the "start a task?" sheet waits for the user. Shorter than the 60 s request timeout
 * common MCP clients use, so the client receives the refusal instead of timing out.
 */
export const MCP_BRIDGE_CONFIRM_TIMEOUT_MS = 50_000;
/** Unix socket paths longer than this do not fit `sockaddr_un` on macOS. */
export const MCP_BRIDGE_MAX_SOCKET_PATH_BYTES = 103;
export const MCP_BRIDGE_DIR_NAME = "mcp-bridge";
export const MCP_BRIDGE_FILE_NAME = "bridge.json";
export const MCP_BRIDGE_SOCKET_NAME = "bridge.sock";
/** Environment variable naming the bridge file for `orvlet mcp serve`. */
export const MCP_BRIDGE_FILE_ENV = "ORVLET_MCP_BRIDGE_FILE";

const shortText = (max: number) => z.string().max(max);
const idSchema = z.string().min(1).max(512);
/** A workspace key: `workspaceIdentity?.trim() || workspacePath`. */
const workspaceKeySchema = z.string().trim().min(1).max(4096);

/** `{userData}/mcp-bridge/bridge.json`, written by Main with mode 0600. */
export const mcpBridgeFileSchema = z
  .object({
    version: z.literal(MCP_BRIDGE_PROTOCOL_VERSION),
    socketPath: z.string().min(1).max(1024),
    token: z.string().min(32).max(128),
    pid: z.number().int().positive(),
  })
  .strict();
export type McpBridgeFile = z.infer<typeof mcpBridgeFileSchema>;

export const mcpBridgeClientInfoSchema = z
  .object({ name: shortText(100), version: shortText(50) })
  .strict();
export type McpBridgeClientInfo = z.infer<typeof mcpBridgeClientInfoSchema>;

export const mcpBridgeErrorCodeSchema = z.enum([
  "unauthorized",
  "invalid_request",
  "invalid_params",
  "not_found",
  "refused",
  "unavailable",
  "busy",
  "internal",
]);
export type McpBridgeErrorCode = z.infer<typeof mcpBridgeErrorCodeSchema>;

export const mcpBridgeErrorSchema = z
  .object({ code: mcpBridgeErrorCodeSchema, message: shortText(1_000) })
  .strict();
export type McpBridgeError = z.infer<typeof mcpBridgeErrorSchema>;

// ── Method params and results ──

export const mcpBridgeTaskModeSchema = z.enum(["ask", "plan"]);
export type McpBridgeTaskMode = z.infer<typeof mcpBridgeTaskModeSchema>;

const emptyParamsSchema = z.object({}).strict();

/** Internal Main-to-window navigation; never used to admit an external MCP method. */
export const mcpBridgeWindowTaskOpenParamsSchema = z
  .object({
    taskId: idSchema,
    workspace: z.string().optional(),
    /** Row 1867: after the task opens, show this artifact (and view) of it. */
    artifact: z
      .object({ artifactId: z.string().regex(ARTIFACT_ID_PATTERN), anchor: z.string().regex(ARTIFACT_VIEW_ANCHOR_PATTERN).optional() })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.workspace !== undefined && !taskLinkTargetSchema.safeParse({ taskId: value.taskId, workspace: value.workspace }).success) {
      context.addIssue({ code: "custom", message: "Invalid scoped task target." });
    }
  });

export { MCP_BRIDGE_PROJECT_NAME_MAX } from "./mcp-bridge-project.js";
export { MCP_BRIDGE_GIT_VIEWS, type McpBridgeGitView } from "./mcp-bridge-git.js";
export * from "./mcp-bridge-control.js";
export * from "./mcp-bridge-pr-ci.js";
export * from "./mcp-bridge-orchestrator.js";
export * from "./mcp-bridge-device.js";
export * from "./mcp-bridge-theme.js";
export {
  MCP_BRIDGE_MAX_USAGE_MODELS,
  MCP_BRIDGE_MAX_USAGE_PROVIDERS,
  mcpBridgeRateLimitProviderSchema,
  mcpBridgeUsageModelSchema,
  mcpBridgeUsageReadResultSchema,
  type McpBridgeRateLimitProvider,
  type McpBridgeUsageModel,
} from "./mcp-bridge-usage.js";

export const mcpBridgeParamsSchemas = {
  capabilities: emptyParamsSchema,
  "workspaces.list": emptyParamsSchema,
  "tasks.list": z.object({ workspace: workspaceKeySchema.optional() }).strict(),
  "tasks.read": z.object({ taskId: idSchema }).strict(),
  /** Read-only IDE diff projection for one local task and workspace (specs/ide-companion.md). */
  "tasks.diff": z.object({ taskId: idSchema, workspace: ideWorkspaceFolderSchema }).strict(),
  /** `orvlet thread start --worktree`: the window creates one managed worktree for this project. */
  "worktrees.create": z
    .object({
      workspace: workspaceKeySchema,
      title: shortText(200).optional(),
      baseRef: shortText(200).optional(),
    })
    .strict(),
  "tasks.start": z
    .object({
      workspace: workspaceKeySchema,
      prompt: z.string().trim().min(1).max(MCP_BRIDGE_MAX_PROMPT_CHARS),
      mode: mcpBridgeTaskModeSchema,
      /** What an IDE companion shares with the task (specs/ide-companion.md); guarded by Main. */
      context: ideContextSchema.optional(),
      /** `orvlet thread start`: an optional provider, model, and arbitrary per-model options for the new task. */
      provider: shortText(256).optional(),
      model: shortText(512).optional(),
      modelOptions: z.record(z.string().trim().min(1).max(128), z.union([z.string().max(1024), z.number().finite(), z.boolean()])).refine((v) => Object.keys(v).length <= 32, { message: "At most 32 model options are allowed." }).optional(),
      externalAgent: z.object({ agentId: externalAgentIdSchema, useWorktree: z.boolean() }).strict().optional(),
      delegation: z.object({ parentTaskId: idSchema, requestId: idSchema }).strict().optional(),
      /** `orvlet thread start --worktree`: start in a new managed worktree (created before this call). */
      worktree: z.boolean().optional(),
      /** Caller-supplied JSON Schema (<= 32 KB) requiring `submit_output` on this turn (specs/typed-turn-outputs.md). */
      outputSchema: mcpBridgeOutputSchemaField.optional(),
    })
    .strict().superRefine((value, ctx) => {
      const invalid = value.externalAgent && (!value.delegation || value.provider || value.model || value.worktree)
        || value.delegation && (value.mode !== "ask" || value.worktree || (!value.externalAgent && (!value.provider || !value.model)));
      if (invalid) ctx.addIssue({ code: "custom", message: "A child needs one exact model or external target, an assignment id, and Ask mode." });
      refineMcpBridgeOutputRequest(value.outputSchema, value.prompt, ctx);
    }),
  "tasks.open": z.object({ taskId: idSchema }).strict(),
  /** The task's read/unread receipt (ledger row 1840, specs/task-quick-actions.md "Read-state receipts"). */
  "tasks.readReceipt": z.object({ taskId: idSchema }).strict(),
  /** Changes the receipt only with the revision the caller saw; a stale one is a conflict, nothing changes. */
  "tasks.setReadReceipt": z.object({ taskId: idSchema, read: z.boolean(), revision: taskReadRevisionSchema }).strict(),
  /** Row 3176: find the listed tasks whose title, project name or worktree branch contains the text. */
  "tasks.search": z
    .object({
      query: z.string().trim().min(1).max(200),
      workspace: workspaceKeySchema.optional(),
      limit: z.number().int().min(1).max(MCP_BRIDGE_MAX_TASKS).default(50),
    })
    .strict(),
  ...mcpBridgeTaskControlParamsSchemas,
  "models.list": emptyParamsSchema,
  /** Local usage and provider-reported limits (specs/mcp-server-mode.md, "Usage"); `taskId` only routes the rate-limit read. */
  "usage.read": z.object({ range: z.enum(APP_USAGE_RANGES), taskId: idSchema.optional() }).strict(),
  "knowledge.search": mcpBridgeKnowledgeSearchParamsSchema,
  /** `orvlet send` (specs/headless-cli.md): a message to an existing task, after the user confirms it. */
  "tasks.send": z
    .object({ taskId: idSchema, text: z.string().trim().min(1).max(MCP_BRIDGE_MAX_PROMPT_CHARS), context: ideContextSchema.optional(), outputSchema: mcpBridgeOutputSchemaField.optional() })
    .strict()
    .superRefine((value, ctx) => refineMcpBridgeOutputRequest(value.outputSchema, value.text, ctx)),
  // IDE companion (specs/ide-companion.md).
  "context.publish": z
    .object({
      workspace: ideWorkspaceFolderSchema,
      source: ideContextSourceSchema,
      sequence: ideContextSequenceSchema,
      context: ideContextSchema,
    })
    .strict(),
  "context.clear": z
    .object({
      workspace: ideWorkspaceFolderSchema,
      source: ideContextSourceSchema,
      sequence: ideContextSequenceSchema,
    })
    .strict(),
  /**
   * `request_secret` in `orvlet mcp serve` (row 3127, specs/agent-secret-requests.md): the external
   * agent asks for a secret; the window shows a private card and stores the user's answer through
   * its own Host. Only the reference/path/note comes back — the value never crosses the bridge.
   */
  "secrets.request": mcpBridgeSecretsRequestParamsSchema,
  /** `orvlet git` (specs/git-cli-open.md): open a Git workbench view; never changes the repository. */
  "git.open": mcpBridgeGitOpenParamsSchema(),
  /** `orvlet project`, `orvlet theme`, `orvlet open` (specs/project-theme-cli.md). */
  ...mcpBridgeProjectParamsSchemas,
  /** Unified multi-tracker Issues Hub agent tools (specs/unified-issues-hub.md). */
  ...mcpBridgeIssueParamsSchemas,
  /** Two-stage visual replies (specs/visual-replies.md, WS-1C): offscreen sandboxed HTML preview and render. */
  ...mcpBridgeVisualReplyParamsSchemas,
  /** Agent PR, CI, stack-merge & review-guide MCP toolkit (specs/agent-pr-ci-mcp-tools.md). */
  ...mcpBridgePrCiParamsSchemas,
  /** Orchestrator extensions: send_to_user & staged attachments (specs/mcp-server-mode.md, WS-2A). */
  ...mcpBridgeOrchestratorParamsSchemas,
  /** Local macOS Device Panel MCP toolkit (specs/device-tools.md, WS-2F). */
  ...mcpBridgeDeviceParamsSchemas,
  /** Agent live theme restyling MCP toolkit (specs/themes.md, WS-2E). */
  ...mcpBridgeThemeParamsSchemas,
} as const;

export type McpBridgeMethod = keyof typeof mcpBridgeParamsSchemas;
export const MCP_BRIDGE_METHODS = Object.keys(mcpBridgeParamsSchemas) as McpBridgeMethod[];
export const mcpBridgeMethodSchema = z.enum(
  MCP_BRIDGE_METHODS as [McpBridgeMethod, ...McpBridgeMethod[]],
);
export type McpBridgeParams<M extends McpBridgeMethod> = z.infer<
  (typeof mcpBridgeParamsSchemas)[M]
>;

export const mcpBridgeWorkspaceSchema = z
  .object({
    name: shortText(200),
    workspace: workspaceKeySchema,
    remote: z.boolean(),
    noProject: z.boolean(),
  })
  .strict();
export type McpBridgeWorkspace = z.infer<typeof mcpBridgeWorkspaceSchema>;

// The task row schema lives in ./mcp-bridge-control.js and re-exports through the index line above.

const mcpBridgeTaskDetailSchema = remoteTaskDetailSchema.extend({
  pendingContents: appControlTaskPendingReadResultSchema.optional(),
  // A previous window can still serve reads. Preference writes require a current classification.
  environmentCallerMode: z.enum(["default", "full-access", "plan", "read-only"]).optional(),
  ...mcpBridgeTaskDetailOutputFields,
});
export type McpBridgeTaskDetail = z.infer<typeof mcpBridgeTaskDetailSchema>;

export const mcpBridgeModelSchema = z
  .object({
    provider: shortText(256),
    providerName: shortText(256),
    model: shortText(512),
    local: z.boolean(),
  })
  .strict();
export type McpBridgeModel = z.infer<typeof mcpBridgeModelSchema>;

export {
  MCP_BRIDGE_MAX_KNOWLEDGE_QUERY_CHARS,
  MCP_BRIDGE_MAX_KNOWLEDGE_RESULTS,
  mcpBridgeKnowledgeResultSchema,
  type McpBridgeKnowledgeResult,
} from "./mcp-bridge-knowledge.js";

export const mcpBridgeResultSchemas = {
  capabilities: z.object({ knowledgeSearch: z.boolean() }).strict(),
  "workspaces.list": z
    .object({ workspaces: z.array(mcpBridgeWorkspaceSchema).max(MCP_BRIDGE_MAX_WORKSPACES) })
    .strict(),
  "tasks.list": z
    .object({ tasks: z.array(mcpBridgeTaskSchema).max(MCP_BRIDGE_MAX_TASKS) })
    .strict(),
  "tasks.read": z.object({ task: mcpBridgeTaskDetailSchema }).strict(),
  "tasks.diff": z
    .object({
      taskId: idSchema,
      title: shortText(200),
      files: z
        .array(
          z
            .object({
              path: ideRelativePathSchema,
              additions: z.number().int().nonnegative(),
              deletions: z.number().int().nonnegative(),
              patch: z.string().min(1).max(MCP_BRIDGE_MAX_TASK_DIFF_PATCH_CHARS),
            })
            .strict(),
        )
        .max(MCP_BRIDGE_MAX_TASK_DIFF_FILES),
      omittedFiles: z
        .number()
        .int()
        .nonnegative()
        .max(MCP_BRIDGE_MAX_TASK_DIFF_OMITTED_FILES),
      olderRowsOmitted: z.boolean(),
    })
    .strict()
    .superRefine((value, context) => {
      const total = value.files.reduce((sum, file) => sum + file.patch.length, 0);
      if (total > MCP_BRIDGE_MAX_TASK_DIFF_CHARS) {
        context.addIssue({ code: "custom", message: "Task diff exceeds the bridge limit." });
      }
    }),
  "worktrees.create": z.object({ path: z.string().min(1), branch: z.string().min(1) }).strict(),
  "tasks.start": z.object({ taskId: idSchema, workspace: workspaceKeySchema }).strict(),
  "models.list": z
    .object({ models: z.array(mcpBridgeModelSchema).max(MCP_BRIDGE_MAX_MODELS) })
    .strict(),
  "usage.read": mcpBridgeUsageReadResultSchema,
  "knowledge.search": mcpBridgeKnowledgeSearchResultSchema,
  "tasks.send": z.object({ taskId: idSchema }).strict(),
  "tasks.open": z.object({ opened: z.literal(true) }).strict(),
  "tasks.readReceipt": z.object({ receipt: taskReadReceiptSchema }).strict(),
  "tasks.setReadReceipt": z.object({ status: z.enum(["ok", "conflict"]), receipt: taskReadReceiptSchema }).strict(),
  "tasks.search": z.object({ tasks: z.array(mcpBridgeTaskSchema).max(MCP_BRIDGE_MAX_TASKS) }).strict(),
  ...mcpBridgeTaskControlResultSchemas,
  "context.publish": z.object({ delivered: z.literal(true) }).strict(),
  "context.clear": z.object({ cleared: z.boolean() }).strict(),
  /** `secrets.request` (row 3127): exactly what the Host's store returned — never the user's value. */
  "secrets.request": mcpBridgeSecretsRequestResultSchema,
  "git.open": z.object({ opened: z.literal(true) }).strict(),
  ...mcpBridgeProjectResultSchemas,
  ...mcpBridgeIssueResultSchemas,
  ...mcpBridgeVisualReplyResultSchemas,
  ...mcpBridgePrCiResultSchemas,
  ...mcpBridgeOrchestratorResultSchemas,
  ...mcpBridgeDeviceResultSchemas,
  ...mcpBridgeThemeResultSchemas,
} as const satisfies Record<McpBridgeMethod, z.ZodType>;
export type McpBridgeResult<M extends McpBridgeMethod> = z.infer<
  (typeof mcpBridgeResultSchemas)[M]
>;

// ── Socket lines ──

export const mcpBridgeHelloSchema = z
  .object({
    type: z.literal("hello"),
    version: z.literal(MCP_BRIDGE_PROTOCOL_VERSION),
    token: z.string().min(1).max(256),
    client: mcpBridgeClientInfoSchema,
  })
  .strict();
export type McpBridgeHello = z.infer<typeof mcpBridgeHelloSchema>;

export const mcpBridgeWelcomeSchema = z
  .object({
    type: z.literal("welcome"),
    version: z.literal(MCP_BRIDGE_PROTOCOL_VERSION),
    host: z.object({ name: shortText(100), version: shortText(50) }).strict(),
  })
  .strict();
export type McpBridgeWelcome = z.infer<typeof mcpBridgeWelcomeSchema>;

export const mcpBridgeConnectionErrorSchema = z
  .object({ type: z.literal("error"), code: mcpBridgeErrorCodeSchema, message: shortText(1_000) })
  .strict();

export const mcpBridgeRequestLineSchema = z
  .object({
    type: z.literal("request"),
    id: z.string().min(1).max(64),
    method: z.string().min(1).max(64),
    params: z.unknown().optional(),
  })
  .strict();
export type McpBridgeRequestLine = z.infer<typeof mcpBridgeRequestLineSchema>;

export const mcpBridgeResponseLineSchema = z.discriminatedUnion("ok", [
  z
    .object({
      type: z.literal("response"),
      id: z.string().min(1).max(64),
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      type: z.literal("response"),
      id: z.string().min(1).max(64),
      ok: z.literal(false),
      error: mcpBridgeErrorSchema,
    })
    .strict(),
]);
export type McpBridgeResponseLine = z.infer<typeof mcpBridgeResponseLineSchema>;

/** Anything Main sends on the socket. */
export const mcpBridgeServerLineSchema = z.union([
  mcpBridgeWelcomeSchema,
  mcpBridgeConnectionErrorSchema,
  mcpBridgeResponseLineSchema,
]);

// ── Main ↔ window renderer ──

/**
 * Methods only Main's own `orvlet://shortcuts/...` links ask a window (row 1854); they are not in the
 * external MCP method list, so an external client can never call them.
 */
export const MCP_BRIDGE_WINDOW_ONLY_METHODS = [
  "shortcuts.matchOrigin",
  "shortcuts.newTask",
  // Outside-agent access modes (row 3061): asked in process by Main only after the grant's mode and scope admitted them.
  // (`tasks.interrupt` and `tasks.update` joined the external list for row 3176; the socket may name them
  // only through Main's per-call confirmation, and the in-process grant path is unchanged.)
  "automations.list",
  "automations.manage",
] as const;
export type McpBridgeWindowOnlyMethod = (typeof MCP_BRIDGE_WINDOW_ONLY_METHODS)[number];

/** Which open local projects have a Git remote with this key (a `host/owner/repo` key, never a raw address). */
export const mcpBridgeShortcutMatchOriginParamsSchema = z.object({ origin: z.string().min(3).max(512) }).strict();
export const mcpBridgeShortcutMatchOriginResultSchema = z
  .object({ workspaces: z.array(workspaceKeySchema).max(MCP_BRIDGE_MAX_WORKSPACES) })
  .strict();
/** Selects the open local project and prefills its new-task draft; nothing is sent. */
export const mcpBridgeShortcutNewTaskParamsSchema = z
  .object({ workspace: workspaceKeySchema, prompt: z.string().max(MCP_BRIDGE_MAX_PROMPT_CHARS).optional() })
  .strict();
export const mcpBridgeShortcutNewTaskResultSchema = z.object({ opened: z.literal(true) }).strict();

/** The methods a window answers (`tasks.start` and `tasks.send` only after the user confirmed them in Main). */
export const mcpBridgeWindowMethodSchema = z.enum([...MCP_BRIDGE_METHODS, ...MCP_BRIDGE_WINDOW_ONLY_METHODS] as unknown as [
  McpBridgeMethod | McpBridgeWindowOnlyMethod,
  ...Array<McpBridgeMethod | McpBridgeWindowOnlyMethod>,
]);

export const mcpBridgeWindowRequestSchema = z
  .object({
    requestId: z.string().min(1).max(64),
    method: mcpBridgeWindowMethodSchema,
    params: z.unknown(),
    /**
     * Who asked. `shortcut`: an `orvlet://shortcuts/...` action (specs/shortcuts-and-spotlight.md),
     * answered even while "Use Orvlet from other apps" is off, for `workspaces.list` and a
     * confirmed `tasks.start` only. Absent: the MCP bridge.
     */
    origin: z.literal("shortcut").optional(),
    /** Main admission deadline; scoped navigation must ignore results after it. */
    expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();
export type McpBridgeWindowRequest = z.infer<typeof mcpBridgeWindowRequestSchema>;

export const mcpBridgeWindowResponseSchema = z.discriminatedUnion("ok", [
  z.object({ requestId: z.string().min(1).max(64), ok: z.literal(true), result: z.unknown() }).strict(),
  z.object({ requestId: z.string().min(1).max(64), ok: z.literal(false), error: mcpBridgeErrorSchema }).strict(),
]);
export type McpBridgeWindowResponse = z.infer<typeof mcpBridgeWindowResponseSchema>;

// ── Settings ──

export const mcpBridgeConfigSchema = z.object({ enabled: z.boolean() }).strict();
export type McpBridgeConfig = z.infer<typeof mcpBridgeConfigSchema>;

/** What Settings shows. Never carries the token. */
export const mcpBridgeStateSchema = z.object({
  enabled: z.boolean(),
  status: z.enum(["off", "starting", "listening", "error"]),
  error: shortText(1_000).optional(),
  snippet: shortText(8_000).optional(),
  snippetError: shortText(1_000).optional(),
  bridgeFilePath: shortText(4_096).optional(),
}).strict();
export type McpBridgeState = z.infer<typeof mcpBridgeStateSchema>;

export function mcpBridgeError(code: McpBridgeErrorCode, message: string): McpBridgeError {
  return { code, message: message.slice(0, 1_000) };
}

/** The exact snippet Settings shows (specs/mcp-server-mode.md, "The switch"). */
export function formatMcpBridgeSnippet(input: { command: string; args: readonly string[]; env: Readonly<Record<string, string>> }): string {
  return JSON.stringify({ mcpServers: { orvlet: { command: input.command, args: [...input.args], env: { ...input.env } } } }, null, 2);
}
