/**
 * MCP tools through the Orvlet Engine API (specs/engine-api-mcp-tools.md): the engine's `apiTools`
 * event, Main's answer, and the Main ↔ window messages. Tool arguments and results pass through;
 * no key text ever appears here (keys are named by id and the user's name for them).
 */
import { z } from "zod";

const keyId = z.string().regex(/^uk_[0-9a-f]{16}$/u);
const serverName = z.string().min(1).max(128);
const toolName = z.string().min(1).max(512);
const requestId = z.string().regex(/^at_[0-9a-f]{24}$/u);

/** Approvals wait this long; then the call is refused. */
export const API_TOOL_APPROVAL_TIMEOUT_MS = 120_000;
/** A claimed call may run this long; after that its outcome is unknown. */
export const API_TOOL_RUN_TIMEOUT_MS = 120_000;
/** Every `apiToolsResult` control line stays under this (the engine's limit is 64 KiB). */
export const API_TOOL_RESULT_LINE_BYTES = 56 * 1024;
/** Tool descriptions sent to the engine are cut to this many characters. */
export const API_TOOL_DESCRIPTION_CHARS = 1_000;
/** Per key: calls waiting for approval at once, and calls a minute. */
export const API_TOOL_MAX_WAITING_PER_KEY = 2;
export const API_TOOL_MAX_CALLS_PER_MINUTE = 30;
/** Longest arguments text shown in an approval. */
export const API_TOOL_ARGUMENTS_PREVIEW_CHARS = 4_000;

/** engine → Main (`event apiTools`). */
export const orvletEngineApiToolsEventSchema = z
  .object({
    type: z.literal("event"),
    event: z.literal("apiTools"),
    apiTools: z.discriminatedUnion("op", [
      z.object({ id: requestId, op: z.literal("list"), keyId, requestId: z.string().max(64), server: serverName }).strict(),
      z
        .object({
          id: requestId,
          op: z.literal("call"),
          keyId,
          requestId: z.string().max(64),
          server: serverName,
          tool: toolName,
          arguments: z.string().max(1_048_576),
        })
        .strict(),
      z.object({ id: requestId, op: z.literal("cancel") }).strict(),
    ]),
  })
  .strict();
export type OrvletEngineApiToolsEvent = z.infer<typeof orvletEngineApiToolsEventSchema>["apiTools"];

export const apiToolDefinitionSchema = z
  .object({
    name: toolName,
    description: z.string().max(4_000).optional(),
    inputSchema: z.record(z.string(), z.unknown()),
  })
  .strict();
export type ApiToolDefinition = z.infer<typeof apiToolDefinitionSchema>;

/** The project a key's MCP servers come from: a local project only. */
export const apiToolWorkspaceSchema = z
  .object({
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().min(1).max(4096).optional(),
    name: z.string().min(1).max(256),
  })
  .strict();
export type ApiToolWorkspace = z.infer<typeof apiToolWorkspaceSchema>;

/** Main → window: list a server's tools, or run one call. */
export const apiToolWindowRequestSchema = z
  .object({
    requestId: z.string().uuid(),
    op: z.enum(["list", "call"]),
    keyId,
    keyName: z.string().min(1).max(64),
    workspace: apiToolWorkspaceSchema,
    server: serverName,
    tool: toolName.optional(),
    arguments: z.record(z.string(), z.unknown()).optional(),
    /** A per-key "Allow for this key" rule covers this server and tool, made for this fingerprint. */
    allowForKey: z.boolean(),
    ruleFingerprint: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    /** The key lets the project's allow rules run tools without asking. */
    useProjectRules: z.boolean(),
    /** Milliseconds since 1970 after which the call is refused. */
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
export type ApiToolWindowRequest = z.infer<typeof apiToolWindowRequestSchema>;

/** Most sources and artifacts a tool result carries (specs/openai-responses-hosted-tools.md). */
export const API_TOOL_MAX_SOURCES = 32;
export const API_TOOL_MAX_ARTIFACTS = 16;

export const apiToolSourceSchema = z
  .object({
    type: z.enum(["resource_link", "resource"]),
    uri: z.string().min(1).max(4096),
    title: z.string().max(512).optional(),
    mimeType: z.string().max(128).optional(),
  })
  .strict();
export type ApiToolSource = z.infer<typeof apiToolSourceSchema>;

export const apiToolArtifactSchema = z
  .object({
    type: z.enum(["image", "audio", "file"]),
    mimeType: z.string().min(1).max(128),
    sha256: z.string().regex(/^[0-9a-f]{64}$/iu),
    bytes: z.number().int().nonnegative(),
    data: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/u).optional(),
    uri: z.string().max(4096).optional(),
    name: z.string().max(512).optional(),
    dataOmitted: z.literal(true).optional(),
  })
  .strict();
export type ApiToolArtifact = z.infer<typeof apiToolArtifactSchema>;

/** window → Main. `not-here`: this window does not have the key's project open. */
export const apiToolWindowResponseSchema = z
  .object({
    requestId: z.string().uuid(),
    outcome: z.enum(["done", "refused", "not-here"]),
    tools: z.array(apiToolDefinitionSchema).max(256).optional(),
    output: z.string().max(200_000).optional(),
    sources: z.array(apiToolSourceSchema).max(API_TOOL_MAX_SOURCES).optional(),
    artifacts: z.array(apiToolArtifactSchema).max(API_TOOL_MAX_ARTIFACTS).optional(),
    message: z.string().max(1_024).optional(),
    /** The user chose "Allow for this key" or "Block this key's tools". */
    remember: z.enum(["allow", "block"]).optional(),
    /** With `remember: allow`: what the server offers now (its tool names and this tool's schema). */
    ruleFingerprint: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    /** The server no longer offers what the key's rule was made for: the rule is dropped. */
    dropRule: z.boolean().optional(),
  })
  .strict();
export type ApiToolWindowResponse = z.infer<typeof apiToolWindowResponseSchema>;
