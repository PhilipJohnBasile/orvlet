// Agent Client Protocol v1 wire types (specs/acp.md). Incoming messages are validated at runtime with
// zod; outgoing messages are typed. Only the parts of the schema this server uses are modeled.
import { z } from "zod";
import { acpUnsupportedAdditionalDirectoriesSchema } from "./v135.js";

export const ACP_PROTOCOL_VERSION = 1;

export const AcpErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  RequestCancelled: -32800,
  ResourceNotFound: -32002,
} as const;

/** An error that is sent to the client as a JSON-RPC error response. */
export class AcpError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "AcpError";
  }
}

export function invalidParams(error: z.ZodError): AcpError {
  return new AcpError(AcpErrorCode.InvalidParams, "Invalid params", {
    issues: error.issues.slice(0, 20).map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    })),
  });
}

export function parseParams<T>(schema: z.ZodType<T>, params: unknown): T {
  const parsed = schema.safeParse(params ?? {});
  if (!parsed.success) throw invalidParams(parsed.error);
  return parsed.data;
}

const meta = z.record(z.string(), z.unknown()).nullable().optional();
const sessionId = z.string().min(1).max(512);
const absolutePath = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value), {
    message: "must be an absolute path",
  });

export const initializeParamsSchema = z.object({
  protocolVersion: z.number().int().min(0).max(65_535),
  clientCapabilities: z
    .object({
      fs: z
        .object({ readTextFile: z.boolean().optional(), writeTextFile: z.boolean().optional() })
        .nullable()
        .optional(),
      terminal: z.boolean().nullable().optional(),
    })
    .nullable()
    .optional(),
  clientInfo: z
    .object({ name: z.string(), title: z.string().nullable().optional(), version: z.string() })
    .nullable()
    .optional(),
  _meta: meta,
});

const nameValue = z.object({ name: z.string().min(1).max(4096), value: z.string().max(65_536) });

export const mcpServerSchema = z.union([
  z.object({
    type: z.literal("http"),
    name: z.string().min(1).max(128),
    url: z.string().url(),
    headers: z.array(nameValue).max(64),
  }),
  z.object({
    type: z.literal("sse"),
    name: z.string().min(1).max(128),
    url: z.string().url(),
    headers: z.array(nameValue).max(64),
  }),
  z.object({
    type: z.literal("stdio").optional(),
    name: z.string().min(1).max(128),
    command: z.string().min(1).max(4096),
    args: z.array(z.string().max(65_536)).max(256),
    env: z.array(nameValue).max(256),
  }),
]);
export type AcpMcpServer = z.infer<typeof mcpServerSchema>;

const additionalDirectories = acpUnsupportedAdditionalDirectoriesSchema(absolutePath);

export const newSessionParamsSchema = z.object({
  cwd: absolutePath,
  mcpServers: z.array(mcpServerSchema).max(64),
  additionalDirectories: additionalDirectories.nullable().optional(),
  _meta: meta,
});

export const loadSessionParamsSchema = newSessionParamsSchema.extend({ sessionId });
export const resumeSessionParamsSchema = z.object({
  sessionId,
  cwd: absolutePath,
  mcpServers: z.array(mcpServerSchema).max(64).nullable().optional(),
  additionalDirectories: additionalDirectories.nullable().optional(),
  _meta: meta,
});
export const listSessionsParamsSchema = z.object({
  cwd: absolutePath.nullable().optional(),
  cursor: z.string().nullable().optional(),
  _meta: meta,
});
export const sessionIdParamsSchema = z.object({ sessionId, _meta: meta });
/** `_orvlet/session/export` and `_orvlet/session/import` (specs/sdk-session-storage.md). */
export const snapshotExportParamsSchema = z.object({ sessionId, cwd: absolutePath, _meta: meta });
export const snapshotImportParamsSchema = z.object({
  cwd: absolutePath,
  snapshot: z.unknown(),
  _meta: meta,
});
/** `_orvlet/session/handoff_checkpoints` and `_orvlet/session/resume_handoff_checkpoint` (specs/agent-handoff-checkpoints.md). */
export const handoffCheckpointsParamsSchema = z.object({ cwd: absolutePath, _meta: meta });
export const resumeHandoffCheckpointParamsSchema = z
  .object({
    cwd: absolutePath,
    /** The checkpoint of this session in the agent's own checkpoint folder, or a file copied from another machine. */
    sessionId: sessionId.optional(),
    file: absolutePath.optional(),
    /** Apply the checkpoint's uncommitted tracked changes when the folder is at the same commit and clean. */
    applyWorkspaceChanges: z.boolean().optional(),
    _meta: meta,
  })
  .refine((value) => (value.sessionId === undefined) !== (value.file === undefined), { message: "give exactly one of sessionId and file" });
