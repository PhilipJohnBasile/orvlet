// The MCP tool inspector in Settings (specs/mcp-server-mode.md, "Part 2: MCP tool inspector"):
// Host → CLI methods answered by the agent process that lists MCP statuses for Settings. The
// inspector only looks at servers that are already connected there, and a hand-run tool call goes
// through the project's permission rules (deny refuses, allow runs, anything else asks first).
import { z } from "zod";
import { orvletWorkspaceRefSchema } from "../orvlet-protocol-legacy-types.js";

export const orvletMcpInspectMethods = {
  inspect: "mcp/inspect",
  callTool: "mcp/inspectCallTool",
  // Sign out of an HTTP/SSE server (specs/mcp-oauth-storage.md, "Reconnect and sign-in again").
  signOut: "mcp/signOut",
  // Re-approve a held changed tool definition (specs/mcp-tool-definition-changes.md).
  approveToolDefinition: "mcp/approveToolDefinition",
} as const;

/**
 * `mcp/signOut`: the server's name, URL and non-secret OAuth settings identify its sign-in
 * records; the agent removes them from its OS-backed store and drops the connection.
 */
export const orvletMcpSignOutParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    serverName: z.string().trim().min(1).max(256),
    transport: z.enum(["http", "sse"]),
    url: z.string().url().max(4096),
    oauth: z
      .object({
        clientId: z.string().max(1024).optional(),
        scope: z.string().max(4096).optional(),
        redirectPath: z.string().max(1024).optional(),
        clientMetadataUrl: z.string().max(2048).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type OrvletMcpSignOutParams = z.infer<typeof orvletMcpSignOutParamsSchema>;

/** `signedOut` is true when sign-in records were found and removed; `removed` counts them. */
export const orvletMcpSignOutResultSchema = z
  .object({ signedOut: z.boolean(), removed: z.number().int().nonnegative() })
  .strict();
export type OrvletMcpSignOutResult = z.infer<typeof orvletMcpSignOutResultSchema>;

/**
 * `mcp/approveToolDefinition`: the user's re-approval of a tool whose definition changed since an
 * earlier session. It names the exact current definition hash; a server that changed again is refused.
 */
export const orvletMcpApproveToolDefinitionParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    serverName: z.string().trim().min(1).max(256),
    toolName: z.string().trim().min(1).max(512),
    definitionHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type OrvletMcpApproveToolDefinitionParams = z.infer<typeof orvletMcpApproveToolDefinitionParamsSchema>;

/** `approved` is false when the server's current definition is not the named one. */
export const orvletMcpApproveToolDefinitionResultSchema = z.object({ approved: z.boolean() }).strict();
export type OrvletMcpApproveToolDefinitionResult = z.infer<typeof orvletMcpApproveToolDefinitionResultSchema>;

/** Longest text of a raw tool result sent to the renderer; longer strings are cut and marked. */
export const MCP_INSPECT_MAX_RESULT_TEXT_CHARS = 200_000;

const serverNameSchema = z.string().trim().min(1).max(256);
const jsonObjectSchema = z.record(z.string(), z.unknown());

export const orvletMcpInspectParamsSchema = z
  .object({ workspace: orvletWorkspaceRefSchema, serverName: serverNameSchema })
  .strict();
export type OrvletMcpInspectParams = z.infer<typeof orvletMcpInspectParamsSchema>;

export const orvletMcpInspectToolSchema = z
  .object({
    name: z.string().max(512),
    title: z.string().max(512).optional(),
    description: z.string().max(20_000).optional(),
    inputSchema: jsonObjectSchema,
    outputSchema: jsonObjectSchema.optional(),
    annotations: jsonObjectSchema.optional(),
    /**
     * The prompt-injection scan of this definition (specs/prompt-injection-warnings.md, "MCP tool
     * definitions"). A flagged definition is not offered to the model unless `exposed`.
     */
    definitionScan: z
      .object({
        flagged: z.boolean(),
        signals: z.array(z.object({ id: z.string().max(64), label: z.string().max(256) }).strict()).max(20),
        fields: z.array(z.object({ field: z.string().max(512), signals: z.array(z.string().max(64)).max(20) }).strict()).max(200),
        definitionHash: z.string().regex(/^[0-9a-f]{64}$/),
        /** The user's "Expose anyway" names exactly this definition. */
        exposed: z.boolean(),
        /** An "Expose anyway" exists for an earlier definition of this tool; it no longer applies. */
        staleOverride: z.boolean(),
      })
      .strict()
      .optional(),
    /**
     * Set when the definition differs from the one recorded in an earlier session and the tool is
     * held until re-approved (specs/mcp-tool-definition-changes.md). Hashes and field names only.
     */
    definitionChange: z
      .object({
        fields: z.array(z.enum(["description", "title", "inputSchema"])).max(3),
        previousHash: z.string().regex(/^[0-9a-f]{64}$/),
        currentHash: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .strict()
      .optional(),
    /**
     * Always-loaded state (specs/mcp-always-loaded-tools.md): whether the tool skips tool search,
     * whether the server flags it and the estimated schema tokens (the user's choice is in the config).
     */
    alwaysLoad: z
      .object({
        active: z.boolean(),
        serverFlag: z.boolean(),
        schemaTokens: z.number().int().min(0).max(10_000_000),
      })
      .strict()
      .optional(),
  })
  .strict();
export type OrvletMcpInspectTool = z.infer<typeof orvletMcpInspectToolSchema>;

export const orvletMcpInspectResultSchema = z
  .object({
    serverName: z.string().max(256),
    tools: z.array(orvletMcpInspectToolSchema).max(2_000),
    resources: z
      .array(
        z
          .object({
            uri: z.string().max(4096),
            name: z.string().max(512).optional(),
            title: z.string().max(512).optional(),
            description: z.string().max(4096).optional(),
            mimeType: z.string().max(256).optional(),
          })
          .strict(),
      )
      .max(2_000),
    resourceTemplates: z
      .array(
        z
          .object({
            uriTemplate: z.string().max(4096),
            name: z.string().max(512).optional(),
            title: z.string().max(512).optional(),
            description: z.string().max(4096).optional(),
            mimeType: z.string().max(256).optional(),
          })
          .strict(),
      )
      .max(1_000),
    prompts: z
      .array(
        z
          .object({
            name: z.string().max(512),
            title: z.string().max(512).optional(),
            description: z.string().max(4096).optional(),
            arguments: z
              .array(
                z
                  .object({
                    name: z.string().max(512),
                    description: z.string().max(4096).optional(),
                    required: z.boolean().optional(),
                  })
                  .strict(),
              )
              .max(200)
              .optional(),
          })
          .strict(),
      )
      .max(1_000),
    capabilities: z.object({ resources: z.boolean(), prompts: z.boolean() }).strict(),
    errors: z.array(z.object({ part: z.enum(["resources", "prompts"]), error: z.string().max(1024) }).strict()).max(10),
  })
  .strict();
export type OrvletMcpInspectResult = z.infer<typeof orvletMcpInspectResultSchema>;

export const orvletMcpInspectCallToolParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    serverName: serverNameSchema,
    toolName: z.string().trim().min(1).max(512),
    arguments: jsonObjectSchema,
    /** The user chose Run once in the inspector's confirmation. */
    confirmed: z.boolean(),
  })
  .strict();
export type OrvletMcpInspectCallToolParams = z.infer<typeof orvletMcpInspectCallToolParamsSchema>;

export const orvletMcpInspectCallToolResultSchema = z.discriminatedUnion("outcome", [
  z
    .object({
      outcome: z.literal("done"),
      /** The raw MCP result: content, structuredContent, isError and _meta. */
      result: jsonObjectSchema,
      durationMs: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ outcome: z.literal("confirm"), title: z.string().max(512) }).strict(),
  z.object({ outcome: z.literal("denied"), message: z.string().max(1024) }).strict(),
]);
export type OrvletMcpInspectCallToolResult = z.infer<typeof orvletMcpInspectCallToolResultSchema>;

// ---------------------------------------------------------------------------------------------
// Apps page (specs/mcp-apps.md, "Apps page"): MCP Apps of connected servers outside a chat,
// answered by the same MCP status process. Tool calls follow the inspector's rules.
// ---------------------------------------------------------------------------------------------

export const orvletMcpAppsPageMethods = {
  listApps: "mcp/listApps",
  readResource: "mcp/appReadResource",
  callTool: "mcp/appCallTool",
} as const;

export const MCP_APPS_PAGE_MAX_APPS = 500;
const uiResourceUriSchema = z.string().startsWith("ui://").max(2048);

export const orvletMcpListAppsParamsSchema = z.object({ workspace: orvletWorkspaceRefSchema }).strict();
export type OrvletMcpListAppsParams = z.infer<typeof orvletMcpListAppsParamsSchema>;

export const orvletMcpAppEntrySchema = z
  .object({
    serverName: z.string().max(256),
    toolName: z.string().max(512),
    title: z.string().max(512).optional(),
    description: z.string().max(4096).optional(),
    resourceUri: uiResourceUriSchema,
    visibility: z.array(z.enum(["model", "app"])).min(1).max(2),
  })
  .strict();
export type OrvletMcpAppEntry = z.infer<typeof orvletMcpAppEntrySchema>;

export const orvletMcpListAppsResultSchema = z
  .object({
    apps: z.array(orvletMcpAppEntrySchema).max(MCP_APPS_PAGE_MAX_APPS),
    connectedServers: z.number().int().nonnegative(),
  })
  .strict();
export type OrvletMcpListAppsResult = z.infer<typeof orvletMcpListAppsResultSchema>;

export const orvletMcpAppPageReadResourceParamsSchema = z
  .object({ workspace: orvletWorkspaceRefSchema, serverName: serverNameSchema, uri: uiResourceUriSchema })
  .strict();
export type OrvletMcpAppPageReadResourceParams = z.infer<typeof orvletMcpAppPageReadResourceParamsSchema>;

/** Same shape as the inspector call; the agent also checks same server and app visibility. */
export const orvletMcpAppPageCallToolParamsSchema = orvletMcpInspectCallToolParamsSchema;
export type OrvletMcpAppPageCallToolParams = OrvletMcpInspectCallToolParams;
