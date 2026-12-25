import { z } from "zod";
import { orvletWorkspaceRefSchema } from "../orvlet-protocol-legacy-types.js";

/** Host → CLI methods for MCP Apps (specs/mcp-apps.md). Session scoped; the CLI re-checks everything. */
export const orvletMcpAppMethods = {
  readResource: "session/mcpApp/readResource",
  callTool: "session/mcpApp/callTool",
  callResult: "session/mcpApp/callResult",
  /** Host → CLI: replace one mount's model-visible page-registered tools (row 1621). */
  setPageTools: "session/mcpApp/setPageTools",
  /** CLI → owning Host: one approved model call of a page-registered tool (row 1621). */
  invokePageTool: "interaction/mcpAppInvokePageTool",
} as const;

const externalAppId = z.string().regex(/^acp_[a-f0-9]{32}$/u).optional();
const serverNameSchema = z.string().trim().min(1).max(256);
const uiUriSchema = z.string().startsWith("ui://").max(2048);

export const orvletMcpAppReadResourceParamsSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    serverName: serverNameSchema,
    externalAppId,
    uri: uiUriSchema,
  })
  .strict();
export type OrvletMcpAppReadResourceParams = z.infer<typeof orvletMcpAppReadResourceParamsSchema>;

const cspDomainsSchema = z.array(z.string().max(512)).max(64).optional();

export const orvletMcpAppResourceMetaSchema = z
  .object({
    csp: z
      .object({
        connectDomains: cspDomainsSchema,
        resourceDomains: cspDomainsSchema,
        frameDomains: cspDomainsSchema,
        baseUriDomains: cspDomainsSchema,
      })
      .partial()
      .optional(),
    permissions: z.record(z.string(), z.unknown()).optional(),
    domain: z.string().max(512).optional(),
    prefersBorder: z.boolean().optional(),
  })
  .strip();
export type OrvletMcpAppResourceMeta = z.infer<typeof orvletMcpAppResourceMetaSchema>;

export const orvletMcpAppReadResourceResultSchema = z
  .object({
    uri: uiUriSchema,
    mimeType: z.literal("text/html;profile=mcp-app"),
    html: z.string().max(2 * 1024 * 1024),
    meta: orvletMcpAppResourceMetaSchema,
  })
  .strict();
export type OrvletMcpAppReadResourceResult = z.infer<typeof orvletMcpAppReadResourceResultSchema>;

export const orvletMcpAppCallToolParamsSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    serverName: serverNameSchema,
    externalAppId,
    toolName: z.string().trim().min(1).max(256),
    arguments: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type OrvletMcpAppCallToolParams = z.input<typeof orvletMcpAppCallToolParamsSchema>;

export const orvletMcpAppCallToolResultSchema = z
  .object({
    content: z.array(z.record(z.string(), z.unknown())).max(256),
    structuredContent: z.unknown().optional(),
    isError: z.boolean().optional(),
  })
  .strict();
export type OrvletMcpAppCallToolResult = z.infer<typeof orvletMcpAppCallToolResultSchema>;

/**
 * An app's tool call waits for the user's approval, so the CLI starts it in the background and
 * answers at once with a call id; the host polls with short requests (no request blocks the
 * session while an approval is open).
 */
export const orvletMcpAppCallStartedSchema = z
  .object({ callId: z.string().regex(/^mcpapp_[A-Za-z0-9-]{1,64}$/) })
  .strict();
export type OrvletMcpAppCallStarted = z.infer<typeof orvletMcpAppCallStartedSchema>;

export const orvletMcpAppCallResultParamsSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    callId: z.string().regex(/^mcpapp_[A-Za-z0-9-]{1,64}$/),
  })
  .strict();

export const orvletMcpAppCallResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }).strict(),
  z.object({ status: z.literal("done"), result: orvletMcpAppCallToolResultSchema }).strict(),
  z.object({ status: z.literal("unknown") }).strict(),
]);
export type OrvletMcpAppCallResult = z.infer<typeof orvletMcpAppCallResultSchema>;