export const setModeParamsSchema = z.object({
  sessionId,
  modeId: z.string().min(1).max(64),
  _meta: meta,
});
export const cancelRequestParamsSchema = z.object({
  requestId: z.union([z.string(), z.number()]),
});

const textResource = z.object({
  uri: z.string(),
  text: z.string(),
  mimeType: z.string().nullable().optional(),
});
const blobResource = z.object({
  uri: z.string(),
  blob: z.string(),
  mimeType: z.string().nullable().optional(),
});

export const contentBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("image"),
    data: z.string().min(1),
    mimeType: z.string().regex(/^image\/[a-z0-9.+-]+$/iu),
    uri: z.string().nullable().optional(),
  }),
  z.object({ type: z.literal("audio"), data: z.string(), mimeType: z.string() }),
  z.object({
    type: z.literal("resource_link"),
    uri: z.string().min(1),
    name: z.string(),
    title: z.string().nullable().optional(),
    mimeType: z.string().nullable().optional(),
  }),
  z.object({ type: z.literal("resource"), resource: z.union([textResource, blobResource]) }),
]);
export type AcpContentBlock = z.infer<typeof contentBlockSchema>;

export const promptParamsSchema = z.object({
  sessionId,
  prompt: z.array(contentBlockSchema).min(1).max(256),
  _meta: meta,
});

/**
 * `_meta.orvlet` of `session/prompt` (specs/sdk-host-control.md): per-run caps (row 1894), a JSON
 * Schema for the final answer with its repair budget (row 1785) and the host's message id (row 1768).
 */
export const promptOrvletMetaSchema = z
  .object({
    maxTurns: z.number().int().min(1).max(10_000).optional(),
    maxCostUsd: z.number().positive().max(1_000_000).optional(),
    tokenBudget: z.number().int().min(1).max(100_000_000).optional(),
    outputSchema: z.record(z.string(), z.unknown()).optional(),
    outputRetries: z.number().int().min(0).max(5).optional(),
    messageId: z.string().min(1).max(256).optional(),
    /** Tell the model the decisions a person made for the tool calls a hook deferred (row 1828). */
    resumeDeferred: z.boolean().optional(),
    /** Verbatim prompt (specs/client-protocol-extensions.md, row 1863). */
    verbatim: z.boolean().optional(),
  })
  .strict();
export type PromptOrvletMeta = z.infer<typeof promptOrvletMetaSchema> & {
  /** The caller's W3C trace context (`_meta.traceparent`, row 1886), set by the agent, not by `_meta.orvlet`. */
  traceContext?: import("@orvlet/contracts").TraceContext;
};

/** Reads `_meta.orvlet` of a prompt; anything else in `_meta` is ignored. */
export function promptOrvletMeta(meta: Record<string, unknown> | null | undefined): PromptOrvletMeta {
  const orvlet = meta?.orvlet;
  if (orvlet === undefined || orvlet === null) return {};
  return parseParams(promptOrvletMetaSchema, orvlet);
}

/** `_orvlet/session/decide_deferred` (row 1828): a person's decision for a deferred tool call. */
export const decideDeferredParamsSchema = z
  .object({
    sessionId,
    toolCallId: z.string().min(1).max(512),
    decision: z.enum(["allow", "deny"]),
    message: z.string().min(1).max(2_000).optional(),
    _meta: meta,
  })
  .strict();

