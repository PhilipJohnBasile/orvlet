import { z } from "zod";

/**
 * Host → CLI method for MCP resources (specs/mcp-resources.md): the resources and templates of the
 * servers connected in one live session, for the composer's `@` panel. Session scoped; the CLI
 * answers only from its own connections and never starts one.
 */
export const orvletMcpResourceMethods = {
  listResources: "session/mcp/listResources",
} as const;

export const orvletMcpListResourcesParamsSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    serverName: z.string().trim().min(1).max(256).optional(),
  })
  .strict();
export type OrvletMcpListResourcesParams = z.infer<typeof orvletMcpListResourcesParamsSchema>;

const optionalText = (max: number) => z.string().max(max).optional();

export const orvletMcpResourceEntrySchema = z
  .object({
    serverName: z.string().min(1).max(256),
    uri: z.string().min(1).max(4096),
    name: optionalText(512),
    title: optionalText(512),
    description: optionalText(4096),
    mimeType: optionalText(256),
  })
  .strict();
export type OrvletMcpResourceEntry = z.infer<typeof orvletMcpResourceEntrySchema>;

export const orvletMcpResourceTemplateEntrySchema = z
  .object({
    serverName: z.string().min(1).max(256),
    uriTemplate: z.string().min(1).max(4096),
    name: optionalText(512),
    title: optionalText(512),
    description: optionalText(4096),
    mimeType: optionalText(256),
  })
  .strict();

export const orvletMcpListResourcesResultSchema = z
  .object({
    resources: z.array(orvletMcpResourceEntrySchema).max(2000),
    templates: z.array(orvletMcpResourceTemplateEntrySchema).max(1000),
    errors: z
      .array(z.object({ serverName: z.string().max(256), error: z.string().max(1024) }).strict())
      .max(200),
  })
  .strict();
export type OrvletMcpListResourcesResult = z.infer<typeof orvletMcpListResourcesResultSchema>;