// ── Page-registered tools (specs/mcp-apps.md, row 1621): the CLI seam ──────────────────────
// Bounds mirror the bridge registry; every side re-validates, so a stale or hostile peer
// cannot widen them.

export const ORVLET_MCP_APP_PAGE_TOOLS_MAX_TOOLS = 16;
export const ORVLET_MCP_APP_PAGE_TOOL_MAX_DESCRIPTION_CHARS = 1_024;
export const ORVLET_MCP_APP_PAGE_TOOL_MAX_SCHEMA_JSON_CHARS = 8_192;
export const ORVLET_MCP_APP_PAGE_TOOL_MAX_ARGUMENTS_JSON_CHARS = 65_536;
export const ORVLET_MCP_APP_PAGE_TOOL_MAX_RESULT_BLOCKS = 16;
export const ORVLET_MCP_APP_PAGE_TOOL_MAX_RESULT_CHARS = 32_000;

/** The mandatory host-chosen exposed name: `mcpapp__<server>__<name>`, one sanitized part each. */
export const orvletMcpAppExposedPageToolNameSchema = z
  .string()
  .regex(/^mcpapp__[A-Za-z0-9_-]{1,128}__[A-Za-z0-9_-]{1,128}$/);

const pageToolMountIdSchema = z.string().trim().min(1).max(256);

/** One model-visible descriptor an owner publishes for a live mount (MCP `Tool` shape). */
export const orvletMcpAppPageToolDescriptorSchema = z
  .object({
    name: orvletMcpAppExposedPageToolNameSchema,
    description: z.string().max(ORVLET_MCP_APP_PAGE_TOOL_MAX_DESCRIPTION_CHARS).optional(),
    inputSchema: z.record(z.string(), z.unknown()),
  })
  .strict();
export type OrvletMcpAppPageToolDescriptor = z.infer<typeof orvletMcpAppPageToolDescriptorSchema>;

export const orvletMcpAppSetPageToolsParamsSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    mountId: pageToolMountIdSchema,
    serverName: serverNameSchema,
    tools: z.array(orvletMcpAppPageToolDescriptorSchema).max(ORVLET_MCP_APP_PAGE_TOOLS_MAX_TOOLS),
  })
  .strict();
export type OrvletMcpAppSetPageToolsParams = z.infer<typeof orvletMcpAppSetPageToolsParamsSchema>;

export const orvletMcpAppSetPageToolsResultSchema = z
  .object({
    registered: z
      .array(orvletMcpAppExposedPageToolNameSchema)
      .max(ORVLET_MCP_APP_PAGE_TOOLS_MAX_TOOLS),
  })
  .strict();
export type OrvletMcpAppSetPageToolsResult = z.infer<typeof orvletMcpAppSetPageToolsResultSchema>;

/** The bounded page-tool result every leg of the invoke path carries: text blocks only. */
export const orvletMcpAppPageToolResultSchema = z
  .object({
    content: z
      .array(
        z
          .object({
            type: z.literal("text"),
            text: z.string().max(ORVLET_MCP_APP_PAGE_TOOL_MAX_RESULT_CHARS),
          })
          .strict(),
      )
      .max(ORVLET_MCP_APP_PAGE_TOOL_MAX_RESULT_BLOCKS),
    isError: z.boolean().optional(),
  })
  .strict();
export type OrvletMcpAppPageToolResult = z.infer<typeof orvletMcpAppPageToolResultSchema>;

/** CLI → owning Host: one approved model call of a page tool; the workspace must be the runtime's own. */
export const orvletMcpAppInvokePageToolParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().min(1).max(256),
    workspace: orvletWorkspaceRefSchema,
    mountId: pageToolMountIdSchema,
    serverName: serverNameSchema,
    exposedName: orvletMcpAppExposedPageToolNameSchema,
    arguments: z.record(z.string(), z.unknown()),
  })
  .strict();
export type OrvletMcpAppInvokePageToolParams = z.infer<
  typeof orvletMcpAppInvokePageToolParamsSchema
>;