/** `_orvlet/mcp/*` (row 1810): runtime MCP server control of one session. */
const mcpName = z.string().min(1).max(64);
export const mcpAddServerParamsSchema = z.object({ sessionId, server: mcpServerSchema, _meta: meta }).strict();
export const mcpNamedParamsSchema = z.object({ sessionId, name: mcpName, _meta: meta }).strict();
export const mcpSetEnabledParamsSchema = z.object({ sessionId, name: mcpName, enabled: z.boolean(), _meta: meta }).strict();
export const mcpSetTimeoutParamsSchema = z
  .object({ sessionId, name: mcpName, timeoutMs: z.number().int().min(1_000).max(3_600_000), _meta: meta })
  .strict();
export const mcpToolPolicyParamsSchema = z
  .object({ sessionId, server: mcpName, tool: z.string().min(1).max(256), policy: z.enum(["ask", "deny", "default"]), _meta: meta })
  .strict();
export const mcpCallToolParamsSchema = z
  .object({ sessionId, server: mcpName, tool: z.string().min(1).max(256), arguments: z.record(z.string(), z.unknown()).default({}), _meta: meta })
  .strict();
export const mcpReadResourceParamsSchema = z
  .object({ sessionId, server: mcpName, uri: z.string().min(1).max(4096), _meta: meta })
  .strict();

/** `_orvlet/session/steer` (row 1763): more user input for the running turn. */
export const steerParamsSchema = z
  .object({
    sessionId,
    text: z.string().min(1).max(200_000),
    expectedTurnId: z.string().min(1).max(512).optional(),
    _meta: meta,
  })
  .strict();

/** `_orvlet/session/context_usage` (row 1910): a fast summary or the full report with its item lists. */
export const contextUsageParamsSchema = z
  .object({ sessionId, mode: z.enum(["summary", "full"]).default("summary"), _meta: meta })
  .strict();
/** `_orvlet/settings/effective` (row 1910): the merged settings of a folder, without a session. */
export const effectiveSettingsParamsSchema = z.object({ cwd: absolutePath, _meta: meta }).strict();

const externalContentSource = z
  .string()
  .min(1)
  .max(80)
  .refine((value) => value.trim().length > 0, { message: "must not be blank" })
  .refine((value) => !/\p{Cc}/u.test(value), {
    message: "must not contain control characters",
  });

export const externalContentParamsSchema = z
  .object({
    sessionId,
    source: externalContentSource,
    content: z.string().min(1).max(32_000),
    _meta: meta,
  })
  .strict();

/**
 * `_orvlet/session/append_context` (row 1856): items that join the transcript and the model's
 * history without starting a turn. `doNotRun` must be true: this method never runs the model.
 */
export const appendContextParamsSchema = z
  .object({
    sessionId,
    doNotRun: z.literal(true),
    items: z
      .array(
        z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("message"), text: z.string().min(1).max(200_000) }).strict(),
          z
            .object({ kind: z.literal("raw"), role: z.enum(["user", "assistant"]), text: z.string().min(1).max(200_000) })
            .strict(),
        ]),
      )
      .min(1)
      .max(100),
    _meta: meta,
  })
  .strict();

/** `_orvlet/session/list_turns` and `_orvlet/session/fork` (row 1880). */
export const listTurnsParamsSchema = z.object({ sessionId, _meta: meta }).strict();
const messageRef = z.string().min(1).max(512);
export const forkSessionParamsSchema = z
  .object({
    sessionId,
    atMessageId: messageRef.optional(),
    throughTurn: messageRef.optional(),
    /** The turns the new session is expected to lack; the fork is refused if the cut drops any other. */
    expectDrop: z.object({ turnIds: z.array(messageRef).max(100) }).strict(),
    _meta: meta,
  })
  .strict()
  .refine((value) => (value.atMessageId === undefined) !== (value.throughTurn === undefined), {
    message: "name exactly one of atMessageId and throughTurn",
  });

export const permissionResponseSchema = z.object({
  outcome: z.discriminatedUnion("outcome", [
    z.object({ outcome: z.literal("cancelled") }),
    z.object({ outcome: z.literal("selected"), optionId: z.string() }),
  ]),
  /**
   * Orvlet extensions (specs/sdk-embedding.md, "Permission callback"): an edited input for an
   * Allow once answer, and a message to the model for a Deny. Unknown keys are ignored.
   */
  _meta: z
    .object({
      "orvlet/updatedInput": z.record(z.string(), z.unknown()).optional(),
      "orvlet/message": z.string().max(2_000).optional(),
    })
    .passthrough()
    .optional(),
});

// ---------------------------------------------------------------------------
// Outgoing shapes
// ---------------------------------------------------------------------------

export type AcpToolKind =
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
export type AcpToolStatus = "pending" | "in_progress" | "completed" | "failed";

export type AcpTextContent = { type: "text"; text: string };
export type AcpToolCallContent =
  | { type: "content"; content: AcpTextContent }
  | { type: "diff"; path: string; oldText: string | null; newText: string };

export interface AcpToolCallFields {
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: AcpToolKind;
  status?: AcpToolStatus;
  content?: AcpToolCallContent[];
  locations?: { path: string; line?: number }[];
  rawInput?: unknown;
  rawOutput?: unknown;
  /** `_meta.orvlet.tool`: display metadata and outcome (specs/sdk-host-control.md). */
  _meta?: Record<string, unknown>;
}

export interface AcpPlanEntry {
  content: string;
  priority: "high" | "medium" | "low";
  status: "pending" | "in_progress" | "completed";
}

export type AcpSessionUpdate =
  | { sessionUpdate: "user_message_chunk"; content: AcpTextContent; messageId?: string; _meta?: Record<string, unknown> }
  | { sessionUpdate: "agent_message_chunk"; content: AcpTextContent; messageId?: string; _meta?: Record<string, unknown> }
  | { sessionUpdate: "agent_thought_chunk"; content: AcpTextContent; messageId?: string; _meta?: Record<string, unknown> }
  | ({ sessionUpdate: "tool_call"; title: string } & AcpToolCallFields)
  | ({ sessionUpdate: "tool_call_update" } & AcpToolCallFields)
  | { sessionUpdate: "plan"; entries: AcpPlanEntry[]; _meta?: Record<string, unknown> }
  | { sessionUpdate: "current_mode_update"; currentModeId: string; _meta?: Record<string, unknown> }
  | { sessionUpdate: "session_info_update"; title?: string; updatedAt?: string; _meta?: Record<string, unknown> }
  | { sessionUpdate: "usage_update"; used: number; size: number; _meta?: Record<string, unknown> };

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export type AcpStopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled";

// Runtime copies of the outgoing literal sets, exported for clients' schemas (specs/python-sdk.md).
// `ExactLiterals` fails to compile when a list and its union type differ in either direction.
type ExactLiterals<Union extends string, List extends readonly string[]> = [
  Exclude<Union, List[number]>,
] extends [never]
  ? [Exclude<List[number], Union>] extends [never]
    ? List
    : never
  : never;

function exactLiterals<Union extends string>() {
  return <const List extends readonly string[]>(list: List & ExactLiterals<Union, List>): List =>
    list;
}

export const ACP_SESSION_UPDATE_KINDS = exactLiterals<AcpSessionUpdate["sessionUpdate"]>()([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "current_mode_update",
  "session_info_update",
  "usage_update",
]);
export const ACP_STOP_REASONS = exactLiterals<AcpStopReason>()([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);
export const ACP_TOOL_KINDS = exactLiterals<AcpToolKind>()([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);
export const ACP_TOOL_STATUSES = exactLiterals<AcpToolStatus>()([
  "pending",
  "in_progress",
  "completed",
  "failed",
]);
export const ACP_PERMISSION_OPTION_KINDS = exactLiterals<AcpPermissionOption["kind"]>()([
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
]);

export interface AcpSessionMode {
  id: string;
  name: string;
  description?: string;
}

export interface AcpSessionModeState {
  currentModeId: string;
  availableModes: AcpSessionMode[];
}
